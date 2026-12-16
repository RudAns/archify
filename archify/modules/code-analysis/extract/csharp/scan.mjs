// Reduces one file's tokens to a declaration/reference index: namespaces,
// type declarations (with nesting and generic arity), using directives and
// dotted name chains that may denote a type. Nothing is evaluated.
import { lex } from './lex.mjs';

// Reserved keywords. A chain starting with one of these is not a type reference.
export const KEYWORDS = new Set(('abstract as base bool break byte case catch char checked class const continue decimal default '
  + 'delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface '
  + 'internal is lock long namespace new null object operator out override params private protected public readonly ref return '
  + 'sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe '
  + 'ushort using virtual void volatile while').split(' '));
// Contextual keywords that cannot start a type reference in the positions we scan.
const CONTEXTUAL = new Set(['var', 'dynamic', 'nameof', 'await', 'async', 'yield', 'when', 'where', 'get', 'set', 'init', 'add',
  'remove', 'value', 'global', 'partial', 'record', 'file', 'required', 'scoped', 'notnull', 'unmanaged', 'and', 'or', 'not', 'with',
  'from', 'select', 'let', 'join', 'on', 'equals', 'into', 'orderby', 'ascending', 'descending', 'group', 'by', 'args', 'nint', 'nuint']);
const TYPE_KEYWORDS = new Set(['class', 'struct', 'interface', 'enum', 'record']);
const MODIFIERS = new Set(['public', 'private', 'protected', 'internal', 'static', 'abstract', 'sealed', 'partial', 'readonly',
  'unsafe', 'new', 'file', 'ref', 'required']);

