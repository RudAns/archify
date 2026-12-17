// Lua source adapter: module dependencies from require-like calls with a
// literal specifier, and function complexity. Pure JavaScript; no Lua VM runs
// and analyzed code is never executed. Module paths are resolved the way
// package.path / custom loaders usually map them ("a.b.c" -> a/b/c.lua under a
// root), which is a heuristic: loaders are configurable at runtime. See docs/LUA.md.
import fs from 'node:fs';
import path from 'node:path';
import { listFiles, snapshotFiles, classifyRole, lineCount } from '../shared/files.mjs';
import { matcher } from '../shared/glob.mjs';
import { describeRepository } from '../shared/git.mjs';
import { fail } from '../shared/diagnostics.mjs';
import { scanFile } from './scan.mjs';
import { lineIndex } from '../shared/positions.mjs';
import { createHash } from 'node:crypto';

export const id = 'lua';
export const REVISION = 6;
export const PARSER = 'archify-lua-scanner@1';
const DEFAULT_EXTENSIONS = ['.lua', '.lua.txt', '.lua.bytes'];
// Unity ignores hidden folders, folders ending in ~ (package Samples~) and cvs folders.
const EXCLUDES = ['**/bin/**', '**/obj/**', '**/.*/**', '**/*~/**', '**/cvs/**'];
// Lua test files by naming convention (busted, luaunit, project-local
// offline tests), on top of config.roles.test.
const LUA_TEST_NAME = /(?:^test_|_test$|_spec$|_regression$|[a-z0-9]Tests?$)/;
const NAMED_TEST = Symbol('named-test');
const STUB_PLACE = /Wrap$|(?:^|\/)(?:api|emmylua|annotations?|stubs?|meta|types)\//i;
const LUA_TEST_DIR = /(?:^|\/)(?:spec|specs)\//;
export const isLuaTest = (file, extensions = DEFAULT_EXTENSIONS) => {
  const ext = extensions.filter(e => file.endsWith(e)).sort((a, b) => b.length - a.length)[0] || '';
  const base = file.slice(file.lastIndexOf('/') + 1, file.length - ext.length);
  return LUA_TEST_NAME.test(base) || LUA_TEST_DIR.test(file);
};
// Unity caches only in a Unity project (a Lua tree may have a Library folder).
const UNITY_CACHES = ['Library/**', 'Temp/**', 'Logs/**'];
const excludesFor = root => [...EXCLUDES, ...(fs.existsSync(path.join(root, 'ProjectSettings', 'ProjectVersion.txt')) ? UNITY_CACHES : [])];
const extensionsOf = config => config.lua?.extensions || DEFAULT_EXTENSIONS;
export const isLuaSource = (file, extensions = DEFAULT_EXTENSIONS) => extensions.some(ext => file.endsWith(ext));
export const luaInclude = (include, extensions = DEFAULT_EXTENSIONS) => [...(include || ['**/*']), ...extensions.map(ext => `**/*${ext}`).filter(g => !(include || []).includes(g))];
export const detect = (root, config, files = listFiles(root, config)) => files.some(file => isLuaSource(file, extensionsOf(config)));
export const countSources = (root, config, files = listFiles(root, config)) => files.filter(file => isLuaSource(file, extensionsOf(config))).length;
export const fallbackCount = (root, config) => listFiles(root, { ...config, include: luaInclude(config.include, extensionsOf(config)), exclude: [...(config.exclude || []), ...excludesFor(root)] })
  .filter(file => isLuaSource(file, extensionsOf(config))).length;

