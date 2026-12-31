'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSub2, createNewApi, createDeepSeek, createUnknown } = require('./mock-sites');
const { createMockCpa } = require('./cpa/mock-cpa');
const { createFakeProviderHttp } = require('./fake-provider-http');
const F = require('../lib/fingerprint');
const { createService } = require('../lib/service');
const { createProviderAccess } = require('../lib/provider-access');

async function tmpDir(t) {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gw-wallet-'));
	t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
	return dir;
}

/**
 * 起一个服务。
 * `hostProviders` 形态与 v5 测试里的凭据表一致：`{ providerId: { name, apiUrl, apiKey } }`，
 * 但这里交给假的 v6 `ctx.providerHttp`（只给元信息 + 代发，插件拿不到 apiKey）。
 */
async function startService(t, dir, hostProviders = {}, extra = {}) {
	F.resetCache();
	const providerHttp = createFakeProviderHttp(hostProviders);
	const service = createService({
		dataDir: dir,
		log: () => {},
		providers: createProviderAccess(providerHttp),
		...extra,
	});
	await service.start();
	t.after(() => service.stop());
	await service.ready.catch(() => {});
	return service;
}

const byOrigin = (state, origin) => state.instances.find((item) => item.origin === origin);

test('自动发现：只接入认得出的账本站点；没有凭据的也接入但标「未配置密钥」', async (t) => {
	const sub2 = await createSub2();
	const newapi = await createNewApi();
	t.after(() => sub2.close());
	t.after(() => newapi.close());
	const dir = await tmpDir(t);
	const service = await startService(t, dir, {
		'p-sub2': { id: 'p-sub2', name: '某中转', apiUrl: `${sub2.origin}/v1`, apiKey: 'sk-sub2-9999' },
		'p-new': { id: 'p-new', name: 'New API 站', apiUrl: `${newapi.origin}/v1`, apiKey: 'sk-new-8888' },
		'p-nokey': { id: 'p-nokey', name: '没有密钥', apiUrl: `${sub2.origin}/v1`, apiKey: '' },
	});
	let state = await service.discover({
		providers: [
			{ id: 'p-sub2', name: '某中转', apiUrl: `${sub2.origin}/v1` },
			{ id: 'p-new', name: 'New API 站', apiUrl: `${newapi.origin}/v1` },
			{ id: 'p-dup', name: '重复地址', apiUrl: `${sub2.origin}/v1` },
		],
	});
	await service.refresh();
	state = service.state();

	assert.equal(state.instances.length, 2, '同 origin 去重；只接入认得出的两个站点');
	const a = byOrigin(state, sub2.origin);
	assert.equal(a.source, 'provider');
	assert.equal(a.name, '某中转');
	assert.equal(a.scheme, 'sub2api');
	assert.equal(a.level, 'ok');
	assert.equal(a.wallet.remaining.display, 88.5);
	assert.equal(a.hasKey, true, '宿主供应商有凭据（由宿主代发，插件看不到 key）');
	// v6 不向插件暴露 apiKey，连脱敏 hint 都给不出来
	assert.equal(a.keyHint, null);
	// 完整 key 不能出现在状态里
	const dump = JSON.stringify(state);
	assert.equal(dump.includes('sk-sub2-9999'), false, 'state 里不能出现完整 key');
	assert.equal(dump.includes('sk-new-8888'), false);

	const b = byOrigin(state, newapi.origin);
	assert.equal(b.scheme, 'newapi');
	assert.equal(b.wallet.remaining.display, 15);
});

