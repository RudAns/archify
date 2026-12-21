import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, extractFacts, buildGraph, evaluateGraph } from '../lib/analysis.mjs';
import { selectAdapter } from '../extract/index.mjs';
import { lex } from '../extract/csharp/lex.mjs';
import { scanFile } from '../extract/csharp/scan.mjs';

function fixture(t, sources) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'analysis-csharp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}
const capture = (root, overrides = {}) => extractFacts(root, { language: 'csharp', config: { ...loadConfig(), ...overrides } }).facts;
const edges = facts => facts.imports.filter(i => i.resolved).map(i => `${i.from} -> ${i.to} (${i.specifier})`).sort();

test('csharp: lexer skips comments, every string form, and later #if branches', () => {
  const source = [
    'using System; // class Fake {}',
    '/* class Hidden { } */',
    'class A { string a = @"x""}"; string b = $"{new B()}}}"; char c = \'{\';',
    '  string r = """',
    '   raw "class X {}"',
    '   """;',
    '#if FOO',
    'class C : D {',
    '#else',
    'class C : E {',
    '#endif',
    '} }',
  ].join('\n');
  const { tokens, errors } = lex(source);
  assert.deepEqual(errors, []);
  const ids = tokens.filter(t => t.type === 'id').map(t => t.value);
  assert.ok(!ids.includes('Fake') && !ids.includes('Hidden') && !ids.includes('X') && !ids.includes('E'));
  assert.deepEqual(scanFile(source).types.map(t => t.key), ['A', 'A.C']);
  assert.equal(tokens.find(t => t.value === 'C').line, 8);
});

test('csharp: scanner records namespaces, nested/generic/partial types and using forms', () => {
  const scanned = scanFile([
    'global using Sys = System.Text;',
    'using static Game.Util.MathX;',
    'namespace Game.Core {',
    '  public partial class Player<T> : Base, IHit { class Inner {} public delegate void Hit(Enemy e); }',
    '  public record struct P2(int X);',
    '  interface IThing<T, U> where T : class, new() {}',
    '}',
    'namespace Tools;',
    'enum Kind { A, B }',
  ].join('\n'));
  assert.deepEqual(scanned.types.map(t => [t.key, t.partial]), [
    ['Game.Core.Player`1', true], ['Game.Core.Player.Inner', false], ['Game.Core.Player.Hit', false],
    ['Game.Core.P2', false], ['Game.Core.IThing`2', false], ['Tools.Kind', false],
  ]);
  assert.deepEqual(scanned.usings.map(u => [u.kind, u.alias, u.target, u.global]), [
    ['alias', 'Sys', 'System.Text', true], ['static', null, 'Game.Util.MathX', false],
  ]);
  assert.deepEqual(scanned.namespaces.sort(), ['Game', 'Game.Core', 'Tools']);
});

test('csharp: .NET projects resolve through namespaces, usings, aliases and ProjectReference', t => {
  const root = fixture(t, {
    'App.sln': '',
    'src/App/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="..\\Core\\Core.csproj" /></ItemGroup></Project>',
    'src/App/Program.cs': 'using Acme.Core;\nusing Models = Acme.Core.Models;\nusing System.Linq;\nnamespace Acme.App;\nclass Program { static void Main() { var s = new Service(); Models.User u = null; Helper.Run(); } }\n',
    'src/App/Helper.cs': 'namespace Acme.App { static class Helper { public static void Run() {} } }\n',
    'src/App/MainForm.Designer.cs': 'namespace Acme.App { partial class MainForm { } }\n',
    'src/App/MainForm.cs': 'namespace Acme.App { partial class MainForm { Helper h; } }\n',
    'src/App/obj/Debug/App.AssemblyInfo.cs': 'class Ignored {}',
    'src/Core/Core.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
    'src/Core/Service.cs': 'namespace Acme.Core { public class Service { Models.User owner; } }\n',
    'src/Core/Models/User.cs': 'namespace Acme.Core.Models { public class User { Acme.App.Program p; } }\n',
  });
  const facts = capture(root);
  assert.equal(facts.repository.language, 'csharp');
  assert.deepEqual(edges(facts), [
    'src/App/MainForm.cs -> src/App/Helper.cs (Acme.App.Helper)',
    'src/App/Program.cs -> src/App/Helper.cs (Acme.App.Helper)',
    'src/App/Program.cs -> src/Core/Models/User.cs (Acme.Core.Models.User)',
    'src/App/Program.cs -> src/Core/Service.cs (Acme.Core.Service)',
    'src/Core/Models/User.cs -> src/App/Program.cs (Acme.App.Program)',
    'src/Core/Service.cs -> src/Core/Models/User.cs (Acme.Core.Models.User)',
  ]);
  assert.ok(!facts.files.some(f => f.path.includes('/obj/')));
  assert.equal(facts.files.find(f => f.path.endsWith('MainForm.Designer.cs')).role, 'generated');
  assert.equal(facts.unresolved.external, 1); // System.Linq
  const scope = facts.languageScope;
  assert.equal(scope.layout, 'dotnet');
  assert.deepEqual(scope.assemblies.map(a => [a.name, a.references, a.files]), [['App', ['Core'], 4], ['Core', [], 2]]);
  // Core does not reference App: the edge is kept and reported.
  assert.deepEqual(scope.crossAssemblyReferences.map(r => [r.from, r.specifier, r.toAssemblies]), [['src/Core/Models/User.cs', 'Acme.App.Program', ['App']]]);
  assert.deepEqual(scope.multiFileTypes, [{ type: 'Acme.App.MainForm', files: ['src/App/MainForm.Designer.cs', 'src/App/MainForm.cs'], partial: true }]);
  const graph = buildGraph(facts, loadConfig());
  evaluateGraph(graph, loadConfig(), facts);
});

