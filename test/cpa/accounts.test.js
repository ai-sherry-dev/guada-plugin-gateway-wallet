'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMockCpa } = require('./mock-cpa');
const C = require('../../lib/cpa/cpa-client');
const A = require('../../lib/cpa/accounts');

const byName = (accounts) => Object.fromEntries(accounts.map((a) => [a.name, a]));

async function withCpa(t, options) {
	const cpa = await createMockCpa(options);
	t.after(() => cpa.close());
	C.resetCaches();
	A.resetCaches();
	return cpa;
}

test('refreshInstance 对 mock CPA 查出全部账号的额度、套餐与模型表', async (t) => {
	const cpa = await withCpa(t);
	const inst = { baseURL: `${cpa.base}/v1`, base: cpa.base, managementKey: cpa.key };
	let polled = 0;
	const quota = await A.refreshInstance(inst, { pollUsage: async () => {
		polled += 1;
	} });
	assert.equal(quota.state, 'ok');
	assert.equal(quota.usageStatsEnabled, true);
	assert.equal(polled, 1, 'usage-statistics 开启时应弹一次用量队列');

	const acc = byName(quota.accounts);
	assert.equal(quota.accounts.length, 8);

	// Antigravity：summary 端点给出 Gemini + Claude/GPT 两组、各两个窗口；套餐来自 loadCodeAssist 的 paidTier。
	// 上游组没有 id 字段时 groupId 取 displayName 的 slug。
	const ag1 = acc['antigravity-demo@example.com'];
	assert.equal(ag1.provider, 'antigravity');
	assert.equal(ag1.plan, 'g1-pro-tier');
	assert.deepEqual(
		ag1.windows.map((w) => [w.groupId, w.windowType, w.remainingPercent]),
		[
			['gemini-models', '5h', 75],
			['gemini-models', '7d', 90],
			['claude-and-gpt-models', '5h', 75],
			['claude-and-gpt-models', '7d', 66],
		],
	);
	assert.equal(ag1.windows[0].groupLabel, 'Gemini models');
	assert.deepEqual(ag1.windows[0].prefixes, ['gemini']);
	assert.deepEqual(ag1.modelList, ['gemini-3-pro', 'claude-sonnet-5', 'gpt-5.5']);
	const ag2 = acc['antigravity-second@example.com'];
	assert.equal(ag2.windows.find((w) => w.groupId === 'claude-and-gpt-models' && w.windowType === '5h').remainingPercent, 12);

	// Codex：套餐 plus、5h + 7d 两窗口、请求带 Chatgpt-Account-Id
	const codex = acc['codex-demo@example.com'];
	assert.equal(codex.plan, 'plus');
	assert.deepEqual(codex.windows.map((w) => [w.id, w.remainingPercent]), [
		['code-5h', 57.5],
		['code-7d', 18.799999999999997],
	]);
	const codexCall = cpa.apiCalls.find((c) => c.url.includes('wham/usage'));
	assert.equal(codexCall.header['Chatgpt-Account-Id'], 'demo-account-1');
	assert.equal(codexCall.header.Authorization, 'Bearer $TOKEN$');

	// Claude：usage 两窗口 + profile 判出 Max
	const claude = acc['claude-demo@example.com'];
	assert.equal(claude.plan, 'plan_max');
	assert.deepEqual(claude.windows.map((w) => [w.windowType, w.remainingPercent]), [
		['5h', 75],
		['7d', 57],
	]);

	// Kimi
	assert.deepEqual(acc['kimi-demo@example.com'].windows.map((w) => [w.label, w.remainingPercent]), [['Weekly limit', 80]]);

	// xAI：周额度 + 月额度 + 付费头
	const xai = acc['xai-demo@example.com'];
	assert.deepEqual(
		xai.windows.map((w) => [w.id, w.remainingPercent]).sort(),
		[
			['xai:monthly', 75],
			['xai:weekly', 65],
		],
	);
	assert.equal(cpa.apiCalls.find((c) => c.url.includes('grok.com')).header['x-userid'], 'user-1');

	// Gemini CLI：retrieveUserQuota 按模型出桶
	const gem = acc['gemini-cli@example.com'];
	assert.deepEqual(gem.windows.map((w) => [w.modelId, w.remainingPercent]), [
		['gemini-3-pro', 60],
		['gemini-3-flash', 80],
	]);

	// 其它厂商（qwen）：保留状态与错误消息，没有窗口也不算错误
	const qwen = acc['qwen-demo@example.com'];
	assert.equal(qwen.status, 'error');
	assert.equal(qwen.statusMessage, 'quota exceeded');
	assert.equal(qwen.error, null);
	assert.equal(qwen.windows.length, 0);
});

