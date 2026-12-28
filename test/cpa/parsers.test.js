'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const P = require('../../lib/cpa/parsers');

const soon = (hours) => new Date(Date.now() + hours * 3600 * 1000).toISOString();

test('resetFromUnix 同时接受秒与毫秒；resetFromSeconds 从现在起算', () => {
	const now = Date.now();
	assert.ok(Math.abs(P.resetFromUnix(Math.floor(now / 1000)) - now) < 2000);
	assert.ok(Math.abs(P.resetFromUnix(now) - now) < 2000);
	assert.equal(P.resetFromUnix(0), null);
	assert.equal(P.resetFromUnix('x'), null);
	assert.equal(P.resetFromISO('nope'), null);
	assert.equal(P.resetFromISO(''), null);
	assert.ok(P.resetFromSeconds(60) - now > 55_000 && P.resetFromSeconds(60) - now <= 61_000);
	assert.equal(P.resetFromSeconds(-1), null);
});

test('windowRow 默认值与夹取', () => {
	const row = P.windowRow({ id: 'a', usedPercent: 120 });
	assert.equal(row.remainingPercent, 0);
	assert.equal(row.usedPercent, 100);
	assert.equal(row.exhausted, true);
	assert.equal(row.label, '');
	assert.equal(P.windowRow({ id: 'b', label: 'Weekly thing' }).windowType, '7d');
});

test('parseCodexWindows：主/次窗口、耗尽提示、代码审查与额外限额', () => {
	const rows = P.parseCodexWindows({
		plan_type: 'plus',
		rate_limit: {
			allowed: true,
			primary_window: { used_percent: 42.5, limit_window_seconds: 18000, reset_after_seconds: 4700 },
			secondary_window: { used_percent: 81.2, limit_window_seconds: 604800, reset_after_seconds: 480000 },
		},
		code_review_rate_limit: {
			limit_reached: true,
			primary_window: { reset_after_seconds: 100 },
		},
		additional_rate_limits: [{ limit_name: 'jq', rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000 } } }],
	});
	assert.deepEqual(
		rows.map((r) => [r.id, r.windowType, r.scope, Math.round(r.remainingPercent * 10) / 10]),
		[
			['code-5h', '5h', '', 57.5],
			['code-7d', '7d', '', 18.8],
			['code-review-5h', '5h', 'Code review', 0],
			['extra:jq-5h', '5h', 'jq', 90],
		],
	);
	assert.equal(rows[2].exhausted, true);
	assert.ok(rows[0].resetAt > Date.now());
	assert.equal(P.parseCodexWindows({}).length, 0);
	// allowed:false 且无重置时间 → 无数据，不伪造耗尽
	const blocked = P.parseCodexWindows({ rate_limit: { allowed: false, primary_window: { used_percent: 30 } } });
	assert.equal(blocked[0].usedPercent, 30);
	assert.equal(blocked[0].exhausted, false);
});

test('parseCodexWindows：只有一个周窗口的套餐按真实时长标注，不硬标 5 小时', () => {
	// 真实 Codex ProLite 账号：只有主窗口，时长 7 天，重置在 6 天后
	const weekly = P.parseCodexWindows({ plan_type: 'prolite', rate_limit: { allowed: true, primary_window: { used_percent: 51, limit_window_seconds: 604800, reset_after_seconds: 6.5 * 86400 } } });
	assert.deepEqual(
		weekly.map((r) => [r.id, r.windowType, r.remainingPercent]),
		[['code-7d', '7d', 49]],
	);
	// 主 7d + 次 30d
	const long = P.parseCodexWindows({ rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 604800 }, secondary_window: { used_percent: 20, limit_window_seconds: 2592000 } } });
	assert.deepEqual(
		long.map((r) => [r.id, r.windowType]),
		[
			['code-7d', '7d'],
			['code-30d', '30d'],
		],
	);
	// 时长缺失：退回「主窗口 = 5 小时」惯例
	const unknown = P.parseCodexWindows({ rate_limit: { primary_window: { used_percent: 1 } } });
	assert.equal(unknown[0].windowType, '5h');
	// 常规 Plus 形状（主 5h / 次 7d）不受影响
	const plus = P.parseCodexWindows({ rate_limit: { primary_window: { used_percent: 30, limit_window_seconds: 18000 }, secondary_window: { used_percent: 60, limit_window_seconds: 604800 } } });
	assert.deepEqual(
		plus.map((r) => r.windowType),
		['5h', '7d'],
	);
});