test('csharp: Unity layout uses asmdef, GUID references and predefined assemblies', t => {
  const root = fixture(t, {
    'ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 2022.3.0f1\n',
    'Assembly-CSharp.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
    'Library/PackageCache/x/Cached.cs': 'class Cached {}',
    'Assets/Plugins/Json/Json.cs': 'public static class Json { }',
    'Assets/Scripts/Game/Game.asmdef': '{ "name": "Game", "references": ["GUID:abc123"] }',
    'Assets/Scripts/Game/Player.cs': 'using UnityEngine;\nusing Fw;\npublic class Player : MonoBehaviour { Timer t; }\n',
    'Assets/Scripts/Framework/Framework.asmdef': '{ "name": "Framework" }',
    'Assets/Scripts/Framework/Framework.asmdef.meta': 'fileFormatVersion: 2\nguid: abc123\n',
    'Assets/Scripts/Framework/Timer.cs': 'namespace Fw { public class Timer { } }\n',
    'Assets/Scripts/Loose/Boot.cs': 'class Boot { Player p; Fw.Timer t; void A() { Json.ToString(); } }\n',
    'Assets/Scripts/Loose/Editor/BootEditor.cs': 'class BootEditor { Boot b; }\n',
    'Packages/com.acme.tools/Runtime/Tools.asmdef': '{ "name": "Acme.Tools", "autoReferenced": false }',
    'Packages/com.acme.tools/Runtime/Tool.cs': 'namespace Acme.Tools { class Tool { } }\n',
    'Assets/Scripts/Framework/Editor/FwEditor.asmdef': '{ "name": "Framework.Editor", "references": ["Framework"], "includePlatforms": ["Editor"] }',
    'Assets/Scripts/Framework/Editor/TimerInspector.cs': 'namespace Fw.EditorTools { class TimerInspector { Timer t; Acme.Tools.Tool x; } }\n',
  });
  const facts = capture(root);
  assert.ok(!facts.files.some(f => f.path.startsWith('Library/')));
  const scope = facts.languageScope;
  assert.equal(scope.layout, 'unity');
  const byName = Object.fromEntries(scope.assemblies.map(a => [a.name, a]));
  assert.deepEqual(byName.Game.references, ['Framework']);
  assert.equal(byName['Assembly-CSharp'].files, 1);
  assert.equal(byName['Assembly-CSharp-Editor'].files, 1);
  assert.equal(byName['Assembly-CSharp-firstpass'].files, 1);
  assert.equal(byName['Acme.Tools'].files, 1);
  assert.ok(!byName['Assembly-CSharp'].references.includes('Acme.Tools'));
  assert.ok(!byName['Assembly-CSharp'].references.includes('Framework.Editor'));
  assert.ok(byName['Assembly-CSharp-Editor'].references.includes('Framework.Editor'));
  assert.equal(byName['Framework.Editor'].files, 1);
  assert.deepEqual(edges(facts), [
    'Assets/Scripts/Framework/Editor/TimerInspector.cs -> Assets/Scripts/Framework/Timer.cs (Fw.Timer)',
    'Assets/Scripts/Framework/Editor/TimerInspector.cs -> Packages/com.acme.tools/Runtime/Tool.cs (Acme.Tools.Tool)',
    'Assets/Scripts/Game/Player.cs -> Assets/Scripts/Framework/Timer.cs (Fw.Timer)',
    'Assets/Scripts/Loose/Boot.cs -> Assets/Plugins/Json/Json.cs (Json)',
    'Assets/Scripts/Loose/Boot.cs -> Assets/Scripts/Framework/Timer.cs (Fw.Timer)',
    'Assets/Scripts/Loose/Boot.cs -> Assets/Scripts/Game/Player.cs (Player)',
    'Assets/Scripts/Loose/Editor/BootEditor.cs -> Assets/Scripts/Loose/Boot.cs (Boot)',
  ]);
  // Framework.Editor declares no reference to the package assembly (it may be
  // reached through a reference this index cannot see): kept and reported.
  assert.deepEqual(scope.crossAssemblyReferences.map(r => [r.fromAssembly, r.specifier]), [['Framework.Editor', 'Acme.Tools.Tool']]);
  evaluateGraph(buildGraph(facts, loadConfig()), loadConfig(), facts);
});

