import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig, extractFacts, buildGraph, evaluateGraph } from '../lib/analysis.mjs';
import { selectAdapter } from '../extract/index.mjs';
import { lex } from '../extract/lua/lex.mjs';
import { scanFile } from '../extract/lua/scan.mjs';

function fixture(t, sources) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'analysis-lua-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}
const capture = (root, overrides = {}) => extractFacts(root, { language: 'lua', config: { ...loadConfig(), ...overrides } }).facts;
const edges = facts => facts.imports.filter(i => i.resolved).map(i => `${i.from} -> ${i.to} (${i.specifier})`).sort();

test('lua: lexer skips comments and long brackets, keeps string values', () => {
  const source = [
    '-- require "commented"',
    '--[==[ require "long comment" ]] still comment ]==]',
    'local s = [[ require "in long string" ]]',
    'local a = require("a.b") local b = require \'c\'',
    'local e = "esc\\"aped" .. \'x\\z',
    '   y\'',
  ].join('\n');
  const { tokens, errors } = lex(source);
  assert.deepEqual(errors, []);
  assert.deepEqual(tokens.filter(t => t.type === 'string').map(t => t.value), [' require "in long string" ', 'a.b', 'c', 'esc"aped', 'xy']);
  assert.deepEqual(scanFile(source).loads.map(l => l.specifier), ['a.b', 'c']);
});

test('lua: scanner records loader forms, dynamic and conditional loads', () => {
  const { loads, errors } = scanFile([
    'local A = require "a"',
    'local B = require("b.c")',
    'local C = import("ui.panel")',
    'local name = "x"; local D = require(name)',
    'local E = obj:require("not.a.load")',
    'if DEBUG then local F = require "dbg" end',
    'dofile("tools/setup.lua")',
    'local G = require("Binary/" .. name)',
    'local H = require "Binary/"',
    'function M.lazy() local I = require "late" end',
  ].join('\n'), ['require', 'import']);
  assert.deepEqual(errors, []);
  assert.deepEqual(loads.map(l => [l.kind, l.specifier, l.line, !!l.conditional, !!l.lazy]), [
    ['require', 'a', 1, false, false], ['require', 'b.c', 2, false, false], ['require', 'ui.panel', 3, false, false],
    ['dynamic', null, 4, false, false], ['require', 'dbg', 6, true, false], ['file', 'tools/setup.lua', 7, false, false],
    ['dynamic', null, 8, false, false], ['dynamic', null, 9, false, false], ['require', 'late', 10, false, true],
  ]);
});

test('lua: functions, qualified names and complexity', () => {
  const { functions, errors } = scanFile([
    'local M = {}',
    'function M.new(x)',
    '  if x and x > 0 then',
    '    for i = 1, x do',
    '      while i > 0 do i = i - 1 end',
    '    end',
    '  elseif x or y then',
    '    repeat x = x + 1 until x > 3',
    '  end',
    '  local function helper() return 1 end',
    '  return helper',
    'end',
    'function M:say() end',
    'M.cb = function() end',
    'local t = { f = function() do end end }',
    'return M',
  ].join('\n'));
  assert.deepEqual(errors, []);
  assert.deepEqual(functions.map(f => [f.qualname, f.name, f.line, f.endLine, f.complexity, f.nesting]), [
    ['M.new', 'new', 2, 12, 8, 3],
    ['M.new/helper', 'helper', 10, 10, 1, 0],
    ['M:say', 'say', 13, 13, 1, 0],
    ['M.cb', 'cb', 14, 14, 1, 0],
    ['f', 'f', 15, 15, 1, 1],
  ]);
  assert.equal(functions[0].deepestLine, 5);
});

test('lua: unbalanced blocks are parse errors', () => {
  assert.ok(scanFile('function f()\n if x then\nend').errors.length);
  assert.ok(scanFile('end').errors.length);
});

