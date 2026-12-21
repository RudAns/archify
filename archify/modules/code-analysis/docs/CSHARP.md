# C# source analysis

From the `archify/` package directory:

```sh
node bin/archify.mjs code-analysis check /path/to/csharp-repo --language csharp --out out/csharp
```

`--language csharp` can be omitted when C# is the only supported language in
the tree (for example a Unity project whose other scripts are Lua). The default
include list is unchanged, so a JS/TS, Python, Java, Go or Rust tree that also
holds `.cs` files keeps its earlier language; pass `--language csharp` to
analyze the C# files instead.

The adapter reads captured UTF-8 source (a BOM is accepted). A file that is not
valid UTF-8 is decoded as GB18030 (GBK/GB2312) when possible and listed in
`languageScope.legacyEncodingFiles`. It does not run
`dotnet`, MSBuild, Roslyn, source generators, the Unity editor or the analyzed
code, and needs no .NET SDK. Broken files stay in `files` and `parse_errors`
and contribute no dependencies.

## What is recorded

A pure-JavaScript lexer skips comments, every string form (regular, verbatim,
interpolated, raw) and character literals, and keeps only the first branch of
each `#if` group (no define symbols are evaluated). A scanner then indexes:

- namespaces (block and file-scoped);
- type declarations: `class`, `struct`, `interface`, `enum`, `record`,
  `record struct`, `delegate`, nested types and generic arity;
- `using N;`, `using static T;`, `using A = N.T;` and `global using`;
- dotted names that may denote a type.

Only types in assemblies the referencing assembly can see take part in this
lookup, so a same-named type elsewhere cannot hide an external one (for
example a stand-in `Mathf` in an unreferenced assembly versus
`UnityEngine.Mathf`). A name binds by looking in enclosing types, then enclosing namespaces from the
innermost outwards, then `using` directives of the file and global usings of
the same assembly. In attribute position (`[X]`), `X` also matches an
`XAttribute` type. A type declared inside an `#if` block does not hide a
well-known type of an imported external namespace (for example a
`#if UNITY_4_7` shim named `Debug` versus `UnityEngine.Debug`). A file dependency is
recorded when exactly one analyzed type matches. A type declared in several
files (partial types) gets an edge to each file and is listed in
`languageScope.multiFileTypes`. Names that match several types through
`using` directives are recorded as unresolved (`unknown`). A `using`
namespace that no analyzed file declares (BCL, `UnityEngine`, NuGet packages)
is recorded as an `external` unresolved import; other external names are not
recorded.

## Project layouts

`languageScope.layout` records how assembly boundaries were derived:

| Layout | When | Assemblies |
|---|---|---|
| `unity` | `ProjectSettings/ProjectVersion.txt` and sources under `Assets/` or `Packages/` | `.asmdef` (`references` by name or `GUID:` through `.asmdef.meta`) and `.asmref`; other files under `Assets/` go to `Assembly-CSharp`, with `-firstpass` for `Plugins/`, `Standard Assets/` and `Pro Standard Assets/`, and `-Editor` for `Editor/` folders. Generated `.csproj`/`.sln` files are ignored. |
| `dotnet` | any captured `.csproj` | Each `.csproj` is one assembly, read as XML without MSBuild evaluation. SDK-style projects own the `.cs` files under their folder (honouring `<Compile Remove>`); legacy projects use their `<Compile Include>` list, matched case-insensitively with only `*`, `?` and `**` as wildcards (braces are literal, as in `PageSelector{T}.cs`). `ProjectReference` is transitive. |
| `loose` | neither | One assembly. |

In a Unity project only `Assets/` and `Packages/` are analyzed, as Unity
compiles nothing else; other C# files (side tools, docs) are counted by top
folder in `languageScope.outsideProjectFiles`. Duplicate `.asmdef` names are
reported in `languageScope.diagnostics`.

Unity predefined assemblies see auto-referenced `.asmdef` assemblies; an
editor-only `.asmdef` (`includePlatforms: ["Editor"]`) is visible to the editor
assemblies only. When a name binds only to a type in an assembly that the source assembly does
not reference, the edge is still recorded and the reference is listed in
`languageScope.crossAssemblyReferences`, aggregated by name and assemblies,
most frequent first (up to 200 rows; totals in `crossAssemblyReferenceCount`).
This is skipped for well-known types of an imported external namespace (for
example `Mathf` with `using UnityEngine;`). References inside `#if` blocks are
counted in each row's `conditional` and in `crossAssemblyConditionalCount`.
Their import records carry `conditional: true`. In a Unity project a fallback
never targets a reference Unity cannot compile: an `.asmdef` assembly never
binds into the predefined `Assembly-CSharp*` assemblies, runtime code never
binds into editor-only code (not even under `#if UNITY_EDITOR`), and an
`.asmdef` under `Assets/` is reached only through a declared reference. Package
assemblies may still be reached through references the index cannot resolve
(for example `GUID:` references to packages in `Library/PackageCache`), so
those stay a reported fallback.

`bin/`, `obj/` and `.vs/` are never analyzed; in a Unity project (a
`ProjectSettings/ProjectVersion.txt` at the analyzed root) neither are the
`Library/`, `Temp/`, `Logs/` and `UserSettings/` caches, nor folders Unity ignores: hidden folders
(`.name`), folders ending in `~` (package `Samples~`, `Documentation~`) and
`cvs` folders. An imported sample copy under `Assets/Samples/` is analyzed. `*.g.cs`, `*.g.i.cs`, `*.Designer.cs`,
`*.generated.cs` and `*.AssemblyInfo.cs` files are classified as generated and
left out of the module graph by the default role policy.