test('parseRecentRequests 容忍三种形状', () => {
	const now = Date.now();
	assert.deepEqual(P.parseRecentRequests({ recent_requests: [now - 1000, now - 6 * 3600 * 1000, now - 8 * 86400 * 1000] }), { h5: 1, d7: 2 });
	assert.deepEqual(P.parseRecentRequests({ recentRequests: [{ success: 3, failed: 1 }] }), { h5: 4, d7: 4 });
	assert.deepEqual(P.parseRecentRequests({ recent_requests: { '5h': 7, '7d': 9 } }), { h5: 7, d7: 9 });
	assert.equal(P.parseRecentRequests({}), null);
});

test('antigravitySummaryRows 保留原始标签/组名并解析 resetAt', () => {
	const rows = P.antigravitySummaryRows({
		groups: [
			{
				displayName: 'Gemini models',
				description: 'Models within this group: Gemini Flash',
				buckets: [
					{ bucketId: 'g5', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.75, resetTime: soon(2) },
					{ bucketId: 'gw', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.9, resetTime: soon(48) },
				],
			},
			{ displayName: 'Claude and GPT models', buckets: [{ remainingFraction: 0.5, resetTime: soon(1) }] },
		],
	});
	assert.equal(rows.length, 3);
	assert.equal(rows[0].label, 'Five Hour Limit Remaining');
	assert.equal(rows[0].groupLabel, 'Gemini models');
	assert.equal(rows[0].remainingPercent, 75);
	assert.equal(rows[0].usedPercent, 25);
	assert.ok(rows[0].resetAt > Date.now());
	assert.deepEqual(rows[0].prefixes, ['gemini']);
	assert.deepEqual(rows[2].prefixes, ['claude', 'gpt']);
	// 无窗口元数据的桶 windowType 为空，由前端按窗口排序兜底处理
	assert.equal(rows[2].windowType, '');
	// 既无比例也无重置时间的桶被丢弃
	assert.equal(P.antigravitySummaryRows({ groups: [{ buckets: [{}] }] }).length, 0);
});

test('antigravityModelRows 按模型产出带分组的行', () => {
	const rows = P.antigravityModelRows({
		models: [
			{ modelId: 'gemini-3-pro', displayName: 'Gemini 3 Pro', quotaInfo: { remainingFraction: 0.4, resetTime: soon(3) } },
			{ modelId: 'claude-sonnet-5', remainingFraction: 0.2 },
		],
	});
	assert.deepEqual(
		rows.map((r) => [r.id, r.groupId, r.remainingPercent]),
		[
			['ag:gemini-3-pro', 'gemini', 40],
			['ag:claude-sonnet-5', 'claude-gpt', 20],
		],
	);
	assert.equal(rows[0].label, 'Gemini 3 Pro');
});

