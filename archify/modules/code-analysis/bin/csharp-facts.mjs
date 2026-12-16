#!/usr/bin/env node
// Standalone C# fact export, independent of the rest of the analysis pipeline:
//   node bin/csharp-facts.mjs <root> [--config analysis.config.json] [--out facts.json]
// Writes the same schema-checked raw facts the adapter returns, so an outside
// tool (or a future external-evidence import) can consume C# dependencies
// without running a full check.
import fs from 'node:fs';
import { loadConfig } from '../lib/analysis.mjs';
import { factsSnapshotId } from '../lib/snapshot.mjs';
import { schemaErrors } from '../schemas/index.mjs';
import { fail } from '../core/index.mjs';
import * as csharp from '../extract/csharp/index.mjs';

const args = process.argv.slice(2);
const value = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
const root = args.find((arg, i) => !arg.startsWith('--') && !['--config', '--out'].includes(args[i - 1]));
if (!root) { process.stderr.write('usage: csharp-facts.mjs <root> [--config file] [--out facts.json]\n'); process.exit(2); }
// Same steps as extractFacts, without the other-language inventory: that walks
// the whole tree (including Unity's Library/) and dominates time on big projects.
const facts = csharp.extract(root, loadConfig(value('--config') || undefined));
facts.repository.snapshotId = factsSnapshotId(facts);
const errors = schemaErrors('raw-facts', facts);
if (errors.length) fail('extract/schema-invalid', 'Extractor output violates raw-facts.schema.json.', { evidence: { errors: errors.slice(0, 20) } });
const json = `${JSON.stringify(facts, null, 2)}\n`;
if (value('--out')) fs.writeFileSync(value('--out'), json); else process.stdout.write(json);
