// C# source adapter: file-level dependencies from a lightweight lexer and a
// declaration/reference index. Pure JavaScript, no .NET SDK, no MSBuild, no
// Unity editor; analyzed code is never executed. See docs/CSHARP.md.
import fs from 'node:fs';
import path from 'node:path';
import { listFiles, snapshotFiles, classifyRole, lineCount } from '../shared/files.mjs';
import { matcher } from '../shared/glob.mjs';
import { describeRepository } from '../shared/git.mjs';
import { fail } from '../shared/diagnostics.mjs';
import { scanFile } from './scan.mjs';
import { projectScope, isMetadataFile, isUnity, isUnitySource } from './projects.mjs';
import { resolveReferences } from './resolve.mjs';
import { bindCalls, CALL_MODEL } from './calls.mjs';

export const id = 'csharp';
export const REVISION = 5;
export const PARSER = 'archify-csharp-scanner@1';
export const isCSharpSource = file => file.endsWith('.cs');
// The default include list predates C#; keeping it unchanged keeps existing
// configuration digests comparable. C# adds its own pattern when it runs and
// is auto-selected only when no default-inventory adapter matched.
export const csharpInclude = include => [...(include || ['**/*']), ...((include || []).includes('**/*.cs') ? [] : ['**/*.cs'])];
export const detect = (root, config, files = listFiles(root, config)) => files.some(isCSharpSource);
export const countSources = (root, config, files = listFiles(root, config)) => files.filter(isCSharpSource).length;
export const fallbackCount = (root, config) => listFiles(root, { ...config, include: csharpInclude(config.include), exclude: [...(config.exclude || []), ...excludesFor(root)] }).filter(isCSharpSource).length;

// Build output and Unity caches are never analyzed C# sources.
export const CSHARP_EXCLUDES = ['**/bin/**', '**/obj/**', '**/.vs/**',
  // Unity ignores hidden folders, folders ending in ~ (package Samples~, Documentation~) and cvs folders.
  '**/.*/**', '**/*~/**', '**/cvs/**'];
// Unity's cache folders at the project root; only in a Unity project, since a
// .NET solution may have source folders named Library or Logs.
const UNITY_CACHES = ['Library/**', 'Temp/**', 'Logs/**', 'UserSettings/**'];
export const unityRoot = root => fs.existsSync(path.join(root, 'ProjectSettings', 'ProjectVersion.txt'));
const excludesFor = root => [...CSHARP_EXCLUDES, ...(unityRoot(root) ? UNITY_CACHES : [])];
const GENERATED = ['**/*.g.cs', '**/*.g.i.cs', '**/*.Designer.cs', '**/*.designer.cs', '**/*.generated.cs', '**/*.AssemblyInfo.cs'];

