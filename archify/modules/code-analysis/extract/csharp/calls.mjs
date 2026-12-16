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

export const CALL_MODEL = 'csharp-source-lexical-v1';

// One-based UTF-16 line/column for offsets, breaking lines at \r\n, \n and \r.
export function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\r') { if (text[i + 1] === '\n') i += 1; starts.push(i + 1); }
    else if (c === '\n') starts.push(i + 1);
  }
  return offset => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
    return { line: lo + 1, column: offset - starts[lo] + 1 };
  };
}

// Adds sourceRange to measured functions and binds calls. `units` carry the
// decoded text used for scanning (BOM removed) as unit.text.
export function bindCalls(units) {
  const methods = new Map(); // owner type key -> [{ file, fn }]
  const functions = [];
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
      if (fn.syntaxKind === 'method' && fn._owner && record.sourceRange) {
        if (!methods.has(fn._owner)) methods.set(fn._owner, []);
        methods.get(fn._owner).push({ record, fn });
      }
      fn._record = record;
    }
  }
  const accepts = (fn, count) => fn._min <= count && count <= fn._max;
  const target = ({ record }) => ({ file: record.file, name: record.name, line: record.sourceRange.line, column: record.sourceRange.column });
  const pick = (candidates, count) => {
    const fitting = candidates.filter(c => accepts(c.fn, count));
    return fitting.length === 1 ? { hit: fitting[0] } : { reason: fitting.length ? 'ambiguous-binding' : 'no-local-function-binding' };
  };
  const calls = [];
  const counts = { total: 0, bound: 0 };
  for (const unit of units) {
    const locals = unit.functions.filter(fn => fn.syntaxKind === 'localFunction' && fn._record.sourceRange);
    for (const call of unit.calls) {
      const start = unit.position(call.start), end = unit.position(call.end);
      const base = { file: unit.file, line: start.line, column: start.column, endLine: end.line, endColumn: end.column };
      let result = { reason: 'unsupported-callee' };
      if (call.receiver === 'bare' || call.receiver === 'this') {
        const local = call.receiver === 'bare'
          ? locals.filter(fn => fn.name === call.name && call.functions.some(outer => fn.qualname === `${outer}.${call.name}`)) : [];
        if (local.length) result = pick(local.map(fn => ({ record: fn._record, fn })), call.argCount);
        else {
          result = { reason: 'no-local-function-binding' };
          for (const owner of call.receiver === 'this' ? call.ownerKeys.slice(0, 1) : call.ownerKeys) {
            const named = (methods.get(owner) || []).filter(m => m.fn.name === call.name);
            if (named.length) { result = pick(named, call.argCount); break; }
          }
        }
      } else if (call.receiver === 'qualified' && call.reference?.bound && !unit.declaredNames.has(call.segments[0])) {
        const owner = call.reference.bound;
        const typeName = owner.replace(/`\d+$/, '').split('.').pop();
        if (typeName === call.segments[call.segments.length - 2]) {
          const named = (methods.get(owner) || []).filter(m => m.fn.name === call.name && m.fn._static);
          result = named.length ? pick(named, call.argCount) : { reason: 'no-local-function-binding' };
        }
      }
      counts.total += 1;
      if (result.hit) { counts.bound += 1; calls.push({ ...base, resolution: 'csharp-source-method', target: target(result.hit) }); }
      else calls.push({ ...base, resolution: 'unresolved', reason: result.reason });
    }
  }
  return { functions, calls, counts };
}