test('csharp: loose folders, ambiguity, generated globs and parse errors', t => {
  const root = fixture(t, {
    'A.cs': 'using N1; using N2;\nclass A { Dup d; Only o; }\n',
    'N1.cs': 'namespace N1 { class Dup {} class Only {} }',
    'N2.cs': 'namespace N2 { class Dup {} }',
    'Gen/Wrap.cs': 'class Wrap { A a; }',
    'Broken.cs': 'class Broken { void M() { var s = "unterminated; } }',
  });
  const facts = capture(root, { csharp: { generated: ['Gen/**'] } });
  assert.equal(facts.languageScope.layout, 'loose');
  assert.deepEqual(edges(facts), ['A.cs -> N1.cs (N1.Only)', 'Gen/Wrap.cs -> A.cs (A)']);
  assert.ok(facts.imports.some(i => !i.resolved && i.specifier === 'Dup'));
  assert.equal(facts.files.find(f => f.path === 'Gen/Wrap.cs').role, 'generated');
  assert.deepEqual(facts.parse_errors.map(e => e.path), ['Broken.cs']);
  assert.throws(() => capture(root, { csharp: { generated: 'Gen' } }), /csharp\.generated/);
});

test('csharp: automatic selection picks C# for a C#-only tree', t => {
  const root = fixture(t, { 'src/A.cs': 'class A {}' });
  assert.equal(selectAdapter(root, loadConfig()).id, 'csharp');
});

test('csharp: default inventory is unchanged; a tree with other supported sources keeps its language', t => {
  const root = fixture(t, { 'src/a.ts': 'export const a = 1;', 'Tools/B.cs': 'class B {}', 'scripts/x.lua': 'return 1' });
  assert.ok(!loadConfig().include.includes('**/*.cs'));
  assert.equal(selectAdapter(root, loadConfig()).id, 'ts');
  const lua = fixture(t, { 'Assets/A.cs': 'class A {}', 'Assets/B.cs': 'class B {}', 'Assets/C.cs': 'class C {}', 'Assets/D.cs': 'class D {}', 'Assets/E.cs': 'class E {}',
    'Assets/F.cs': 'class F {}', 'Assets/G.cs': 'class G {}', 'Assets/H.cs': 'class H {}', 'Assets/I.cs': 'class I {}', 'Lua/main.lua': 'require "x"' });
  assert.equal(selectAdapter(lua, loadConfig()).id, 'csharp');
});

test('csharp: standalone export writes schema-checked raw facts', async t => {
  const { spawnSync } = await import('node:child_process');
  const root = fixture(t, { 'A.cs': 'class A { B b; }', 'B.cs': 'class B {}' });
  const out = path.join(root, 'facts.json');
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/csharp-facts.mjs', import.meta.url)), root, '--out', out], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const facts = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(facts.repository.language, 'csharp');
  assert.deepEqual(edges(facts), ['A.cs -> B.cs (B)']);
});

test('csharp: functions and complexity feed the complexity rule', t => {
  const body = Array.from({ length: 26 }, (_, i) => `    if (x == ${i}) y++;`).join('\n');
  const root = fixture(t, {
    'Game.cs': `namespace G {\nclass Game {\n  public Game(int a) : base() { if (a > 0 && a < 9) { } }\n  public int Hp { get { return hp; } set { hp = value < 0 ? 0 : value; } }\n  public int Max => hp ?? 1;\n  void Big(int x) {\n${body}\n    int Local(int q) { foreach (var i in q) { } return 0; }\n  }\n}}\n`,
  });
  const facts = capture(root);
  const rows = Object.fromEntries(facts.functions.map(fn => [fn.qualname, [fn.syntaxKind, fn.complexity, fn.nesting]]));
  assert.deepEqual(rows, {
    'Game.Game': ['constructor', 3, 1], 'Game.Hp.get': ['accessor', 1, 0], 'Game.Hp.set': ['accessor', 2, 0],
    'Game.Max.get': ['accessor', 2, 0], 'Game.Big': ['method', 27, 0], 'Game.Big.Local': ['localFunction', 2, 1],
  });
  const findings = evaluateGraph(buildGraph(facts, loadConfig()), loadConfig(), facts);
  const complex = findings.diagnostics.filter(f => f.code === 'complexity/function');
  assert.equal(complex.length, 1);
  assert.equal(complex[0].severity, 'warning');
});