export function extract(root, config) {
  const options = config.csharp ?? {};
  if (options === null || typeof options !== 'object' || Array.isArray(options)
    || Object.keys(options).some(key => key !== 'generated')
    || (options.generated !== undefined && (!Array.isArray(options.generated) || !options.generated.every(g => typeof g === 'string' && g)))) {
    fail('extract/csharp-config-invalid', 'C# scope accepts csharp.generated as an array of glob patterns.', {
      subject: { option: 'config.csharp' }, supportedFixes: ['set csharp.generated to glob patterns for generated folders, or remove the csharp setting'],
    });
  }
  const included = matcher(csharpInclude(config.include));
  const exclude = [...(config.exclude || []), ...excludesFor(root)];
  const captured = snapshotFiles(root, { ...config, exclude, include: [...csharpInclude(config.include), '**/*.csproj', '**/*.asmdef', '**/*.asmref', '**/*.asmdef.meta', 'ProjectSettings/ProjectVersion.txt'] },
    file => (included(file) && isCSharpSource(file)) || isMetadataFile(file));
  const metadata = new Map([...captured].filter(([file]) => isMetadataFile(file)));
  const candidates = [...captured.keys()].filter(file => included(file) && isCSharpSource(file));
  // In a Unity project, scripts outside Assets/ and Packages/ are not compiled
  // by Unity (tools, side projects, docs); they are counted, not analyzed.
  const unity = isUnity(metadata, candidates);
  const sources = unity ? candidates.filter(isUnitySource) : candidates;
  const outside = unity ? candidates.filter(file => !isUnitySource(file)) : [];
  const scope = projectScope(metadata, sources);
  const generated = matcher([...GENERATED, ...(options.generated || [])]);
  const roles = { ...config.roles, generated: [...(config.roles?.generated || [])] };

  const files = [], units = [], parse_errors = [], legacyEncoding = [];
  for (const file of sources) {
    const bytes = captured.get(file);
    let sourceText;
    try {
      sourceText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      // Legacy Chinese encodings (GBK/GB2312) are common in Unity projects.
      try {
        sourceText = new TextDecoder('gb18030', { fatal: true }).decode(bytes);
        legacyEncoding.push(file);
      } catch {
        sourceText = bytes.toString('utf8');
        parse_errors.push({ path: file, message: 'C# source is neither UTF-8 nor GB18030; this file could not be decoded.' });
      }
    }
    const role = classifyRole(file, roles) === 'source' && generated(file) ? 'generated' : classifyRole(file, roles);
    files.push({ path: file, sourceText, loc: lineCount(sourceText), role });
    if (parse_errors.at(-1)?.path === file) continue;
    // Scanned with any BOM in place (the lexer skips it) so offsets match files[].sourceText.
    const scanned = scanFile(sourceText);
    if (scanned.errors.length) {
      parse_errors.push({ path: file, message: scanned.errors.map(e => `line ${e.line}: ${e.message}`).join(' ').slice(0, 600) });
      continue;
    }
    units.push({ file, assembly: scope.assemblyOf(file), text: sourceText, ...scanned });
  }
  const resolved = resolveReferences(units, scope);
  const bound = bindCalls(units);
  return {
    schema_version: 1,
    callModel: CALL_MODEL,
    repository: { ...describeRepository(root), language: id, adapter: PARSER, adapterRevision: REVISION },
    files, packageMarkers: [...metadata.keys()].filter(file => /\.(?:csproj|asmdef)$/i.test(file)).sort(),
    imports: resolved.imports, symbols: [], calls: bound.calls,
    functions: bound.functions, methodDeclarations: bound.methodDeclarations,
    ...(parse_errors.length ? { parse_errors } : {}),
    unresolved: resolved.unresolved,
    languageScope: {
      language: id,
      layout: scope.summary.layout,
      assemblies: scope.summary.assemblies,
      types: resolved.typeCount,
      namespaces: resolved.namespaceCount,
      multiFileTypes: resolved.partialTypes,
      crossAssemblyReferences: resolved.crossAssembly.slice(0, 200),
      crossAssemblyReferenceCount: resolved.crossCount,
      crossAssemblyConditionalCount: resolved.crossConditional,
      legacyEncodingFiles: legacyEncoding.slice(0, 200),
      legacyEncodingFileCount: legacyEncoding.length,
      outsideProjectFiles: summarizeFolders(outside),
      diagnostics: scope.summary.diagnostics,
      limitations: [
        'Source-only lexical index: namespaces, type declarations, using directives and dotted names. No semantic binding, overload resolution by type, inheritance lookup or type inference.',
        'Only the first branch of each #if group is scanned; no define symbols are evaluated.',
        'A name binds when exactly one analyzed type matches through enclosing types, enclosing namespaces, then using directives. Names that match no analyzed type (BCL, UnityEngine, NuGet) are not recorded. A member or local with the same name as an analyzed type can still produce an edge.',
        'Calls (csharp-source-lexical-v1): every invocation inside a function body is recorded. A target is recorded for a bare or this. call to a local function or a method of the enclosing type or its analyzed base classes, for T.M() on an analyzed type, and for value.M() where value is a local, parameter, field or property whose declared type binds to an analyzed type. Candidates are filtered by argument count and explicit type arguments only; the target is the declaration in the declared type, not the runtime override. Extension methods, delegates, external base classes and values of undeclared type stay unresolved. Field initializers are not scanned.',
        'Functions are methods, constructors, local functions and accessors. Complexity is 1 plus each if/while/for/foreach/case/catch/when, &&, ||, ?: and ??; nesting is brace depth inside the body. Lambdas count toward their enclosing function; operators and explicit interface implementations are not measured.',
        'Reflection, string-based calls (SendMessage, Invoke), interpolation holes, and references from data files (scenes, prefabs, XAML) are not visible.',
        'A name binds to types in assemblies the referencing assembly can see first; a type in an unreferenced assembly is used only when nothing visible binds, and is then reported in crossAssemblyReferences (aggregated by name, most frequent first). References inside #if blocks are marked conditional.',
        'In Unity projects only Assets/ and Packages/ are analyzed; other C# files are counted in outsideProjectFiles. Files that are not UTF-8 are decoded as GB18030 when possible and listed in legacyEncodingFiles.',
        'Assemblies come from .csproj XML (no MSBuild evaluation), or Unity .asmdef/.asmref and predefined assemblies. Cross-assembly references without a declared reference are kept and listed in crossAssemblyReferences.',
      ],
    },
  };
}

function summarizeFolders(files) {
  const counts = new Map();
  for (const file of files) { const top = file.includes('/') ? file.slice(0, file.indexOf('/')) : '.'; counts.set(top, (counts.get(top) || 0) + 1); }
  return { count: files.length, folders: [...counts].map(([folder, count]) => ({ folder, count })).sort((a, b) => b.count - a.count || a.folder.localeCompare(b.folder)).slice(0, 50) };
}
