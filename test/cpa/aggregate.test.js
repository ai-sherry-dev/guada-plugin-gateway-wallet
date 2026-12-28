'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const G = require('../../lib/cpa/aggregate');
const P = require('../../lib/cpa/parsers');

const row = (id, windowType, remainingPercent, extra = {}) => P.windowRow({ id, windowType, remainingPercent, ...extra });
const account = (name, provider, windows, extra = {}) => ({ name, provider, windows, disabled: false, unavailable: false, modelList: null, ...extra });

test('levelFor：未加载 / 无密钥 / 错误 / 保守最小值 / 耗尽 / 低额度', () => {
	assert.deepEqual(G.levelFor(undefined, ''), { level: 'pending', remaining: null, blocked: 0 });
	assert.deepEqual(G.levelFor({ state: 'nokey' }, ''), { level: 'nokey', remaining: null, blocked: 0 });
	assert.deepEqual(G.levelFor({ state: 'error' }, ''), { level: 'error', remaining: null, blocked: 0 });

	const ok = { state: 'ok', accounts: [account('a', 'codex', [row('5h', '5h', 57.5), row('7d', '7d', 18.8)]), account('b', 'claude', [row('5h', '5h', 75), row('7d', '7d', 57)])] };
	// 优先最短窗口（5h），在该窗口内跨账号取最小
	assert.deepEqual(G.levelFor(ok, '', '', null, 20), { level: 'ok', remaining: 57.5, blocked: 0 });
	// 默认阈值 60：57.5 已跌破 → 黄
	assert.equal(G.LOW_PCT, 60);
	assert.deepEqual(G.levelFor(ok, ''), { level: 'low', remaining: 57.5, blocked: 0 });

	// 唯一账号耗尽 → 没有能用的账号 → 0%，并报出 1 个被卡住的账号
	const exhausted = { state: 'ok', accounts: [account('a', 'codex', [row('5h', '5h', 0, { exhausted: true })])] };
	assert.deepEqual(G.levelFor(exhausted, ''), { level: 'exhausted', remaining: 0, blocked: 1 });

	const low = { state: 'ok', accounts: [account('a', 'kimi', [row('7d', '7d', 12)])] };
	assert.deepEqual(G.levelFor(low, ''), { level: 'low', remaining: 12, blocked: 0 });

	// 全部禁用且无窗口 → pending；有可用账号但无额度行 → ok
	assert.equal(G.levelFor({ state: 'ok', accounts: [account('a', 'qwen', [], { disabled: true })] }, '').level, 'pending');
	assert.equal(G.levelFor({ state: 'ok', accounts: [account('a', 'qwen', [])] }, '').level, 'ok');
});

test('levelFor 剔除已耗尽账号：头部回答"还能用多少"，不被单个耗尽窗口钉死在 0%', () => {
	// 真实场景：zhen 的 5h 窗口 0%（周窗口 84%），aih 只有周窗口 33%
	const real = {
		state: 'ok',
		accounts: [account('zhen', 'codex', [row('5h', '5h', 0), row('7d', '7d', 84)]), account('aih', 'codex', [row('7d', '7d', 33)])],
	};
	// 不带账本：zhen 任一窗口耗尽即整账号卡住 → 只剩 aih 的周窗口 33%
	assert.deepEqual(G.levelFor(real, ''), { level: 'low', remaining: 33, blocked: 1 });

	// 使用中账号全部耗尽时退回到其它能用的账号
	const usage = { activeNames: new Set(['zhen']), lastByAccount: new Map([['zhen', 100]]) };
	assert.deepEqual(G.levelFor(real, '', '', usage), { level: 'low', remaining: 33, blocked: 1 });

	// 全部耗尽才是 0%
	const all = { state: 'ok', accounts: [account('a', 'codex', [row('5h', '5h', 0)]), account('b', 'codex', [row('5h', '5h', 0), row('7d', '7d', 0)])] };
	assert.deepEqual(G.levelFor(all, ''), { level: 'exhausted', remaining: 0, blocked: 2 });

	// 禁用的耗尽账号不算"卡住"（本来就不参与）
	const disabled = { state: 'ok', accounts: [account('x', 'codex', [row('5h', '5h', 0)], { disabled: true }), account('y', 'codex', [row('5h', '5h', 70)])] };
	assert.deepEqual(G.levelFor(disabled, ''), { level: 'ok', remaining: 70, blocked: 0 });

	// 能用的账号没有额度行、但有账号耗尽：不能报 pending，按低额度提示
	const noRows = { state: 'ok', accounts: [account('a', 'qwen', []), account('b', 'codex', [row('5h', '5h', 0)])] };
	assert.deepEqual(G.levelFor(noRows, ''), { level: 'low', remaining: null, blocked: 1 });
});