test('手动站点：保存后立刻读账本；移除后连快照一起清掉', async (t) => {
	const sub2 = await createSub2();
	t.after(() => sub2.close());
	const dir = await tmpDir(t);
	const service = await startService(t, dir);

	let state = await service.saveManual({ origin: `${sub2.origin}/v1`, apiKey: 'sk-manual-1234', name: '手动站' });
	assert.equal(state.instances.length, 1);
	const item = state.instances[0];
	assert.equal(item.source, 'manual');
	assert.equal(item.origin, sub2.origin);
	assert.equal(item.name, '手动站');
	assert.equal(item.wallet.remaining.display, 88.5);
	assert.equal(item.history.length, 1, '刷新成功会记一条当日快照');
	assert.equal(item.hasKey, true);
	assert.equal(item.keyHint, 'sk-••••1234', '手动站点的 key 在插件自己手里，仍显示脱敏值');

	const config = JSON.parse(await fs.promises.readFile(path.join(dir, 'config.json'), 'utf8'));
	assert.equal(config.manual[0].apiKey, 'sk-manual-1234');

	state = await service.saveManual({ origin: sub2.origin, remove: true });
	assert.equal(state.instances.length, 0);
	const snapshots = JSON.parse(await fs.promises.readFile(path.join(dir, 'snapshots.json'), 'utf8'));
	assert.deepEqual(Object.keys(snapshots), [], '移除站点时历史一并清掉');

	await assert.rejects(service.saveManual({ origin: 'not a url', apiKey: 'k' }), (error) => error.code === 'invalid-origin');
});

test('自动发现开关：关掉的供应商不再出现，重新打开后回到列表', async (t) => {
	const sub2 = await createSub2();
	t.after(() => sub2.close());
	const dir = await tmpDir(t);
	const service = await startService(t, dir, { p1: { apiKey: 'sk-x-1111', apiUrl: `${sub2.origin}/v1` } });
	const providers = [{ id: 'p1', name: '某站', apiUrl: `${sub2.origin}/v1` }];

	await service.discover({ providers: [{ id: 'p1', name: '某站', apiUrl: `${sub2.origin}/v1` }] });
	await service.refresh();
	assert.equal(service.state().instances.length, 1);

	let state = await service.setProviderEnabled({ providerId: 'p1', enabled: false });
	assert.equal(state.instances.length, 0);
	assert.deepEqual(state.settings.disabledProviders, ['p1']);
	// 重新 discover 也不应把它带回来
	await service.discover({ providers });
	assert.equal(service.state().instances.length, 0);

	state = await service.setProviderEnabled({ providerId: 'p1', enabled: true });
	assert.equal(state.instances.length, 1);
});

test('认不出的站点不自动接入，而是进「候选」；手动接入后才成为站点', async (t) => {
	const unknown = await createUnknown();
	t.after(() => unknown.close());
	const dir = await tmpDir(t);
	const service = await startService(t, dir, { p1: { apiKey: 'sk-x-2222', apiUrl: `${unknown.origin}/v1` } });
	const state = await service.discover({ providers: [{ id: 'p1', name: '未知站', apiUrl: `${unknown.origin}/v1` }] });
	assert.equal(state.instances.length, 0, '认不出的不自动接入');
	assert.equal(state.candidates.length, 1);
	assert.equal(state.candidates[0].origin, unknown.origin);
	assert.equal(state.candidates[0].reason, 'no-signature');
	assert.equal(state.candidates[0].hasKey, true);
	assert.equal(state.candidates[0].adopted, false);
});

test('刷新失败保留上次成功数字并标 stale；恢复后转回正常', async (t) => {
	const site = await createSub2();
	const dir = await tmpDir(t);
	const service = await startService(t, dir, { p1: { apiKey: 'sk-x-3333', apiUrl: `${site.origin}/v1` } });
	await service.discover({ providers: [{ id: 'p1', name: '某站', apiUrl: `${site.origin}/v1` }] });
	await service.refresh();
	assert.equal(service.state().instances[0].level, 'ok');

	await site.close();
	await service.refresh();
	let item = service.state().instances[0];
	assert.equal(item.level, 'stale');
	assert.equal(item.stale, true);
	assert.equal(item.error.code, 'unreachable');
	assert.equal(item.wallet.remaining.display, 88.5, '仍显示上次成功数字');
});