test('lua: resolution by root, unique suffix, init.lua, case and ambiguity', t => {
  const root = fixture(t, {
    'Assets/Lua/main.lua': 'local a = require "game.player"\nlocal b = require "util"\nlocal c = require "UI.Panel"\nlocal d = require "net"\nlocal e = require "dup"\nlocal f = require "missing.mod"\nlocal g = require("string")\n',
    'Assets/Lua/game/player.lua': 'return {}',
    'Assets/Lua/util/init.lua': 'return {}',
    'Assets/Lua/ui/panel.lua.txt': 'return {}',
    'Assets/Lua/net.lua': 'return {}',
    'Assets/Lua/a/dup.lua': 'return {}',
    'Assets/Lua/b/dup.lua': 'return {}',
  });
  const facts = capture(root, { lua: { roots: ['Assets/Lua'] } });
  assert.deepEqual(edges(facts), [
    'Assets/Lua/main.lua -> Assets/Lua/game/player.lua (game.player)',
    'Assets/Lua/main.lua -> Assets/Lua/net.lua (net)',
    'Assets/Lua/main.lua -> Assets/Lua/ui/panel.lua.txt (UI.Panel)',
    'Assets/Lua/main.lua -> Assets/Lua/util/init.lua (util)',
  ]);
  assert.deepEqual(facts.languageScope.resolvedBy, { root: 3, suffix: 0, 'case-insensitive': 1 });
  assert.equal(facts.languageScope.ambiguousModules[0].specifier, 'dup');
  assert.equal(facts.unresolved.unknown, 1);
  assert.equal(facts.unresolved.external, 2);
  // Without roots the unique suffix still resolves.
  const bySuffix = capture(root);
  assert.equal(edges(bySuffix).length, 4);
  assert.equal(bySuffix.languageScope.resolvedBy.suffix, 3);
});

test('lua: GB18030 files decode, bytecode is skipped, config is validated', t => {
  const root = fixture(t, { 'a.lua': 'require "b"', 'b.lua': 'return 1', 'c.lua': '' });
  fs.writeFileSync(path.join(root, 'b.lua'), Buffer.concat([Buffer.from('-- '), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('\nreturn 1\n')]));
  fs.writeFileSync(path.join(root, 'c.lua'), Buffer.from('\x1bLuaS\x00\x19\x93', 'latin1'));
  const facts = capture(root);
  assert.deepEqual(edges(facts), ['a.lua -> b.lua (b)']);
  assert.deepEqual(facts.languageScope.legacyEncodingFiles, ['b.lua']);
  assert.deepEqual(facts.parse_errors.map(e => e.path), ['c.lua']);
  assert.throws(() => capture(root, { lua: { roots: 'Lua' } }), /lua\.roots/);
});

test('lua: automatic selection and mixed C#/Lua trees', t => {
  assert.equal(selectAdapter(fixture(t, { 'scripts/main.lua': 'return 1' }), loadConfig()).id, 'lua');
  const mixed = fixture(t, { 'Assets/A.cs': 'class A {}', 'Lua/main.lua': 'require "x"' });
  assert.throws(() => selectAdapter(mixed, loadConfig()), /--language|choose one/);
});

test('lua: facts build a graph and feed the complexity rule', t => {
  const branches = Array.from({ length: 26 }, (_, i) => `  if x == ${i} then y = y + 1 end`).join('\n');
  const root = fixture(t, {
    'src/a.lua': 'local b = require "b"\nreturn {}',
    'src/b.lua': `local M = {}\nfunction M.big(x)\n  local y = 0\n${branches}\n  return y\nend\nreturn M`,
  });
  const facts = capture(root);
  assert.deepEqual(edges(facts), ['src/a.lua -> src/b.lua (b)']);
  const findings = evaluateGraph(buildGraph(facts, loadConfig()), loadConfig(), facts);
  const complex = findings.diagnostics.filter(f => f.code === 'complexity/function');
  assert.equal(complex.length, 1);
  assert.match(JSON.stringify(complex[0]), /M\.big/);
});

test('lua: computed loads are recorded, and loads inside functions do not form error cycles', t => {
  const root = fixture(t, {
    'src/a.lua': 'local b = require "b"\nlocal x = require("gen." .. name)\nreturn {}',
    'src/b.lua': 'local M = {}\nfunction M.later() return require "a" end\nreturn M',
  });
  const facts = capture(root);
  assert.equal(facts.unresolved.opaque, 1);
  assert.ok(facts.imports.some(i => i.specifier === '<computed>' && !i.resolved));
  assert.ok(facts.imports.find(i => i.from === 'src/b.lua' && i.resolved).lazy);
  const findings = evaluateGraph(buildGraph(facts, loadConfig()), loadConfig(), facts);
  assert.ok(!findings.diagnostics.some(f => f.code === 'coupling/import-cycle' && f.severity === 'error'), JSON.stringify(findings.diagnostics.filter(f => /cycle/.test(f.code))));
});