test('csharp: field-test regressions (shadowing, outside files, GBK, verbatim quotes, #if, duplicate asmdef)', t => {
  const gbk = Buffer.concat([Buffer.from('// '), Buffer.from([0xc4, 0xe3, 0xba, 0xc3]), Buffer.from('\nclass Legacy { Helper h; }\n')]);
  const root = fixture(t, {
    'ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 2021.3.0f1\n',
    // A stand-in Mathf outside Assets/ must not capture UnityEngine.Mathf uses.
    'docs/Smoke.cs': 'public static class Mathf { }\n',
    'Tools/Side/Side.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
    'Tools/Side/Tool.cs': 'class Tool { }',
    // An unreferenced assembly's Mathf must not hide UnityEngine's either.
    'Assets/Fake/Fake.asmdef': '{ "name": "Fake", "autoReferenced": false }',
    'Assets/Fake/Mathf.cs': 'public static class Mathf { }\n',
    'Assets/Dup/A/Dup.asmdef': '{ "name": "Dup" }',
    'Assets/Dup/B/Dup.asmdef': '{ "name": "Dup" }',
    'Assets/Scripts/Helper.cs': 'public class Helper { }\n',
    'Assets/Scripts/Mover.cs': 'using UnityEngine;\nclass Mover { float f = Mathf.Abs(1); string s = @"""quoted"""; Helper h;\n#if UNITY_EDITOR\n  Inspector i;\n#endif\n}\n',
    'Assets/Scripts/Editor/Inspector.cs': 'class Inspector { }\n',
  });
  fs.writeFileSync(path.join(root, 'Assets/Scripts/Legacy.cs'), gbk);
  const facts = capture(root);
  const scope = facts.languageScope;
  assert.equal(facts.parse_errors, undefined);
  assert.ok(!facts.files.some(f => !f.path.startsWith('Assets/')));
  assert.deepEqual(scope.outsideProjectFiles, { count: 2, folders: [{ folder: 'docs', count: 1 }, { folder: 'Tools', count: 1 }] });
  assert.deepEqual(scope.legacyEncodingFiles, ['Assets/Scripts/Legacy.cs']);
  assert.match(facts.files.find(f => f.path === 'Assets/Scripts/Legacy.cs').sourceText, /你好/);
  assert.deepEqual(edges(facts), [
    'Assets/Scripts/Legacy.cs -> Assets/Scripts/Helper.cs (Helper)',
    'Assets/Scripts/Mover.cs -> Assets/Scripts/Helper.cs (Helper)',
  ]);
  // Runtime code cannot compile against editor code, even under #if UNITY_EDITOR.
  assert.ok(!facts.imports.some(i => i.specifier === 'Inspector' && i.resolved));
  assert.deepEqual(scope.crossAssemblyReferences, []);
  assert.ok(scope.diagnostics.some(d => /Duplicate assembly name Dup/.test(d.message)));
});

test('csharp: #if shims and XAttribute matching do not capture well-known or plain names', t => {
  const root = fixture(t, {
    'ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 2021.3.0f1\n',
    'Assets/Editor/Shim/Legacy.cs': '#if UNITY_4_7\npublic static class Debug { }\n#endif\n',
    'Assets/Editor/Tool.cs': 'using UnityEngine;\nclass Tool { void M() { Debug.Log(1); } }\n',
    'Assets/Plugins/Ext/UnityEngine.Extra.cs': 'namespace UnityEngine { public static class ExtraUtil { } }\n',
    'Assets/Scripts/Attrs.cs': 'using System;\npublic class ColorAttribute : Attribute { }\npublic class TagAttribute : Attribute { }\n',
    'Assets/Scripts/Use.cs': 'using UnityEngine;\n[Tag]\nclass Use { [Color, Tag] int a; Color c = Color.red; void M() { Debug.Log(1); ExtraUtil.X(); var x = arr[Tag]; } }\n',
  });
  const facts = capture(root);
  assert.deepEqual(edges(facts), [
    'Assets/Scripts/Use.cs -> Assets/Plugins/Ext/UnityEngine.Extra.cs (UnityEngine.ExtraUtil)',
    'Assets/Scripts/Use.cs -> Assets/Scripts/Attrs.cs (ColorAttribute)',
    'Assets/Scripts/Use.cs -> Assets/Scripts/Attrs.cs (TagAttribute)',
  ]);
});