export function scanFile(text) {
  const { tokens, errors } = lex(text);
  const namespaces = new Set();
  const types = [];
  const usings = [];
  const references = [];
  const frames = []; // { kind: 'namespace'|'type'|'other', name, partial }
  let fileNamespace = null;
  let pending = null; // type or namespace waiting for its body
  const at = k => tokens[k];
  const is = (k, value) => tokens[k] && tokens[k].value === value && tokens[k].type !== 'literal';
  const isId = k => tokens[k]?.type === 'id';

  const currentNamespace = () => {
    const parts = fileNamespace ? [fileNamespace] : [];
    for (const frame of frames) if (frame.kind === 'namespace') parts.push(frame.name);
    return parts.join('.');
  };
  const enclosingTypes = () => frames.filter(frame => frame.kind === 'type').map(frame => frame.name);

  // Reads a dotted name starting at k. Returns { segments, next }.
  const dotted = k => {
    const segments = [];
    while (isId(k)) {
      segments.push(at(k).value);
      if ((is(k + 1, '.') || is(k + 1, '::')) && isId(k + 2)) k += 2; else { k += 1; break; }
    }
    return { segments, next: k };
  };
  // Generic arity of a type argument list starting at '<' at k, or 0 when the
  // tokens do not form a plausible type argument list.
  const arityAt = k => {
    if (!is(k, '<')) return { arity: 0, next: k };
    let depth = 0, commas = 0, j = k;
    for (; j < tokens.length && j < k + 200; j++) {
      const token = at(j);
      if (token.type === 'punct') {
        if (token.value === '<') depth += 1;
        else if (token.value === '>') { depth -= 1; if (depth === 0) return { arity: commas + 1, next: j + 1 }; }
        else if (token.value === ',') { if (depth === 1) commas += 1; }
        else if (!['.', '?', '[', ']', '(', ')', '*', '::'].includes(token.value)) return { arity: 0, next: k };
      } else if (token.type !== 'id') return { arity: 0, next: k };
    }
    return { arity: 0, next: k };
  };

  for (let k = 0; k < tokens.length; k++) {
    const token = at(k);
    if (token.type !== 'id' && token.type !== 'punct') continue;
    const prev = at(k - 1);
    if (token.value === '{') {
      if (pending) { frames.push(pending); pending = null; } else frames.push({ kind: 'other' });
      continue;
    }
    if (token.value === '}') { frames.pop(); continue; }
    if (token.value === ';' && pending && pending.kind === 'type') { pending = null; continue; }
    if (token.type !== 'id') continue;
    if (prev && prev.type === 'punct' && ['.', '?.', '::'].includes(prev.value)) continue;

    // using directives (only outside type bodies; `using (` / `using var` are statements)
    const global = token.value === 'global' && is(k + 1, 'using');
    if ((token.value === 'using' || global) && !frames.some(frame => frame.kind !== 'namespace')) {
      let j = global ? k + 2 : k + 1;
      let kind = 'namespace';
      if (is(j, 'static')) { kind = 'static'; j += 1; }
      let alias = null;
      if (isId(j) && is(j + 1, '=')) { alias = at(j).value; kind = 'alias'; j += 2; }
      if (is(j, 'global') && is(j + 1, '::')) j += 2;
      const name = dotted(j);
      if (name.segments.length) {
        const arity = arityAt(name.next);
        usings.push({ kind, alias, target: name.segments.join('.'), arity: arity.arity, global, line: token.line, scope: currentNamespace() });
        let end = arity.next;
        while (end < tokens.length && !is(end, ';')) end += 1;
        k = end;
      }
      continue;
    }
    if (token.value === 'namespace') {
      const name = dotted(k + 1);
      if (!name.segments.length) continue;
      const full = name.segments.join('.');
      for (let i = 1; i <= name.segments.length; i++) namespaces.add([currentNamespace(), name.segments.slice(0, i).join('.')].filter(Boolean).join('.'));
      if (is(name.next, ';')) fileNamespace = [fileNamespace, full].filter(Boolean).join('.');
      else pending = { kind: 'namespace', name: full };
      k = name.next - 1;
      continue;
    }
    // Type declarations
    let j = k;
    if (token.value === 'record' && (is(k + 1, 'struct') || is(k + 1, 'class'))) j = k + 1;
    if (TYPE_KEYWORDS.has(at(j).value) && isId(j + 1) && !KEYWORDS.has(at(j + 1).value)
      && !(prev && prev.type === 'punct' && [':', ','].includes(prev.value) && token.value !== 'record')
      && !(token.value === 'record' && !(isId(j + 1) && (is(j + 2, '(') || is(j + 2, '{') || is(j + 2, '<') || is(j + 2, ':') || is(j + 2, ';'))))) {
      const nameToken = at(j + 1);
      const arity = arityAt(j + 2);
      let m = k - 1, partial = false;
      while (m >= 0 && at(m).type === 'id' && MODIFIERS.has(at(m).value)) { if (at(m).value === 'partial') partial = true; m -= 1; }
      declare(nameToken.value, arity.arity, partial, nameToken.line, at(j).value === 'record' ? 'record' : at(j).value);
      pending = { kind: 'type', name: nameToken.value };
      k = arity.next - 1;
      continue;
    }
    if (token.value === 'delegate' && !is(k + 1, '(') && !is(k + 1, '{')) {
      // delegate ReturnType Name<T>(...);  The name is the id right before '(' or '<'.
      let e = k + 1, last = null;
      while (e < tokens.length && e < k + 100 && !is(e, '(') && !is(e, ';')) {
        if (isId(e) && (is(e + 1, '(') || (is(e + 1, '<') && arityAt(e + 1).arity && is(arityAt(e + 1).next, '(')))) { last = e; break; }
        e += 1;
      }
      if (last !== null) {
        declare(at(last).value, arityAt(last + 1).arity, false, at(last).line, 'delegate');
        // the return type before the name is still a reference
        for (let r = k + 1; r < last; r++) if (isId(r) && !KEYWORDS.has(at(r).value) && !(at(r - 1).type === 'punct' && ['.', '::'].includes(at(r - 1).value))) addReference(r);
        k = last;
      }
      continue;
    }
    if (KEYWORDS.has(token.value) || CONTEXTUAL.has(token.value) && !(is(k + 1, '.') && token.value !== 'global')) {
      if (token.value === 'global' && is(k + 1, '::')) { addReference(k + 2, true); k += 2; }
      continue;
    }
    k = addReference(k) - 1;
  }

  function declare(name, arity, partial, line, keyword) {
    const outer = enclosingTypes();
    const namespace = currentNamespace();
    types.push({ name, arity, namespace, outer: outer.join('.'), partial, line, keyword,
      key: [namespace, ...outer, name].filter(Boolean).join('.') + (arity ? `\`${arity}` : '') });
  }

  // Records the dotted chain starting at k. Returns the index after it.
  function addReference(k, absolute = false) {
    const name = dotted(k);
    if (!name.segments.length) return k + 1;
    // A name immediately followed by '(' after '.' chains is usually a method;
    // a single identifier followed by '(' is an invocation, not a type.
    if (name.segments.length === 1 && is(name.next, '(') && !is(k - 1, 'new')) return name.next;
    const arity = arityAt(name.next);
    references.push({ segments: name.segments, arity: arity.arity, line: at(k).line, absolute,
      namespace: currentNamespace(), outer: enclosingTypes() });
    return name.next;
  }

  if (frames.length) errors.push({ line: at(tokens.length - 1)?.line || 1, message: 'Unbalanced braces: a declaration was not closed.' });
  return { namespaces: [...namespaces], types, usings, references, errors };
}
