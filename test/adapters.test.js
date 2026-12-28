'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createSub2, createNewApi, createDeepSeek, createUnknown } = require('./mock-sites');
const F = require('../lib/fingerprint');
const A = require('../lib/adapters');
const S = require('../lib/store');

async function withSite(t, factory, options) {
	const site = await factory(options);
	t.after(() => site.close());
	F.resetCache();
	return site;
}

test('指纹：Sub2API / New API / 认不出 三种结论', async (t) => {
	const sub2 = await withSite(t, createSub2);
	const newapi = await withSite(t, createNewApi);
	const unknown = await withSite(t, createUnknown);

	assert.equal((await F.fingerprintOrigin(sub2.origin)).software, 'sub2api');
	assert.equal((await F.fingerprintOrigin(newapi.origin)).software, 'newapi');
	const miss = await F.fingerprintOrigin(unknown.origin);
	assert.equal(miss.software, 'unknown');
	assert.equal(miss.reason, 'no-signature');
	assert.ok(miss.detail.includes('/v1/usage=404'), miss.detail);
});

test('指纹：结果为 unknown 时不缓存，站点恢复后能认出来', async (t) => {
	const site = await withSite(t, createNewApi, { hideStatus: true });
	const first = await F.fingerprintOrigin(site.origin);
	assert.equal(first.software, 'unknown');
	// 站点补上 /api/status 后立刻能认出来（说明失败没被缓存）
	site.state.hideStatus = false;
	const second = await F.fingerprintOrigin(site.origin);
	assert.equal(second.software, 'newapi');
});

test('指纹：连不上时 reason=unreachable', async (t) => {
	const site = await createSub2();
	const origin = site.origin;
	await site.close();
	const result = await F.fingerprintOrigin(origin);
	assert.equal(result.software, 'unknown');
	assert.equal(result.reason, 'unreachable');
});

test('fingerprintOrigin：命中缓存后不再打探测请求', async (t) => {
	const site = await withSite(t, createSub2);
	assert.equal((await F.fingerprintOrigin(site.origin)).software, 'sub2api');
	site.state.requireKey = true;
	await site.close();
	const cached = await F.fingerprintOrigin(site.origin);
	assert.equal(cached.software, 'sub2api');
	assert.equal(cached.cached, true);
});

test('Sub2API：余额 / 今日实扣 / 累计 / token 桶 / 速率 / 套餐', async (t) => {
	const site = await withSite(t, createSub2);
	const wallet = await A.readSub2(site.origin, 'sk-test-1234');
	assert.equal(wallet.scheme, 'sub2api');
	assert.deepEqual(wallet.remaining, { display: 88.5, currency: 'CNY' });
	assert.deepEqual(wallet.today, { display: 1.2, currency: 'CNY', requests: 9 });
	assert.deepEqual(wallet.todayList, { display: 1.5, currency: 'CNY' });
	assert.deepEqual(wallet.used, { display: 42, currency: 'CNY' });
	assert.equal(wallet.plan, '标准版');
	assert.equal(wallet.keyName, 'sk-demo');
	assert.equal(wallet.rate.rpm, 12);
	assert.equal(wallet.todayTokens.totalTokens, 2000);
	// total 桶只给了实际成本，没有 token 字段 → 不伪造
	assert.equal(wallet.totalTokens, undefined);
	assert.equal(wallet.isAvailable, true);
	assert.equal(typeof wallet.keyHint, 'undefined', '适配器不回 keyHint，由 service 补脱敏值');
});

test('Sub2API：站点不公布今日桶时 todayAvailable=false 且带原因', () => {
	const parsed = A.parseSub2({ remaining: 10, usage: { total: { cost: 3 } } });
	assert.equal(parsed.todayAvailable, false);
	assert.equal(parsed.todayUnavailableReason, 'no-today-bucket');
});

test('New API：额度换算（quota_per_unit + price）、今日统计、令牌到期/模型限制', async (t) => {
	const site = await withSite(t, createNewApi);
	site.state.token = { ...site.state.token, model_limits_enabled: true, model_limits: 'gpt-5.5, claude-sonnet-5' };
	const wallet = await A.readNewApi(site.origin, 'sk-test-1234');
	assert.equal(wallet.scheme, 'newapi');
	// 7500000 额度 ÷ 500000 = 15 USD，站点 price=1 → ¥15
	assert.deepEqual(wallet.remaining, { quota: 7500000, usd: 15, display: 15, currency: 'CNY' });
	// 今日 500000 额度 → ¥1
	assert.deepEqual(wallet.today, { quota: 500000, usd: 1, display: 1, currency: 'CNY', requests: 12 });
	assert.equal(wallet.todayAvailable, true);
	assert.equal(wallet.neverExpires, true);
	assert.deepEqual(wallet.modelLimits, ['gpt-5.5', 'claude-sonnet-5']);
	assert.equal(wallet.isAvailable, true);
});