test('csharp: files inside a well-known namespace keep its types protected from #if shims', t => {
  const root = fixture(t, {
    'Assets/Editor/Legacy.cs': '#if UNITY_4_7\npublic static class Debug { }\n#endif\n',
    'Assets/Editor/Render.cs': 'namespace UnityEngine.Rendering { class Render { void M() { Debug.Log(1); } } }\n',
  });
  assert.deepEqual(edges(capture(root)), []);
});

test('csharp: enum members and System.Diagnostics.Debug are not matched to an in-tree Debug type', t => {
  const root = fixture(t, {
    'Shim.cs': '#if OLD_UNITY\npublic static class Debug { }\n#endif\n',
    'Kinds.cs': 'enum LogKind { Info, Debug = 2, Error }\n',
    'Build.cs': 'using System.Diagnostics;\nnamespace Tools { class Build { void M() { Debug.Assert(true); } } }\n',
    'Real.cs': 'class Real { Debug d; }\n',
  });
  // Kinds.cs declares a member, not a reference; Build.cs means System.Diagnostics.Debug.
  // Without an imported namespace the (conditional) shim is still the only candidate.
  assert.deepEqual(edges(capture(root)), ['Real.cs -> Shim.cs (Debug)']);
});

test('csharp: field-test regressions 2 (Samples~ copies, member names, impossible Unity references, cycle severity)', t => {
  const asmdef = (name, refs = [], extra = {}) => JSON.stringify({ name, references: refs, ...extra });
  const root = fixture(t, {
    'ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 2021.3.0f1',
    // A package sample shipped under Samples~ is ignored by Unity; its imported copy is analyzed.
    'Packages/com.x.splines/Runtime/Splines.asmdef': asmdef('X.Splines'),
    'Packages/com.x.splines/Runtime/Spline.cs': 'namespace X { public class Spline {} }',
    'Packages/com.x.splines/Samples~/Demo/Demo.asmdef': asmdef('X.Splines.Demo', ['X.Splines']),
    'Packages/com.x.splines/Samples~/Demo/Road.cs': 'namespace X.Demo { class Road { X.Spline s; } }',
    'Assets/Samples/Demo/Demo.asmdef': asmdef('X.Splines.Demo', ['X.Splines']),
    'Assets/Samples/Demo/Road.cs': 'namespace X.Demo { class Road { X.Spline s; } }',
    // Global project types named like members elsewhere.
    'Assets/Script/Asset.cs': 'public class Asset {}',
    'Assets/Script/Error.cs': 'public class Error {}',
    'Assets/Script/Game.cs': 'public class Game { Tool t; }',
    'Assets/Script/Editor/Tool.cs': 'public class Tool { Game g; Menu m; }',
    'Assets/Editor/Menu.cs': 'public class Menu { Game g; Tool t; }',
    'Packages/com.y.build/Runtime/Build.asmdef': asmdef('Y.Build'),
    'Packages/com.y.build/Runtime/Entry.cs': 'namespace Y { public class Entry { public int Asset; public string Error = ""; public Entry Self { get; } void M(Entry Asset) {} } }',
    // An asmdef cannot see Assembly-CSharp, nor runtime code editor code.
    'Packages/com.y.build/Runtime/Uses.cs': 'namespace Y { class Uses { Game g; Menu m; Sdk.Bridge b; } }',
    // A project asmdef is reachable only through a declared reference.
    'Assets/Sdk/Sdk.asmdef': asmdef('Sdk'),
    'Assets/Sdk/Bridge.cs': 'namespace Sdk { public class Bridge {} }',
  });
  const facts = capture(root);
  assert.ok(!facts.files.some(f => f.path.includes('Samples~')));
  const all = edges(facts);
  assert.ok(all.includes('Assets/Samples/Demo/Road.cs -> Packages/com.x.splines/Runtime/Spline.cs (X.Spline)'), all.join('\n'));
  assert.ok(!all.some(e => e.startsWith('Packages/com.y.build/')), all.join('\n'));
  assert.ok(!facts.languageScope.diagnostics.some(d => /Duplicate/.test(d.message)));
  // The Script <-> Script/Editor folder cycle lives inside one assembly; C# compiles it.
  const findings = evaluateGraph(buildGraph(facts, loadConfig()), loadConfig(), facts);
  const cycles = findings.diagnostics.filter(f => f.code === 'coupling/cycle');
  assert.ok(cycles.length >= 1 && cycles.every(f => f.severity === 'warning'), JSON.stringify(cycles.map(c => [c.severity, c.message])));
});

