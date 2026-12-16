// Resolves scanned C# references to declaring files. A dependency is recorded
// when the name binds to exactly one declared type (partial types may span
// several files; an edge goes to each part). Lookups follow C#'s order closely
// enough for a source index: enclosing types, enclosing namespaces (innermost
// first), then using directives (file and global) where more than one match is
// ambiguous. Unresolvable names that are not plausibly in-tree are ignored.

import { KNOWN_EXTERNAL } from './known.mjs';

export function resolveReferences(units, scope) {
  const types = new Map(); // key -> [{ file, assembly, partial }]
  const namespaces = new Set();
  for (const unit of units) {
    for (const ns of unit.namespaces) namespaces.add(ns);
    for (const type of unit.types) {
      if (!types.has(type.key)) types.set(type.key, []);
      types.get(type.key).push({ file: unit.file, assembly: unit.assembly, partial: type.partial, conditional: !!type.conditional });
    }
  }
  const rootNamespaces = new Set([...namespaces].map(ns => ns.split('.')[0]));
  const globalUsings = new Map(); // assembly -> usings
  for (const unit of units) for (const u of unit.usings) if (u.global) {
    if (!globalUsings.has(unit.assembly)) globalUsings.set(unit.assembly, []);
    globalUsings.get(unit.assembly).push(u);
  }
  const keyOf = (name, arity) => name + (arity ? `\`${arity}` : '');
  const join = (...parts) => parts.filter(Boolean).join('.');
  // `X` also names `XAttribute`, but only where an attribute is written.
  let attributePosition = false;
  const lookupAll = (full, arity) => types.get(keyOf(full, arity)) || (arity || !attributePosition ? null : types.get(`${full}Attribute`)) || null;

  const imports = [];
  const unresolved = { external: 0, outside: 0, unknown: 0, opaque: 0 };
  const cross = new Map(); // specifier|from|to -> aggregate
  let crossCount = 0, crossConditional = 0;
  for (const unit of units) {
    // Types in assemblies this one does not reference are not in scope: they
    // must not hide a visible (often external) type of the same name. They are
    // used only when nothing visible binds, and then reported as cross-assembly.
    let visibleOnly = true, wellKnown = false;
    attributePosition = false;
    const lookup = (full, arity) => {
      let decls = lookupAll(full, arity);
      // A declaration inside an #if block (often a legacy-version shim) must not
      // hide a well-known type of an imported external namespace.
      if (decls && wellKnown) { decls = decls.filter(d => !d.conditional); if (!decls.length) decls = null; }
      if (decls && !visibleOnly) { decls = decls.filter(d => scope.canReach(unit.assembly, d.assembly)); return decls.length ? decls : null; }
      if (!decls) return decls;
      const visible = decls.filter(d => scope.canSee(unit.assembly, d.assembly));
      return visible.length ? visible : null;
    };
    const usings = [...unit.usings.filter(u => !u.global), ...(globalUsings.get(unit.assembly) || [])];
    const aliases = new Map(usings.filter(u => u.kind === 'alias').map(u => [u.alias, u]));
    const seen = new Set();
    const record = (specifier, line, decls, conditional) => {
      const visible = decls.filter(d => scope.canSee(unit.assembly, d.assembly));
      const chosen = visible.length ? visible : decls;
      if (!visible.length) {
        crossCount += 1;
        if (conditional) crossConditional += 1;
        const toAssemblies = [...new Set(decls.map(d => d.assembly))].sort();
        const key = `${specifier}\0${unit.assembly}\0${toAssemblies.join(',')}`;
        const entry = cross.get(key) || { specifier, fromAssembly: unit.assembly, toAssemblies, count: 0, conditional: 0, from: unit.file, line };
        entry.count += 1;
        if (conditional) entry.conditional += 1;
        cross.set(key, entry);
      }
      for (const file of new Set(chosen.map(d => d.file))) {
        if (file === unit.file || seen.has(`${file}\0${specifier}`)) continue;
        seen.add(`${file}\0${specifier}`);
        imports.push({ from: unit.file, to: file, specifier, kind: 'static', line, resolved: true, ...(conditional ? { conditional: true } : {}) });
      }
    };
    // Well-known names of imported external namespaces, unless the tree itself
    // declares that exact type (a project may add types to namespace UnityEngine).
    // A file inside such a namespace (namespace UnityEngine.Rendering { ... })
    // sees its types without a using directive, so enclosing namespaces count too.
    const enclosing = [...new Set(unit.references.map(ref => ref.namespace).filter(Boolean))]
      .flatMap(ns => ns.split('.').map((_, i, parts) => parts.slice(0, i + 1).join('.')));
    const externalNames = new Set([...usings.filter(u => u.kind === 'namespace').map(u => u.target), ...enclosing]
      .flatMap(target => [...(KNOWN_EXTERNAL.get(target) || [])].filter(name => !types.has(`${target}.${name}`))));
    const resolveScoped = ref => {
      attributePosition = !!ref.attribute;
      wellKnown = !ref.absolute && externalNames.has(ref.segments[0]);
      visibleOnly = true;
      const hit = resolve(ref);
      if (hit?.decls) return hit;
      // A well-known type of an imported external namespace is the likely target.
      if (!ref.absolute && externalNames.has(ref.segments[0])) return hit;
      visibleOnly = false;
      const fallback = resolve(ref);
      visibleOnly = true;
      return fallback?.decls ? fallback : hit;
    };
    // using directives: a namespace that nothing in the tree declares is external.
    for (const u of unit.usings) {
      const target = u.target;
      if (u.kind === 'namespace') {
        if (!namespaces.has(target)) { unresolved.external += 1; imports.push({ from: unit.file, specifier: target, kind: 'static', line: u.line, resolved: false, ...(u.conditional ? { conditional: true } : {}) }); }
        continue;
      }
      visibleOnly = false;
      const decls = lookup(target, u.arity);
      visibleOnly = true;
      if (decls) record(keyOf(target, u.arity), u.line, decls, u.conditional);
      else {
        unresolved[rootNamespaces.has(target.split('.')[0]) ? 'unknown' : 'external'] += 1;
        imports.push({ from: unit.file, specifier: target, kind: 'static', line: u.line, resolved: false });
      }
    }
    for (const ref of unit.references) {
      const result = resolveScoped(ref);
      ref.bound = result?.decls ? result.key : null;
      if (result?.decls) record(result.key, ref.line, result.decls, ref.conditional);
      else if (result?.unknown && !seen.has(`?\0${ref.segments.join('.')}`)) {
        seen.add(`?\0${ref.segments.join('.')}`);
        unresolved.unknown += 1;
        imports.push({ from: unit.file, specifier: ref.segments.join('.'), kind: 'static', line: ref.line, resolved: false });
      }
    }

    function resolve(ref) {
      let segments = ref.segments;
      if (!ref.absolute && aliases.has(segments[0])) {
        const alias = aliases.get(segments[0]);
        segments = [...alias.target.split('.'), ...segments.slice(1)];
        if (segments.length === alias.target.split('.').length && alias.arity) return found(alias.target, alias.arity);
        return tryAbsolute(segments, ref.arity);
      }
      if (ref.absolute) return tryAbsolute(segments, ref.arity);
      // Enclosing types (nested type names), then namespaces innermost-first.
      const nsParts = ref.namespace ? ref.namespace.split('.') : [];
      const scopes = [];
      for (let i = ref.outer.length; i > 0; i--) scopes.push(join(ref.namespace, ...ref.outer.slice(0, i)));
      for (let i = nsParts.length; i >= 0; i--) scopes.push(nsParts.slice(0, i).join('.'));
      for (const base of scopes) {
        const hit = longest(base, segments, ref.arity);
        if (hit) return hit;
      }
      // using N; / using static T; (file and global). Several matches: ambiguous.
      const hits = new Map();
      for (const u of usings) {
        if (u.kind !== 'namespace' && u.kind !== 'static') continue;
        const hit = longest(u.target, segments, ref.arity);
        if (hit) hits.set(hit.key, hit);
      }
      if (hits.size === 1) return [...hits.values()][0];
      if (hits.size > 1) return { unknown: true };
      // A qualified name rooted in an analyzed namespace that does not bind.
      if (segments.length > 1 && rootNamespaces.has(segments[0]) && !namespaces.has(segments.join('.'))) {
        const prefixIsNamespace = segments.slice(0, -1).some((_, i) => namespaces.has(segments.slice(0, i + 1).join('.')));
        if (prefixIsNamespace && /^[A-Z]/.test(segments[segments.length - 1]) && segments.length === 2) return { unknown: true };
      }
      return null;
    }
    function tryAbsolute(segments, arity) { return longest('', segments, arity); }
    // Longest prefix of segments that names a type under base.
    function longest(base, segments, arity) {
      for (let j = segments.length; j > 0; j--) {
        const full = join(base, ...segments.slice(0, j));
        const decls = lookup(full, j === segments.length ? arity : 0);
        if (decls) { const key = keyOf(full, j === segments.length ? arity : 0); return { key: types.has(key) ? key : `${full}Attribute`, decls }; }
      }
      return null;
    }
    function found(full, arity) { const decls = lookup(full, arity); return decls ? { key: keyOf(full, arity), decls } : null; }
  }
  const partialTypes = [...types].filter(([, decls]) => new Set(decls.map(d => d.file)).size > 1)
    .map(([key, decls]) => ({ type: key, files: [...new Set(decls.map(d => d.file))].sort(), partial: decls.every(d => d.partial) }))
    .sort((a, b) => a.type.localeCompare(b.type));
  const crossAssembly = [...cross.values()].sort((a, b) => b.count - a.count || a.specifier.localeCompare(b.specifier) || a.fromAssembly.localeCompare(b.fromAssembly));
  return { imports, unresolved, crossAssembly, crossCount, crossConditional, partialTypes, typeCount: types.size, namespaceCount: namespaces.size };
}
