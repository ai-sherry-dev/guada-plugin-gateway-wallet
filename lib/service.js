/**
 * 服务层：站点合并（宿主供应商自动发现 + 手动添加）、刷新、评级、汇总。
 *
 * 自动发现：前端把宿主供应商列表（id/name/apiUrl）传进来，后端逐个用 `api.getProviderCredentials(id)`
 * 取到该供应商的 apiKey（宿主凭据只在本进程使用），再指纹识别 + 读账本。
 * 手动站点：用户在设置页填 origin + apiKey，存在 dataDir/config.json（0600）。
 * 两种来源同 origin 时手动优先。完整 key 永远不进 RPC 返回值。
 */
'use strict';

const { primaryOf, money } = require('./money');
const { fingerprintOrigin, isOfficialDeepSeek, resetCache: resetFingerprint } = require('./fingerprint');
const { READERS, maskKey, walletError, dayStartMsOf } = require('./adapters');
const { createStore, normalizeConfig, originOf } = require('./store');
const history = require('./history');

const CONCURRENCY = 4;

/** 有界并发。 */
async function pooledAll(items, limit, worker) {
	const results = new Array(items.length);
	let cursor = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) || 1 }, async () => {
			while (cursor < items.length) {
				const index = cursor;
				cursor += 1;
				results[index] = await worker(items[index], index);
			}
		}),
	);
	return results;
}

function serializeError(error) {
	if (error === null || error === undefined) return null;
	return {
		code: typeof error.code === 'string' && error.code !== '' ? error.code : 'unknown',
		message: String(error.message || error),
		...(typeof error.detail === 'string' && error.detail !== '' ? { detail: error.detail } : {}),
	};
}

function hostOf(origin) {
	try {
		const url = new URL(origin);
		return url.port === '' ? url.hostname : `${url.hostname}:${url.port}`;
	} catch {
		return origin;
	}
}

