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
const BUILTIN_TYPES = new Set(['bool', 'byte', 'char', 'decimal', 'double', 'float', 'int', 'long', 'object', 'sbyte', 'short', 'string', 'uint', 'ulong', 'ushort']);
const TYPE_KEYWORDS = new Set(['class', 'struct', 'interface', 'enum', 'record']);
const MODIFIERS = new Set(['public', 'private', 'protected', 'internal', 'static', 'abstract', 'sealed', 'partial', 'readonly',
  'unsafe', 'new', 'file', 'ref', 'required']);

export function scanFile(text) {
  const { tokens, errors } = lex(text);
  const namespaces = new Set();
  const types = [];
  const usings = [];
  const references = [];
  const frames = []; // { kind: 'namespace'|'type'|'property'|'function'|'other', name }
  const functions = []; // { name, qualname, syntaxKind, line, start, end, nameIndex, ownerKey, isStatic, minArity, maxArity }
  const calls = []; // invocation sites, bound later (see calls.mjs)
  const declaredNames = new Set(); // member, local and parameter names declared in this file
  let arrowUntil = -1;
  let declHeadAt = -1;
  let lastHead = null; // qualname of the latest function head (its parameters follow)
  let parenDepth = 0; const parenStack = [];
  const declarations = []; // { name, typeHead, scope: 'member'|'local', owner, fn }
  const methodDeclarations = []; // bodiless methods: { name, line, endLine, start, end, ownerKey, isStatic, minArity, maxArity, typeArity, syntaxKind } // token index where the current expression-bodied member ends
  let pendingFunction = null;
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
    if (token.type === 'punct') {
      if (token.value === '(') parenDepth += 1;
      else if (token.value === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (token.value === '{') { parenStack.push(parenDepth); parenDepth = 0; }
      else if (token.value === '}') parenDepth = parenStack.pop() ?? 0;
    }
    if (token.value === '{') {
      if (pending) { frames.push(pending); pending = null; }
      else if (pendingFunction) { pendingFunction.start = k; functions.push(pendingFunction); frames.push({ kind: 'function', name: pendingFunction.name, fn: pendingFunction }); pendingFunction = null; }
      else if (top()?.kind === 'type' && prev && (prev.type === 'id' || prev.value === ']')) frames.push({ kind: 'property', name: prev.type === 'id' ? prev.value : 'this[]' });
      else frames.push({ kind: 'other' });
      continue;
    }
    if (token.value === '}') { const frame = frames.pop(); if (frame?.kind === 'function') frame.fn.end = k; continue; }
    if (token.type === 'id' && (top()?.kind === 'type' || top()?.kind === 'property' || inFunction()) && !(prev && prev.type === 'punct' && ['.', '?.', '::'].includes(prev.value))) {
      const head = functionHead(k);
      if (head) { declHeadAt = k; lastHead = head.fn.qualname; }
      if (head) {
        if (head.declaration !== undefined) methodDeclarations.push({ ...head.fn, start: tokens[head.fn.nameIndex].start, end: tokens[head.declaration].start + 1, endLine: tokens[head.declaration].line });
        else if (head.extern !== undefined) functions.push({ ...head.fn, start: head.extern, end: head.extern });
        else if (head.arrow !== null) { const end = expressionEnd(head.arrow); functions.push({ ...head.fn, start: head.arrow, end }); arrowUntil = Math.max(arrowUntil, end); }
        else pendingFunction = head.fn;
      }
    }
    if (token.value === ';' && pending && pending.kind === 'type') { pending = null; continue; }
    if (token.type !== 'id') continue;
    if (prev && prev.type === 'punct' && ['.', '?.', '::'].includes(prev.value)) {
      // A member invoked on something other than a plain name chain: this.M(),
      // base.M(), f().M(), a[i].M(). Plain chains are recorded by addReference.
      const owner = at(k - 2);
      // string.IsNullOrEmpty(), int.Parse(): a keyword alias of a BCL type.
      if (owner?.type === 'id' && BUILTIN_TYPES.has(owner.value) && is(k - 1, '.') && !(is(k - 3, '.') || is(k - 3, '?.'))) { recordCall(k - 2, k, [owner.value, token.value], 'qualified', null); continue; }
      if (!(owner?.type === 'id' && !['this', 'base'].includes(owner.value))) recordCall(k, k, [token.value], owner?.value === 'this' ? 'this' : owner?.value === 'base' ? 'base' : 'expression', null);
      else if (chainHasConditional(k)) {
        // a?.M() / a.b?.M(): name chains with null-conditional access.
        let head = k; const segments = [token.value];
        while ((is(head - 1, '.') || is(head - 1, '?.')) && isId(head - 2) && !KEYWORDS.has(at(head - 2).value)) { head -= 2; segments.unshift(at(head).value); }
        if (!(is(head - 1, '.') || is(head - 1, '?.'))) recordCall(head, k, segments, 'qualified', null);
      }
      continue;
    }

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
        usings.push({ kind, alias, target: name.segments.join('.'), arity: arity.arity, global, line: token.line, scope: currentNamespace(), conditional: !!token.cond });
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
      declare(nameToken.value, arity.arity, partial, nameToken.line, at(j).value === 'record' ? 'record' : at(j).value, !!nameToken.cond);
      pending = { kind: 'type', name: nameToken.value, enum: at(j).value === 'enum', interface: at(j).value === 'interface', key: types.at(-1).key };
      if (is(arity.next, ':') && isId(arity.next + 1) && !is(arity.next + 2, '::')) { types.at(-1).baseHead = arity.next + 1; types.at(-1).baseName = at(arity.next + 1).value; }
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
    // Enum member declarations are names, not type references.
    if (top()?.enum && prev && (prev.value === '{' || prev.value === ',')) continue;
    k = addReference(k, false, declHeadAt === k) - 1;
  }

  // True when the name at k starts an attribute: [Name] or [A, Name] where the
  // bracket opens in a declaration position (not an indexer or array type).
  function attributeName(k) {
    const before = at(k - 1);
    if (!before || before.type !== 'punct') return false;
    if (before.value === ':' && (is(k - 2, 'assembly') || is(k - 2, 'module') || is(k - 2, 'return') || is(k - 2, 'field') || is(k - 2, 'method') || is(k - 2, 'param') || is(k - 2, 'property') || is(k - 2, 'type'))) return is(k - 3, '[') && attributeBracket(k - 3);
    if (before.value === '[') return attributeBracket(k - 1);
    if (before.value !== ',') return false;
    // Walk back to the enclosing '[' at depth 0.
    let depth = 0;
    for (let j = k - 2; j >= 0 && j > k - 400; j--) {
      const v = at(j).type === 'punct' ? at(j).value : null;
      if (v === ')' || v === ']') depth += 1;
      else if (v === '(') { if (depth === 0) return false; depth -= 1; }
      else if (v === '[') { if (depth === 0) return attributeBracket(j); depth -= 1; }
      else if (v === ';' || v === '{' || v === '}') return false;
    }
    return false;
  }
  function attributeBracket(j) {
    const before = at(j - 1);
    return !before || (before.type === 'punct' && [';', '{', '}', ']', '(', ','].includes(before.value));
  }
  function declaredName(k, next) {
    const prev = at(k - 1), after = at(next);
    if (!prev || !after) return false;
    const typeBefore = prev.type === 'id' ? (!KEYWORDS.has(prev.value) || BUILTIN_TYPES.has(prev.value)) && !CONTEXTUAL.has(prev.value) || prev.value === 'var' || prev.value === 'dynamic'
      : ['>', ']', '?', '*'].includes(prev.value);
    if (!typeBefore) return false;
    return after.type === 'punct' ? [';', '=', '{', ',', '=>', ')'].includes(after.value) : after.value === 'in';
  }
  // Remembers the declared type of a field, property, parameter or local so
  // that calls on it (value.M()) can be bound by that type.
  // Head token of the type name that ends at index end (A.B, A<…>, A?), or null.
  function typeHeadBefore(end) {
    if (is(end, '?')) end -= 1;
    if (is(end, '>')) {
      let depth = 0, j = end;
      for (; j >= 0 && j > end - 200; j--) { if (is(j, '>')) depth += 1; else if (is(j, '<')) { depth -= 1; if (depth === 0) break; } }
      end = j - 1;
    }
    if (!isId(end) || KEYWORDS.has(at(end).value) || CONTEXTUAL.has(at(end).value)) return null;
    let j = end;
    while ((is(j - 1, '.') || is(j - 1, '::')) && isId(j - 2)) j -= 2;
    return j;
  }
  function recordDeclaration(k, next) {
    let typeHead = null, initCall = null;
    const prev = at(k - 1);
    if (prev.type === 'id' && (prev.value === 'var' || prev.value === 'dynamic')) {
      if (prev.value === 'var' && is(next, '=') && is(next + 1, 'new') && isId(next + 2)) typeHead = next + 2;
      // var x = value; / var x = T.Member;  typed later from the chain's declared types.
      else if (prev.value === 'var' && is(next, '=') && isId(next + 1) && !KEYWORDS.has(at(next + 1).value)) {
        const chain = dotted(next + 1);
        if (is(chain.next, ';') && inFunction()) {
          declarations.push({ name: at(k).value, typeHead: null, chain: chain.segments, chainHead: next + 1, scope: 'local', owner: ownerKey(), fn: enclosingFunctions()[0] ?? lastHead });
          return;
        }
        // var x = f(…); / var x = a.M(…);  typed later from the bound method's return type.
        initCall = next + 1;
      }
    } else typeHead = typeHeadBefore(k - 1);
    if (initCall !== null && inFunction()) { declarations.push({ name: at(k).value, typeHead: null, initStart: at(initCall).start, scope: 'local', owner: ownerKey(), fn: enclosingFunctions()[0] ?? lastHead }); return; }
    if (typeHead === null) return;
    const local = inFunction() || k <= arrowUntil;
    const param = !local && parenDepth > 0;
    declarations.push({ name: at(k).value, typeHead, scope: local || param ? 'local' : 'member', owner: ownerKey(),
      fn: local ? (enclosingFunctions()[0] ?? lastHead) : param ? lastHead : null });
  }
  function chainHasConditional(k) {
    for (let j = k - 1; j > 0 && (is(j, '.') || is(j, '?.')) && isId(j - 1); j -= 2) if (is(j, '?.')) return true;
    return false;
  }
  function ownerKey() { for (let i = frames.length - 1; i >= 0; i--) if (frames[i].kind === 'type') return frames[i].key; return null; }
  function ownerKeys() { const keys = []; for (let i = frames.length - 1; i >= 0; i--) if (frames[i].kind === 'type') keys.push(frames[i].key); return keys; }
  function enclosingFunctions() { const names = []; for (let i = frames.length - 1; i >= 0; i--) if (frames[i].kind === 'function') names.push(frames[i].fn.qualname); return names; }
  // `static` among the modifiers before a member's return type and name.
  function hasModifier(k, word) {
    for (let j = k - 1; j >= 0 && j > k - 40; j--) {
      const t = at(j);
      if (t.type === 'punct' && [';', '{', '}', ']'].includes(t.value)) return false;
      if (t.type === 'id' && t.value === word) return true;
    }
    return false;
  }
  // Splits the parenthesized list opened at k into top-level items.
  function listItems(k) {
    const items = []; let current = [], depth = 0;
    const end = closeOf(k) - 1;
    for (let j = k + 1; j < end; j++) {
      const t = at(j);
      if (t.type === 'punct') {
        if (['(', '[', '{'].includes(t.value)) depth += 1;
        else if ([')', ']', '}'].includes(t.value)) depth -= 1;
        else if (t.value === '<' && depth === 0 && isId(j - 1)) { const g = arityAt(j); if (g.arity) { current.push(t); for (let m = j + 1; m < g.next; m++) current.push(at(m)); j = g.next - 1; continue; } }
        else if (t.value === ',' && depth === 0) { items.push(current); current = []; continue; }
      }
      current.push(t);
    }
    if (current.length || items.length) items.push(current);
    return { items, end };
  }
  function paramArity(open) {
    if (!is(open, '(')) return { minArity: 0, maxArity: 0 };
    const { items } = listItems(open);
    let min = 0, max = 0;
    for (const item of items) {
      if (item.some(t => t.type === 'id' && t.value === 'params')) { max = Infinity; continue; }
      max += 1;
      if (!item.some(t => t.type === 'punct' && t.value === '=')) min += 1;
    }
    return { minArity: min, maxArity: max };
  }
  // An invocation `head … name(args)`. Declarations, constructors (new X()),
  // attributes and keyword forms (nameof, typeof) are not calls.
  function recordCall(head, nameIndex, segments, receiver, reference) {
    if (!(inFunction() || head <= arrowUntil)) return;
    const name = at(nameIndex).value;
    if (KEYWORDS.has(name) || CONTEXTUAL.has(name) || is(head - 1, 'new') || attributeName(head)) return;
    const open = arityAt(nameIndex + 1).next;
    if (!is(open, '(')) return;
    const { items, end } = listItems(open);
    calls.push({ name, segments, receiver, argCount: items.length, typeArgs: arityAt(nameIndex + 1).arity, line: at(head).line, start: at(head).start, end: at(end).start + 1,
      ownerKeys: ownerKeys(), functions: enclosingFunctions(), reference, conditional: !!at(nameIndex).cond });
  }
  function top() { return frames[frames.length - 1]; }
  function inFunction() { return frames.some(frame => frame.kind === 'function'); }
  function owners() { return frames.filter(f => f.kind === 'type' || f.kind === 'property' || f.kind === 'function').map(f => f.name); }
  // Index of the token after the balanced group opened at k.
  function closeOf(k) {
    const open = at(k).value, close = { '(': ')', '[': ']', '{': '}' }[open];
    let depth = 0;
    for (let j = k; j < tokens.length; j++) {
      if (is(j, open)) depth += 1;
      else if (is(j, close)) { depth -= 1; if (depth === 0) return j + 1; }
    }
    return tokens.length;
  }
  // End token of an expression body starting at '=>' (the terminating ';').
  function expressionEnd(k) {
    let depth = 0;
    for (let j = k + 1; j < tokens.length; j++) {
      const v = at(j).type === 'punct' ? at(j).value : null;
      if (v === '(' || v === '[' || v === '{') depth += 1;
      else if (v === ')' || v === ']' || v === '}') { if (depth === 0) return j; depth -= 1; }
      else if (v === ';' && depth === 0) return j;
    }
    return tokens.length - 1;
  }
  // Recognizes a function head at identifier k: methods, constructors, local
  // functions, accessors and expression-bodied properties.
  function functionHead(k) {
    const token = at(k), frame = top();
    const prev = at(k - 1);
    const qual = name => [...owners(), name].join('.');
    if (frame.kind === 'property' && ['get', 'set', 'init', 'add', 'remove'].includes(token.value)) {
      const fn = { name: `${frame.name}.${token.value}`, qualname: qual(token.value), syntaxKind: 'accessor', line: token.line, nameIndex: k, ownerKey: ownerKey() };
      if (is(k + 1, '{')) return { fn, arrow: null };
      if (is(k + 1, '=>')) return { fn, arrow: k + 1 };
      return null;
    }
    if (KEYWORDS.has(token.value) && token.value !== 'this') return null;
    // Expression-bodied property: Type Name => expr;
    if (frame.kind === 'type' && is(k + 1, '=>') && prev && (prev.type === 'id' || ['>', ']', '?'].includes(prev.value)) && !KEYWORDS.has(token.value)) {
      return { fn: { name: `${token.value}.get`, qualname: qual(`${token.value}.get`), syntaxKind: 'accessor', line: token.line, nameIndex: k, ownerKey: ownerKey() }, arrow: k + 1 };
    }
    let j = k + 1;
    if (is(j, '<')) { const generic = arityAt(j); if (!generic.arity) return null; j = generic.next; }
    if (!is(j, '(')) return null;
    if (prev && (prev.value === 'new' || prev.value === 'operator' || (prev.type === 'punct' && !['>', ']', '?', '}', ';', '{', ')'].includes(prev.value)))) return null;
    const inBody = frame.kind !== 'type';
    // A local function needs a return type before its name.
    if (inBody && !(prev && (prev.type === 'id' && !KEYWORDS.has(prev.value) || ['void', 'int', 'bool', 'string', 'float', 'double', 'long', 'object', 'byte', 'char', 'decimal', 'short', 'uint', 'ulong', 'ushort', 'sbyte', 'static', 'async', 'unsafe'].includes(prev.value) || ['>', ']', '?'].includes(prev.value)))) return null;
    if (frame.kind === 'property') return null;
    let after = closeOf(j);
    // Constructor initializer or generic constraints before the body.
    if (is(after, ':') && (is(after + 1, 'base') || is(after + 1, 'this')) && is(after + 2, '(')) after = closeOf(after + 2);
    while (is(after, 'where')) { while (after < tokens.length && !is(after, '{') && !is(after, '=>') && !is(after, ';')) after += 1; }
    const constructor = !inBody && frame.name === token.value;
    const fn = { name: token.value, qualname: qual(token.value), syntaxKind: inBody ? 'localFunction' : constructor ? 'constructor' : 'method', line: token.line,
      nameIndex: k, ownerKey: ownerKey(), isStatic: hasModifier(k, 'static'), returnHead: constructor ? null : typeHeadBefore(k - 1), typeArity: is(k + 1, '<') ? arityAt(k + 1).arity : 0, ...paramArity(j) };
    if (is(after, '{')) return { fn, arrow: null };
    // extern methods (DllImport) have no body but are call targets.
    if (is(after, ';') && !inBody && hasModifier(k, 'extern')) return { fn: { ...fn, syntaxKind: 'externMethod' }, arrow: null, extern: after };
    // Interface, abstract and partial method declarations: call targets without a body.
    if (is(after, ';') && !inBody && !constructor) return { fn: { ...fn, syntaxKind: frame.interface ? 'interfaceMethodDeclaration' : 'methodDeclaration' }, arrow: null, declaration: after };
    if (is(after, '=>')) return { fn, arrow: after };
    return null;
  }

  function declare(name, arity, partial, line, keyword, conditional = false) {
    const outer = enclosingTypes();
    const namespace = currentNamespace();
    types.push({ name, arity, namespace, outer: outer.join('.'), partial, line, keyword, conditional,
      key: [namespace, ...outer, name].filter(Boolean).join('.') + (arity ? `\`${arity}` : '') });
  }

  // Records the dotted chain starting at k. Returns the index after it.
  function addReference(k, absolute = false, declHead = false) {
    const name = dotted(k);
    if (!name.segments.length) return k + 1;
    // A name immediately followed by '(' after '.' chains is usually a method;
    // a single identifier followed by '(' is an invocation, not a type.
    const invoked = is(name.next, '(') || (is(name.next, '<') && arityAt(name.next).arity && is(arityAt(name.next).next, '('));
    if (name.segments.length === 1 && invoked && !is(k - 1, 'new')) {
      if (!declHead) recordCall(k, k, name.segments, 'bare', null);
      return name.next;
    }
    // The declared name in `Type Name;`, `Type Name = …`, `Type Name { get; }`
    // or a parameter `(Type Name)` is a member or variable name, not a type,
    // even when a type of the same name exists elsewhere.
    if (name.segments.length === 1 && !absolute && declaredName(k, name.next)) { declaredNames.add(name.segments[0]); recordDeclaration(k, name.next); return name.next; }
    const arity = arityAt(name.next);
    const reference = { segments: name.segments, arity: arity.arity, line: at(k).line, absolute, conditional: !!at(k).cond, attribute: attributeName(k),
      namespace: currentNamespace(), outer: enclosingTypes(), _head: k };
    references.push(reference);
    if (invoked && name.segments.length > 1 && !declHead) recordCall(k, name.next - 1, name.segments, 'qualified', reference);
    return name.next;
  }

  if (frames.length) errors.push({ line: at(tokens.length - 1)?.line || 1, message: 'Unbalanced braces: a declaration was not closed.' });
  return { namespaces: [...namespaces], types, usings, references, errors, functions: measure(tokens, functions), calls, declaredNames, declarations, methodDeclarations };
}

