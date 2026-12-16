// Reduces a Lua file to module loads (require-like calls with a literal
// specifier) and function measurements. Block structure is tracked with
// Lua's keywords: function/if/for/while/do ... end and repeat ... until.
import { lex } from './lex.mjs';

const BRANCH = new Set(['if', 'elseif', 'while', 'for', 'repeat', 'and', 'or']);
const KEYWORDS = new Set(['and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function', 'goto', 'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then', 'true', 'until', 'while']);

export function scanFile(text, loaders = ['require'], classFunctions = ['class']) {
  const { tokens, errors } = lex(text);
  const classSet = new Set(classFunctions);
  const classes = []; // { lhs, local, name, base, line }
  const fileLocals = new Set(); // names declared `local` at file level
  const scopes = [new Set()]; // local names visible at the current position, per function
  const aliases = []; // { name, target, line }: _G.X = Y, rawset(_G, "X", Y), a.b = Y with Y a file-level local
  const loads = [];
  const calls = [];
  // Dotted name chain made of tokens from..to (ids joined by . or :), or null.
  const chainText = (from, to) => {
    let out = '';
    for (let j = from; j <= to; j++) {
      const tk = at(j);
      if ((j - from) % 2 === 0) { if (tk?.type !== 'id' || KEYWORDS.has(tk.value)) return null; out += tk.value; }
      else { if (!isP(j, '.') && !isP(j, ':')) return null; out += tk.value; }
    }
    return out || null;
  };
  // The argument list opened at index open: first two arguments when each is
  // a string literal or a plain name chain.
  const simpleArgs = open => {
    const args = []; let from = open + 1, d = 0;
    for (let j = open + 1; j < tokens.length; j++) {
      if (isP(j, '(') || isP(j, '{') || isP(j, '[')) d += 1;
      else if ((isP(j, ')') || isP(j, '}') || isP(j, ']')) && d > 0) d -= 1;
      else if (d === 0 && (isP(j, ',') || isP(j, ')'))) {
        args.push(j - 1 === from && at(from)?.type === 'string' ? { string: at(from).value } : { chain: chainText(from, j - 1) });
        if (isP(j, ')') || args.length === 2) break;
        from = j + 1;
      }
    }
    return args;
  };
  let moduleName = null;
  const functions = [];
  const blocks = []; // { kind, fn }
  const loaderSet = new Set(loaders);
  const at = k => tokens[k];
  const isP = (k, v) => at(k)?.type === 'punct' && at(k).value === v;
  const isK = (k, v) => at(k)?.type === 'id' && at(k).value === v;
  let depth = 0; // nesting of control blocks inside the current function
  const stack = []; // open functions: { fn, depth }
  const current = () => stack[stack.length - 1];
  const braces = []; // open table constructors: function nesting level at `{`

  for (let k = 0; k < tokens.length; k++) {
    const t = at(k);
    if (t.type === 'punct' && t.value === '=' ) {
      // A global name bound to a file-level local: the local's value is
      // reachable under that global name (Lua module export idioms).
      const rhs = at(k + 1), after = at(k + 2);
      const continues = after && ((after.type === 'punct' && after.value !== ';') || (after.type === 'id' && (after.value === 'and' || after.value === 'or')));
      if (rhs?.type === 'id' && fileLocals.has(rhs.value) && !continues) {
        let name = null;
        if (isP(k - 1, ']') && at(k - 2)?.type === 'string' && isP(k - 3, '[') && isK(k - 4, '_G') && !isP(k - 5, '.') && !isP(k - 5, ':')) name = at(k - 2).value;
        else if (at(k - 1)?.type === 'id') {
          let s0 = k - 1; const parts = [at(s0).value];
          while (isP(s0 - 1, '.') && at(s0 - 2)?.type === 'id') { parts.unshift(at(s0 - 2).value); s0 -= 2; }
          const local = isK(s0 - 1, 'local') || isP(s0 - 1, '.') || isP(s0 - 1, ':') || isP(s0 - 1, ',');
          if (parts[0] === '_G') parts.shift();
          else if ((parts.length < 2 && stack.length) || fileLocals.has(parts[0]) || parts[0] === 'self') parts.length = 0;
          if (!local && parts.length && !(braces.at(-1) === stack.length && braces.length)) name = parts.join('.');
        }
        if (name && /^[A-Za-z_][\w.]*$/.test(name)) aliases.push({ name, target: rhs.value, line: t.line });
      }
    }
    if (t.type === 'id' && t.value === 'rawset' && isP(k + 1, '(') && isK(k + 2, '_G') && isP(k + 3, ',') && at(k + 4)?.type === 'string' && isP(k + 5, ',')
      && at(k + 6)?.type === 'id' && fileLocals.has(at(k + 6).value) && isP(k + 7, ')') && /^[A-Za-z_]\w*$/.test(at(k + 4).value)) aliases.push({ name: at(k + 4).value, target: at(k + 6).value, line: t.line });
    if (t.type === 'punct' && t.value === '{') braces.push(stack.length);
    else if (t.type === 'punct' && t.value === '}') braces.pop();
    if (t.type === 'id') {
      // require "a.b" / require("a.b") / require 'a' and configured loaders
      if (loaderSet.has(t.value) && !isP(k - 1, '.') && !isP(k - 1, ':')) {
        const literal = at(k + 1)?.type === 'string' ? at(k + 1) : isP(k + 1, '(') && at(k + 2)?.type === 'string' && (isP(k + 3, ')') || isP(k + 3, ',')) ? at(k + 2) : null;
        // A name that is only a prefix ("Binary/" .. x) is computed, not a module.
        const complete = literal && /[^./\\\s]$/.test(literal.value);
        // local X = require "m"  /  X = require("m"): X names the module's table.
        const binding = isP(k - 1, '=') && at(k - 2)?.type === 'id' && !isP(k - 3, '.') && !isP(k - 3, ':') ? at(k - 2).value : null;
        if (complete) loads.push({ kind: 'require', loader: t.value, specifier: literal.value, line: t.line, conditional: depth > 0 && blocks.some(b => b.kind !== 'function' && b.kind !== 'do'),
          lazy: stack.length > 0, binding });
        else if (isP(k + 1, '(') || at(k + 1)?.type === 'string') loads.push({ kind: 'dynamic', loader: t.value, specifier: null, line: t.line, lazy: stack.length > 0 });
      }
      if (t.value === 'dofile' || t.value === 'loadfile') {
        const literal = isP(k + 1, '(') && at(k + 2)?.type === 'string' ? at(k + 2) : at(k + 1)?.type === 'string' ? at(k + 1) : null;
        if (literal) loads.push({ kind: 'file', loader: t.value, specifier: literal.value, line: t.line, lazy: stack.length > 0 });
      }
      if (t.value === 'local') {
        // Locals are visible from here to the end of the enclosing function
        // (inner blocks are not tracked). local X = X / local X = _G.X caches
        // the global of the same name and does not shadow it.
        const scope = scopes.at(-1);
        if (isK(k + 1, 'function') && at(k + 2)?.type === 'id') scope.add(at(k + 2).value);
        else {
          const names = [];
          for (let j = k + 1; at(j)?.type === 'id'; j += 2) { names.push({ name: at(j).value, j }); if (!isP(j + 1, ',')) break; }
          const eq = names.length ? names.at(-1).j + 1 : -1;
          const cached = names.length === 1 && isP(eq, '=') && (
            (at(eq + 1)?.type === 'id' && at(eq + 1).value === names[0].name && !isP(eq + 2, '.') && !isP(eq + 2, ':') && !isP(eq + 2, '(') && !isP(eq + 2, '['))
            || (isK(eq + 1, '_G') && isP(eq + 2, '.') && at(eq + 3)?.value === names[0].name && !isP(eq + 4, '.') && !isP(eq + 4, '(')));
          if (!cached) for (const { name } of names) scope.add(name);
        }
      }
      if (t.value === 'local' && blocks.length === 0) {
        if (isK(k + 1, 'function') && at(k + 2)?.type === 'id') fileLocals.add(at(k + 2).value);
        else for (let j = k + 1; at(j)?.type === 'id'; j += 2) { fileLocals.add(at(j).value); if (!isP(j + 1, ',')) break; }
      }
      // X = class("Name", Base)  /  local X = class("Name", Base)
      if (classSet.has(t.value) && isP(k + 1, '(') && isP(k - 1, '=')) {
        let lhsStart = k - 2;
        while ((isP(lhsStart - 1, '.') || isP(lhsStart - 1, ':')) && at(lhsStart - 2)?.type === 'id') lhsStart -= 2;
        const lhs = chainText(lhsStart, k - 2);
        if (lhs) {
          const [first, second] = simpleArgs(k + 1);
          classes.push({ lhs, local: isK(lhsStart - 1, 'local'), name: first?.string ?? null, base: second?.chain ?? null, line: t.line });
        }
      }
      // return M  at file level names the module's table.
      if (t.value === 'return' && blocks.length === 0 && at(k + 1)?.type === 'id' && !KEYWORDS.has(at(k + 1).value) && (!at(k + 2) || isP(k + 2, ';'))) moduleName = at(k + 1).value;
      // Calls: name(…), name"s", name{…} at the end of a name chain a.b.c / a.b:c.
      if (!KEYWORDS.has(t.value) && !isK(k - 1, 'function') && (isP(k + 1, '(') || at(k + 1)?.type === 'string' || isP(k + 1, '{'))) {
        let head = k;
        while ((isP(head - 1, '.') || isP(head - 1, ':')) && at(head - 2)?.type === 'id' && !KEYWORDS.has(at(head - 2).value)) head -= 2;
        const afterExpression = isP(head - 1, '.') || isP(head - 1, ':');
        const declaration = isK(head - 1, 'function');
        if (!declaration) {
          const segments = []; const separators = [];
          for (let j = head; j <= k; j += 2) { segments.push(at(j).value); if (j < k) separators.push(at(j + 1).value); }
          let endIndex = k + 1;
          if (isP(k + 1, '(') || isP(k + 1, '{')) {
            const open = at(k + 1).value, close = open === '(' ? ')' : '}';
            let d = 0;
            for (let j = k + 1; j < tokens.length; j++) { if (isP(j, open)) d += 1; else if (isP(j, close)) { d -= 1; if (d === 0) { endIndex = j; break; } } }
          }
          // Factory(Arg):M() — the call result is the receiver.
          let factory = null;
          if (afterExpression && isP(head - 2, ')')) {
            let d = 0, open = -1;
            for (let j = head - 2; j >= 0; j--) { if (isP(j, ')')) d += 1; else if (isP(j, '(')) { d -= 1; if (d === 0) { open = j; break; } } }
            if (open > 0 && at(open - 1)?.type === 'id') {
              let calleeStart = open - 1;
              while ((isP(calleeStart - 1, '.') || isP(calleeStart - 1, ':')) && at(calleeStart - 2)?.type === 'id') calleeStart -= 2;
              const callee = chainText(calleeStart, open - 1), arg = simpleArgs(open)[0];
              if (callee && (arg?.chain || arg?.string)) factory = { callee, arg: arg.chain ?? arg.string };
            }
          }
          calls.push({ segments, factory, method: separators.at(-1) === ':', receiver: afterExpression ? 'expression' : segments.length === 1 ? 'bare' : 'qualified',
            start: at(head).start, end: at(endIndex).end, line: at(head).line, functions: stack.map(open => open.fn.qualname).reverse(),
            ...(segments.length === 1 && !afterExpression && scopes.some(scope => scope.has(segments[0])) ? { shadowed: true } : {}) });
        }
      }
      if (t.value === 'function') {
        // name: function a.b:c(  |  local function f(  |  x = function(
        let name = null, j = k + 1;
        if (at(j)?.type === 'id') {
          const parts = [at(j).value];
          j += 1;
          while ((isP(j, '.') || isP(j, ':')) && at(j + 1)?.type === 'id') { parts.push(at(j).value, at(j + 1).value); j += 2; }
          name = parts.join('');
        } else if (isP(k - 1, '=') && at(k - 2)?.type === 'id') {
          let s = k - 2; const parts = [at(s).value];
          while ((isP(s - 1, '.') || isP(s - 1, ':')) && at(s - 2)?.type === 'id') { parts.unshift(at(s - 2).value, at(s - 1).value); s -= 2; }
          name = parts.join('');
        } else if (isP(k - 1, '=') && isP(k - 2, ']')) name = null;
        // { handler = function() end }: a table field, not a global definition.
        const tableField = !!name && !name.includes('.') && !name.includes(':') && isP(k - 1, '=') && braces.at(-1) === stack.length
          && (isP(k - 3, '{') || isP(k - 3, ',') || isP(k - 3, ';'));
        // Parameters are locals of the new function.
        const params = new Set();
        for (let p = k + 1; p < tokens.length && p < k + 64; p++) if (isP(p, '(')) { for (let q = p + 1; at(q) && !isP(q, ')'); q++) if (at(q).type === 'id') params.add(at(q).value); break; }
        const outer = stack.length ? [stack[stack.length - 1].fn.qualname] : [];
        const shortName = name ? name.split(/[.:]/).pop() : '(anonymous)';
        const fn = { _start: t.start, name: shortName, qualname: [...outer, name || `(anonymous@${t.line})`].join('/'), syntaxKind: name ? (isK(k - 1, 'local') ? 'localFunction' : 'function') : 'anonymous',
          line: t.line, complexity: 1, nesting: 0, deepestLine: t.line, named: !!name, ...(tableField ? { tableField } : {}) };
        functions.push(fn);
        stack.push({ fn, depth });
        scopes.push(params);
        blocks.push({ kind: 'function', fn });
        depth = 0;
        continue;
      }
      if (t.value === 'if' || t.value === 'while' || t.value === 'for' || t.value === 'repeat') {
        blocks.push({ kind: t.value });
        if (t.value !== 'repeat') { /* the matching 'do'/'then' opens no new block */ }
        count(t);
        depth += 1;
        bump(t.line);
        continue;
      }
      if (t.value === 'do') {
        // 'do' after while/for belongs to that block; a bare 'do' opens one.
        const top = blocks[blocks.length - 1];
        if (!(top && (top.kind === 'while' || top.kind === 'for') && !top.open)) { blocks.push({ kind: 'do' }); depth += 1; bump(t.line); }
        else top.open = true;
        continue;
      }
      if (t.value === 'elseif' || t.value === 'and' || t.value === 'or') { count(t); continue; }
      if (t.value === 'end' || t.value === 'until') {
        const block = blocks.pop();
        if (!block) { errors.push({ line: t.line, message: `Unexpected '${t.value}'.` }); continue; }
        if (block.kind === 'function') {
          const open = stack.pop();
          scopes.pop();
          open.fn.endLine = t.line;
          open.fn._end = t.end;
          depth = open.depth;
        } else depth -= 1;
        continue;
      }
    }
  }
  if (blocks.length) errors.push({ line: at(tokens.length - 1)?.line || 1, message: `${blocks.length} block(s) not closed with 'end'.` });
  return { loads, calls, moduleName, classes, fileLocals, aliases, functions: functions.filter(fn => fn.endLine).map(({ named, ...fn }) => ({ ...fn, deepestLine: Math.min(Math.max(fn.deepestLine, fn.line), fn.endLine) })), errors };

  function count() { const open = current(); if (open) open.fn.complexity += 1; }
  function bump(lineNo) { const open = current(); if (open && depth > open.fn.nesting) { open.fn.nesting = depth; open.fn.deepestLine = lineNo; } }
}