function createService({ dataDir, log = () => {}, getProviderCredentials = () => null, officialDeepSeekHosts = [] }) {
	const store = createStore(dataDir);

	let config = normalizeConfig({});
	/** key → 运行态站点 { key, origin, name, source, providerId, apiKey } */
	let discovered = [];
	/** key → { wallet, error, scheme, keyHint, fetchedAt, stale } */
	const results = new Map();
	const inflight = new Map();
	let snapshots = {};

	let started = false;
	let refreshing = false;
	/** 正在跑的那次刷新；并发调用复用它，而不是提前返回旧状态。 */
	let refreshPromise = null;
	let timer = null;
	let lastRefreshedAt = 0;
	let nextRefreshAt = 0;
	let ready = Promise.resolve();

	const keyOf = (origin) => `origin:${origin}`;

	/** 安全地取宿主供应商凭据（宿主未提供时返回 null）。 */
	function safeCredentials(providerId) {
		try {
			return getProviderCredentials(providerId);
		} catch {
			return null;
		}
	}

	/** 当前要看的站点：手动条目优先，其次未被关掉的自动发现条目。 */
	function stations() {
		const disabled = new Set(config.disabledProviders);
		const map = new Map();
		for (const item of discovered) {
			if (item.providerId !== undefined && disabled.has(item.providerId)) continue;
			map.set(item.key, item);
		}
		for (const manual of config.manual) {
			const key = keyOf(manual.origin);
			const prev = map.get(key);
			map.set(key, {
				key,
				origin: manual.origin,
				name: manual.name || prev?.name || hostOf(manual.origin),
				source: 'manual',
				providerId: prev?.providerId,
				apiKey: manual.apiKey,
			});
		}
		return [...map.values()];
	}

	function findStation(key) {
		return stations().find((station) => station.key === key) ?? null;
	}

	/** 自动发现：拿宿主供应商 + 其凭据，只保留有 key 且能解析出 origin 的。 */
	async function discover(input = {}, { force = false } = {}) {
		const providers = Array.isArray(input?.providers) ? input.providers : [];
		const found = [];
		const seen = new Set();
		for (const provider of providers) {
			if (provider === null || typeof provider !== 'object') continue;
			const id = typeof provider.id === 'string' ? provider.id.trim() : '';
			// 被用户关掉的供应商也记下来（只是不展示），否则重新打开时找不到它
			if (id === '' || seen.has(id)) continue;
			seen.add(id);
			const rawUrl = String(provider.apiUrl || provider.apiBase || provider.baseUrl || '').trim();
			const credentials = safeCredentials(id);
			const apiKey = typeof credentials?.apiKey === 'string' && credentials.apiKey !== '' ? credentials.apiKey : '';
			const origin = originOf(rawUrl !== '' ? rawUrl : credentials?.apiUrl);
			if (origin === '') continue;
			const key = keyOf(origin);
			// 多个供应商指向同一站点时，只保留第一条（先到先得），别让后来的覆盖名字
			if (found.some((item) => item.key === key)) continue;
			found.push({
				key,
				origin,
				name: String(provider.name || credentials?.name || hostOf(origin)),
				source: 'provider',
				providerId: id,
				apiKey,
			});
		}
		if (force) resetFingerprint();
		discovered = found;
		// 记住这次发现的供应商，插件重启后据此重放（不至于重启后悬浮球一时无站点）
		const nextKnown = found.filter((item) => item.providerId).map((item) => ({ id: item.providerId, name: item.name, apiUrl: item.origin }));
		if (JSON.stringify(nextKnown) !== JSON.stringify(config.knownProviders)) {
			config = normalizeConfig({ ...config, knownProviders: nextKnown });
			await store.saveConfig(config).catch(() => {});
		}
		// 站点列表变了：等上一次刷新收尾后按新列表刷新，否则会拿到「旧列表」那次的结果
		await refreshAfterChange();
		return state();
	}

	/** 读一个站点：认程序 → 读账本；失败保留上次成功数字。 */
	async function refreshStation(station) {
		const previous = results.get(station.key);
		const apiKey = station.apiKey || '';
		const patch = (next) => {
			results.set(station.key, { ...previous, ...next, key: station.key });
		};
		if (apiKey === '') {
			patch({ error: serializeError(walletError('no-credential')), fetchedAt: previous?.fetchedAt ?? 0, stale: previous?.wallet !== undefined });
			return;
		}
		try {
			const scheme = isOfficialDeepSeek(station.origin, officialDeepSeekHosts) ? 'deepseek' : null;
			const finger = scheme === null ? await fingerprintOrigin(station.origin) : null;
			if (scheme === null && finger.software === 'unknown') {
				patch({
					error: serializeError(walletError('unknown-software', finger.detail, { code: 'unknown-software', detail: `${finger.reason ?? 'unknown'} · ${finger.detail ?? ''}` })),
					fetchedAt: previous?.fetchedAt ?? 0,
					stale: previous?.wallet !== undefined,
				});
				return;
			}
			const reader = READERS[scheme ?? finger.software];
			const wallet = await reader(station.origin, apiKey, { now: Date.now(), dayStartMs: dayStartMsOf(Date.now()) });
			const snapshot = {
				...wallet,
				origin: station.origin,
				name: station.name,
				keyHint: maskKey(apiKey),
			};
			const primary = primaryOf(wallet.remaining);
			if (primary !== undefined) history.record(snapshots, station.key, primary.amount, primary.currency, Date.now());
			results.set(station.key, { key: station.key, scheme: wallet.scheme, wallet: snapshot, error: null, fetchedAt: Date.now(), stale: false });
		} catch (error) {
			log(`[gateway-wallet] ${station.origin} 读取失败: ${error?.message || error}`);
			patch({ error: serializeError(error), fetchedAt: previous?.fetchedAt ?? 0, stale: previous?.wallet !== undefined });
		}
	}

	async function refresh() {
		// 并发调用复用同一次刷新：站点列表在开始时取一次快照，避免两次刷新互相打断
		if (refreshPromise !== null) return refreshPromise;
		refreshing = true;
		const run = (async () => {
			try {
				const list = stations();
				await pooledAll(list, CONCURRENCY, (station) => refreshStation(station));
				lastRefreshedAt = Date.now();
				await store.saveSnapshots(snapshots).catch(() => {});
			} finally {
				refreshing = false;
				refreshPromise = null;
				schedule();
			}
			return state();
		})();
		refreshPromise = run;
		return run;
	}

	/**
	 * 站点列表变了（发现出新供应商 / 保存手动站点）时用：等上一次刷新收尾，再按新列表刷。
	 * 直接复用 refresh() 会拿到「旧列表」那次的结果。
	 */
	async function refreshAfterChange() {
		const pending = refreshPromise;
		if (pending !== null) await pending.catch(() => {});
		return refresh();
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

	async function start() {
		if (started) return;
		started = true;
		await store.init();
		config = await store.loadConfig();
		snapshots = await store.loadSnapshots();
		// 重放上次发现的宿主供应商：插件重启后不必等用户打开一次面板
		if (config.knownProviders.length > 0) {
			discovered = config.knownProviders.map((item) => {
				const credentials = safeCredentials(item.id);
				const origin = originOf(item.apiUrl !== '' ? item.apiUrl : credentials?.apiUrl);
				return origin === ''
					? null
					: { key: keyOf(origin), origin, name: item.name || hostOf(origin), source: 'provider', providerId: item.id, apiKey: typeof credentials?.apiKey === 'string' ? credentials.apiKey : '' };
			}).filter(Boolean);
		}
		ready = refresh().catch(() => {});
		schedule();
	}

	async function stop() {
		started = false;
		if (timer !== null) clearTimeout(timer);
		timer = null;
		nextRefreshAt = 0;
		await ready.catch(() => {});
		await store.saveSnapshots(snapshots).catch(() => {});
	}

	// ── 配置 ──

	async function saveManual({ origin, apiKey, name, remove = false } = {}) {
		const target = originOf(origin);
		if (target === '') throw serializeError(walletError('invalid-origin'));
		const rest = config.manual.filter((item) => item.origin !== target);
		if (!remove) {
			const previous = config.manual.find((item) => item.origin === target);
			const nextKey = typeof apiKey === 'string' && apiKey.trim() !== '' ? apiKey.trim() : previous?.apiKey ?? '';
			rest.push({ origin: target, apiKey: nextKey, name: String(name || previous?.name || '').trim(), addedAt: previous?.addedAt || Date.now() });
		} else {
			results.delete(keyOf(target));
			history.forget(snapshots, keyOf(target));
			await store.saveSnapshots(snapshots).catch(() => {});
		}
		config = normalizeConfig({ ...config, manual: rest });
		await store.saveConfig(config);
		if (!remove) {
			await refreshAfterChange();
		} else {
			await store.saveSnapshots(snapshots).catch(() => {});
		}
		return state();
	}

	async function updateSettings(patch = {}) {
		config = normalizeConfig({ ...config, ...patch });
		await store.saveConfig(config);
		schedule();
		return state();
	}

	/** 自动发现开关：关掉某个宿主供应商后它不再出现（保留记录，可再打开）。 */
	async function setProviderEnabled({ providerId, enabled } = {}) {
		const id = String(providerId || '').trim();
		if (id === '') throw serializeError(walletError('invalid-provider'));
		const set = new Set(config.disabledProviders);
		if (enabled === true) set.delete(id);
		else set.add(id);
		config = normalizeConfig({ ...config, disabledProviders: [...set] });
		await store.saveConfig(config);
		// 重新打开时需要立刻读一次，否则列表里会停在「未刷新」的旧状态
		if (enabled === true) await refreshAfterChange();
		return state();
	}

	// ── 状态 ──

	function levelOf(station) {
		const result = results.get(station.key);
		if (result === undefined) return 'pending';
		if (result.error !== null && result.error !== undefined) return result.wallet === undefined ? 'error' : 'stale';
		const remaining = primaryOf(result.wallet?.remaining);
		if (remaining === undefined) return result.wallet?.unlimited ? 'ok' : 'pending';
		if (remaining.amount <= 0) return 'empty';
		const threshold = remaining.currency === 'USD' ? config.lowUsd : config.lowCny;
		if (remaining.amount < threshold) return 'low';
		return 'ok';
	}

	function daysFor(station) {
		const result = results.get(station.key);
		const wallet = result?.wallet;
		if (wallet === undefined) return null;
		const remaining = primaryOf(wallet.remaining);
		const today = primaryOf(wallet.today);
		return history.daysLeft(remaining?.amount, today?.amount, history.dailyBurn(snapshots, station.key));
	}

	function state() {
		const list = stations();
		const instances = list.map((station) => {
			const result = results.get(station.key) ?? null;
			const wallet = result?.wallet ?? null;
			const level = levelOf(station);
			return {
				key: station.key,
				origin: station.origin,
				host: hostOf(station.origin),
				name: station.name,
				source: station.source,
				providerId: station.providerId ?? null,
				scheme: result?.scheme ?? wallet?.scheme ?? null,
				hasKey: station.apiKey !== '',
				keyHint: wallet?.keyHint ?? (station.apiKey !== '' ? maskKey(station.apiKey) : null),
				level,
				daysLeft: daysFor(station),
				wallet,
				error: result?.error ?? null,
				fetchedAt: result?.fetchedAt ?? 0,
				stale: result?.stale === true,
				history: history.series(snapshots, station.key, 14),
			};
		});

		let cny;
		let usd;
		let low = 0;
		let errors = 0;
		for (const item of instances) {
			if (item.level === 'low' || item.level === 'empty') low += 1;
			if (item.level === 'error') errors += 1;
			const primary = primaryOf(item.wallet?.remaining);
			if (primary === undefined) continue;
			if (primary.currency === 'CNY') cny = (cny ?? 0) + primary.amount;
			else if (primary.currency === 'USD') usd = (usd ?? 0) + primary.amount;
		}

		return {
			now: Date.now(),
			settings: {
				refreshMinutes: config.refreshMinutes,
				lowCny: config.lowCny,
				lowUsd: config.lowUsd,
				lowDays: config.lowDays,
				disabledProviders: config.disabledProviders,
			},
			instances,
			overall: {
				cny: cny === undefined ? null : money(Math.round(cny * 1e6) / 1e6, 'CNY'),
				usd: usd === undefined ? null : money(Math.round(usd * 1e6) / 1e6, 'USD'),
				sites: instances.length,
				low,
				errors,
			},
			refreshing,
			lastRefreshedAt,
			nextRefreshAt,
		};
	}

	return {
		start,
		stop,
		discover,
		refresh,
		saveManual,
		updateSettings,
		setProviderEnabled,
		state,
		get ready() {
			return ready;
		},
	};
}

module.exports = { createService, pooledAll, serializeError, hostOf, CONCURRENCY };
