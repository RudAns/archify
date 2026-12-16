import fs from 'node:fs';
import { loadConfig, extractFacts } from '../../archify/modules/code-analysis/lib/analysis.mjs';
const [root, language] = process.argv.slice(2);
const facts = extractFacts(root, { language, config: loadConfig() }).facts;
const role = new Map(facts.files.map(f => [f.path, f.role]));
const src = facts.calls.filter(c => role.get(c.file) === 'source');
const b = src.filter(c => c.resolution !== 'unresolved');
const builtin = src.filter(c => c.reason === 'lua-builtin').length;
const texts = new Map(); const read = f => { if (!texts.has(f)) texts.set(f, fs.readFileSync(`${root}/${f}`, 'utf8').split(/\r?\n/)); return texts.get(f); };
let mismatch = 0; const bad = [];
for (const c of b) {
  const text = read(c.file).slice(c.line - 1, c.endLine).join('\n');
  const seg = text.slice(c.column - 1);
  const callee = (seg.match(/^[\w.:?\s<>,\[\]]*?(\w+)\s*(?:<[^()]*>)?\s*[("{']/) || [])[1];
  const name = c.target.name.replace(/\.get$|\.set$/, '');
  if (callee !== name) { mismatch++; if (bad.length < 5) bad.push(`${c.file}:${c.line} ${seg.slice(0, 60)} -> ${c.target.name}`); }
}
const pick = b.sort(() => Math.random() - 0.5).slice(0, 8).map(c => `${c.file}:${c.line}  ${read(c.file)[c.line - 1].trim().slice(0, 70)}  =>  ${c.target.file}:${c.target.line} ${c.target.name}`);
console.log(JSON.stringify({ root: root.split('/').pop(), language, productCalls: src.length, productBound: b.length, pct: +(100 * b.length / src.length).toFixed(1), pctNoBuiltin: builtin ? +(100 * b.length / (src.length - builtin)).toFixed(1) : undefined, nameMismatch: mismatch, bad }));
console.log(pick.join('\n'));