test('lua: calls bind same-file, table, self and required-module functions', async t => {
  const root = fixture(t, {
    'src/util.lua': '﻿local U = {}\r\nfunction U.go(x) return x end\r\nfunction U:obj() end\r\nreturn U\r\n',
    'src/main.lua': [
      'local U = require "util"',
      'local M = {}',
      'local function helper() end',
      'function M.new()',
      '  helper()',
      '  U.go(1)',
      '  U:obj()',
      '  local function inner() end',
      '  inner()',
      '  M.other()',
      '  print "x"',
      '  get().x()',
      'end',
      'function M.other() end',
      'function M:run()',
      '  self:step()',
      '  self.missing()',
      'end',
      'function M:step() end',
      'return M',
    ].join('\n'),
  });
  const facts = capture(root);
  assert.equal(facts.callModel, 'lua-source-lexical-v1');
  const rows = facts.calls.filter(c => c.file === 'src/main.lua').map(c => [c.line, c.resolution === 'unresolved' ? c.reason : `${c.target.file}:${c.target.name}`]);
  assert.deepEqual(rows, [
    [1, 'lua-builtin'], [5, 'src/main.lua:helper'], [6, 'src/util.lua:go'], [7, 'src/util.lua:obj'], [9, 'src/main.lua:inner'],
    [10, 'src/main.lua:other'], [11, 'lua-builtin'], [12, 'no-local-function-binding'], [12, 'unsupported-callee'],
    [16, 'src/main.lua:step'], [17, 'no-local-function-binding'],
  ]);
  const { buildQuestion } = await import('../lib/explain.mjs');
  const calls = buildQuestion({ root, entry: 'src/main.lua', facts, question: 'What does new call?', symbol: 'M.new' }).calls;
  assert.equal(calls.coverage, 'available', calls.reason);
  assert.equal(calls.records.find(r => r.fact.target?.name === 'go').targetNavigation.status, 'valid');
});

test('lua: class() inheritance, global functions and tables, factories, builtins and nearest local', t => {
  const root = fixture(t, {
    'Src/Framework/Functions.lua': 'function class(name, super) return {} end\nfunction handler(obj, fn) end\ned = ed or {}\nfunction ed.log(msg) end\n',
    'Src/Framework/Services.lua': 'app.Services = {}\nfunction app.Services.Get(cls) end\n',
    'Src/UI/BaseView.lua': 'local BaseView = class("ed.BaseView")\nfunction BaseView:AddEvent(e) end\nfunction BaseView:Close() end\nreturn BaseView\n',
    'Src/Shop/CartService.lua': 'local CartService = class("Game.Shop.CartService")\nfunction CartService:SendList() end\nreturn CartService\n',
    'Src/UI/ShopView.lua': [
      'local BaseView = import("Src.UI.BaseView")',
      'local ShopView = class("ShopView", BaseView)',
      'function ShopView:OnOpen()',
      '  self:AddEvent("x")',
      '  self:Refresh()',
      '  ed.log("open")',
      '  handler(self, self.Close)',
      '  app.Services.Get(Game.Shop.CartService):SendList()',
      '  table.insert({}, 1)',
      '  local function fill() end',
      '  fill()',
      'end',
      'function ShopView:Refresh()',
      '  local function fill() end',
      '  if x then local function fill() end end',
      '  fill()',
      '  self:Close()',
      'end',
      'return ShopView',
    ].join('\n'),
  });
  const facts = capture(root, { lua: { loaders: ['require', 'import'], factories: ['app.Services.Get'] } });
  const rows = facts.calls.filter(c => c.file === 'Src/UI/ShopView.lua').map(c => [c.line, c.resolution === 'unresolved' ? c.reason : `${c.target.file.split('/').pop()}:${c.target.name}@${c.target.line}`]);
  assert.deepEqual(rows, [
    [1, 'lua-builtin'], [2, 'Functions.lua:class@1'], [4, 'BaseView.lua:AddEvent@2'], [5, 'ShopView.lua:Refresh@13'], [6, 'Functions.lua:log@4'],
    [7, 'Functions.lua:handler@2'], [8, 'Services.lua:Get@2'], [8, 'CartService.lua:SendList@2'], [9, 'lua-builtin'], [11, 'ShopView.lua:fill@10'],
    [16, 'ShopView.lua:fill@15'], [17, 'BaseView.lua:Close@3'],
  ]);
});

test('lua: test stubs and code outside lua.roots do not capture global calls; project math extensions bind', t => {
  const root = fixture(t, {
    'Binary/Src/Fw.lua': 'ed = {}\nfunction ed.warn(m) end\nfunction math.clamp(v, a, b) end\n',
    'Binary/Src/Use.lua': 'ed.warn("x")\nmath.clamp(1, 0, 2)\nmath.floor(1)\n_T("k")\n',
    'docs/tests/stub_test.lua': 'ed = {}\nfunction ed.warn() end\nfunction _T() end\n',
    'docs/notes/mock.lua': 'function _T() end\n',
    'Binary/Src/Lang.lua': 'function _T(key) end\n',
  });
  const facts = capture(root, { lua: { roots: ['Binary', 'Binary/Src'] } });
  const rows = facts.calls.filter(c => c.file === 'Binary/Src/Use.lua').map(c => [c.line, c.resolution === 'unresolved' ? c.reason : `${c.target.file}:${c.target.name}`]);
  assert.deepEqual(rows, [[1, 'Binary/Src/Fw.lua:warn'], [2, 'Binary/Src/Fw.lua:clamp'], [3, 'lua-builtin'], [4, 'Binary/Src/Lang.lua:_T']]);
});

