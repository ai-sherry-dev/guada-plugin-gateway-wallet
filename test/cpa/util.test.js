'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const U = require('../../lib/cpa/util');

test('fractionPercent 接受小数 / 百分数 / 百分号字符串', () => {
	assert.equal(U.fractionPercent(0.75), 75);
	assert.equal(U.fractionPercent(75), 75);
	assert.equal(U.fractionPercent('75%'), 75);
	assert.equal(U.fractionPercent(0.005), 0.5);
	assert.equal(U.fractionPercent(150), 100);
	assert.equal(U.fractionPercent(-1), 0);
	assert.equal(U.fractionPercent('x'), null);
	assert.equal(U.fractionPercent(null), null);
});

test('windowTypeFromText / FromSeconds 判定窗口类型', () => {
	assert.equal(U.windowTypeFromText('Five Hour Limit Remaining'), '5h');
	assert.equal(U.windowTypeFromText('Weekly Limit Remaining'), '7d');
	assert.equal(U.windowTypeFromText('Monthly'), '30d');
	assert.equal(U.windowTypeFromText('daily'), '1d');
	assert.equal(U.windowTypeFromText('5小时窗口'), '5h');
	assert.equal(U.windowTypeFromText('whatever'), '');
	assert.equal(U.windowTypeFromSeconds(5 * 3600), '5h');
	assert.equal(U.windowTypeFromSeconds(7 * 86400), '7d');
	assert.equal(U.windowTypeFromSeconds(30 * 86400), '30d');
	assert.equal(U.windowTypeFromSeconds(3600), '1d');
	// 3 天既不是 7 天也不是 28-31 天：无法归类
	assert.equal(U.windowTypeFromSeconds(3 * 86400), '');
	assert.equal(U.windowTypeFromSeconds('x'), '');
});

test('extractPlan 付费档位优先于 currentTier，且不把邮箱当套餐', () => {
	// 返回的是归一化键（planLabel 再映射成 "Pro"），付费档位压过 currentTier
	assert.equal(U.extractPlan({ currentTier: { id: 'free-tier' }, paidTier: { id: 'g1-pro-tier' } }), 'g1-pro-tier');
	assert.equal(U.PLAN_LABELS[U.extractPlan({ paidTier: { id: 'g1-pro-tier' } })], 'Pro');
	assert.equal(U.extractPlan({ currentTier: { id: 'free-tier' } }), 'free-tier');
	assert.equal(U.extractPlan({ account: { has_claude_max: true } }), '');
	assert.equal(U.extractPlan({ email: 'pro@example.com' }), '');
	assert.equal(U.extractPlan({ plan_type: 'plus' }), 'plus');
	assert.equal(U.extractPlan({ organization: { subscription: { name: 'Team' } } }), 'team');
	// 在标签表里的键直接返回；不在表里的走正则归一
	assert.equal(U.normalizePlanToken('g1-ultra-lite-tier'), 'g1-ultra-lite-tier');
	assert.equal(U.normalizePlanToken('ultralite'), 'ultra-lite');
	assert.equal(U.normalizePlanToken('Pro'), 'pro');
	// 真实 Codex wham/usage 里出现过的档位
	assert.equal(U.PLAN_LABELS[U.normalizePlanToken('prolite')], 'ProLite');
	assert.equal(U.normalizePlanToken('nonsense'), '');
});

test('baseKey / mgmtBase / hostOf 归一 baseURL', () => {
	assert.equal(U.baseKey('https://www.example.com/v1/'), 'example.com');
	assert.equal(U.baseKey('http://127.0.0.1:8317/v1'), '127.0.0.1:8317');
	assert.equal(U.baseKey(''), '');
	assert.equal(U.mgmtBase('https://a.b/c/v1/'), 'https://a.b/c');
	assert.equal(U.mgmtBase('https://a.b/v1beta'), 'https://a.b/v1beta');
	assert.equal(U.hostOf('https://User@Host.test:9/x'), 'user@host.test:9');
});

test('jwtClaims / codexAccountId / codexPlanFromEntry 覆盖对象与 JWT 两种形状', () => {
	const jwt = `x.${Buffer.from(JSON.stringify({ chatgpt_account_id: 'acc-1', plan_type: 'pro', 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-1' } })).toString('base64url')}.y`;
	assert.equal(U.jwtClaims('not-a-jwt'), null);
	assert.deepEqual(U.jwtClaims('{"a":1}'), { a: 1 });
	assert.equal(U.codexAccountId({ id_token: jwt }), 'acc-1');
	assert.equal(U.codexAccountId({ id_token: { chatgpt_account_id: 'acc-2' } }), 'acc-2');
	assert.equal(U.codexAccountId({ tokens: { account_id: 'acc-3' } }), 'acc-3');
	assert.equal(U.codexAccountId({}), '');
	assert.equal(U.codexPlanFromEntry({ id_token: jwt }), 'pro');
	assert.equal(U.codexPlanFromEntry({ id_token: { chatgpt_account_id: 'x' } }), '');
});

test('modelListMatches：精确 / 同系列 / 正向前缀，反向不匹配', () => {
	assert.equal(U.modelListMatches('gpt-5.5', 'gpt-5.5'), true);
	assert.equal(U.modelListMatches('gemini-3.7-flash', 'gemini-3.7-flash-high'), true);
	assert.equal(U.modelListMatches('gpt-5.5-mini', 'gpt-5.5'), false);
	assert.equal(U.modelListMatches('', 'x'), false);
});

test('modelFamily / providerFamilyFromId / normalizeProvider', () => {
	assert.equal(U.modelFamily('claude-opus-4-6-thinking'), 'claude');
	assert.equal(U.modelFamily('o3-mini'), 'gpt');
	assert.equal(U.modelFamily('grok-4'), 'xai');
	assert.equal(U.modelFamily('unknown-model'), '');
	assert.equal(U.providerFamilyFromId('team-claude'), 'claude');
	assert.equal(U.normalizeProvider('anthropic'), 'claude');
	assert.equal(U.normalizeProvider('grok'), 'xai');
	assert.equal(U.normalizeProvider('zai'), 'glm');
});

test('pooledAll 保序且限制并发', async () => {
	let inFlight = 0;
	let peak = 0;
	const out = await U.pooledAll([30, 10, 20, 5, 15, 25], 2, async (ms, i) => {
		inFlight += 1;
		peak = Math.max(peak, inFlight);
		await new Promise((r) => setTimeout(r, ms));
		inFlight -= 1;
		return i;
	});
	assert.deepEqual(out, [0, 1, 2, 3, 4, 5]);
	assert.ok(peak <= 2, `peak concurrency ${peak} should be <= 2`);
});