test('refreshInstance：无密钥 → nokey；密钥错误 → HTTP 401（status 可供前端识别）', async (t) => {
	const cpa = await withCpa(t);
	const nokey = await A.refreshInstance({ baseURL: cpa.base, base: cpa.base, managementKey: '' });
	assert.equal(nokey.state, 'nokey');
	assert.equal(nokey.error.code, 'nokey');

	await assert.rejects(A.refreshInstance({ baseURL: cpa.base, base: cpa.base, managementKey: 'nope' }), (e) => e.code === 'http' && e.status === 401);
});

test('usage-statistics 关闭时不弹用量队列', async (t) => {
	const cpa = await withCpa(t, { usageStatsEnabled: false });
	const inst = { baseURL: cpa.base, base: cpa.base, managementKey: cpa.key };
	let polled = 0;
	const quota = await A.refreshInstance(inst, { pollUsage: async () => {
		polled += 1;
	} });
	assert.equal(quota.usageStatsEnabled, false);
	assert.equal(polled, 0);
});

test('Antigravity 兜底：summary 无 Gemini 组时并入 retrieveUserQuota 的组级行', async (t) => {
	const cpa = await withCpa(t);
	// 只让第一个 summary host 可用，且只返回 Claude/GPT 组
	for (const url of A.UPSTREAM.antigravityQuota) {
		cpa.override(url, () => upstream(404, 'down'));
	}
	cpa.override(A.UPSTREAM.antigravityQuota[0], () => upstream(200, { groups: [{ displayName: 'Claude and GPT models', buckets: [{ bucketId: 'c5', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.7, resetTime: new Date(Date.now() + 3600_000).toISOString() }] }] }));
	const inst = { baseURL: cpa.base, base: cpa.base, managementKey: cpa.key };
	const quota = await A.refreshInstance(inst, {});
	const ag = byName(quota.accounts)['antigravity-demo@example.com'];
	const ids = ag.windows.map((w) => w.id);
	assert.ok(ids.includes('ag-summary:claude-and-gpt-models:c5'), ids.join(','));
	assert.ok(ids.includes('gem:group:5h'), '应并入折成组级的 Gemini 行：' + ids.join(','));
	// 拿到 partialSummary 后仍会继续试其它 summary host（期望某个 host 带 Gemini 组），
	// 但跳过 models 端点；两个 Antigravity 账号并行 → 每人 3 个 summary host
	const summaryCalls = cpa.apiCalls.filter((c) => c.url.includes('retrieveUserQuotaSummary'));
	assert.equal(summaryCalls.length, 6);
	assert.equal(cpa.apiCalls.filter((c) => c.url.includes('fetchAvailableModels')).length, 0);
	// 补充的 Gemini 组级行来自 retrieveUserQuota，每个 Antigravity 账号一次
	// （gemini-cli 账号自己就走 retrieveUserQuota，不算在内）
	assert.equal(cpa.apiCalls.filter((c) => c.url === A.UPSTREAM.googleQuota && String(c.auth_index).startsWith('ag-')).length, 2);
});

