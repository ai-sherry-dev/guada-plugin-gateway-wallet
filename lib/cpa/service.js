/**
 * 服务层：实例合并（自动发现 + 手动）、定时刷新、RPC 快照。
 *
 * 自动发现流程：前端把宿主供应商列表（GET /providers）经 RPC 传进来，后端逐个 baseURL
 * 做 CPA 指纹探测（带缓存），命中的成为「发现实例」；手动添加的实例带 management key，
 * 同 baseURL 时手动条目覆盖发现条目。密钥只在后端内存与 dataDir 里，RPC 永不回传。
 */
'use strict';

const path = require('node:path');

const { text, baseKey, mgmtBase } = require('./util');
const { probeCpa, enableUsageStats, serializeError } = require('./cpa-client');
const { refreshInstance } = require('./accounts');
const { createLedger } = require('./ledger');
const { levelFor, overallLevel, groupedRows, LOW_PCT } = require('./aggregate');
const { normalizeConfig, materialize, createStore } = require('./store');

const PROBE_TTL = 60 * 60 * 1000;
/** 不可达/未知结论用更短的时钟重试，一次瞬时网络失败不会让实例消失一小时。 */
const PROBE_RETRY_TTL = 2 * 60 * 1000;

function createService({ dataDir, log = () => {} }) {
	const store = createStore(dataDir);
	const ledger = createLedger(path.join(dataDir, 'cpa-ledger'));

	let config = normalizeConfig({});
	let probeCache = {};
	/** baseKey → { baseURL, providerId, providerName }；来自最近一次 discover() 的 CPA 命中。 */
	const discovered = new Map();
	/** baseKey → { id, name, baseURL, verdict }；最近一次 discover() 对每个供应商的结论。 */
	const providerVerdicts = new Map();
	/** baseKey → 额度状态。 */
	const quotaByKey = new Map();
	const inflight = new Map();

	let refreshing = false;
	let probing = false;
	let started = false;
	let lastRefreshedAt = 0;
	let nextRefreshAt = 0;
	let timer = null;
	/** 最近一次启动刷新的 promise，便于测试等待。 */
	let ready = Promise.resolve();

	// ── 实例合并 ──

	function instances() {
		const map = new Map();
		// 被用户隐藏的自动发现实例不进列表；手动添加的同地址条目始终显示
		const ignoredKeys = new Set(config.ignored.map((i) => baseKey(i.baseURL)));
		for (const [key, d] of discovered) {
			if (ignoredKeys.has(key)) continue;
			map.set(key, { key, baseURL: d.baseURL, base: mgmtBase(d.baseURL), managementKey: '', manual: false, providerId: d.providerId, providerName: d.providerName });
		}
		for (const inst of config.instances) {
			const m = materialize(inst);
			const prev = map.get(m.key);
			map.set(m.key, { ...m, manual: true, providerId: prev?.providerId ?? '', providerName: prev?.providerName ?? '' });
		}
		return [...map.values()].sort((a, b) => Number(b.manual) - Number(a.manual));
	}

	function findInstance(key) {
		return instances().find((i) => i.key === key) ?? null;
	}

	// ── 自动发现 ──

	/**
	 * @param {{ providers?: Array<{id?:string,name?:string,apiUrl?:string,apiBase?:string,baseUrl?:string,isActive?:boolean}> }} input
	 */
	async function discover(input = {}, { force = false } = {}) {
		const providers = Array.isArray(input?.providers) ? input.providers : [];
		const round = new Map();
		const targets = [];
		for (const p of providers) {
			if (p === null || typeof p !== 'object' || p.isActive === false) continue;
			const baseURL = text(p.apiUrl ?? p.apiBase ?? p.baseUrl);
			const key = baseKey(baseURL);
			if (key === '') continue;
			const info = { id: text(p.id), name: text(p.name), baseURL };
			const hit = probeCache[key];
			if (!force && hit !== undefined && hit !== null) {
				const ttl = hit.cpa === true || hit.verdict === 'no' ? PROBE_TTL : PROBE_RETRY_TTL;
				if (Date.now() - (Number(hit.at) || 0) < ttl) {
					round.set(key, { ...info, verdict: hit.verdict });
					continue;
				}
			}
			if (!targets.some(([k]) => k === key)) targets.push([key, info]);
		}
		if (targets.length > 0) {
			probing = true;
			try {
				await Promise.all(
					targets.map(async ([key, info]) => {
						const verdict = await probeCpa(mgmtBase(info.baseURL));
						const record = { cpa: verdict === 'cpa', verdict, at: Date.now() };
						probeCache[key] = record;
						round.set(key, { ...info, verdict });
					}),
				);
				await store.saveProbeCache(probeCache).catch(() => {});
			} finally {
				probing = false;
			}
		}
		providerVerdicts.clear();
		discovered.clear();
		for (const [key, info] of round) {
			providerVerdicts.set(key, info);
			if (info.verdict === 'cpa') discovered.set(key, { baseURL: info.baseURL, providerId: info.id, providerName: info.name });
		}
		return state();
	}

	// ── 刷新 ──

	async function refreshOne(inst) {
		const pending = inflight.get(inst.key);
		if (pending !== undefined) return pending;
		const task = (async () => {
			const prev = quotaByKey.get(inst.key);
			try {
				const quota = await refreshInstance(inst, { pollUsage: (i, entries) => ledger.poll(i, entries) });
				quotaByKey.set(inst.key, { ...quota, key: inst.key, stale: false });
			} catch (error) {
				// 刷新失败保留上一次成功数据，只把状态标成 error；前端据此显示「数据可能过期」。
				log(`[cpa-quota] refresh ${inst.key} failed: ${error?.message || error}`);
				quotaByKey.set(inst.key, {
					state: 'error',
					error: serializeError(error),
					accounts: prev?.state === 'ok' ? prev.accounts : [],
					fetchedAt: prev?.state === 'ok' ? prev.fetchedAt : 0,
					usageStatsEnabled: prev?.usageStatsEnabled ?? null,
					key: inst.key,
					stale: prev?.state === 'ok',
				});
			} finally {
				inflight.delete(inst.key);
			}
		})();
		inflight.set(inst.key, task);
		return task;
	}

	async function refresh({ force = false } = {}) {
		if (refreshing) return state();
		refreshing = true;
		try {
			const keyed = instances().filter((i) => i.managementKey !== '');
			await Promise.all(keyed.map((i) => refreshOne(i)));
			if (keyed.length > 0) lastRefreshedAt = Date.now();
			await store.saveSnapshot(snapshotForDisk()).catch(() => {});
		} finally {
			refreshing = false;
			schedule();
		}
		return state();
	}

	function schedule() {
		if (timer !== null) clearTimeout(timer);
		timer = null;
		if (!started) return;
		const ms = config.refreshMinutes * 60_000;
		nextRefreshAt = Date.now() + ms;
		timer = setTimeout(() => {
			timer = null;
			refresh().catch(() => {});
		}, ms);
		if (typeof timer.unref === 'function') timer.unref();
	}

	// ── 生命周期 ──

	async function start() {
		if (started) return;
		started = true;
		await store.init();
		config = await store.loadConfig();
		probeCache = await store.loadProbeCache();
		const snapshot = await store.loadSnapshot();
		for (const [key, q] of Object.entries(snapshot)) {
			if (q !== null && typeof q === 'object' && typeof q.state === 'string') quotaByKey.set(key, { ...q, key, stale: true });
		}
		ledger.setWindow(config.usageWindowMinutes * 60_000);
		await ledger.preload([...quotaByKey.keys(), ...config.instances.map((i) => baseKey(i.baseURL))]);
		// 已配密钥的手动实例立刻在后台刷新；发现实例等前端调 discover()。
		ready = refresh().catch(() => {});
		schedule();
	}

	async function stop() {
		started = false;
		if (timer !== null) clearTimeout(timer);
		timer = null;
		nextRefreshAt = 0;
		await ready.catch(() => {});
		await store.saveSnapshot(snapshotForDisk()).catch(() => {});
	}

	// ── 配置 RPC ──

	/**
	 * 实例管理：
	 * - 保存密钥：写入/更新手动条目（空密钥 = 保留原密钥），并解除对该地址的隐藏
	 * - `remove`：删掉手动条目；若该地址仍会被自动发现，则加入隐藏列表，直到用户恢复
	 * - `unignore`：把地址从隐藏列表移除
	 */
	async function saveInstance({ baseURL, managementKey, remove = false, unignore = false } = {}) {
		const url = text(baseURL);
		const key = baseKey(url);
		if (key === '') throw serializeError(Object.assign(new Error('baseURL is required'), { code: 'invalid_args' }));
		let nextInstances = config.instances;
		let nextIgnored = config.ignored.filter((i) => baseKey(i.baseURL) !== key);
		if (unignore) {
			/* 只解除隐藏 */
		} else if (remove) {
			nextInstances = nextInstances.filter((i) => baseKey(i.baseURL) !== key);
			const found = discovered.get(key);
			if (found !== undefined) nextIgnored = [...nextIgnored, { baseURL: found.baseURL }];
			await ledger.remove(key).catch(() => {});
			quotaByKey.delete(key);
		} else {
			const existing = nextInstances.find((i) => baseKey(i.baseURL) === key);
			// 空密钥表示「保留原密钥」（前端输入框留空时不清掉已保存的 key）。
			const mergedKey = text(managementKey) || existing?.managementKey || '';
			nextInstances = [...nextInstances.filter((i) => baseKey(i.baseURL) !== key), { baseURL: url, managementKey: mergedKey, addedAt: existing?.addedAt || Date.now() }];
		}
		config = normalizeConfig({ ...config, instances: nextInstances, ignored: nextIgnored });
		await store.saveConfig(config);
		if (!remove && !unignore) {
			const saved = config.instances.find((i) => baseKey(i.baseURL) === key);
			if (saved?.managementKey) {
				await refreshOne(materialize(saved));
				await store.saveSnapshot(snapshotForDisk()).catch(() => {});
			}
		}
		return state();
	}

	async function updateSettings(patch = {}) {
		config = normalizeConfig({
			...config,
			...(patch.refreshMinutes !== undefined ? { refreshMinutes: patch.refreshMinutes } : {}),
			...(patch.usageWindowMinutes !== undefined ? { usageWindowMinutes: patch.usageWindowMinutes } : {}),
			...(patch.lowPct !== undefined ? { lowPct: patch.lowPct } : {}),
		});
		await store.saveConfig(config);
		ledger.setWindow(config.usageWindowMinutes * 60_000);
		schedule();
		return state();
	}

	async function enableUsage(key) {
		const inst = findInstance(text(key));
		if (inst === null || inst.managementKey === '') throw serializeError(Object.assign(new Error('instance not found or has no key'), { code: 'nokey' }));
		await enableUsageStats(inst);
		await refreshOne(inst);
		return state();
	}

	// ── 快照 ──

	function snapshotForDisk() {
		const out = {};
		for (const [key, q] of quotaByKey) {
			if (q?.state !== 'ok') continue;
			out[key] = { ...q, accounts: q.accounts.map(({ modelList, ...rest }) => rest) };
		}
		return out;
	}

	function state() {
		const now = Date.now();
		const list = instances();
		const items = list.map((inst) => {
			const quota = quotaByKey.get(inst.key) ?? null;
			const probe = probeCache[inst.key] ?? null;
			const usage = ledger.summary(inst.key, now);
			const accounts = (quota?.accounts ?? []).map((a) => {
				const { modelList, ...rest } = a;
				const stats = ledger.accountStats(inst.key, a.name, now);
				const lastTs = usage.active[a.name] ?? stats.lastTs;
				return {
					...rest,
					hasModelList: Array.isArray(modelList) && modelList.length > 0,
					usage: { active: usage.active[a.name] !== undefined, lastTs, count: stats.count, tokens: stats.tokens },
					// 面板按组渲染；分组/排序在后端算好，前端不再复制这套逻辑
					grouped: a.error ? [] : groupedRows(a, ''),
				};
			});
			const usageView = { activeNames: new Set(Object.keys(usage.active)), lastByAccount: new Map(Object.entries(usage.active)) };
			// 没有密钥也没有任何快照的实例（刚发现的）：级别是 nokey，不是「加载中」
			const level = inst.managementKey === '' && quota === null ? { level: 'nokey', remaining: null } : levelFor(quota, '', '', usageView, config.lowPct);
			return {
				key: inst.key,
				baseURL: inst.baseURL,
				hasKey: inst.managementKey !== '',
				manual: inst.manual,
				provider: inst.providerId || inst.providerName ? { id: inst.providerId, name: inst.providerName } : null,
				verdict: probe?.verdict ?? providerVerdicts.get(inst.key)?.verdict ?? null,
				level,
				usage: { count24h: usage.count24h },
				quota: quota === null
					? null
					: {
							state: quota.state,
							error: quota.error ?? null,
							fetchedAt: quota.fetchedAt ?? 0,
							usageStatsEnabled: quota.usageStatsEnabled ?? null,
							stale: quota.stale === true,
							accounts,
						},
			};
		});
		return {
			now,
			settings: { refreshMinutes: config.refreshMinutes, usageWindowMinutes: config.usageWindowMinutes, lowPct: config.lowPct },
			instances: items,
			overall: overallLevel(items, config.lowPct),
			// 被用户隐藏的自动发现实例，设置页据此提供「恢复显示」
			ignored: config.ignored.map((i) => {
				const key = baseKey(i.baseURL);
				const verdict = providerVerdicts.get(key);
				return { key, baseURL: i.baseURL, provider: verdict ? { id: verdict.id, name: verdict.name } : null };
			}),
			providers: [...providerVerdicts.values()].map((p) => ({ id: p.id, name: p.name, baseURL: p.baseURL, verdict: p.verdict })),
			refreshing,
			probing,
			lastRefreshedAt,
			nextRefreshAt,
		};
	}

	return {
		start,
		stop,
		discover,
		refresh,
		saveInstance,
		updateSettings,
		enableUsage,
		state,
		snapshotForDisk,
		get ready() {
			return ready;
		},
	};
}

module.exports = { createService, createService: createService, createCpaService: createService, PROBE_TTL, PROBE_RETRY_TTL, LOW_PCT };