test('评级与汇总：低于阈值算 low、CNY/USD 分开合计、天数按今日实扣估算', async (t) => {
	const sub2 = await createSub2();
	const ds = await createDeepSeek();
	t.after(() => sub2.close());
	t.after(() => ds.close());
	const dir = await tmpDir(t);
	const service = await startService(
		t,
		dir,
		{
			a: { apiKey: 'sk-a-1111', apiUrl: `${sub2.origin}/v1` },
			b: { apiKey: 'sk-b-2222', apiUrl: ds.origin },
		},
		{ officialDeepSeekHosts: [ds.origin.replace('http://', '')] },
	);
	await service.discover({
		providers: [
			{ id: 'a', name: '中转', apiUrl: `${sub2.origin}/v1` },
			{ id: 'b', name: 'DeepSeek', apiUrl: ds.origin },
		],
	});
	await service.refresh();
	let state = service.state();
	const cny = state.overall.cny.display;
	assert.equal(cny, 125.3, '88.5 + 36.8');
	assert.equal(state.overall.usd, null, 'DeepSeek 的 USD 是「另有余额」，不计入主合计');

	// 阈值调高 → 该站变 low（88.5 < 100）
	state = await service.updateSettings({ lowCny: 100 });
	assert.equal(byOrigin(state, sub2.origin).level, 'low');
	assert.equal(state.overall.low, 2);

	// daysLeft 用今日实扣：88.5 / 1.2 ≈ 73.8 天
	assert.equal(byOrigin(state, sub2.origin).daysLeft, 73.8);
	// DeepSeek 没有今日消费、也没有历史 → 未知
	assert.equal(byOrigin(state, ds.origin).daysLeft, null);

	// 余额为 0 → empty
	sub2.state.usage = { ...sub2.state.usage, remaining: 0 };
	await service.updateSettings({ lowCny: 5 });
	await service.refresh();
	assert.equal(byOrigin(service.state(), sub2.origin).level, 'empty');
});

test('插件重启后自动重放上次发现的供应商（不必等用户打开面板）', async (t) => {
	const sub2 = await createSub2();
	t.after(() => sub2.close());
	const dir = await tmpDir(t);
	const first = await startService(t, dir, { p1: { apiKey: 'sk-x-4444', apiUrl: `${sub2.origin}/v1` } });
	await first.discover({ providers: [{ id: 'p1', name: '某站', apiUrl: `${sub2.origin}/v1` }] });
	assert.equal(first.state().instances.length, 1);
	await first.stop();

	// 新进程：只 start，不调 discover
	const second = await startService(t, dir, { p1: { apiKey: 'sk-x-4444', apiUrl: `${sub2.origin}/v1` } });
	const state = second.state();
	assert.equal(state.instances.length, 1, '重启后应自动恢复站点');
	assert.equal(state.instances[0].name, '某站');
	assert.equal(state.instances[0].level, 'ok');
	assert.equal(state.instances[0].wallet.remaining.display, 88.5);
});

test('重启重放时也做识别：knownProviders 里认不出的站点不会被加回来', async (t) => {
	const sub2 = await createSub2();
	const unknown = await createUnknown();
	t.after(() => sub2.close());
	t.after(() => unknown.close());
	const dir = await tmpDir(t);
	// 模拟旧版本留下的配置：knownProviders 里混着一个认不出的站点
	await fs.promises.writeFile(
		path.join(dir, 'config.json'),
		JSON.stringify({ knownProviders: [{ id: 'ok', name: '好站', apiUrl: sub2.origin }, { id: 'bad', name: '未知站', apiUrl: unknown.origin }] }),
	);
	const credentials = { ok: { apiKey: 'sk-ok-1111', apiUrl: `${sub2.origin}/v1` }, bad: { apiKey: 'sk-bad-2222', apiUrl: `${unknown.origin}/v1` } };
	const service = await startService(t, dir, credentials);
	await service.ready.catch(() => {});
	const state = service.state();
	assert.deepEqual(state.instances.map((item) => item.origin), [sub2.origin], '只重放认得出的站点');
	assert.equal(state.instances[0].level, 'ok');
});

