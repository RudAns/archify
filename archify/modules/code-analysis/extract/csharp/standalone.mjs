#!/usr/bin/env node
// Standalone C# fact export, independent of the rest of the analysis pipeline:
//   node extract/csharp/standalone.mjs <root> [--config analysis.config.json] [--out facts.json]
// Writes the same schema-checked raw facts the adapter returns, so an outside
// tool (or a future external-evidence import) can consume C# dependencies
// without running a full check.
import fs from 'node:fs';
import { loadConfig, extractFacts } from '../../lib/analysis.mjs';

const args = process.argv.slice(2);
const value = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
const root = args.find((arg, i) => !arg.startsWith('--') && !['--config', '--out'].includes(args[i - 1]));
if (!root) { process.stderr.write('usage: standalone.mjs <root> [--config file] [--out facts.json]\n'); process.exit(2); }
const { facts } = extractFacts(root, { language: 'csharp', config: loadConfig(value('--config') || undefined) });
const json = `${JSON.stringify(facts, null, 2)}\n`;
if (value('--out')) fs.writeFileSync(value('--out'), json); else process.stdout.write(json);