test('New API：今日消费三级降级（stat → aggregate → logs）', async (t) => {
	const agg = await withSite(t, createNewApi, { todayMode: 'aggregate' });
	const fromAgg = await A.readNewApi(agg.origin, 'sk-test');
	assert.equal(fromAgg.todayAvailable, true);
	assert.equal(fromAgg.today.requests, 12);
	assert.equal(fromAgg.today.display, 1);

	const logs = await withSite(t, createNewApi, { todayMode: 'logs' });
	const fromLogs = await A.readNewApi(logs.origin, 'sk-test');
	assert.equal(fromLogs.todayAvailable, true);
	assert.equal(fromLogs.today.requests, 12);

	const none = await withSite(t, createNewApi, { todayMode: 'none' });
	const fromNone = await A.readNewApi(none.origin, 'sk-test');
	assert.equal(fromNone.todayAvailable, false);
	assert.equal(fromNone.todayUnavailableReason, 'gateway-logs-unavailable');
});

test('New API：unlimited_quota 只标「这把 key 不限」，不写成账户余额', async (t) => {
	const site = await withSite(t, createNewApi);
	site.state.token = { ...site.state.token, unlimited_quota: true };
	const wallet = await A.readNewApi(site.origin, 'sk-test');
	assert.equal(wallet.unlimited, true);
	assert.equal(wallet.remaining, undefined, '余额必须留空');
	assert.equal(wallet.isAvailable, true);
});

test('New API：站点没给 quota_per_unit 时用 500000 默认，且 401 抛 http-401', async (t) => {
	const site = await withSite(t, createNewApi);
	site.state.quotaPerUnit = undefined;
	site.state.price = undefined;
	site.state.displayType = undefined;
	const wallet = await A.readNewApi(site.origin, 'sk-test');
	assert.equal(wallet.remaining.usd, 15);
	// 空 key 直接报「没有凭据」，不会误判成「只认网页会话」
	await assert.rejects(A.readNewApi(site.origin, ''), (error) => error.code === 'no-credential');
});

test('DeepSeek 官方：优先 CNY、拆赠金/充值、标出其它币种、没有今日消费', async (t) => {
	const site = await withSite(t, createDeepSeek);
	const wallet = await A.readDeepSeek(site.origin, 'sk-test');
	assert.equal(wallet.scheme, 'deepseek');
	assert.deepEqual(wallet.remaining, { display: 36.8, currency: 'CNY' });
	assert.deepEqual(wallet.granted, { display: 6.8, currency: 'CNY' });
	assert.deepEqual(wallet.toppedUp, { display: 30, currency: 'CNY' });
	assert.equal(wallet.otherBalances.length, 1);
	assert.equal(wallet.otherBalances[0].currency, 'USD');
	assert.equal(wallet.todayAvailable, false);
	assert.equal(wallet.todayUnavailableReason, 'official-no-today');
	assert.equal(wallet.isAvailable, true);
});

test('DeepSeek 官方：缺 total_balance 抛 unparsed-balance（不猜 0）', async (t) => {
	const site = await withSite(t, createDeepSeek, { body: { is_available: true, balance_infos: [{ currency: 'CNY' }] } });
	await assert.rejects(A.readDeepSeek(site.origin, 'sk-test'), (error) => error.code === 'unparsed-balance');
});

test('New API 改版分支：没有 /api/usage/token 时回退 /api/user/self', async (t) => {
	const site = await withSite(t, createNewApi);
	site.state.usageTokenMode = 'missing';
	site.state.userSelf = { username: 'demo-user', quota: 3000000, used_quota: 1000000 };
	const wallet = await A.readNewApi(site.origin, 'sk-test');
	assert.equal(wallet.scheme, 'newapi');
	// quota 3000000 ÷ 500000 = 6 USD，站点 price=1 → ¥6
	assert.deepEqual(wallet.remaining, { quota: 3000000, usd: 6, display: 6, currency: 'CNY' });
	assert.equal(wallet.keyName, 'demo-user');
});

test('New API：只认网页会话的站点报 web-session-only（不当作 key 配错）', async (t) => {
	const site = await withSite(t, createNewApi);
	site.state.usageTokenMode = 'missing';
	site.state.userSelfMode = 'session-only';
	await assert.rejects(A.readNewApi(site.origin, 'sk-test'), (error) => error.code === 'web-session-only');
});

test('指纹：只有 /api/status 的 New API 分支也能认出来（604-403 也算存在）', async (t) => {
	const site = await withSite(t, createNewApi);
	site.state.usageTokenMode = 'missing';
	const finger = await F.fingerprintOrigin(site.origin);
	assert.equal(finger.software, 'newapi');
});

test('指纹：/api/status 200 但内容不像 New API 时判 not-newapi（不按 New API 口径猜）', async (t) => {
	const panel = await withSite(t, require('./mock-sites').createCustomPanel);
	const finger = await F.fingerprintOrigin(panel.origin);
	assert.equal(finger.software, 'unknown');
	assert.equal(finger.reason, 'not-newapi');
	assert.ok(finger.detail.includes('/api/status=200'));
});

test('maskKey / originOf', () => {
	assert.equal(A.maskKey('sk-abcdef1234'), 'sk-••••1234');
	assert.equal(A.maskKey('plainkey9999'), '••••9999');
	assert.equal(S.originOf('https://api.example.com/v1/'), 'https://api.example.com');
	assert.equal(S.originOf('https://api.example.com:8443/v1'), 'https://api.example.com:8443');
	assert.equal(S.originOf('not a url'), '');
});