test('csharp: calls bind bare, this., local-function and qualified static calls by argument count', async t => {
  const root = fixture(t, {
    'Util.cs': '﻿namespace G {\r\n  public static class Util {\r\n    public static int Add(int a, int b = 1) => a + b;\r\n    public static int Twice(int a) => a * 2;\r\n    public static int Twice(int a, int b) => a * b;\r\n  }\r\n}\r\n',
    'Game.cs': [
      'namespace G {',
      '  partial class Game {',
      '    int hp;',
      '    void Tick() {',
      '      Heal(1);',
      '      this.Heal(2);',
      '      Util.Add(1);',
      '      Util.Twice(3);',
      '      Util.Twice(3, 4, 5);',
      '      int Local(int q) => q;',
      '      Local(4);',
      '      enemy.Hit();',
      '      GetComponent<Body>().Move();',
      '      Missing();',
      '      var x = new Game();',
      '      Shared(1);',
      '    }',
      '    void Shared(int a) {}',
      '    void Shared(int a, int b) {}',
      '    void Shared(string a) {}',
      '  }',
      '}',
    ].join('\n'),
    'Game.Heal.cs': 'namespace G { partial class Game { void Heal(int amount) { hp += amount; } } }',
  });
  const facts = capture(root);
  assert.equal(facts.callModel, 'csharp-source-lexical-v1');
  const rows = facts.calls.filter(c => c.file === 'Game.cs').map(c => [c.line, c.column, c.resolution, c.target ? `${c.target.file}:${c.target.name}@${c.target.line}:${c.target.column}` : c.reason]);
  assert.deepEqual(rows, [
    [5, 7, 'csharp-source-method', 'Game.Heal.cs:Heal@1:41'],
    [6, 12, 'csharp-source-method', 'Game.Heal.cs:Heal@1:41'],
    [7, 7, 'csharp-source-method', 'Util.cs:Add@3:23'],
    [8, 7, 'csharp-source-method', 'Util.cs:Twice@4:23'],
    [9, 7, 'unresolved', 'no-local-function-binding'],
    [11, 7, 'csharp-source-method', 'Game.cs:Local@10:11'],
    [12, 7, 'unresolved', 'unsupported-callee'],
    [13, 7, 'unresolved', 'no-local-function-binding'],
    [13, 28, 'unresolved', 'unsupported-callee'],
    [14, 7, 'unresolved', 'no-local-function-binding'],
    [16, 7, 'unresolved', 'ambiguous-binding'],
  ]);
  // Function source ranges match the captured text (BOM and CRLF included).
  const add = facts.functions.find(f => f.file === 'Util.cs' && f.name === 'Add');
  const text = facts.files.find(f => f.path === 'Util.cs').sourceText;
  const lines = text.split(/\r\n?|\n/);
  assert.equal(lines[add.sourceRange.line - 1].slice(add.sourceRange.column - 1, add.sourceRange.column + 2), 'Add');
  // The question reader accepts the model and navigates to fresh targets.
  const { buildQuestion } = await import('../lib/explain.mjs');
  const calls = buildQuestion({ root, entry: 'Game.cs', facts, question: 'What does Tick call?', symbol: 'Game.Tick' }).calls;
  assert.equal(calls.coverage, 'available', calls.reason);
  assert.equal(calls.total, 11);
  const heal = calls.records.find(r => r.fact.target?.name === 'Heal');
  assert.equal(heal.targetNavigation.status, 'valid');
  assert.equal(calls.records.find(r => r.fact.target?.name === 'Add').targetNavigation.status, 'valid');
});