test('重启后「可接入」候选不会变空（knownCandidates 落盘并重放）', async (t) => {
	const sub2 = await createSub2();
	const unknown = await createUnknown();
	t.after(() => sub2.close());
	t.after(() => unknown.close());
	const dir = await tmpDir(t);
	const credentials = {
		a: { apiKey: 'sk-a-5555', apiUrl: `${sub2.origin}/v1` },
		b: { apiKey: 'sk-b-6666', apiUrl: `${unknown.origin}/v1` },
	};
	const first = await startService(t, dir, credentials);
	await first.discover({
		providers: [
			{ id: 'a', name: '能读的中转', apiUrl: `${sub2.origin}/v1` },
			{ id: 'b', name: '认不出的站', apiUrl: `${unknown.origin}/v1` },
		],
	});
	assert.equal(first.state().candidates.length, 1);
	await first.stop();

	// 新进程：只 start（没有 discover），候选应在
	const second = await startService(t, dir, credentials);
	assert.equal(second.state().instances.length, 1, '只有认得出且读得到的被重放');
	assert.equal(second.state().candidates.length, 1, '候选也要重放，否则设置页会显示「没有待接入」');
	assert.equal(second.state().candidates[0].name, '认不出的站');
	assert.equal(second.state().candidates[0].reason, 'no-signature');
});

test('统一球列表：钱包站点与 CPA 实例各自一个球，不跨源聚合', async (t) => {
	const sub2 = await createSub2();
	t.after(() => sub2.close());
	const dir = await tmpDir(t);
	const service = await startService(t, dir, { p1: { apiKey: 'sk-x-7777', apiUrl: `${sub2.origin}/v1` } });
	await service.discover({ providers: [{ id: 'p1', name: '中转', apiUrl: `${sub2.origin}/v1` }] });
	await service.refresh();

	const state = service.state();
	assert.equal(state.balls.length, 1, '没有 CPA 实例时只有钱包球');
	const ball = state.balls[0];
	assert.equal(ball.kind, 'wallet');
	assert.equal(ball.id, `wallet:${state.instances[0].key}`);
	assert.equal(ball.scheme, 'sub2api', '球带上面板类型，前端据此选 logo');
	assert.equal(ball.value.type, 'money');
	assert.equal(ball.value.money.display, 88.5);
	assert.equal(ball.level, 'ok');
});

test('统一添加：只给地址+密钥，自动识别是 New API / Sub2API / DeepSeek / CPA', async (t) => {
	const sub2 = await createSub2();
	const ds = await createDeepSeek();
	const unknown = await createUnknown();
	const cpa = await createMockCpa();
	t.after(() => sub2.close());
	t.after(() => ds.close());
	t.after(() => unknown.close());
	t.after(() => cpa.close());
	const dir = await tmpDir(t);
	const service = await startService(t, dir, {}, { officialDeepSeekHosts: [ds.origin.replace('http://', '')] });

	// Sub2API：识别成钱包站点
	let state = await service.addInstance({ origin: `${sub2.origin}/v1`, apiKey: 'sk-s2a-1111' });
	assert.equal(state.added?.kind, 'wallet');
	assert.equal(state.added?.scheme, 'sub2api');
	assert.ok(state.instances.some((i) => i.origin === sub2.origin));

	// DeepSeek 官方：按域名识别，不需要指纹
	state = await service.addInstance({ origin: ds.origin, apiKey: 'sk-ds-2222' });
	assert.equal(state.added?.scheme, 'deepseek');

	// CPA：识别成 CPA 实例，进 cpa.instances 而不是钱包站点
	state = await service.addInstance({ origin: cpa.base, apiKey: cpa.key });
	assert.equal(state.added?.kind, 'cpa');
	assert.equal(state.added?.scheme, 'cpa');
	assert.ok(state.cpa.instances.some((i) => i.baseURL.startsWith(cpa.base)), 'CPA 应进 cpa.instances');
	assert.equal(state.instances.some((i) => i.origin.startsWith(cpa.base)), false, 'CPA 不该被塞进钱包站点');

	// 认不出的：明确报错并带探测证据
	await assert.rejects(
		() => service.addInstance({ origin: `${unknown.origin}/v1`, apiKey: 'sk-x-4444' }),
		(error) => error.code === 'unknown-software' && /CPA=/.test(String(error.detail)),
	);
});