export function extract(root, config) {
  const options = config.lua ?? {};
  const strings = value => Array.isArray(value) && value.every(v => typeof v === 'string' && v);
  if (options === null || typeof options !== 'object' || Array.isArray(options)
    || Object.keys(options).some(key => !LUA_OPTIONS.includes(key))
    || LUA_OPTIONS.some(key => options[key] !== undefined && !strings(options[key]))) {
    fail('extract/lua-config-invalid', `Lua scope accepts ${LUA_OPTIONS.map(key => `lua.${key}`).join(', ')} as arrays of strings.`, {
      subject: { option: 'config.lua' }, supportedFixes: ['set the Lua options to string arrays, or remove the lua setting'],
    });
  }
  const extensions = extensionsOf(config);
  const loaders = options.loaders || ['require'];
  const roots = (options.roots || []).map(r => r.replace(/\\/g, '/').replace(/\/+$/, ''));
  const included = matcher(luaInclude(config.include, extensions));
  const captured = snapshotFiles(root, { ...config, include: luaInclude(config.include, extensions), exclude: [...(config.exclude || []), ...excludesFor(root)] },
    file => included(file) && isLuaSource(file, extensions));
  const generated = matcher(options.generated || []);
  const files = [], units = [], parse_errors = [], legacyEncoding = [];
  for (const [file, bytes] of captured) {
    let sourceText;
    try { sourceText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch {
      try { sourceText = new TextDecoder('gb18030', { fatal: true }).decode(bytes); legacyEncoding.push(file); }
      catch { sourceText = bytes.toString('utf8'); parse_errors.push({ path: file, message: 'Lua source is neither UTF-8 nor GB18030; this file could not be decoded.' }); }
    }
    const baseRole = classifyRole(file, config.roles);
    files.push({ path: file, sourceText, loc: lineCount(sourceText), role: baseRole !== 'source' ? baseRole : generated(file) ? 'generated' : isLuaTest(file, extensions) ? 'test' : baseRole,
      ...(baseRole === 'source' && !generated(file) && isLuaTest(file, extensions) ? { [NAMED_TEST]: true } : {}) });
    if (parse_errors.at(-1)?.path === file) continue;
    // Precompiled chunks (luac / LuaJIT bytecode) are not source.
    if (/^\x1bLua|^\x1bLJ/.test(sourceText)) { parse_errors.push({ path: file, message: 'Precompiled Lua bytecode; not analyzed.' }); continue; }
    const scanned = scanFile(sourceText, loaders, options.classFunctions || ['class']);
    if (scanned.errors.length) { parse_errors.push({ path: file, message: scanned.errors.map(e => `line ${e.line}: ${e.message}`).join(' ').slice(0, 600) }); continue; }
    // EmmyLua/LuaLS API stubs describe functions implemented elsewhere (C#
    // bindings): a ---@meta file, or ---@class annotations with only empty
    // function bodies in a *Wrap file or an API/stub folder. Small product
    // classes with empty methods are not stubs.
    if (files.at(-1).role === 'source' && (/^\s*---@meta\b/m.test(sourceText) || (STUB_PLACE.test(file.replace(/\.lua(?:\.txt|\.bytes)?$/, '')) && /^\s*---@class\b/m.test(sourceText)
      && scanned.functions.length && scanned.functions.every(fn => fn._end !== undefined && /^function\b[^(]*\([^)]*\)\s*end$/.test(sourceText.slice(fn._start, fn._end)))))) files.at(-1).role = 'generated';
    units.push({ file, text: sourceText, ...scanned });
  }

  // Module index: path without extension, '/'-separated; also directory/init.
  const stripped = new Map(); // module path -> [files]
  const add = (key, file) => { if (!stripped.has(key)) stripped.set(key, []); stripped.get(key).push(file); };
  for (const { path } of files) {
    const ext = extensions.find(e => path.endsWith(e));
    const base = path.slice(0, -ext.length);
    add(base, path);
    if (base.endsWith('/init')) add(base.slice(0, -5), path);
  }
  const lowerIndex = new Map();
  for (const [key, list] of stripped) { const lower = key.toLowerCase(); lowerIndex.set(lower, [...(lowerIndex.get(lower) || []), ...list]); }
  const keys = [...stripped.keys()];
  const candidatesFor = (specifier, isPath) => {
    // require names use dots; dofile/loadfile take a path whose dots are literal.
    const slashed = specifier.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
    const module = (isPath ? slashed.replace(new RegExp(`(${extensions.map(e => e.replace(/\./g, '\\.')).join('|')})$`), '') : slashed.replace(/\.lua$/, '').replace(/\./g, '/')).replace(/^\/+/, '');
    for (const root of roots) { const hit = stripped.get(root ? `${root}/${module}` : module); if (hit) return { files: hit, via: 'root' }; }
    const suffix = keys.filter(key => key === module || key.endsWith(`/${module}`));
    if (suffix.length) {
      // Prefer the shortest prefix: deeper duplicates are usually copies.
      const shortest = Math.min(...suffix.map(key => key.length));
      const best = suffix.filter(key => key.length === shortest).flatMap(key => stripped.get(key));
      return { files: [...new Set(best)], via: 'suffix', alternatives: suffix.length };
    }
    const lower = module.toLowerCase();
    const loose = [...lowerIndex.keys()].filter(key => key === lower || key.endsWith(`/${lower}`));
    if (loose.length) return { files: [...new Set(loose.flatMap(key => lowerIndex.get(key)))], via: 'case-insensitive' };
    return { files: [], via: null };
  };

  const imports = [], unresolved = { external: 0, outside: 0, unknown: 0, opaque: 0 };
  const ambiguous = new Map(), viaCounts = { root: 0, suffix: 0, 'case-insensitive': 0 };
  for (const unit of units) {
    const seen = new Set();
    for (const load of unit.loads) {
      const flags = { ...(load.conditional ? { conditional: true } : {}), ...(load.lazy ? { lazy: true } : {}) };
      if (load.kind === 'dynamic') { unresolved.opaque += 1; imports.push({ from: unit.file, specifier: '<computed>', kind: 'dynamic', line: load.line, resolved: false, ...flags }); continue; }
      const { files: targets, via } = candidatesFor(load.specifier, load.kind === 'file');
      const base = { from: unit.file, specifier: load.specifier, kind: 'require', line: load.line, ...flags };
      if (targets.length === 1) {
        viaCounts[via] += 1;
        if (load.binding) {
          unit.moduleVars ??= new Map();
          const known = unit.moduleVars.get(load.binding);
          unit.moduleVars.set(load.binding, known === undefined || known === targets[0] ? targets[0] : null);
        }
        if (targets[0] !== unit.file && !seen.has(targets[0])) { seen.add(targets[0]); imports.push({ ...base, to: targets[0], resolved: true }); }
        continue;
      }
      if (targets.length > 1) {
        unresolved.unknown += 1;
        const entry = ambiguous.get(load.specifier) || { specifier: load.specifier, candidates: targets.slice(0, 5), count: 0 };
        entry.count += 1; ambiguous.set(load.specifier, entry);
      } else unresolved.external += 1;
      imports.push({ ...base, resolved: false });
    }
  }
  // A file named like a test that product code loads is product code
  // (for example debug menus named *Test).
  const byPath = new Map(files.map(file => [file.path, file]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const load of imports) if (load.resolved && byPath.get(load.from)?.role === 'source' && byPath.get(load.to)?.[NAMED_TEST] && byPath.get(load.to).role !== 'source') { byPath.get(load.to).role = 'source'; changed = true; }
  }
  const roleOf = new Map(files.map(file => [file.path, file.role]));
  const bound = bindLuaCalls(units, { loaders, factories: options.factories || [], roots, roleOf, prefer: matcher(options.prefer || []) });
  return {
    schema_version: 1,
    callModel: LUA_CALL_MODEL,
    repository: { ...describeRepository(root), language: id, adapter: PARSER, adapterRevision: REVISION },
    files, packageMarkers: [], imports, symbols: [], calls: bound.calls,
    functions: bound.functions,
    ...(parse_errors.length ? { parse_errors } : {}),
    unresolved,
    languageScope: {
      language: id, roots, loaders, extensions,
      resolvedBy: viaCounts,
      ambiguousModules: [...ambiguous.values()].sort((a, b) => b.count - a.count || a.specifier.localeCompare(b.specifier)).slice(0, 100),
      legacyEncodingFiles: legacyEncoding.slice(0, 200), legacyEncodingFileCount: legacyEncoding.length,
      limitations: [
        'Only calls of the configured loaders (default require) with a literal string, plus dofile/loadfile with a literal path, are dependencies. Computed specifiers, including a literal prefix joined with .., count as opaque.',
        'A load inside a function body is lazy: it runs when the function is called, so it does not take part in load-time (error) import cycles.',
        'A module name maps to a file the way package.path usually does ("a.b.c" -> a/b/c.lua or a/b/c/init.lua) under lua.roots, otherwise by unique path suffix (shortest wins), then case-insensitively. Custom loaders can map names differently.',
        'Global variables, C#/Lua bindings (xLua, toLua, slua) and runtime module tables are not tracked; CS.* and generated wrappers are not dependencies.',
        'Calls (lua-source-lexical-v1): every call is recorded. Targets bind lexically: nearest local functions, same-file and unique global functions, T.f()/T:f() on same-file tables, required module tables and classes or tables known by global name, self:f() inside methods, up class() base chains (lua.classFunctions), and Factory(X):f() for lua.factories. Standard library and loader calls are lua-builtin. Fields, call results, hand-built metatables and engine bindings are not followed.',
        'Function complexity: 1 plus each if/elseif/while/for/repeat/and/or; nesting counts control blocks.',
      ],
    },
  };
}

export const LUA_CALL_MODEL = 'lua-source-lexical-v1';
const LUA_OPTIONS = ['roots', 'loaders', 'extensions', 'generated', 'classFunctions', 'factories', 'prefer'];
// Standard library and common runtime globals: calls to them are not project calls.
const BUILTIN_FUNCTIONS = new Set(['assert', 'collectgarbage', 'dofile', 'error', 'getmetatable', 'ipairs', 'load', 'loadfile', 'loadstring', 'next', 'pairs', 'pcall', 'print',
  'rawequal', 'rawget', 'rawlen', 'rawset', 'require', 'select', 'setmetatable', 'tonumber', 'tostring', 'type', 'unpack', 'xpcall', 'module', 'setfenv', 'getfenv']);
const BUILTIN_TABLES = new Set(['string', 'table', 'math', 'os', 'io', 'coroutine', 'debug', 'utf8', 'bit', 'bit32', 'jit', 'package']);

// Lexical call binding; see the limitation text above and docs/LUA.md.
function bindLuaCalls(units, { loaders, factories, roots, roleOf, prefer }) {
  // Global definitions come from product sources only: tests, docs and
  // generated files often stub globals (ed.warn = function() end). With
  // lua.roots set, only definitions inside the roots are global candidates.
  const product = file => roleOf.get(file) === 'source';
  const inRoots = file => roots.some(root => !root || file.startsWith(`${root}/`));
  // Among several definitions, files matching lua.prefer win (function class()
  // in the framework file over a server-side copy).
  const preferred = list => {
    const scoped = roots.length ? list.filter(item => inRoots(item.file)) : list;
    if (scoped.length < 2) return scoped;
    const chosen = scoped.filter(item => prefer(item.file));
    return chosen.length ? chosen : scoped;
  };
  const functions = [], byFile = new Map();
  for (const unit of units) {
    const position = lineIndex(unit.text);
    unit.position = position;
    const list = [];
    for (const { _start, _end, tableField, ...fn } of unit.functions) {
      const record = { file: unit.file, ...fn };
      if (tableField) Object.defineProperty(record, 'tableField', { value: true });
      if (_start !== undefined && _end !== undefined) {
        const start = position(_start), end = position(_end);
        if (start.line === fn.line && end.line === fn.endLine) record.sourceRange = { line: start.line, column: start.column, endLine: end.line, endColumn: end.column,
          sha256: createHash('sha256').update(unit.text.slice(_start, _end)).digest('hex') };
      }
      functions.push(record);
      if (record.sourceRange) list.push(record);
    }
    byFile.set(unit.file, { list, unit, byName: groupBy(list, fn => fn.qualname) });
  }
  const named = (file, names) => names.flatMap(name => byFile.get(file)?.byName.get(name) || []);
  // Global functions: non-local, file-level definitions whose root name is not
  // a file-level local (function ed.log(), function _T()).
  const globals = new Map();
  for (const { list, unit } of byFile.values()) for (const fn of list) {
    if (fn.syntaxKind !== 'function' || fn.tableField || fn.qualname.includes('/') || unit.fileLocals.has(fn.qualname.split(/[.:]/)[0]) || !product(unit.file)) continue;
    const key = fn.qualname.replace(':', '.');
    globals.set(key, [...(globals.get(key) || []), fn]);
  }
  // Global names bound to a file-level local (_G.X = f, rawset(_G, "X", f),
  // app.Mvc = Mvc): the local's function or table under the global name.
  const aliases = new Map();
  for (const unit of units) if (product(unit.file)) for (const alias of unit.aliases || []) aliases.set(alias.name, [...(aliases.get(alias.name) || []), { file: unit.file, target: alias.target, unit }]);
  const aliasOf = name => { const list = preferred(aliases.get(name) || []); const keys = new Set(list.map(a => `${a.file}\0${a.target}`)); return keys.size === 1 ? list[0] : null; };
  // Classes from class("Name", Base): identity is (file, table variable).
  const classes = new Map(), classesByName = new Map();
  const classKey = (file, table) => `${file}\0${table}`;
  for (const unit of units) for (const decl of unit.classes) {
    const cls = { file: unit.file, table: decl.lhs, base: decl.base, unit };
    classes.set(classKey(unit.file, decl.lhs), cls);
    if (!product(unit.file)) continue;
    for (const name of new Set([decl.name, decl.local ? null : decl.lhs].filter(Boolean))) classesByName.set(name, [...(classesByName.get(name) || []), cls]);
  }
  const tableOf = (file, table) => classes.get(classKey(file, table)) || { file, table, base: null, unit: byFile.get(file)?.unit };
  const moduleTable = target => { const module = byFile.get(target)?.unit.moduleName; return module ? tableOf(target, module) : null; };
  // A name chain as written in `unit`: required module, file-level table, or a
  // class / table known by its global name.
  const tableNamed = (unit, chain) => {
    const target = unit.moduleVars?.get(chain);
    if (target) return moduleTable(target);
    if (target === null) return null;
    if (!chain.includes('.') && (unit.fileLocals.has(chain) || classes.has(classKey(unit.file, chain)) || byFile.get(unit.file)?.list.some(fn => fn.qualname.startsWith(`${chain}.`) || fn.qualname.startsWith(`${chain}:`)))) return tableOf(unit.file, chain);
    const known = preferred(classesByName.get(chain) || []);
    if (known.length) return known.length === 1 ? known[0] : null;
    const alias = aliasOf(chain);
    return alias ? tableOf(alias.file, alias.target) : null;
  };
  const baseOf = cls => cls.base && cls.unit ? tableNamed(cls.unit, cls.base) : null;
  // Methods along the class chain, most derived first.
  const methodOf = (cls, name) => {
    const seen = new Set();
    for (let level = cls; level && !seen.has(classKey(level.file, level.table)) && seen.size < 12; level = baseOf(level)) {
      seen.add(classKey(level.file, level.table));
      const found = named(level.file, [`${level.table}.${name}`, `${level.table}:${name}`]);
      if (found.length) return found;
    }
    return [];
  };
  const factorySet = new Set(factories), loaderSet = new Set(loaders);
  const calls = [];
  for (const unit of units) {
    for (const call of unit.calls) {
      const start = unit.position(call.start), end = unit.position(call.end);
      const base = { file: unit.file, line: start.line, column: start.column, endLine: end.line, endColumn: end.column };
      let candidates = null, reason = null;
      const { segments } = call;
      const last = segments.at(-1);
      const table = segments.slice(0, -1).join('.');
      if (call.receiver === 'bare') {
        if (loaderSet.has(last) || (BUILTIN_FUNCTIONS.has(last) && !named(unit.file, [last]).length)) reason = 'lua-builtin';
        else if (!unit.moduleVars?.has(last)) {
          for (const outer of call.functions) {
            const hit = named(unit.file, [`${outer}/${last}`]);
            // Several local functions of one name: the nearest one declared before the call.
            if (hit.length) { const before = hit.filter(fn => fn.line <= base.line); candidates = before.length ? [before.reduce((a, b) => (b.line > a.line ? b : a))] : hit; break; }
          }
          candidates ??= named(unit.file, [last]).filter(fn => !fn.tableField);
          // A local or parameter in scope (local format = string.format) is not a global.
          if (!candidates.length && !call.shadowed) candidates = preferred(globals.get(last) || []);
          if (!candidates.length && !call.shadowed) { const alias = aliasOf(last); if (alias) candidates = named(alias.file, [alias.target]); }
        }
      } else if (call.receiver === 'qualified') {
        if (table === 'self') {
          const method = call.functions.find(q => !q.includes('/') && /[.:]/.test(q));
          candidates = method ? methodOf(tableOf(unit.file, method.replace(/[.:][^.:]+$/, '')), last) : null;
        } else if (BUILTIN_TABLES.has(segments[0]) && segments.length === 2 && !unit.fileLocals.has(segments[0])) {
          // Projects extend math/string/table (math.clamp): their definitions win.
          candidates = preferred(globals.get(`${table}.${last}`) || []);
          if (!candidates.length) { candidates = null; reason = 'lua-builtin'; }
        }
        else {
          const cls = tableNamed(unit, table);
          candidates = cls ? methodOf(cls, last) : [];
          if (!candidates.length) candidates = preferred(globals.get(`${table}.${last}`) || []);
        }
      } else if (call.factory && factorySet.has(call.factory.callee.replace(':', '.')) && segments.length === 1) {
        const cls = tableNamed(unit, call.factory.arg);
        candidates = cls ? methodOf(cls, last) : [];
      }
      if (candidates?.length === 1) {
        const fn = candidates[0];
        calls.push({ ...base, resolution: 'lua-source-function', target: { file: fn.file, name: fn.name, line: fn.sourceRange.line, column: fn.sourceRange.column } });
      } else calls.push({ ...base, resolution: 'unresolved', reason: reason ?? (candidates === null ? 'unsupported-callee' : candidates.length ? 'ambiguous-binding' : 'no-local-function-binding') });
    }
  }
  return { functions, calls };
}

function groupBy(list, key) {
  const map = new Map();
  for (const item of list) { const k = key(item); map.set(k, [...(map.get(k) || []), item]); }
  return map;
}
