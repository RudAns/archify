import { loadConfig, extractFacts } from '../../archify/modules/code-analysis/lib/analysis.mjs';
const [root, language, extra] = process.argv.slice(2);
const t0 = Date.now();
const config = { ...loadConfig(), ...(extra ? JSON.parse(extra) : {}) };
const facts = extractFacts(root, { language, config }).facts;
const ms = Date.now() - t0;
const calls = facts.calls || [];
const bound = calls.filter(c => c.resolution !== 'unresolved');
const reasons = {};
for (const c of calls) if (c.resolution === 'unresolved') reasons[c.reason] = (reasons[c.reason] || 0) + 1;
const builtin = reasons['lua-builtin'] || 0;
const src = facts.files.filter(f => f.role === 'source').length;
const imports = facts.imports || [];
console.log(JSON.stringify({ root: root.split('/').pop(), language, ms, files: facts.files.length, sourceFiles: src, parseErrors: (facts.parse_errors || []).length,
  layout: facts.languageScope?.layout, assemblies: facts.languageScope?.assemblies?.length ?? facts.languageScope?.assemblyCount,
  imports: imports.length, resolvedImports: imports.filter(i => i.resolved).length, functions: facts.functions?.length,
  calls: calls.length, bound: bound.length, pct: +(100 * bound.length / calls.length).toFixed(1), pctNoBuiltin: builtin ? +(100 * bound.length / (calls.length - builtin)).toFixed(1) : undefined,
  reasons }));