test('csharp: calls bind through declared value types, base classes, type arguments and extern methods', t => {
  const root = fixture(t, {
    'Lib.cs': [
      'using System.Runtime.InteropServices;',
      'namespace L {',
      '  public class Base { protected void Spawn(int n) {} public virtual void Tick() {} }',
      '  public class Enemy : Base { public void Hit(int d) {} public Enemy Next { get; set; } }',
      '  public class Mgr { public static Mgr Instance { get; } = new Mgr(); public void Run() {} }',
      '  public static class Native { [DllImport("x")] public static extern int lua_gettop(System.IntPtr L); }',
      '  public static class Check { public static T Get<T>(int i) => default; public static object Get(int i) => null; public static object Get(string s) => null; }',
      '}',
    ].join('\n'),
    'Game.cs': [
      'using L;',
      'class Game : Base {',
      '  Enemy target;',
      '  void Loop(Enemy other) {',
      '    target.Hit(1);',
      '    other.Hit(2);',
      '    var e = new Enemy();',
      '    e.Hit(3);',
      '    target.Next.Hit(4);',
      '    Mgr.Instance.Run();',
      '    Spawn(5);',
      '    Native.lua_gettop(default);',
      '    Check.Get<Enemy>(1);',
      '    Check.Get(1);',
      '    unknown.Hit(6);',
      '    target.Tick();',
      '    var n = target.Next;',
      '    n.Hit(7);',
      '    var m = Mgr.Instance;',
      '    m.Run();',
      '  }',
      '}',
    ].join('\n'),
  });
  const facts = capture(root);
  const rows = facts.calls.filter(c => c.file === 'Game.cs').map(c => [c.line, c.resolution === 'unresolved' ? c.reason : c.target.name]);
  assert.deepEqual(rows, [
    [5, 'Hit'], [6, 'Hit'], [8, 'Hit'], [9, 'Hit'], [10, 'Run'], [11, 'Spawn'], [12, 'lua_gettop'], [13, 'Get'],
    [14, 'ambiguous-binding'], [15, 'unsupported-callee'], [16, 'Tick'], [18, 'Hit'], [20, 'Run'],
  ]);
  assert.equal(facts.calls.find(c => c.file === 'Game.cs' && c.line === 13).target.line, 7);
  assert.ok(facts.functions.some(f => f.name === 'lua_gettop' && f.syntaxKind === 'externMethod'));
});

test('csharp: interface, abstract and null-conditional calls bind to declarations', async t => {
  const root = fixture(t, {
    'Api.cs': [
      'namespace S {',
      '  public interface ILibrary { Item Get(int id); void Save(Item item); }',
      '  public abstract class Job { public abstract void Run(); }',
      '  public class Item { public void Touch() {} }',
      '  public partial class Svc { partial void OnInit(); }',
      '}',
    ].join('\n'),
    'Svc.cs': [
      'namespace S {',
      '  public partial class Svc {',
      '    private readonly ILibrary _library;',
      '    Job job;',
      '    partial void OnInit() {}',
      '    void Handle(int id) {',
      '      var item = _library.Get(id);',
      '      job.Run();',
      '      _library?.Save(null);',
      '      OnInit();',
      '      item?.Touch();',
      '    }',
      '  }',
      '}',
    ].join('\n'),
  });
  const facts = capture(root);
  const rows = facts.calls.filter(c => c.file === 'Svc.cs').map(c => [c.line, c.resolution, c.target ? `${c.target.file}:${c.target.name}@${c.target.line}` : c.reason]);
  assert.deepEqual(rows, [
    [7, 'csharp-declared-method', 'Api.cs:Get@2'],
    [8, 'csharp-declared-method', 'Api.cs:Run@3'],
    [9, 'csharp-declared-method', 'Api.cs:Save@2'],
    [10, 'csharp-source-method', 'Svc.cs:OnInit@5'],
    [11, 'csharp-source-method', 'Api.cs:Touch@4'],
  ]);
  assert.deepEqual(facts.methodDeclarations.map(d => [d.name, d.kind]).sort(), [['Get', 'interfaceMethodDeclaration'], ['OnInit', 'methodDeclaration'], ['Run', 'methodDeclaration'], ['Save', 'interfaceMethodDeclaration']]);
  const { buildQuestion } = await import('../lib/explain.mjs');
  const calls = buildQuestion({ root, entry: 'Svc.cs', facts, question: 'What does Handle call?', symbol: 'Svc.Handle' }).calls;
  assert.equal(calls.records.find(r => r.fact.target?.name === 'Get').targetNavigation.status, 'valid');
});

test('csharp: .asmref folders join their target assembly; a managed method wins a tie with an extern import', t => {
  const root = fixture(t, {
    'ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 2022.3.0f1\n',
    'Assets/Core/Core.asmdef': '{ "name": "Core" }',
    'Assets/Core/Api.cs': [
      'using System.Runtime.InteropServices;',
      'namespace Core {',
      '  public static class Api {',
      '    [DllImport("native")] public static extern void push_bool(System.IntPtr L, bool b);',
      '    public static void push_bool(System.IntPtr L, int b) { }',
      '  }',
      '}',
    ].join('\n'),
    'Assets/Extra/Extra.asmref': '{ "reference": "Core" }',
    'Assets/Extra/Use.cs': 'namespace Core { class Use { void A() { Api.push_bool(default, true); } } }\n',
    'Assets/Orphan/Orphan.asmref': '{ "reference": "Missing" }',
    'Assets/Orphan/Lost.cs': 'class Lost { }\n',
  });
  const facts = capture(root);
  const byName = Object.fromEntries(facts.languageScope.assemblies.map(a => [a.name, a]));
  assert.equal(byName.Core.files, 2);
  assert.ok(facts.languageScope.diagnostics.some(d => d.file === 'Assets/Orphan/Orphan.asmref' && /not found/.test(d.message)));
  const call = facts.calls.find(c => c.file === 'Assets/Extra/Use.cs');
  assert.equal(call.resolution, 'csharp-source-method');
  assert.equal(call.target.line, 5);
});