test('设置夹取范围并持久化', async (t) => {
	const dir = await tmpDir(t);
	const service = await startService(t, dir);
	let state = await service.updateSettings({ refreshMinutes: 2000, lowCny: -3, lowUsd: 999999, lowDays: 400 });
	assert.deepEqual(
		{ r: state.settings.refreshMinutes, c: state.settings.lowCny, u: state.settings.lowUsd, d: state.settings.lowDays },
		{ r: 1440, c: 5, u: 100000, d: 365 },
	);
	state = await service.updateSettings({ refreshMinutes: 0.5, lowCny: 12.5, lowDays: 2 });
	assert.equal(state.settings.refreshMinutes, 10);
	const config = JSON.parse(await fs.promises.readFile(path.join(dir, 'config.json'), 'utf8'));
	assert.equal(config.lowCny, 12.5);
	assert.equal(config.lowDays, 2);
});

test('插件入口：apply 只注册（无 I/O），onStart 才读盘；RPC 与三个槽位接线正确', async (t) => {
	const dir = await tmpDir(t);
	const Plugin = require('../index.js');
	const rpc = {};
	const slots = [];
	let dataDirAsked = 0;
	// 假 v6 ctx：storage.dataDir 用 getter 计数，证明 apply 不碰数据目录
	const ctx = {
		apiVersion: 6,
		storage: {
			get dataDir() {
				dataDirAsked += 1;
				return dir;
			},
		},
		plugin: { dataDir: dir },
		rpc: { register: (methods) => Object.assign(rpc, methods) },
		slots: { register: (slot) => slots.push(slot) },
		logger: { warn: () => {} },
		providerHttp: createFakeProviderHttp({}),
	};
	const plugin = new Plugin();
	assert.equal(plugin.manifest.id, 'gateway-wallet');
	assert.equal(plugin.manifest.apiVersion, 6, 'v6 入口');
	await plugin.apply(ctx);
	assert.equal(dataDirAsked, 0, 'apply 不做 I/O');
	await assert.rejects(rpc.get_state(), (error) => error.code === 'not_started');
	assert.deepEqual(Object.keys(rpc).sort(), ['add_instance', 'discover', 'enable_cpa_usage', 'get_state', 'refresh', 'save_cpa_instance', 'save_manual', 'set_provider', 'update_cpa_settings', 'update_settings']);
	assert.deepEqual(
		slots.map((slot) => [slot.name, slot.component]),
		[
			['overlay', 'WalletOverlay'],
			['settings', 'WalletSettings'],
			['shell.titlebar', 'WalletOverlay'],
		],
	);
	assert.equal(slots.find((slot) => slot.name === 'settings').meta.label, '余额聚合监控');

	await plugin.onStart(ctx);
	assert.equal(dataDirAsked, 1);
	const state = await rpc.get_state();
	assert.deepEqual(state.instances, []);
	assert.equal(state.overall.sites, 0);
	await plugin.onStop();
	await assert.rejects(rpc.get_state(), (error) => error.code === 'not_started');
});

