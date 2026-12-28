'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createMockCpa } = require('./mock-cpa');
const { createLedger, ACTIVE_WINDOW } = require('../../lib/cpa/ledger');
const { baseKey } = require('../../lib/cpa/util');

async function tmpDir(t) {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cpa-quota-ledger-'));
	t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
	return dir;
}

test('poll 把用量记录折进账本：按 auth_index 归到显示名、去重、丢弃无效记录', async (t) => {
	const cpa = await createMockCpa();
	t.after(() => cpa.close());
	const dir = await tmpDir(t);
	const ledger = createLedger(dir);
	const inst = { baseURL: `${cpa.base}/v1`, base: cpa.base, managementKey: cpa.key };
	const entries = [
		{ auth_index: 'codex-1', name: 'codex-demo@example.com' },
		{ auth_index: 'ag-1', name: 'antigravity-demo@example.com' },
	];
	const now = Date.now();
	cpa.pushUsage([
		{ auth_index: 'codex-1', model: 'gpt-5.5', timestamp: new Date(now - 1000).toISOString(), tokens: { total_tokens: 1200 }, failed: false },
		{ auth_index: 'codex-1', model: 'gpt-5.5', timestamp: new Date(now - 2000).toISOString(), tokens: { total_tokens: 300 }, failed: true },
		{ auth_index: 'ag-1', model: 'gemini-3-pro', timestamp: new Date(now - 3600_000).toISOString(), tokens: { total_tokens: 50 }, failed: false },
		{ auth_index: 'nope', model: 'x', timestamp: new Date(now).toISOString() }, // 未知 index
		{ auth_index: 'ag-1', model: '', timestamp: new Date(now).toISOString() }, // 无模型名
		{ auth_index: 'ag-1', model: 'old', timestamp: new Date(now - 8 * 86400_000).toISOString() }, // 超过 7 天
	]);
	assert.equal(await ledger.poll(inst, entries), 3);
	const key = baseKey(inst.baseURL);

	// Map 的顺序跟随事件时间顺序，这里只关心成员
	assert.deepEqual(
		[...ledger.activeNamesAny(key).keys()].sort(),
		['antigravity-demo@example.com', 'codex-demo@example.com'],
	);
	assert.equal(ledger.activeNamesAny(key).get('codex-demo@example.com'), now - 1000);
	assert.equal(ledger.activeNamesAny(key).get('antigravity-demo@example.com'), now - 3600_000);
	assert.deepEqual([...ledger.activeNames(key, 'gpt-5.5')].map(([n]) => n), ['codex-demo@example.com']);
	assert.equal(ledger.activeNames(key, 'claude-sonnet-5').size, 0);

	const stats = ledger.accountStats(key, 'codex-demo@example.com');
	assert.deepEqual(stats, { count: 2, tokens: 1500, lastTs: now - 1000 });
	assert.equal(ledger.count24h(key), 3);
	assert.deepEqual(ledger.summary(key).active['codex-demo@example.com'], now - 1000);

	// 再弹一遍同样的记录：指纹去重，不新增
	cpa.pushUsage([
		{ auth_index: 'codex-1', model: 'gpt-5.5', timestamp: new Date(now - 1000).toISOString(), tokens: { total_tokens: 1200 }, failed: false },
	]);
	assert.equal(await ledger.poll(inst, entries), 0);
	assert.equal(ledger.count24h(key), 3);

	// 「使用中」窗口收窄到 30 分钟后，一小时前的那条不再算活跃
	ledger.setWindow(30 * 60 * 1000);
	assert.equal(ledger.activeNamesAny(key).has('antigravity-demo@example.com'), false);
	ledger.setWindow(ACTIVE_WINDOW);
	assert.equal(ledger.activeNamesAny(key).has('antigravity-demo@example.com'), true);

	// 空队列 / 队列不可用（key 错）都返回 0
	assert.equal(await ledger.poll(inst, entries), 0);
	assert.equal(await ledger.poll({ ...inst, managementKey: 'bad' }, entries), 0);
});

test('账本落盘并可被新实例读取；remove 删除文件', async (t) => {
	const cpa = await createMockCpa();
	t.after(() => cpa.close());
	const dir = await tmpDir(t);
	const inst = { baseURL: cpa.base, base: cpa.base, managementKey: cpa.key };
	const entries = [{ auth_index: 'codex-1', name: 'codex-demo@example.com' }];
	cpa.pushUsage([{ auth_index: 'codex-1', model: 'gpt-5.5', timestamp: new Date().toISOString(), tokens: { total_tokens: 10 }, failed: false }]);
	const ledger = createLedger(dir);
	await ledger.poll(inst, entries);
	const files = await fs.promises.readdir(dir);
	assert.equal(files.length, 1);
	const raw = JSON.parse(await fs.promises.readFile(path.join(dir, files[0]), 'utf8'));
	assert.equal(raw.ev.length, 1);
	assert.equal(raw.ev[0].a, 'codex-demo@example.com');
	assert.equal(raw.ev[0].k, 10);
	assert.equal(raw.fp.length, 1);

	const fresh = createLedger(dir);
	await fresh.preload([baseKey(cpa.base)]);
	assert.equal(fresh.count24h(baseKey(cpa.base)), 1);
	// 未 preload 的 base 读到空账本而不是报错
	assert.equal(fresh.count24h('never-seen'), 0);

	await fresh.remove(baseKey(cpa.base));
	assert.equal((await fs.promises.readdir(dir)).length, 0);
	assert.equal(fresh.count24h(baseKey(cpa.base)), 0);
});
