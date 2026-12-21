// Lexical call binding for C# (call model csharp-source-lexical-v1). Every
// invocation site is inventoried; a target is recorded only for:
//   - a bare call M(...) or this.M(...) that names a local function of an
//     enclosing function, or methods declared in the innermost enclosing type
//     that declares M (all partial parts), when exactly one candidate accepts
//     the argument count;
//   - a qualified call T.M(...) whose qualifier binds to one analyzed type T
//     and exactly one static method M of T accepts the argument count.
// No overload resolution by argument type, inheritance lookup, extension
// methods, delegates or virtual dispatch: those calls stay unresolved.
import { createHash } from 'node:crypto';
import { lineIndex } from '../shared/positions.mjs';

export const CALL_MODEL = 'csharp-source-lexical-v1';

// Adds sourceRange to measured functions and binds calls. `units` carry the
// decoded text used for scanning (BOM removed) as unit.text.
export function bindCalls(units) {
  const methods = new Map(); // owner type key -> [{ file, fn }]
  const functions = [], methodDeclarations = [];
  for (const unit of units) {
    const position = lineIndex(unit.text);
    unit.position = position;
    for (const fn of unit.functions) {
      const start = position(fn._start), end = position(fn._end);
      const record = { file: unit.file, name: fn.name, qualname: fn.qualname, syntaxKind: fn.syntaxKind, line: fn.line, endLine: fn.endLine,
        complexity: fn.complexity, nesting: fn.nesting, deepestLine: fn.deepestLine };
      if (start.line === fn.line && end.line === fn.endLine) {
        record.sourceRange = { line: start.line, column: start.column, endLine: end.line, endColumn: end.column,
          sha256: createHash('sha256').update(unit.text.slice(fn._start, fn._end)).digest('hex') };
      }
      functions.push(record);
      if ((fn.syntaxKind === 'method' || fn.syntaxKind === 'externMethod') && fn._owner && record.sourceRange) {
        if (!methods.has(fn._owner)) methods.set(fn._owner, []);
        methods.get(fn._owner).push({ record, fn, unit });
      }
      fn._record = record;
    }
    // Bodiless declarations (interface, abstract, partial) are navigation targets.
    for (const decl of unit.methodDeclarations || []) {
      const start = position(decl.start), end = position(decl.end);
      if (start.line !== decl.line || end.line !== decl.endLine) continue;
      const record = { file: unit.file, name: decl.name, kind: decl.syntaxKind, line: decl.line, endLine: decl.endLine,
        sourceRange: { line: start.line, column: start.column, endLine: end.line, endColumn: end.column,
          sha256: createHash('sha256').update(unit.text.slice(decl.start, decl.end)).digest('hex') } };
      methodDeclarations.push(record);
      if (!decl.ownerKey) continue;
      if (!methods.has(decl.ownerKey)) methods.set(decl.ownerKey, []);
      methods.get(decl.ownerKey).push({ record, unit, fn: { name: decl.name, _ret: decl.returnHead ?? null, _static: !!decl.isStatic, _min: decl.minArity ?? 0, _max: decl.maxArity ?? 0, _typeArity: decl.typeArity ?? 0, syntaxKind: decl.syntaxKind }, declaration: true });
    }
  }
  // Type graph: base classes and the declared types of fields, properties,
  // parameters and locals, each bound through the reference index.
  const typeOfHead = new Map(); // unit -> head index -> bound type key
  const bases = new Map();
  const externalBases = new Map(); // type key -> name of a base class not in the analyzed source
  const members = new Map(); // type key -> name -> type key
  for (const unit of units) {
    const heads = new Map(unit.references.filter(ref => ref.bound).map(ref => [ref._head, ref.bound]));
    typeOfHead.set(unit, heads);
    for (const type of unit.types) {
      if (type.baseHead === undefined) continue;
      if (heads.has(type.baseHead)) { if (!bases.has(type.key)) bases.set(type.key, heads.get(type.baseHead)); }
      // A first base outside the analyzed source. Structs, enums and
      // interfaces only list interfaces, and IName is taken as an interface.
      else if (type.keyword === 'class' || type.keyword === 'record') {
        if (!/^I[A-Z]/.test(type.baseName || '')) externalBases.set(type.key, type.baseName);
      }
    }
    for (const decl of unit.declarations) if (decl.scope === 'member' && decl.owner && heads.has(decl.typeHead)) {
      if (!members.has(decl.owner)) members.set(decl.owner, new Map());
      const table = members.get(decl.owner);
      // A name declared twice with different types (nested scopes) is not trusted.
      const type = heads.get(decl.typeHead);
      table.set(decl.name, table.has(decl.name) && table.get(decl.name) !== type ? null : type);
    }
  }
  const chainOf = key => {
    const chain = [];
    for (let k = key; k && !chain.includes(k) && chain.length < 12; k = bases.get(k)) chain.push(k);
    return chain;
  };
  // The first external base class above the type, if any: its overloads are
  // not visible, so a binding found by name may not be the one C# picks.
  const externalBaseOf = key => { for (const level of chainOf(key)) if (externalBases.has(level)) return externalBases.get(level); return undefined; };
  const memberType = (key, name) => {
    for (const level of chainOf(key)) { const type = members.get(level)?.get(name); if (type !== undefined) return type; }
    return undefined;
  };
  const accepts = (fn, count, typeArgs) => fn._min <= count && count <= fn._max && (!typeArgs || fn._typeArity === typeArgs);
  const target = ({ record }) => ({ file: record.file, name: record.name, line: record.sourceRange.line, column: record.sourceRange.column });
  // C# looks for applicable methods in the most derived type first, then in
  // its base classes. Argument types are not compared.
  const lookup = (key, call, staticOnly) => {
    let named = false;
    for (const level of chainOf(key)) {
      const candidates = (methods.get(level) || []).filter(m => m.fn.name === call.name && (!staticOnly || m.fn._static));
      if (!candidates.length) continue;
      named = true;
      let fitting = candidates.filter(c => accepts(c.fn, call.argCount, call.typeArgs));
      // A partial method's implementation wins over its declaration.
      if (fitting.some(c => !c.declaration)) fitting = fitting.filter(c => !c.declaration || !fitting.some(o => !o.declaration && o.fn._min === c.fn._min && o.fn._max === c.fn._max));
      if (fitting.length === 1) return { hit: fitting[0], from: key };
      // A managed wrapper next to an extern import of the same shape (ToLua's
      // lua_pushboolean(IntPtr, bool) beside the int import) is what source calls.
      const managed = fitting.filter(c => c.fn.syntaxKind !== 'externMethod');
      if (managed.length === 1 && fitting.length > 1) return { hit: managed[0], from: key };
      if (fitting.length > 1) return { reason: 'ambiguous-binding' };
    }
    return { reason: 'no-local-function-binding', named };
  };
  const calls = [];
  const counts = { total: 0, bound: 0 };
  for (const unit of units) {
    const heads = typeOfHead.get(unit);
    const locals = unit.functions.filter(fn => fn.syntaxKind === 'localFunction' && fn._record.sourceRange);
    const localTypes = new Map(); // function qualname -> name -> type key (null when ambiguous)
    const setLocal = (decl, type) => {
      if (!localTypes.has(decl.fn)) localTypes.set(decl.fn, new Map());
      const table = localTypes.get(decl.fn);
      table.set(decl.name, table.has(decl.name) && table.get(decl.name) !== type ? null : type);
    };
    for (const decl of unit.declarations) if (decl.scope === 'local' && decl.fn && heads.has(decl.typeHead)) setLocal(decl, heads.get(decl.typeHead));
    const valueType = (call, name) => {
      for (const fn of call.functions) { const type = localTypes.get(fn)?.get(name); if (type !== undefined) return type; }
      for (const owner of call.ownerKeys) { const type = memberType(owner, name); if (type !== undefined) return type; }
      return undefined;
    };
    function qualifierType(context, qualifier, bound) {
      let type, index;
      const value = valueType(context, qualifier[0]);
      if (value !== undefined) { type = value; index = 1; }
      else if (bound && !unit.declaredNames.has(qualifier[0])) {
        // T.M() or T.Member.M(): the reference bound the longest type prefix.
        const typeName = bound.replace(/`\d+$/, '').split('.').pop();
        const at = qualifier.lastIndexOf(typeName);
        if (at >= 0) { type = bound; index = at + 1; }
      }
      let staticOnly = index !== undefined && value === undefined && index === qualifier.length;
      for (; type && index < qualifier.length; index += 1) { type = memberType(type, qualifier[index]); staticOnly = false; }
      return { type, staticOnly };
    }
    // The declared type of the value a chain denotes (not a type itself).
    function chainType(context, chain, bound) {
      const { type, staticOnly } = qualifierType(context, chain, bound);
      return type && !staticOnly ? type : null;
    }
    // var x = chain; in source order, so a later var can use an earlier one.
    const chainContext = decl => ({ functions: [decl.fn], ownerKeys: decl.owner ? [decl.owner] : [] });
    for (const decl of unit.declarations) if (decl.chain && decl.fn) {
      const type = chainType(chainContext(decl), decl.chain, heads.get(decl.chainHead));
      if (type) setLocal(decl, type);
    }
    // The type of a value named `name` at the call: locals of the enclosing
    // functions, then members of the enclosing types and their bases.
    const initOf = new Map(unit.declarations.filter(d => d.initStart !== undefined && d.fn).map(d => [d.initStart, d]));
    for (const call of unit.calls) {
      const start = unit.position(call.start), end = unit.position(call.end);
      const base = { file: unit.file, line: start.line, column: start.column, endLine: end.line, endColumn: end.column };
      let result = { reason: 'unsupported-callee' };
      if (call.receiver === 'bare' || call.receiver === 'this') {
        const local = call.receiver === 'bare'
          ? locals.filter(fn => fn.name === call.name && call.functions.some(outer => fn.qualname === `${outer}.${call.name}`)) : [];
        if (local.length) {
          const fitting = local.filter(fn => accepts(fn, call.argCount, call.typeArgs));
          result = fitting.length === 1 ? { hit: { record: fitting[0]._record, fn: fitting[0] } } : { reason: fitting.length ? 'ambiguous-binding' : 'no-local-function-binding' };
        } else {
          result = { reason: 'no-local-function-binding' };
          for (const owner of call.receiver === 'this' ? call.ownerKeys.slice(0, 1) : call.ownerKeys) {
            const found = lookup(owner, call, false);
            if (found.hit || found.named || found.reason === 'ambiguous-binding') { result = found; break; }
          }
        }
      } else if (call.receiver === 'qualified') {
        const resolved = qualifierType(call, call.segments.slice(0, -1), call.reference?.bound);
        if (resolved.type) result = lookup(resolved.type, call, resolved.staticOnly);
      }
      // var x = <this call>; takes the bound method's declared return type.
      const init = initOf.get(call.start);
      if (init && result.hit?.fn._ret != null) {
        const returned = typeOfHead.get(result.hit.unit)?.get(result.hit.fn._ret);
        if (returned) setLocal(init, returned);
      }
      counts.total += 1;
      if (result.hit) {
        counts.bound += 1;
        const record = { ...base, resolution: result.hit.declaration ? 'csharp-declared-method' : 'csharp-source-method', target: target(result.hit) };
        const external = result.from && externalBaseOf(result.from);
        if (external) { record.uncertainty = { reason: 'external-base-overloads', base: external }; counts.uncertain = (counts.uncertain || 0) + 1; }
        calls.push(record);
      }
      else calls.push({ ...base, resolution: 'unresolved', reason: result.reason });
    }
  }
  return { functions, methodDeclarations, calls, counts };
}