// Cyclomatic complexity (1 + branch points) and block nesting per function,
// excluding nested local functions, which are measured on their own. Lambdas
// count toward their enclosing function.
const BRANCH_WORDS = new Set(['if', 'while', 'for', 'foreach', 'case', 'catch', 'when']);
function measure(tokens, functions) {
  const sorted = functions.filter(fn => fn.end !== undefined && fn.end >= fn.start);
  return sorted.map(fn => {
    const children = sorted.filter(other => other !== fn && other.start > fn.start && other.end <= fn.end);
    const inChild = k => children.some(child => k >= child.start - 1 && k <= child.end);
    let complexity = 1, depth = 0, nesting = 0, deepestLine = fn.line;
    for (let k = fn.start; k <= fn.end; k++) {
      const token = tokens[k];
      if (inChild(k)) continue;
      if (token.type === 'id' && BRANCH_WORDS.has(token.value)) complexity += 1;
      else if (token.type === 'punct') {
        const next = tokens[k + 1];
        if ((token.value === '&' || token.value === '|') && next?.value === token.value && next.start === token.start + 1) { complexity += 1; k += 1; }
        else if (token.value === '?' && next && !(next.value === '?' && next.start === token.start + 1) && !['.', '[', ',', ')', '>', ']', ';', '='].includes(next.value)
          && !(next.type === 'id' && ['=', ';', ',', ')', '{', '=>'].includes(tokens[k + 2]?.value))) complexity += 1;
        else if (token.value === '?' && next?.value === '?' && next.start === token.start + 1) { complexity += 1; k += 1; }
        else if (token.value === '{') { depth += 1; if (depth - 1 > nesting) { nesting = depth - 1; deepestLine = token.line; } }
        else if (token.value === '}') depth -= 1;
      }
    }
    const endLine = Math.max(fn.line, tokens[fn.end]?.line ?? fn.line);
    const last = tokens[fn.end];
    return { name: fn.name, qualname: fn.qualname, syntaxKind: fn.syntaxKind, line: fn.line, endLine, complexity, nesting,
      deepestLine: Math.min(Math.max(deepestLine, fn.line), endLine),
      // Internal fields for call binding and source ranges; index.mjs strips them.
      _start: tokens[fn.nameIndex].start, _end: last.start + (last.type === 'punct' || last.type === 'id' ? last.value.length : 1),
      _ret: fn.returnHead ?? null, _owner: fn.ownerKey ?? null, _static: !!fn.isStatic, _min: fn.minArity ?? 0, _max: fn.maxArity ?? 0, _typeArity: fn.typeArity ?? 0 };
  });
}