test('csharp: calls through keyword aliases (string.IsNullOrEmpty) are recorded like System.String calls', t => {
  const root = fixture(t, {
    'A.cs': 'class A {\n  void M(string s) {\n    if (string.IsNullOrEmpty(s)) { }\n    var n = int.Parse(s);\n    System.String.IsNullOrEmpty(s);\n  }\n}\n',
  });
  const rows = capture(root).calls.map(c => [c.line, c.column, c.resolution, c.reason]);
  assert.deepEqual(rows, [[3, 9, 'unresolved', 'unsupported-callee'], [4, 13, 'unresolved', 'unsupported-callee'], [5, 5, 'unresolved', 'unsupported-callee']]);
});

test('csharp: legacy projects match Compile items case-insensitively and literally; Library is a cache only in Unity', t => {
  const root = fixture(t, {
    'Library/Lib.csproj': [
      '<Project ToolsVersion="15.0" xmlns="http://schemas.microsoft.com/developer/msbuild/2003">',
      '  <PropertyGroup><AssemblyName>Lib</AssemblyName></PropertyGroup>',
      '  <ItemGroup>',
      '    <Compile Include="Mail\\SmtpInfo.cs" />',
      '    <Compile Include="UI\\PageSelector{T}.cs" />',
      '    <Compile Include="Core.cs" />',
      '    <Compile Include="UI\\A%2AB.cs" />',
      '    <Compile Include="UI\\Page%7BU%7D.cs" />',
      '  </ItemGroup>',
      '</Project>',
    ].join('\n'),
    'Library/Mail/SMTPInfo.cs': 'namespace Lib { public class SmtpInfo { } }\n',
    'Library/UI/PageSelector{T}.cs': 'namespace Lib { public class PageSelector<T> { } }\n',
    'Library/Core.cs': 'namespace Lib { class Core { SmtpInfo s; PageSelector<int> p; } }\n',
    'Library/UI/AxB.cs': 'namespace Lib { class AxB { } }\n',
    'Library/UI/Page{U}.cs': 'namespace Lib { class PageU { } }\n',
  });
  const facts = capture(root);
  assert.equal(facts.files.filter(f => f.path.startsWith('Library/') && f.path.endsWith('.cs')).length, 5);
  // A%2AB.cs names the literal A*B.cs, so AxB.cs belongs to no project; %7B decodes to a literal brace.
  const lib = facts.languageScope.assemblies.find(a => a.name === 'Lib');
  assert.equal(lib.files, 4);
  assert.equal(facts.languageScope.crossAssemblyReferenceCount, 0);
});

test('csharp: calls inside a type with an external base class keep the binding and carry an uncertainty marker', t => {
  const root = fixture(t, {
    'Player.cs': 'using UnityEngine;\nclass Player : MonoBehaviour { void Update() { Move(1); } void Move(int x) { } }\n',
    'Buffer.cs': 'using System.IO;\nclass Buffer : MemoryStream { }\nclass Packet : Buffer { void Send() { Write(1); } void Write(int b) { } }\n',
    'Plain.cs': 'using System;\nclass Plain : IDisposable { public void Dispose() { Close(); } void Close() { } }\nclass Base { protected void Log() { } }\nclass Child : Base { void Run() { Log(); } }\n',
  });
  const calls = capture(root).calls;
  const call = name => calls.find(c => c.target?.name === name);
  assert.equal(calls.filter(c => c.resolution === 'csharp-source-method').length, 4, 'every call stays bound');
  assert.deepEqual(call('Move').uncertainty, { reason: 'external-base-overloads', base: 'MonoBehaviour' });
  assert.deepEqual(call('Write').uncertainty, { reason: 'external-base-overloads', base: 'MemoryStream' });
  assert.equal(call('Close').uncertainty, undefined, 'IName bases are taken as interfaces');
  assert.equal(call('Log').uncertainty, undefined, 'bases inside the analyzed source are visible');
});