test('levelFor 的「使用中」层：有账本活跃账号时只看活跃账号', () => {
	// busy 健康（90%），idle 快耗尽（10%）
	const state = {
		state: 'ok',
		accounts: [account('busy', 'codex', [row('5h', '5h', 90)]), account('idle', 'codex', [row('5h', '5h', 10)])],
	};
	// 不带模型、不带账本：聚合全部账号 → 取保守最小 10%
	assert.deepEqual(G.levelFor(state, ''), { level: 'low', remaining: 10, blocked: 0 });
	// 账本说只有 busy 在服务：悬浮球反映的是真正在用的账号
	const usage = { activeNames: new Set(['busy']), lastByAccount: new Map([['busy', 100]]) };
	assert.deepEqual(G.levelFor(state, '', '', usage), { level: 'ok', remaining: 90, blocked: 0 });
});

test('accountsForModelDetailed 三层匹配：活跃 → 注册表精确 → 厂商族', () => {
	const accounts = [
		account('g', 'antigravity', [], { modelList: ['gemini-3-pro'] }),
		account('c', 'claude', [], { modelList: ['claude-sonnet-5'] }),
		account('plain', 'codex', []),
	];
	// 第 2 层：注册表精确
	assert.deepEqual(G.accountsForModel(accounts, 'claude-sonnet-5').map((a) => a.name), ['c']);
	// 注册表里有声明但不匹配的账号不兜底；未声明的走厂商族
	assert.deepEqual(G.accountsForModel(accounts, 'gpt-5.5').map((a) => a.name), ['plain']);
	// 第 1 层：账本活跃压过一切
	const usage = { activeNames: new Set(['g']), lastByAccount: new Map([['g', 5]]) };
	const split = G.accountsForModelDetailed(accounts, 'gpt-5.5', '', usage);
	assert.deepEqual(split.active.map((a) => a.name), ['g']);
	assert.deepEqual(split.others.map((a) => a.name), ['plain']);
	// 禁用/不可用账号不参与
	assert.equal(G.accountsForModel([account('x', 'claude', [], { disabled: true })], 'claude-x').length, 0);
});

test('groupedRows：按窗口排序，Gemini 组排最前', () => {
	const acc = account('a', 'antigravity', [
		row('cw', '7d', 66, { groupId: 'claude-gpt', groupLabel: 'Claude and GPT models' }),
		row('c5', '5h', 75, { groupId: 'claude-gpt', groupLabel: 'Claude and GPT models' }),
		row('g5', '5h', 75, { groupId: 'gemini', groupLabel: 'Gemini models' }),
	]);
	const groups = G.groupedRows(acc, '');
	assert.deepEqual(
		groups.map((g) => [g.id, g.rows.map((r) => r.id)]),
		[
			['gemini', ['g5']],
			['claude-gpt', ['c5', 'cw']],
		],
	);
	// 账号级（无模型标签）窗口对任何模型都适用，所以按模型分组仍保留两组
	assert.equal(G.groupedRows(acc, 'gemini-3-pro').length, 2);
	// 一旦有模型专属行，它就压过账号级通用行
	const tagged = account('a', 'antigravity', [row('acct', '7d', 20), row('m', '5h', 50, { modelId: 'gemini-3-pro', groupId: 'gemini', groupLabel: 'Gemini models' })]);
	assert.deepEqual(G.groupedRows(tagged, 'gemini-3-pro-high').flatMap((g) => g.rows.map((r) => r.id)), ['m']);
	assert.deepEqual(G.groupedRows(tagged, 'claude-sonnet-5').flatMap((g) => g.rows.map((r) => r.id)), ['acct']);
});