test('lua: *_test / *Test files are tests, roots exclude outside globals, table fields are not globals', t => {
  const root = fixture(t, {
    'Src/Fw.lua': 'function class(name, base) end\nfunction table.clear(t) end\n',
    'Src/Map/PathOfflineTest.lua': 'function class(name) end\nfunction table.clear(t) end\n',
    'Src/Map/widget_test.lua': 'function CloseView() end\n',
    'docs/samples/stub.lua': 'function Vector3(x, y, z) end\n',
    'Src/Mail/MailConfig.lua': 'Mail = { { id = 1, handler = function(m) end }, { id = 2, handler = function(m) end } }\nfunction handler(e) end\n',
    'Src/Use.lua': 'class("A")\ntable.clear({})\nCloseView()\nVector3(0, 0, 0)\nhandler(1)\n',
  });
  const facts = capture(root, { lua: { roots: ['Src'] } });
  const roles = Object.fromEntries(facts.files.map(f => [f.path, f.role]));
  assert.equal(roles['Src/Map/PathOfflineTest.lua'], 'test');
  assert.equal(roles['Src/Map/widget_test.lua'], 'test');
  assert.equal(roles['Src/Use.lua'], 'source');
  const rows = facts.calls.filter(c => c.file === 'Src/Use.lua').map(c => [c.line, c.resolution === 'unresolved' ? c.reason : `${c.target.file}:${c.target.name}@${c.target.line}`]);
  assert.deepEqual(rows, [[1, 'Src/Fw.lua:class@1'], [2, 'Src/Fw.lua:clear@2'], [3, 'no-local-function-binding'], [4, 'no-local-function-binding'], [5, 'Src/Mail/MailConfig.lua:handler@2']]);
  // Two product definitions stay ambiguous unless lua.prefer picks a file.
  fs.mkdirSync(path.join(root, 'Src/Server'));
  fs.writeFileSync(path.join(root, 'Src/Server/Support.lua'), 'function class(name) end\n');
  const call = config => capture(root, { lua: { roots: ['Src'], ...config } }).calls.find(c => c.file === 'Src/Use.lua' && c.line === 1);
  assert.equal(call({}).reason, 'ambiguous-binding');
  assert.equal(call({ prefer: ['Src/Fw.lua'] }).target.file, 'Src/Fw.lua');
});

test('lua: globals exported through _G, rawset and table aliases; loaded *Test files stay product code', t => {
  const root = fixture(t, {
    'Src/Lang.lua': 'local _T = function(key) end\n_G._T = _T\nlocal function fmt(s) end\nrawset(_G, "Fmt", fmt)\n',
    'Src/Mvc.lua': 'local Mvc = {}\nMvc.GetProxy = function(cls) end\nfunction Mvc.ShowView(name) end\napp = app or {}\napp.Mvc = Mvc\nreturn Mvc\n',
    'Src/GM/Define.lua': 'local g = require("GM.DebugMenuTest")\n',
    'Src/GM/DebugMenuTest.lua': 'return {}\n',
    'Src/GM/PathOfflineTest.lua': 'return {}\n',
    'Src/Use.lua': '_T("k")\nFmt("x")\napp.Mvc.GetProxy(1)\napp.Mvc.ShowView("v")\n',
  });
  const facts = capture(root, { lua: { roots: ['Src'] } });
  const roles = Object.fromEntries(facts.files.map(f => [f.path, f.role]));
  assert.equal(roles['Src/GM/DebugMenuTest.lua'], 'source');
  assert.equal(roles['Src/GM/PathOfflineTest.lua'], 'test');
  const rows = facts.calls.filter(c => c.file === 'Src/Use.lua').map(c => [c.line, c.resolution === 'unresolved' ? c.reason : `${c.target.file}:${c.target.name}@${c.target.line}`]);
  assert.deepEqual(rows, [[1, 'Src/Lang.lua:_T@1'], [2, 'Src/Lang.lua:fmt@3'], [3, 'Src/Mvc.lua:GetProxy@2'], [4, 'Src/Mvc.lua:ShowView@3']]);
});