test('geminiBucketRows 去重取保守值；geminiGroupFallbackRows 取最小值', () => {
	const rows = P.geminiBucketRows({
		buckets: [
			{ modelId: 'gemini-3-pro', window: '5h', remainingFraction: 0.8, resetTime: soon(2) },
			{ modelId: 'gemini-3-pro', window: '5h', remainingFraction: 0.3, resetTime: soon(2) },
			{ modelId: 'gemma-2', remainingFraction: 0.5, resetTime: soon(2) },
			{ modelId: 'gpt-5', remainingFraction: 1 },
		],
	});
	assert.equal(rows.length, 2);
	assert.equal(rows[0].remainingPercent, 30);
	assert.equal(rows[0].exhausted, false);

	const grouped = P.geminiGroupFallbackRows({
		buckets: [
			{ modelId: 'gemini-a', remainingFraction: 0.6, resetTime: soon(2) },
			{ modelId: 'gemini-b', remainingFraction: 0.2, resetTime: soon(3) },
			{ modelId: 'gemini-c', remainingFraction: 0.9, resetTime: soon(30) },
		],
	});
	assert.deepEqual(
		grouped.map((g) => [g.id, g.remainingPercent, g.windowType, g.modelIds.length]),
		[
			['gem:group:5h', 20, '5h', 2],
			['gem:group:7d', 90, '7d', 1],
		],
	);
	assert.deepEqual(grouped[0].prefixes, ['gemini', 'gemma']);
});

test('parseClaudeRows：utilization 缩放、scope、limits[] 与 extra_usage', () => {
	const rows = P.parseClaudeRows({
		five_hour: { utilization: 0.25, resets_at: soon(2) },
		seven_day: { utilization: 43, resets_at: soon(72) },
		seven_day_opus: { utilization: 90 },
		iguana_necktie: { utilization: 10 },
		limits: [{ kind: 'weekly_scoped', scope: { model: { display_name: 'Fable' } }, percent: 15, resets_at: soon(100) }],
		extra_usage: { monthly_limit: 100, used_credits: 25 },
	});
	const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
	assert.equal(byId['claude:five_hour'].remainingPercent, 75);
	assert.equal(byId['claude:seven_day_opus'].remainingPercent, 10);
	// limits[] 的 Fable 行（已用 15% → 剩 85%）比 iguana_necktie（剩 90%）更保守：
	// 两行同 scope+type 只留一条，保留首行 id 与首行的重置时间，但取更低的剩余
	assert.equal(rows.filter((r) => r.scope === 'Fable').length, 1);
	const fable = byId['claude:iguana_necktie'];
	assert.equal(fable.remainingPercent, 85);
	assert.ok(fable.resetAt > Date.now());
	assert.equal(byId['claude:extra-monthly'].remainingPercent, 75);
	assert.equal(byId['claude:extra-monthly'].windowType, '30d');
	assert.equal(P.parseClaudeRows({}).length, 0);
});

test('parseKimiRows 与 parseXaiRows', () => {
	const kimi = P.parseKimiRows({
		limits: [
			{ name: 'Weekly limit', used: 20, limit: 100, reset_in: 2.2 * 3600 },
			{ detail: { remaining: 3, limit: 10 }, window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' } },
		],
		usage: { used: 1, limit: 4 },
	});
	assert.deepEqual(
		kimi.map((r) => [r.label, r.windowType, r.remainingPercent]),
		[
			['Weekly limit', '7d', 80],
			['', '5h', 30],
			['', '', 75],
		],
	);
	assert.ok(kimi[0].resetAt > Date.now());

	const weekly = P.parseXaiRows({ config: { creditUsagePercent: 35, currentPeriod: { end: soon(96) }, productUsage: [{ product: 'grok-code', usagePercent: 60 }] } }, 'weekly');
	assert.deepEqual(
		weekly.map((r) => [r.id, r.windowType, r.scope, r.remainingPercent]),
		[
			['xai:weekly', '7d', '', 65],
			['xai:product:0', '7d', 'grok-code', 40],
		],
	);
	const monthly = P.parseXaiRows({ monthlyLimit: { val: 1000 }, used: { val: 250 }, currentPeriod: { end: soon(240) } }, 'monthly');
	assert.deepEqual(
		monthly.map((r) => [r.id, r.remainingPercent, r.resetAt !== null]),
		[['xai:monthly', 75, true]],
	);
	assert.equal(P.parseXaiRows({}, 'weekly').length, 0);
});
