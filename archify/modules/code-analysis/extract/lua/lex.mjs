// A small Lua 5.1-5.4 lexer: identifiers, keywords, punctuation and string
// literals (whose text is kept, for require/dofile specifiers). Comments and
// long brackets are skipped. Nothing is evaluated.
export function lex(text) {
  const tokens = [], errors = [];
  let i = 0, line = 1;
  const n = text.length;
  const nl = c => { if (c === '\n') line += 1; else if (c === '\r' && text[i + 1] !== '\n') line += 1; };
  // Long bracket [==[ ... ]==] starting at i; returns its content or null.
  const longBracket = () => {
    const m = /^\[(=*)\[/.exec(text.slice(i, i + 64));
    if (!m) return null;
    const close = `]${m[1]}]`;
    const start = i + m[0].length;
    const end = text.indexOf(close, start);
    const body = text.slice(start, end < 0 ? n : end);
    // Same line breaks as everywhere else: \r\n, \n and a lone \r.
    line += (body.match(/\r\n?|\n/g) || []).length;
    i = end < 0 ? n : end + close.length;
    return { body, closed: end >= 0 };
  };
  if (text.startsWith('#!')) { while (i < n && text[i] !== '\n') i += 1; }
  while (i < n) {
    const c = text[i];
    if (c === '\n' || c === '\r') { nl(c); i += 1; continue; }
    if (c === ' ' || c === '\t' || c === '\f' || c === '\v' || c === '﻿') { i += 1; continue; }
    if (c === '-' && text[i + 1] === '-') {
      i += 2;
      const startLine = line;
      if (text[i] === '[' && /^\[=*\[/.test(text.slice(i, i + 64))) { if (!longBracket().closed) errors.push({ line: startLine, message: 'Unterminated long comment.' }); continue; }
      while (i < n && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (c === '[' && /^\[=*\[/.test(text.slice(i, i + 64))) {
      const startLine = line, start = i;
      const lb = longBracket();
      if (!lb.closed) errors.push({ line: startLine, message: 'Unterminated long string.' });
      tokens.push({ type: 'string', value: lb.body.replace(/^\r?\n/, ''), line: startLine, start, end: i });
      continue;
    }
    if (c === '"' || c === "'") {
      const startLine = line, start = i;
      let value = '';
      i += 1;
      let closed = false;
      while (i < n) {
        const d = text[i];
        if (d === c) { closed = true; i += 1; break; }
        if (d === '\\') {
          const e = text[i + 1];
          if (e === 'z') { i += 2; while (i < n && /\s/.test(text[i])) { nl(text[i]); i += 1; } continue; }
          if (e === '\n' || e === '\r') { line += 1; value += '\n'; i += (e === '\r' && text[i + 2] === '\n') || (e === '\n' && text[i + 2] === '\r') ? 3 : 2; continue; }
          value += { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'" }[e] ?? e;
          i += 2;
          continue;
        }
        if (d === '\n' || d === '\r') break;
        value += d;
        i += 1;
      }
      if (!closed) { errors.push({ line: startLine, message: 'Unterminated string.' }); }
      tokens.push({ type: 'string', value, line: startLine, start, end: i });
      continue;
    }
    if (/[A-Za-z_\u0080-￿]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_\u0080-￿]/.test(text[i])) i += 1;
      tokens.push({ type: 'id', value: text.slice(start, i), line, start, end: i });
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(text[i + 1] || ''))) {
      const start = i;
      while (i < n && /[0-9A-Za-z_.]/.test(text[i])) {
        if ((text[i] === 'e' || text[i] === 'E' || text[i] === 'p' || text[i] === 'P') && (text[i + 1] === '-' || text[i + 1] === '+')) i += 1;
        i += 1;
      }
      tokens.push({ type: 'number', value: '', line, start, end: i });
      continue;
    }
    const three = text.slice(i, i + 3);
    const two = text.slice(i, i + 2);
    const op = three === '...' ? three : ['==', '~=', '<=', '>=', '..', '::', '//', '<<', '>>'].includes(two) ? two : c;
    tokens.push({ type: 'punct', value: op, line, start: i, end: i + op.length });
    i += op.length;
  }
  return { tokens, errors };
}