test('lua: multi-line strings and comments keep every function source range exact', t => {
  const root = fixture(t, {
    'src/text.lua': [
      'local T = {}',
      'local doc = [[',
      'line one',
      ']]',
      '--[==[ block',
      'comment ]==]',
      'local s = "a\\',
      'b" .. "c\\z',
      '   d"',
      'function T.first() return doc end',
      'function T.second()',
      '  return s',
      'end',
      'return T',
    ].join('\r\n'),
  });
  const facts = capture(root);
  const fns = facts.functions.filter(fn => fn.file === 'src/text.lua');
  assert.deepEqual(fns.map(fn => [fn.name, fn.line, fn.endLine, fn.sourceRange?.line, fn.sourceRange?.endLine]), [['first', 10, 10, 10, 10], ['second', 11, 13, 11, 13]]);
});

test('lua: EmmyLua API stubs are generated and do not capture global calls', t => {
  const root = fixture(t, {
    'Src/API/NativeUtilWrap.lua': '---@class Native.Util\nlocal m = {}\n---@param x number\nfunction m.Shake(x) end\nm.Reset = function() end\nNative = Native or {}\nNative.Util = m\nreturn m\n',
    'Src/Real.lua': '---@class Real\nlocal R = {}\nfunction R.Go() end\nfunction R.Run() R.Go() end\nreturn R\n',
    'Src/Use.lua': 'Native.Util.Shake(1)\n',
    'Src/UI/EmptyCell.lua': '---@class EmptyCell\nlocal C = {}\nfunction C:Refresh() end\nreturn C\n',
    'Src/Defs/engine.lua': '---@meta\nfunction Engine_Log(msg) end\n',
  });
  const facts = capture(root, { lua: { roots: ['Src'] } });
  const roles = Object.fromEntries(facts.files.map(f => [f.path, f.role]));
  assert.equal(roles['Src/API/NativeUtilWrap.lua'], 'generated');
  assert.equal(roles['Src/Real.lua'], 'source');
  assert.equal(roles['Src/UI/EmptyCell.lua'], 'source');
  assert.equal(roles['Src/Defs/engine.lua'], 'generated');
  assert.equal(facts.calls.find(c => c.file === 'Src/Use.lua').resolution, 'unresolved');
});

test('lua: bare calls to a local or parameter never bind to another file\'s global', t => {
  const root = fixture(t, {
    'src/proto/text.lua': 'function format(s) end\nfunction resume(co) end\n',
    'src/jit/profile.lua': 'local format = string.format\nlocal function run(co)\n  local resume = coroutine.resume\n  format("x")\n  resume(co)\nend\nlocal function each(fn) fn() end\nformat2 = format\n',
    'src/other.lua': 'format("y")\n',
  });
  const rows = capture(root).calls.filter(c => c.file !== 'src/proto/text.lua').map(c => [c.file, c.line, c.resolution === 'unresolved' ? c.reason : c.target.file]);
  assert.deepEqual(rows, [
    ['src/jit/profile.lua', 4, 'no-local-function-binding'], ['src/jit/profile.lua', 5, 'no-local-function-binding'],
    ['src/jit/profile.lua', 7, 'no-local-function-binding'], ['src/other.lua', 1, 'src/proto/text.lua'],
  ]);
});

test('lua: locals shadow globals only in their own function and after their declaration; local X = X keeps the global', t => {
  const root = fixture(t, {
    'src/fw.lua': 'function class(name) end\nfunction handler(obj, fn) end\nfunction _T(key) end\n',
    'src/pool.lua': [
      'local Pool = class("Pool")',
      'function Pool:Ctor(class) self.c = class end',
      'function Pool:A() handler(self, 1) end',
      'function Pool:B(handler) handler() end',
      'function Pool:C() handler(self, 2) end',
      'return Pool',
    ].join('\n'),
    'src/bond.lua': 'local _T = _T\nlocal g = _G.handler\nlocal handler = _G.handler\nfunction f() _T("a") handler(1) g() end\n',
  });
  const rows = capture(root).calls.filter(c => c.file !== 'src/fw.lua').map(c => [c.file, c.line, c.resolution === 'unresolved' ? c.reason : c.target.name]);
  assert.deepEqual(rows, [
    ['src/bond.lua', 4, '_T'], ['src/bond.lua', 4, 'handler'], ['src/bond.lua', 4, 'no-local-function-binding'],
    ['src/pool.lua', 1, 'class'], ['src/pool.lua', 3, 'handler'], ['src/pool.lua', 4, 'no-local-function-binding'], ['src/pool.lua', 5, 'handler'],
  ]);
});