test('CPA 代表账号：主值取最紧窗口；有 0% 窗口的账号只在全都如此时才上场', () => {
	const { pickRepresentativeAccount } = require('../lib/service');
	const accounts = (rows) => rows.map(([name, ...wins]) => ({
		name,
		windows: wins.map(([type, pct]) => ({ windowType: type, label: type, remainingPercent: pct, resetAt: Date.now() + 3600_000 })),
	}));

	// A：只有一个号，5 小时已用完 → 主值必须是 0%，不能拿周额度 69% 充数
	const single = pickRepresentativeAccount(accounts([['only', ['5h', 0], ['7d', 69]]]));
	assert.equal(single.account.name, 'only');
	assert.equal(single.remaining, 0, '5 小时用完就该显示 0%，不是周额度的 69%');

	// B：一个号 5h 见底、另一个号健康 → 选健康的那个
	const two = pickRepresentativeAccount(accounts([
		['zhenxu', ['5h', 0], ['7d', 69]],
		['aihai', ['7d', 86]],
	]));
	assert.equal(two.account.name, 'aihai');
	assert.equal(two.remaining, 86);

	// C：都健康 → 选更紧的（取该号的紧窗口）
	const healthy = pickRepresentativeAccount(accounts([
		['x', ['5h', 50], ['7d', 90]],
		['y', ['5h', 30], ['7d', 88]],
	]));
	assert.equal(healthy.account.name, 'y');
	assert.equal(healthy.remaining, 30);

	// D：全都见底 → 才用它们（此时主值是 0）
	const allBad = pickRepresentativeAccount(accounts([
		['p', ['5h', 0], ['7d', 40]],
		['q', ['5h', 0], ['7d', 20]],
	]));
	assert.equal(allBad.remaining, 0);

	// E：报错的账号不参与
	const withErr = pickRepresentativeAccount([
		{ name: 'bad', error: { code: 'x' }, windows: [{ remainingPercent: 5 }] },
		{ name: 'ok', windows: [{ windowType: '7d', label: '7d', remainingPercent: 70, resetAt: 0 }] },
	]);
	assert.equal(withErr.account.name, 'ok');
});

test('悬浮球尺寸：三档可选，默认中，非法值回落到中', async (t) => {
	const dir = await tmpDir(t);
	const service = await startService(t, dir);
	assert.equal(service.state().settings.ballSize, 'md', '默认是中档');

	let state = await service.updateSettings({ ballSize: 'lg' });
	assert.equal(state.settings.ballSize, 'lg');
	await service.stop();

	// 重启后仍然是 lg
	const again = await startService(t, dir);
	assert.equal(again.state().settings.ballSize, 'lg', '尺寸持久化');

	// 非法值回落
	state = await again.updateSettings({ ballSize: 'huge' });
	assert.equal(state.settings.ballSize, 'md');
});

test('KPI 实例数包含 CPA 实例', async (t) => {
	const sub2 = await createSub2();
	t.after(() => sub2.close());
	const dir = await tmpDir(t);
	const service = await startService(t, dir, { p1: { apiKey: 'sk-x-9999', apiUrl: `${sub2.origin}/v1` } });
	await service.discover({ providers: [{ id: 'p1', name: '中转', apiUrl: `${sub2.origin}/v1` }] });

	let state = service.state();
	assert.equal(state.overall.walletSites, 1, '1 个中转站');
	assert.equal(state.overall.cpaSites, 0, '还没有 CPA');
	assert.equal(state.overall.sites, 1, '合计 1');

	// 加一个 CPA 实例（走统一入口，会自动识别）
	const cpa = await createMockCpa();
	t.after(() => cpa.close());
	state = await service.addInstance({ origin: cpa.base, apiKey: cpa.key });
	assert.equal(state.overall.cpaSites, 1);
	assert.equal(state.overall.sites, 2, '站点 + CPA 一起算实例数');
});
