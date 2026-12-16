# Lua support

The Lua adapter builds a file dependency graph from module loads and records
function complexity. It is pure JavaScript: no Lua runtime is needed and
analyzed code is never executed. It reads Lua 5.1–5.4 and LuaJIT source.

```sh
node archify/bin/archify.mjs code-analysis check /path/to/project --language lua --out out/lua --fail-on never
```

A tree whose only supported sources are Lua is selected automatically. In a
tree with both C# and Lua (for example a Unity project with a Lua scripting
layer), the language holding at least 90% of the two is selected; otherwise
pass `--language lua` or `--language csharp`.

## What is recorded

- **Files**: `.lua`, `.lua.txt` and `.lua.bytes` (the last two are how Unity
  projects often ship Lua as text assets). Files that are not UTF-8 are decoded
  as GB18030 and listed under `languageScope.legacyEncodingFiles`. Precompiled
  chunks (luac or LuaJIT bytecode) are reported as parse errors and skipped.
- **Dependencies**: calls of the loader functions (default `require`) whose
  argument is a string literal, in any call form (`require "a.b"`,
  `require("a.b")`, `require 'a'`), plus `dofile`/`loadfile` with a literal
  path. A load inside an `if`/loop at file level is marked `conditional`.
  A load inside a function body is `lazy`: it runs when the function is
  called, so it does not take part in error-level (load-time) import cycles.
  Method calls such as `obj:require(...)` are not loads. A loader called with a
  computed name, or with a literal prefix such as `"Src/"`, counts as
  `unresolved.opaque` and is recorded with the specifier `<computed>`.
- **Functions**: named, local, method (`M:f`), assigned (`M.f = function`) and
  table-field functions, with `endLine`, complexity and nesting.

## Calls

`callModel` is `lua-source-lexical-v1`. Every call (`f()`, `f "s"`, `f{…}`,
`a.b()`, `a:b()`) is recorded in `calls` with its exact range. A target
(`resolution: "lua-source-function"`) is recorded when exactly one function
matches:

- `f()`: the nearest local function of an enclosing function declared before
  the call, else a function `f` defined at file level in the same file, else
  a unique global function `f` defined in another file;
- `T.f()` / `T:f()`: `T.f` or `T:f` on a table or class of the same file, a
  required module's returned table, or a class or global table known by its
  global name (`ed.Mvc.GetProxy`), then up its `class()` base chain;
- `self:f()` / `self.f()` inside `function T:g()`: `T.f`/`T:f`, then up the
  base chain of `T`;
- `Factory(X):f()` where `Factory` is listed in `lua.factories` and `X` names a
  class: `f` of that class (service-locator style `GetProxy(X):f()`).

Global functions, global tables and classes known by their global name are
indexed from product sources only (files whose role is `source`, so test and
generated files that stub globals are ignored); when a name is defined both
inside and outside `lua.roots`, the definitions inside win. A project's own
extensions of standard tables (`function math.clamp(...)`) bind like other
globals.

Classes are tables created by a function listed in `lua.classFunctions`
(default `class`) as `local X = class("Name", Base)`; `Base` may be a required
module, a table of the same file or a class known by its global name. Calls of
the standard library (`print`, `pairs`, `string.*`, `table.*`, …) and of the
loader functions are `unresolved` with reason `lua-builtin`. Other calls
(values returned by calls, fields such as `self.view:Show()`, metatables set up
by hand, engine bindings) are `unresolved`.

Question mode (`archify task question`)
accepts Lua entries.

## Resolving module names

A module name `a.b.c` is looked up as `a/b/c` (with any configured extension)
or `a/b/c/init`:

1. under each of `lua.roots`, in order;
2. otherwise as a unique path suffix anywhere in the tree (when several match,
   the shortest path wins);
3. otherwise case-insensitively.

`languageScope.resolvedBy` counts which step resolved each load. A name with
several equally good candidates is not guessed: it counts as
`unresolved.unknown` and is listed in `languageScope.ambiguousModules`. Names
that match no file (standard libraries, C modules, engine bindings) count as
`unresolved.external`.

## Configuration

```json
{
  "lua": {
    "roots": ["Assets/Lua", "Assets/LuaScripts"],
    "loaders": ["require", "import"],
    "extensions": [".lua", ".lua.txt", ".lua.bytes"],
    "generated": ["**/Gen/**"],
    "classFunctions": ["class"],
    "factories": ["ed.Mvc.GetProxy"]
  }
}
```

All keys are optional string arrays. `loaders` lists every function name that
loads a module by name; `generated` marks files that are counted but reported
with the `generated` role.

## Limitations

- Custom loaders (`package.loaders`/`package.searchers`, engine file loaders)
  may map names differently from the `package.path` convention used here; set
  `lua.roots` to match the project's search path.
- Globals, runtime module tables and C#/Lua binding layers (xLua, toLua, slua
  and generated wrappers, `CS.*`) are not dependencies.
- Calls bind lexically only (see Calls): metatables, inheritance, globals
  defined in other files and runtime reassignment are not followed.
- Complexity is 1 plus each `if`, `elseif`, `while`, `for`, `repeat`, `and`
  and `or`; nesting counts control blocks.
