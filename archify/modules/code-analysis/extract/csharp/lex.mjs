// A small C# lexer for declaration and reference scanning. It recognizes the
// token boundaries that matter for an index (identifiers, punctuation, and
// everything that must be skipped: comments, every string/char literal form and
// preprocessor lines). It is not a full C# parser and never evaluates code.
//
// Preprocessor: only the first branch of each #if group is kept. #elif/#else
// branches are skipped so brace structure stays balanced when both branches
// open the same declaration. No define symbols are evaluated.

const ID_START = /[\p{L}\p{Nl}_]/u;
const ID_PART = /[\p{L}\p{Nl}\p{Nd}\p{Mn}\p{Mc}\p{Pc}\p{Cf}_]/u;

export function lex(text) {
  const tokens = [];
  const errors = [];
  let i = 0, line = 1;
  const n = text.length;
  // #if stack entries: true while the current branch is kept.
  const pp = [];
  const skipping = () => pp.some(frame => !frame.keep);
  const push = token => { if (pp.length) token.cond = true; tokens.push(token); };
  let lineStart = true;

  const newline = ch => { if (ch === '\n') line += 1; else if (ch === '\r' && text[i + 1] !== '\n') line += 1; };

  while (i < n) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') { newline(ch); i += 1; lineStart = true; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v' || ch === '﻿' || ch === ' ') { i += 1; continue; }
    if (ch === '#' && lineStart) {
      let end = i;
      while (end < n && text[end] !== '\n' && text[end] !== '\r') end += 1;
      const directive = text.slice(i + 1, end).replace(/\/\/.*$/, '').trim();
      const word = /^\s*(\w+)/.exec(directive)?.[1];
      if (word === 'if') pp.push({ keep: true, taken: true });
      else if (word === 'elif' || word === 'else') { if (pp.length) pp[pp.length - 1].keep = false; }
      else if (word === 'endif') pp.pop();
      i = end;
      continue;
    }
    lineStart = false;
    if (ch === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n' && text[i] !== '\r') i += 1; continue; }
    if (ch === '/' && text[i + 1] === '*') {
      const startLine = line;
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) { newline(text[i]); i += 1; }
      if (i >= n) errors.push({ line: startLine, message: 'Unterminated block comment.' });
      i += 2;
      continue;
    }
    // String and character literals, in all prefix forms.
    const literal = literalAt(i);
    if (literal) {
      const start = i, startLine = line;
      if (scanLiteral(literal.prefix, literal.quote)) {
        if (!skipping()) push({ type: 'literal', value: '', line: startLine, start });
        continue;
      }
      errors.push({ line: startLine, message: 'Unterminated string or character literal.' });
      i = n;
      break;
    }
    if (ch === '@' && ID_START.test(text[i + 1] || '')) { i += 1; continue; } // verbatim identifier prefix
    if (ID_START.test(ch) || (ch === '\\' && text[i + 1] === 'u')) {
      const start = i;
      while (i < n && (ID_PART.test(text[i]))) i += 1;
      if (i === start) { i += 1; continue; }
      if (!skipping()) push({ type: 'id', value: text.slice(start, i), line, start });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] || ''))) {
      while (i < n && /[0-9A-Za-z_.]/.test(text[i]) && !(text[i] === '.' && !/[0-9]/.test(text[i + 1] || ''))) i += 1;
      if (!skipping()) push({ type: 'number', value: '', line, start: i });
      continue;
    }
    if (ch === ':' && text[i + 1] === ':') { if (!skipping()) push({ type: 'punct', value: '::', line, start: i }); i += 2; continue; }
    if (ch === '=' && text[i + 1] === '>') { if (!skipping()) push({ type: 'punct', value: '=>', line, start: i }); i += 2; continue; }
    if (ch === '?' && text[i + 1] === '.') { if (!skipping()) push({ type: 'punct', value: '?.', line, start: i }); i += 2; continue; }
    if (!skipping()) push({ type: 'punct', value: ch, line, start: i });
    i += 1;
  }
  if (pp.length) errors.push({ line, message: 'Unterminated #if directive.' });
  return { tokens, errors };

  // Literal prefix and opening quote at position p. Raw (""") strings cannot be
  // verbatim, so @""" is a verbatim string starting with an escaped quote.
  function literalAt(p) {
    const m = /^(\$+@?|@\$+|@)?("""|"|')/.exec(text.slice(p, p + 8));
    if (!m) return null;
    const prefix = m[1] || '';
    const quote = prefix.includes('@') && m[2] === '"""' ? '"' : m[2];
    if (quote === "'" && prefix) return null;
    return { prefix, quote };
  }

  // Advances i past one literal starting at i. Returns false when unterminated.
  function scanLiteral(prefix, quote) {
    const dollars = (prefix.match(/\$/g) || []).length;
    const verbatim = prefix.includes('@');
    i += prefix.length;
    if (quote === "'") {
      i += 1;
      while (i < n && text[i] !== "'") { if (text[i] === '\\') i += 1; if (text[i] === '\n' || text[i] === '\r') return false; i += 1; }
      if (i >= n) return false;
      i += 1;
      return true;
    }
    if (quote === '"""') {
      let count = 0;
      while (text[i] === '"') { count += 1; i += 1; }
      while (i < n) {
        if (text[i] === '"') {
          let run = 0;
          while (text[i] === '"') { run += 1; i += 1; }
          if (run >= count) return true;
          continue;
        }
        if (dollars && text[i] === '{') {
          let braces = 0;
          while (text[i] === '{') { braces += 1; i += 1; }
          if (braces >= dollars) { if (!skipHole('}', dollars)) return false; }
          continue;
        }
        newline(text[i]);
        i += 1;
      }
      return false;
    }
    i += 1; // opening quote
    while (i < n) {
      const c = text[i];
      if (c === '"') {
        if (verbatim && text[i + 1] === '"') { i += 2; continue; }
        i += 1;
        return true;
      }
      if (!verbatim && c === '\\') { i += 2; continue; }
      if (dollars && c === '{') {
        if (text[i + 1] === '{') { i += 2; continue; }
        i += 1;
        if (!skipHole('}', 1)) return false;
        continue;
      }
      if (!verbatim && (c === '\n' || c === '\r')) return false;
      newline(c);
      i += 1;
    }
    return false;
  }

  // Skips an interpolation hole, including nested literals and braces.
  function skipHole(close, count) {
    let depth = 0;
    while (i < n) {
      const c = text[i];
      const nested = literalAt(i);
      if (nested) { if (!scanLiteral(nested.prefix, nested.quote)) return false; continue; }
      if (c === '{') depth += 1;
      else if (c === '}') {
        if (depth === 0) {
          let run = 0;
          while (text[i] === '}' && run < count) { run += 1; i += 1; }
          return true;
        }
        depth -= 1;
      }
      newline(c);
      i += 1;
    }
    return false;
  }
}