test('Antigravity 兜底：summary 全挂时退到 fetchAvailableModels 的按模型行', async (t) => {
	const cpa = await withCpa(t);
	for (const url of A.UPSTREAM.antigravityQuota) cpa.override(url, () => upstream(500, 'down'));
	cpa.override(A.UPSTREAM.antigravityModels[0], () => upstream(200, { models: [{ modelId: 'gemini-3-pro', displayName: 'Gemini 3 Pro', remainingFraction: 0.4, resetTime: new Date(Date.now() + 3600_000).toISOString() }] }));
	const inst = { baseURL: cpa.base, base: cpa.base, managementKey: cpa.key };
	const quota = await A.refreshInstance(inst, {});
	const ag = byName(quota.accounts)['antigravity-demo@example.com'];
	assert.deepEqual(ag.windows.map((w) => [w.id, w.groupId]), [['ag:gemini-3-pro', 'gemini']]);
	// 第一轮：两个 Antigravity 账号并行，各自遍历 3 个 summary host（全 500）后退到 models[0]
	const firstRound = cpa.apiCalls.filter((c) => c.url.includes('retrieveUserQuotaSummary')).length;
	assert.equal(firstRound, 6);
	assert.equal(cpa.apiCalls.filter((c) => c.url.includes('fetchAvailableModels')).length, 2);
	// 第二轮：记住了可用的 models 端点，排到最前直接命中，不再碰 summary host
	cpa.apiCalls.length = 0;
	await A.refreshInstance(inst, {});
	assert.equal(cpa.apiCalls.filter((c) => c.url.includes('retrieveUserQuotaSummary')).length, 0);
	assert.equal(cpa.apiCalls.filter((c) => c.url === A.UPSTREAM.antigravityModels[0]).length, 2);
});

test('Antigravity 所有端点失败 → 账号带 upstream 错误；缺 project_id → missing_project_id', async (t) => {
	const cpa = await withCpa(t, {
		authFiles: {
			files: [
				{ auth_index: 'ag-1', name: 'a@example.com', provider: 'antigravity', project_id: 'p1' },
				{ auth_index: 'ag-2', name: 'b@example.com', provider: 'antigravity' },
			],
		},
	});
	for (const url of [...A.UPSTREAM.antigravityQuota, ...A.UPSTREAM.antigravityModels]) cpa.override(url, () => upstream(500, 'down'));
	cpa.override(A.UPSTREAM.googleLoad, () => upstream(200, { currentTier: 'free-tier' }));
	const inst = { baseURL: cpa.base, base: cpa.base, managementKey: cpa.key };
	const quota = await A.refreshInstance(inst, {});
	const acc = byName(quota.accounts);
	assert.equal(acc['a@example.com'].error.code, 'upstream');
	assert.equal(acc['a@example.com'].error.status, 500);
	assert.equal(acc['b@example.com'].error.code, 'missing_project_id');
	// b 没拿到付费档位，但 loadCodeAssist 的 currentTier 被记住为套餐
	assert.equal(acc['b@example.com'].plan, 'free-tier');
});

test('xAI：计费接口拒绝时走付费健康检查，账号保持绿色', async (t) => {
	const cpa = await withCpa(t);
	cpa.override('https://cli-chat-proxy.grok.com/v1/billing?format=credits', () => upstream(401, 'unauthorized'));
	cpa.override('https://cli-chat-proxy.grok.com/v1/billing', () => upstream(401, 'unauthorized'));
	const inst = { baseURL: cpa.base, base: cpa.base, managementKey: cpa.key };
	const quota = await A.refreshInstance(inst, {});
	const xai = byName(quota.accounts)['xai-demo@example.com'];
	assert.deepEqual(xai.windows.map((w) => [w.id, w.windowType, w.remainingPercent]), [['xai:paid-health', 'health', 100]]);
	assert.equal(xai.plan, 'paid');
	assert.equal(xai.error, null);
	const ping = cpa.apiCalls.find((c) => c.url === A.UPSTREAM.xaiChat);
	assert.equal(JSON.parse(ping.data).max_tokens, 1);
});

test('queryAccount 缺 auth_index 时直接报错，不打任何上游', async (t) => {
	await withCpa(t);
	const account = await A.queryAccount({ baseURL: 'http://x', base: 'http://x', managementKey: 'k' }, { name: 'n', provider: 'codex' });
	assert.equal(account.error.code, 'missing_auth_index');
	assert.equal(accountDisplayNameOf(account), 'n');
});

function upstream(status, body) {
	return { status_code: status, body: JSON.stringify(body) };
}

function accountDisplayNameOf(account) {
	return account.name;
}
