// Reduces a Lua file to module loads (require-like calls with a literal
// specifier) and function measurements. Block structure is tracked with
// Lua's keywords: function/if/for/while/do ... end and repeat ... until.
import { lex } from './lex.mjs';

const BRANCH = new Set(['if', 'elseif', 'while', 'for', 'repeat', 'and', 'or']);

export function scanFile(text, loaders = ['require']) {
  const { tokens, errors } = lex(text);
  const loads = [];
  const functions = [];
  const blocks = []; // { kind, fn }
  const loaderSet = new Set(loaders);
  const at = k => tokens[k];
  const isP = (k, v) => at(k)?.type === 'punct' && at(k).value === v;
  const isK = (k, v) => at(k)?.type === 'id' && at(k).value === v;
  let depth = 0; // nesting of control blocks inside the current function
  const stack = []; // open functions: { fn, depth }
  const current = () => stack[stack.length - 1];

  for (let k = 0; k < tokens.length; k++) {
    const t = at(k);
    if (t.type === 'id') {
      // require "a.b" / require("a.b") / require 'a' and configured loaders
      if (loaderSet.has(t.value) && !isP(k - 1, '.') && !isP(k - 1, ':')) {
        const literal = at(k + 1)?.type === 'string' ? at(k + 1) : isP(k + 1, '(') && at(k + 2)?.type === 'string' && (isP(k + 3, ')') || isP(k + 3, ',')) ? at(k + 2) : null;
        // A name that is only a prefix ("Binary/" .. x) is computed, not a module.
        const complete = literal && /[^./\\\s]$/.test(literal.value);
        if (complete) loads.push({ kind: 'require', loader: t.value, specifier: literal.value, line: t.line, conditional: depth > 0 && blocks.some(b => b.kind !== 'function' && b.kind !== 'do'),
          lazy: stack.length > 0 });
        else if (isP(k + 1, '(') || at(k + 1)?.type === 'string') loads.push({ kind: 'dynamic', loader: t.value, specifier: null, line: t.line, lazy: stack.length > 0 });
      }
      if (t.value === 'dofile' || t.value === 'loadfile') {
        const literal = isP(k + 1, '(') && at(k + 2)?.type === 'string' ? at(k + 2) : at(k + 1)?.type === 'string' ? at(k + 1) : null;
        if (literal) loads.push({ kind: 'file', loader: t.value, specifier: literal.value, line: t.line, lazy: stack.length > 0 });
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
        const outer = stack.length ? [stack[stack.length - 1].fn.qualname] : [];
        const shortName = name ? name.split(/[.:]/).pop() : '(anonymous)';
        const fn = { name: shortName, qualname: [...outer, name || `(anonymous@${t.line})`].join('/'), syntaxKind: name ? (isK(k - 1, 'local') ? 'localFunction' : 'function') : 'anonymous',
          line: t.line, complexity: 1, nesting: 0, deepestLine: t.line, named: !!name };
        functions.push(fn);
        stack.push({ fn, depth });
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
          open.fn.endLine = t.line;
          depth = open.depth;
        } else depth -= 1;
        continue;
      }
    }
  }
  if (blocks.length) errors.push({ line: at(tokens.length - 1)?.line || 1, message: `${blocks.length} block(s) not closed with 'end'.` });
  return { loads, functions: functions.filter(fn => fn.endLine).map(({ named, ...fn }) => ({ ...fn, deepestLine: Math.min(Math.max(fn.deepestLine, fn.line), fn.endLine) })), errors };

  function count() { const open = current(); if (open) open.fn.complexity += 1; }
  function bump(lineNo) { const open = current(); if (open && depth > open.fn.nesting) { open.fn.nesting = depth; open.fn.deepestLine = lineNo; } }
}