test('modelSpecificWindows / relevantWindows 的模型与前缀过滤', () => {
	const acc = account('a', 'antigravity', [
		row('g', '5h', 50, { modelId: 'gemini-3-pro' }),
		row('grp', '5h', 40, { modelIds: ['gemini-a', 'gemini-b'] }),
		row('p', '7d', 30, { prefixes: ['claude'] }),
		row('acct', '7d', 20),
	]);
	// 同系列（去 effort 后缀）匹配；modelIds 列表不含目标模型则不匹配
	assert.deepEqual(G.modelSpecificWindows(acc, 'gemini-3-pro-high').map((r) => r.id), ['g']);
	assert.deepEqual(G.modelSpecificWindows(acc, 'gemini-b').map((r) => r.id), ['grp']);
	// relevantWindows = 账号级通用行（无 modelId、无 prefixes）+ 匹配的模型行；前缀行按模型名前缀过滤
	assert.deepEqual(G.relevantWindows(acc, 'claude-sonnet-5').map((r) => r.id), ['grp', 'p', 'acct']);
	assert.deepEqual(G.relevantWindows(acc, 'gemini-3-pro').map((r) => r.id), ['g', 'grp', 'acct']);
	assert.equal(G.relevantWindows(acc, '').length, 4);
});

test('overallLevel：跨实例取保守最小值，全部出错才 error', () => {
	assert.deepEqual(G.overallLevel([]), { level: 'none', remaining: null, accounts: 0, attention: 0, blocked: 0 });
	// 这组用例显式传阈值 20，测的是聚合逻辑本身；默认阈值另断言
	const ok = (remaining, extra = {}) => ({ quota: { state: 'ok', accounts: [{}, {}] }, level: { level: remaining < 20 ? 'low' : 'ok', remaining, blocked: 0, ...extra } });
	const overall = (list) => G.overallLevel(list, 20);
	const mixed = overall([ok(60), ok(35), { quota: { state: 'nokey' } }, { quota: null }]);
	assert.deepEqual(mixed, { level: 'ok', remaining: 35, accounts: 4, attention: 0, blocked: 0 });
	// 有耗尽账号但整体仍有额度：不拉低剩余，但计入 blocked 与 attention
	assert.deepEqual(overall([ok(70), ok(50, { blocked: 2 })]), { level: 'ok', remaining: 50, accounts: 4, attention: 1, blocked: 2 });
	// 默认阈值 60：最小剩余 35 跌破 → 黄。实例级别也按同一阈值算（与 service 一致），所以计入 attention
	const ok60 = (remaining) => ({ quota: { state: 'ok', accounts: [{}, {}] }, level: { level: remaining < 60 ? 'low' : 'ok', remaining, blocked: 0 } });
	assert.deepEqual(G.overallLevel([ok60(60), ok60(35)]), { level: 'low', remaining: 35, accounts: 4, attention: 1, blocked: 0 });
	const withLow = overall([ok(60), ok(10)]);
	assert.equal(withLow.level, 'low');
	assert.equal(withLow.attention, 1);
	const allErrors = overall([{ quota: { state: 'error' } }, { quota: { state: 'error' } }]);
	assert.equal(allErrors.level, 'error');
	// 一个出错、一个有数据：以有数据者为准
	assert.equal(overall([{ quota: { state: 'error' } }, ok(50)]).level, 'ok');
	// 有实例但都没有额度行：pending
	assert.equal(overall([{ quota: { state: 'ok', accounts: [] }, level: { level: 'pending', remaining: null } }]).level, 'pending');
});
