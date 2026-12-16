// Resolves scanned C# references to declaring files. A dependency is recorded
// when the name binds to exactly one declared type (partial types may span
// several files; an edge goes to each part). Lookups follow C#'s order closely
// enough for a source index: enclosing types, enclosing namespaces (innermost
// first), then using directives (file and global) where more than one match is
// ambiguous. Unresolvable names that are not plausibly in-tree are ignored.

export function resolveReferences(units, scope) {
  const types = new Map(); // key -> [{ file, assembly, partial }]
  const namespaces = new Set();
  for (const unit of units) {
    for (const ns of unit.namespaces) namespaces.add(ns);
    for (const type of unit.types) {
      if (!types.has(type.key)) types.set(type.key, []);
      types.get(type.key).push({ file: unit.file, assembly: unit.assembly, partial: type.partial });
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
  const lookup = (full, arity) => types.get(keyOf(full, arity)) || (arity ? null : types.get(`${full}Attribute`)) || null;

  const imports = [];
  const unresolved = { external: 0, outside: 0, unknown: 0, opaque: 0 };
  const crossAssembly = [];
  for (const unit of units) {
    const usings = [...unit.usings.filter(u => !u.global), ...(globalUsings.get(unit.assembly) || [])];
    const aliases = new Map(usings.filter(u => u.kind === 'alias').map(u => [u.alias, u]));
    const seen = new Set();
    const record = (specifier, line, decls) => {
      const visible = decls.filter(d => scope.canSee(unit.assembly, d.assembly));
      const chosen = visible.length ? visible : decls;
      if (!visible.length) crossAssembly.push({ from: unit.file, specifier, line, fromAssembly: unit.assembly, toAssemblies: [...new Set(decls.map(d => d.assembly))].sort() });
      for (const file of new Set(chosen.map(d => d.file))) {
        if (file === unit.file || seen.has(`${file}\0${specifier}`)) continue;
        seen.add(`${file}\0${specifier}`);
        imports.push({ from: unit.file, to: file, specifier, kind: 'static', line, resolved: true });
      }
    };
    // using directives: a namespace that nothing in the tree declares is external.
    for (const u of unit.usings) {
      const target = u.target;
      if (u.kind === 'namespace') {
        if (!namespaces.has(target)) { unresolved.external += 1; imports.push({ from: unit.file, specifier: target, kind: 'static', line: u.line, resolved: false }); }
        continue;
      }
      const decls = lookup(target, u.arity);
      if (decls) record(keyOf(target, u.arity), u.line, decls);
      else {
        unresolved[rootNamespaces.has(target.split('.')[0]) ? 'unknown' : 'external'] += 1;
        imports.push({ from: unit.file, specifier: target, kind: 'static', line: u.line, resolved: false });
      }
    }
    for (const ref of unit.references) {
      const result = resolve(ref);
      if (result?.decls) record(result.key, ref.line, result.decls);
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
        if (decls) return { key: keyOf(full, j === segments.length ? arity : 0), decls };
      }
      return null;
    }
    function found(full, arity) { const decls = lookup(full, arity); return decls ? { key: keyOf(full, arity), decls } : null; }
  }
  const partialTypes = [...types].filter(([, decls]) => new Set(decls.map(d => d.file)).size > 1)
    .map(([key, decls]) => ({ type: key, files: [...new Set(decls.map(d => d.file))].sort(), partial: decls.every(d => d.partial) }))
    .sort((a, b) => a.type.localeCompare(b.type));
  return { imports, unresolved, crossAssembly, partialTypes, typeCount: types.size, namespaceCount: namespaces.size };
}