## Configuration

```json
{ "csharp": { "generated": ["Assets/XLua/Gen/**", "Assets/Generated/**"] } }
```

`csharp.generated` marks more generated folders, such as script-binding or
interop wrappers, so that they do not dominate the graph.

## Limitations

- No semantic binding: no overload resolution by argument type, type
  inference beyond the cases listed under Calls, or extension-method binding. The declared name in
  `Type Name;`, `Type Name { … }` and parameters is not a reference, but a
  member used in an expression (`x = Asset;`) that is named like an analyzed
  type can still produce an edge.
- Interpolation holes are skipped. Reflection, string-based calls
  (`SendMessage`, `Invoke`) and references from data files (Unity scenes and
  prefabs, XAML) are not visible.
- `#elif`/`#else` branches are not scanned.
- Module cycles (`coupling/cycle`) are warnings: directory modules cut across
  assemblies (Unity `Editor/` subfolders join `Assembly-CSharp-Editor`), and
  types of one assembly may reference each other freely.
- Calls bind lexically (see below); inherited members, extension methods,
  delegates, events and virtual or interface dispatch are not followed.

## Function complexity

`functions` lists methods, constructors, local functions and property/event
accessors (`get`, `set`, `init`, `add`, `remove`, and expression-bodied
properties as `Name.get`), with the same fields the other adapters record, so
the `complexity/function` rule applies to C#.

- Complexity is 1 plus each `if`, `while`, `for`, `foreach`, `case`, `catch`,
  `when`, `&&`, `||`, conditional `?:` and `??`.
- Nesting is the deepest brace depth inside the body.
- Lambdas count toward their enclosing function; a local function is measured
  on its own and excluded from its parent.
- Operators, conversion operators, indexer accessors' signatures and explicit
  interface implementations (`void IFoo.Bar()`) are not measured.

## Calls

`callModel` is `csharp-source-lexical-v1`. Every invocation inside a method,
accessor, constructor or local function body is recorded in `calls` with its
exact range. A target (`resolution: "csharp-source-method"`) is recorded only
when the name leaves one candidate:

- `M(...)` or `this.M(...)`: a local function of an enclosing function, else
  the methods named `M` in the enclosing type (all `partial` parts) or its
  analyzed base classes, most derived first;
- `T.M(...)` where `T` binds to one analyzed type: its static methods named `M`;
- `value.M(...)`, `value.Member.M(...)` and `T.Member.M(...)` where `value` is
  a local, parameter, field or property whose declared type (or
  `var x = new T(...)`, `var x = value.Member;`, `var x = T.Member;`, or
  `var x = M(...)` when that call binds and its declared return type binds to
  an analyzed type) binds to an analyzed type, following declared member types
  along the chain. Null-conditional chains (`value?.M()`) bind the same way and
  are marked conditional.

Candidates are filtered by argument count, honouring optional and `params`
parameters, and by explicit type arguments (`Get<T>()`); argument types are
not compared, so overloads with the same count stay `ambiguous-binding`. Overloads
declared in a base class outside the analyzed sources are not visible: in
`class Buffer : MemoryStream { void WriteByte(string s) {} }`, a call
`b.WriteByte((byte)1)` binds to the local `WriteByte(string)` although the
compiler picks `MemoryStream.WriteByte(byte)`. Treating every type with an
external base as unbindable would drop most Unity bindings (`MonoBehaviour`
bases: 84 % of bound calls in BoatAttack, 11 % in MaterialDesignInXamlToolkit,
about 2 % in Jellyfin), so these calls stay bound and carry
`uncertainty: { reason: 'external-base-overloads', base: 'MemoryStream' }`,
naming the first base class above the searched type that is not in the
analyzed sources. A first base named `IName` is taken as an interface and
does not mark calls. A call
through a declared type names the declaration in that type or its bases; a
`virtual`, `override` or interface call may run another implementation at run
time. When the only candidate is a bodiless declaration (an interface or
`abstract`/`partial` method without a body), the call resolves to
`csharp-declared-method` and the declaration is listed in
`methodDeclarations`; a `partial` implementation wins over its declaration.
`extern` methods (`DllImport`) are recorded as functions with
`syntaxKind: "externMethod"`; when an extern import and one managed method
accept the same argument count, the managed method is chosen. Calls on values of undeclared or external type
(`GetComponent<T>()` results, `var` from external calls), inherited members of
external base classes (`StartCoroutine`), extension methods, delegates and
events stay `unresolved`. Field initializers are not
scanned. Question mode (`archify task question`) can show callers and callees
of a C# function from these records.

## Standalone export

The adapter can also run on its own and write only the raw facts, for tools
that consume dependency evidence outside Archify:

```sh
node modules/code-analysis/bin/csharp-facts.mjs /path/to/csharp-repo --out csharp-facts.json
```

The output is the same schema-checked `raw-facts` document a `check` run
writes (`raw-facts.schema.json`).

## Large projects

On a Unity client of about 9,500 C# files, extraction takes roughly 80
seconds and a full `check` about 8 minutes, with a peak of about 3 GB in the
analysis process. The analysis runs in a child Node process, so raise its heap
with `NODE_OPTIONS=--max-old-space-size=8192`; a `--max-old-space-size` flag
on the parent `node` command is not passed on. `bin/csharp-facts.mjs` runs the
extraction alone when only the dependency facts are needed.
