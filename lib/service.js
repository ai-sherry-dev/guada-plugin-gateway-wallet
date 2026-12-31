/**
 * 服务层：站点合并（宿主供应商自动发现 + 手动添加）、刷新、评级、汇总。
 *
 * 自动发现：前端把宿主供应商列表（id/name/apiUrl）传进来，后端逐个向宿主要
 * 「这个供应商的元信息 + 一个代发器」（v6 `ctx.providerHttp`，插件拿不到 apiKey），
 * 再指纹识别 + 读账本。请求由宿主带 Authorization 发出。
 * 手动站点：用户在设置页填 origin + apiKey，存在 dataDir/config.json，插件自己直连。
 * 两种来源同 origin 时手动优先。完整 key 永远不进 RPC 返回值。
 */
'use strict';

const { primaryOf, money } = require('./money');
const { fingerprintOrigin, isOfficialDeepSeek, resetCache: resetFingerprint } = require('./fingerprint');
const { READERS, maskKey, walletError, dayStartMsOf } = require('./adapters');
const { createStore, normalizeConfig, originOf } = require('./store');
const history = require('./history');
const { createCpaService } = require('./cpa/service');
const { probeCpa } = require('./cpa/cpa-client');

const CONCURRENCY = 4;

/** CPA 的 level → 球的 color/level 语义（与钱包侧保持一致的四档）。 */
function cpaBallLevel(level) {
	if (level === 'ok') return 'ok';
	if (level === 'low') return 'low';
	if (level === 'exhausted') return 'empty';
	if (level === 'nokey') return 'pending';
	return 'error';
}

/**
 * 统一球数据：一个实例一个球。
 *
 * 球只负责「显示一件事」——钱包站点显示余额，CPA 实例显示最紧张的额度百分比，
 * 不做跨源聚合（订阅用量与余额本来就是两种量纲，硬加在一起只会误导）。
 */
/** 窗口标签：把 CPA 的 windowType 归一到中文/英文标签。 */
function cpaWindowLabel(row) {
	const t = String(row.windowType || '').toLowerCase();
	if (t === '5h' || t === 'five_hour' || t === 'fivehour') return { zh: '5 小时限额', en: '5-hour' };
	if (t === '7d' || t === 'weekly' || t === 'week') return { zh: '周限额', en: 'Weekly' };
	const label = String(row.label || '').trim();
	if (label !== '') return { zh: label, en: label };
	return { zh: t || '额度', en: t || 'quota' };
}

/**
 * 一个账号的当前水位：取各窗口里**最紧的那个**（包含 0）。
 *
 * 为什么不是「最小非 0」：5 小时用完了就是 0%，这时候这个号当下就是受限的，
 * 拿周额度的 69% 当主值等于告诉用户「还能用」，没有意义。周额度只在卡片里作参考。
 */
function accountRemaining(account) {
	const rows = Array.isArray(account?.windows) ? account.windows : [];
	const values = rows.map((r) => r.remainingPercent).filter((v) => typeof v === 'number');
	if (values.length === 0) return null;
	return Math.min(...values);
}

/**
 * 选「代表账号」。
 *
 * 1) 先排除有窗口见底（0%）的账号——它们当下不可用；
 *    在剩下的账号里挑水位最低的。
 * 2) 全都见底时（即「剩下的都是 0%」）才回退到它们，此时主值就是那个 0%。
 * 这样哪怕只有一个号、它的 5 小时已经用完，球上显示的是 0% 而不是周额度的 69%。
 */
function pickRepresentativeAccount(accounts) {
	const list = (accounts || [])
		.filter((a) => a && !a.error)
		.map((a) => {
			const remaining = accountRemaining(a);
			if (remaining === null) return null;
			return { account: a, remaining, exhausted: remaining <= 0 };
		})
		.filter(Boolean);

	if (list.length === 0) return null;

	const healthy = list.filter((x) => !x.exhausted);
	if (healthy.length > 0) return healthy.sort((a, b) => a.remaining - b.remaining)[0];
	return list.sort((a, b) => a.remaining - b.remaining)[0];
}

function buildBalls(walletInstances, cpaState) {
	const balls = [];
	for (const item of walletInstances) {
		const main = item.wallet?.remaining ?? null;
		balls.push({
			id: `wallet:${item.key}`,
			kind: 'wallet',
			key: item.key,
			name: item.name,
			subtitle: item.name !== item.origin ? item.origin : '',
			// 面板软件（deepseek / newapi / sub2api / null）：前端据此选官方 logo
			scheme: item.scheme ?? null,
			level: item.level,
			// 主值：金额；读不到时 null（前端显示 —，不编 0）
			value: main === null ? null : { type: 'money', money: main },
			daysLeft: item.daysLeft ?? null,
			error: item.error?.code ?? null,
			// 展开卡片用的细节
			detail: {
				kindLabel: item.scheme === 'deepseek' ? 'DeepSeek 官方' : item.scheme === 'sub2api' ? 'Sub2API' : item.scheme === 'newapi' ? 'New API' : '',
				today: item.wallet?.todayAvailable === true && item.wallet?.today ? item.wallet.today : null,
				used: item.wallet?.used ?? null,
				daysLeft: item.daysLeft ?? null,
				levelLabel: item.level,
				fetchedAt: item.fetchedAt ?? 0,
			},
		});
	}
	for (const item of cpaState?.instances ?? []) {
		const remaining = item.level?.remaining ?? null;
		const host = String(item.baseURL || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
		const accounts = item.quota?.accounts ?? [];
		const pick = pickRepresentativeAccount(accounts);
		const rows = Array.isArray(pick?.account?.windows) ? pick.account.windows : [];
		// 主值优先用代表账号的可用额度；没有账号时退回实例级
		const percent = pick ? pick.remaining : remaining;
		// 代表账号见底时不要把球画成「正常」：0% 就该是告警色
		const ballLevel = pick && pick.exhausted ? (percent === 0 ? 'empty' : 'low') : cpaBallLevel(item.level?.level);
		balls.push({
			id: `cpa:${item.key}`,
			kind: 'cpa',
			key: item.key,
			name: item.provider?.name || host || 'CPA',
			subtitle: item.baseURL,
			scheme: 'cpa',
			level: ballLevel,
			value: percent === null ? null : { type: 'percent', percent },
			daysLeft: null,
			error: item.quota?.error?.code ?? null,
			detail: {
				account: pick?.account?.name ? String(pick.account.name) : '',
				accounts: accounts.length,
				// 每个账户一行：取其最紧的那个窗口（含 0）
				accountsList: accounts
					.filter((a) => a && !a.error)
					.map((a) => {
						const rows = Array.isArray(a.windows) ? a.windows : [];
						const valid = rows.filter((r) => typeof r.remainingPercent === 'number');
						if (valid.length === 0) return null;
						const tight = valid.reduce((min, r) => (r.remainingPercent < min.remainingPercent ? r : min), valid[0]);
						const label = cpaWindowLabel(tight);
						return {
							name: String(a.name || ''),
							label: label.zh,
							labelEn: label.en,
							remaining: tight.remainingPercent,
							resetAt: typeof tight.resetAt === 'number' ? tight.resetAt : null,
							exhausted: valid.some((r) => r.remainingPercent <= 0),
						};
					})
					.filter(Boolean)
					.sort((a, b) => a.remaining - b.remaining),
				windows: rows.map((row) => {
					const label = cpaWindowLabel(row);
					return {
						label: label.zh,
						labelEn: label.en,
						remaining: typeof row.remainingPercent === 'number' ? row.remainingPercent : null,
						resetAt: typeof row.resetAt === 'number' ? row.resetAt : null,
					};
				}),
				fetchedAt: item.quota?.fetchedAt ?? 0,
			},
		});
	}
	return balls;
}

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

function createService({ dataDir, log = () => {}, providers = null, officialDeepSeekHosts = [] }) {
	const store = createStore(dataDir);
	// CPA（CliProxyAPI）额度：独立子服务，用自己的 cpa-*.json / cpa-ledger/，与钱包数据互不干扰
	const cpa = createCpaService({ dataDir, log });
	/** CPA 子服务启动失败的原因（null = 正常）；暴露到 state 便于排查 */
	let cpaStartError = null;

	let config = normalizeConfig({});
	/** key → 运行态站点 { key, origin, name, source, providerId, apiKey }（apiKey 只有手动站点才有） */
	let discovered = [];
	/** 最近一次 discover 拿到的全部宿主供应商（含认不出的），供设置页展示「可接入」 */
	let lastCandidates = [];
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

	/**
	 * 宿主供应商元信息（v6：`{ id, name, apiUrl, hasCredentials }`，**不含 key**）。
	 * 宿主没提供 / 供应商被删、停用、缺地址或缺 key 时返回 null。
	 */
	function safeProvider(providerId) {
		if (providers === null || typeof providers !== 'object' || typeof providers.describe !== 'function') return null;
		try {
			return providers.describe(providerId) ?? null;
		} catch {
			return null;
		}
	}

	/** 宿主代发器（`{ request(origin, path, params) }`）：Authorization 由宿主补，插件不见 key。 */
	function providerAuth(providerId) {
		if (providers === null || typeof providers !== 'object' || typeof providers.auth !== 'function') return null;
		try {
			return providers.auth(providerId) ?? null;
		} catch {
			return null;
		}
	}

	/**
	 * 站点当前可用的凭据。两种形态，adapters.getJson 两种都认：
	 * - 手动站点 → 用户自己填的 apiKey（字符串，插件直连）；
	 * - 宿主供应商 → 代发器对象（宿主带 Authorization）。
	 * 供应商被删/停用/没 key 时返回 null，刷新时按 no-credential 记账（与 v5 表现一致）。
	 */
	function credentialOf(station) {
		if (station !== null && typeof station === 'object' && station.source === 'provider' && typeof station.providerId === 'string' && station.providerId !== '') {
			const info = safeProvider(station.providerId);
			if (info === null || info.hasCredentials !== true) return null;
			return providerAuth(station.providerId);
		}
		return typeof station?.apiKey === 'string' && station.apiKey !== '' ? station.apiKey : null;
	}

	function hasCredential(station) {
		return credentialOf(station) !== null;
	}

	/**
	 * 站点「这是哪把 key」的展示值：
	 * - 手动站点：本地 apiKey 脱敏（sk-••••abcd）；
	 * - 宿主供应商：用宿主 describe() 给的 keyHint（v6 起才有；老宿主没有 → null，前端留空）。
	 */
	function keyHintOf(station, credential) {
		if (typeof credential === 'string') return maskKey(credential);
		if (station !== null && typeof station === 'object' && typeof station.providerId === 'string' && station.providerId !== '') {
			const info = safeProvider(station.providerId);
			const hint = typeof info?.keyHint === 'string' && info.keyHint !== '' ? info.keyHint : null;
			if (hint !== null) return hint;
		}
		return null;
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

	/**
	 * 自动发现：拿宿主供应商的元信息 + 代发器，**识别 + 试读，只把「真的读得到余额」的站点接入**。
	 *
	 * 只认程序不够：有的 New API 分支 /api/status 是 New API 格式，但额度接口只认网页会话
	 * （带 key 也回「用户未登录」），自动接入只会天天报错、白占面板。所以这里试读一次。
	 * 认不出或读不到的作为「候选」返回，由用户在设置页按需接入。
	 */
	async function discover(input = {}, { force = false } = {}) {
		if (force) resetFingerprint();
		const providerList = Array.isArray(input?.providers) ? input.providers : [];
		const candidates = [];
		const seen = new Set();
		for (const provider of providerList) {
			if (provider === null || typeof provider !== 'object') continue;
			const id = typeof provider.id === 'string' ? provider.id.trim() : '';
			if (id === '' || seen.has(id)) continue;
			seen.add(id);
			const rawUrl = String(provider.apiUrl || provider.apiBase || provider.baseUrl || '').trim();
			const info = safeProvider(id);
			const hasKey = info !== null && info.hasCredentials === true;
			const origin = originOf(rawUrl !== '' ? rawUrl : info?.apiUrl);
			if (origin === '') continue;
			if (candidates.some((item) => item.origin === origin)) continue;
			const base = { providerId: id, origin, name: String(provider.name || info?.name || hostOf(origin)), hasKey };
			const credential = hasKey ? providerAuth(id) : null;
			if (credential === null) {
				candidates.push({ ...base, scheme: null, reason: 'no-credential', detail: '' });
				continue;
			}
			let scheme = isOfficialDeepSeek(origin, officialDeepSeekHosts) ? 'deepseek' : null;
			let reason = '';
			let detail = '';
			if (scheme === null) {
				const finger = await fingerprintOrigin(origin);
				if (finger.software === 'newapi' || finger.software === 'sub2api') scheme = finger.software;
				else {
					reason = finger.reason ?? 'unknown-software';
					detail = finger.detail ?? '';
				}
			}
			if (scheme !== null) {
				// 试读一次：读不到就不要自动接入
				try {
					await READERS[scheme](origin, credential, { now: Date.now(), dayStartMs: dayStartMsOf(Date.now()) });
				} catch (error) {
					candidates.push({ ...base, scheme, reason: error?.code ?? 'read-failed', detail: error?.detail ?? '' });
					continue;
				}
			}
			candidates.push({ ...base, scheme, reason, detail });
		}

		// 只接入「认得出且读得到」的（且用户没有关掉的）
		const disabled = new Set(config.disabledProviders);
		discovered = candidates
			.filter((item) => item.scheme !== null && item.reason === '' && !disabled.has(item.providerId))
			.map((item) => ({
				key: keyOf(item.origin),
				origin: item.origin,
				name: item.name,
				source: 'provider',
				providerId: item.providerId,
			}));
		// 候选清单（含认不出 / 读不到的）也落盘：插件重启后设置页的「可接入」不会变空
		lastCandidates = candidates;
		const nextKnown = discovered.map((item) => ({ id: item.providerId, name: item.name, apiUrl: item.origin }));
		const nextCandidates = candidates
			.filter((item) => item.providerId)
			.map((item) => ({ id: item.providerId, name: item.name, apiUrl: item.origin, scheme: item.scheme, reason: item.reason, detail: item.detail, hasKey: item.hasKey }));
		const changed =
			JSON.stringify(nextKnown) !== JSON.stringify(config.knownProviders) || JSON.stringify(nextCandidates) !== JSON.stringify(config.knownCandidates);
		if (changed) {
			config = normalizeConfig({ ...config, knownProviders: nextKnown, knownCandidates: nextCandidates });
			await store.saveConfig(config).catch(() => {});
		}
		// 站点列表变了：等上一次刷新收尾后按新列表刷新，否则会拿到「旧列表」那次的结果
		await refreshAfterChange();
		return state();
	}

	/** 读一个站点：认程序 → 读账本；失败保留上次成功数字。 */
	async function refreshStation(station) {
		const previous = results.get(station.key);
		// 手动站点是 apiKey 字符串；宿主供应商是代发器对象（请求由宿主带上 Authorization）
		const credential = credentialOf(station);
		const patch = (next) => {
			results.set(station.key, { ...previous, ...next, key: station.key });
		};
		if (credential === null) {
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
			const wallet = await reader(station.origin, credential, { now: Date.now(), dayStartMs: dayStartMsOf(Date.now()) });
			const snapshot = {
				...wallet,
				origin: station.origin,
				name: station.name,
				// 手动站点用本地 apiKey 脱敏；宿主供应商模式用宿主给的 keyHint（没有就留空）
				keyHint: keyHintOf(station, credential),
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
		// 重放上次发现的宿主供应商：插件重启后不必等用户打开一次面板。
		// 只重放「认得出账本」的——early 版本遗留的 knownProviders 可能含认不出的站点，
		// 直接按列表重放会让它们一直留在面板里（用户明确反馈过这一点）。
		if (config.knownProviders.length > 0) {
			const disabled = new Set(config.disabledProviders);
			const replayed = await Promise.all(
				config.knownProviders
					.filter((item) => !disabled.has(item.id))
					.map(async (item) => {
						// v6：只有元信息（不含 key），可用性看 hasCredentials
						const info = safeProvider(item.id);
						if (info === null || info.hasCredentials !== true) return null;
						const origin = originOf(item.apiUrl !== '' ? item.apiUrl : info.apiUrl);
						if (origin === '') return null;
						const scheme = isOfficialDeepSeek(origin, officialDeepSeekHosts) ? 'deepseek' : null;
						let resolved = scheme;
						if (resolved === null) {
							const finger = await fingerprintOrigin(origin);
							if (finger.software === 'newapi' || finger.software === 'sub2api') resolved = finger.software;
						}
						if (resolved === null) return null;
						// 试读一次：重启重放也只在真读得到时恢复，避免旧配置把读不到的站点带回来
						const credential = providerAuth(item.id);
						if (credential === null) return null;
						try {
							await READERS[resolved](origin, credential, { now: Date.now(), dayStartMs: dayStartMsOf(Date.now()) });
						} catch {
							return null;
						}
						return { key: keyOf(origin), origin, name: item.name || hostOf(origin), source: 'provider', providerId: item.id };
					}),
			);
			discovered = replayed.filter(Boolean);
		}
		// 候选清单也来自上次发现：不重放的话，重启后设置页「可接入」会空掉，
		// 用户以为插件把站点忘了（其实只是没探测过）
		lastCandidates = (config.knownCandidates ?? []).map((item) => ({
			providerId: item.id,
			origin: item.apiUrl,
			name: item.name,
			hasKey: item.hasKey === true,
			scheme: item.scheme ?? null,
			reason: item.reason ?? '',
			detail: item.detail ?? '',
		}));
		await cpa.start().catch((error) => {
			cpaStartError = error?.message ?? String(error);
			log?.('cpa start failed: ' + cpaStartError);
		});
		ready = refresh().catch(() => {});
		schedule();
	}

	async function stop() {
		started = false;
		if (timer !== null) clearTimeout(timer);
		timer = null;
		nextRefreshAt = 0;
		await cpa.stop().catch(() => {});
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

	/**
	 * 统一添加：用户只填「地址 + 密钥」，类型由插件自己判断。
	 *
	 * 判断顺序（都不需要先有正确密钥）：
	 *   1. DeepSeek 官方域名 → 钱包（官方余额接口）
	 *   2. 指纹是 New API / Sub2API → 钱包
	 *   3. CPA 签名（x-cpa-* 头 / CLI Proxy API 字样）→ CPA 实例
	 * 都不像就报 unknown-software，并把探测证据带回去，让用户知道为什么没接。
	 */
	async function addInstance({ origin, apiKey, name } = {}) {
		const target = originOf(origin);
		if (target === '') throw serializeError(walletError('invalid-origin'));
		const key = typeof apiKey === 'string' ? apiKey.trim() : '';
		const label = String(name || '').trim();

		// 1) 官方 DeepSeek
		if (isOfficialDeepSeek(target, officialDeepSeekHosts)) {
			await saveManual({ origin: target, apiKey: key, name: label });
			return { ...state(), added: { kind: 'wallet', scheme: 'deepseek', name: label || hostOf(target) } };
		}

		// 2) 中转站面板（New API 家族 / Sub2API）
		const finger = await fingerprintOrigin(target);
		if (finger.software === 'newapi' || finger.software === 'sub2api') {
			await saveManual({ origin: target, apiKey: key, name: label });
			return { ...state(), added: { kind: 'wallet', scheme: finger.software, name: label || hostOf(target) } };
		}

		// 3) CPA（CliProxyAPI）
		const verdict = await probeCpa(target).catch(() => 'unknown');
		if (verdict === 'cpa') {
			await cpa.saveInstance({ baseURL: target, managementKey: key });
			await refreshCpaOnly();
			return { ...state(), added: { kind: 'cpa', scheme: 'cpa', name: label || hostOf(target) } };
		}

		// 4) 认不出：把两边的探测证据一起给出来
		throw serializeError(walletError('unknown-software', `${finger.detail || 'no-signature'} · CPA=${verdict}`));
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
		if (enabled === true) {
			// 重新打开：被关掉时它已被移出 discovered，这里用候选清单重新接入再刷新
			const candidate = lastCandidates.find((item) => item.providerId === id);
			if (candidate !== undefined && candidate.scheme !== null) {
				const key = keyOf(candidate.origin);
				if (!discovered.some((item) => item.key === key)) {
					discovered = [
						...discovered,
						{
							key,
							origin: candidate.origin,
							name: candidate.name,
							source: 'provider',
							providerId: id,
						},
					];
				}
			}
			await refreshAfterChange();
		}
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
				// 宿主供应商由宿主代发（插件看不到 key），这里只报「有没有可用凭据」
				hasKey: hasCredential(station),
				keyHint: wallet?.keyHint ?? (typeof station.apiKey === 'string' && station.apiKey !== '' ? maskKey(station.apiKey) : null),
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
				ballSize: config.ballSize,
				refreshMinutes: config.refreshMinutes,
				lowCny: config.lowCny,
				lowUsd: config.lowUsd,
				lowDays: config.lowDays,
				disabledProviders: config.disabledProviders,
			},
			// 本机数据目录：让用户能自己找到/删除保存的 Key（不涉及任何凭据内容）
			dataDir,
			instances,
			// 宿主供应商里「认不出账本」的那些：设置页列出来，用户想试可以手动接入
			candidates: lastCandidates.filter((item) => item.scheme === null || item.reason !== '').map((item) => ({
				providerId: item.providerId,
				name: item.name,
				origin: item.origin,
				hasKey: item.hasKey,
				// scheme：设置页据此显示「已认出是哪种面板」的 logo（即使读不到余额）
				scheme: item.scheme,
				reason: item.reason,
				detail: item.detail,
				adopted: config.manual.some((m) => m.origin === item.origin),
			})),
			overall: {
				cny: cny === undefined ? null : money(Math.round(cny * 1e6) / 1e6, 'CNY'),
				usd: usd === undefined ? null : money(Math.round(usd * 1e6) / 1e6, 'USD'),
				// 实例总数要含 CPA：KPI 上写「实例」，下面两张卡也是实例
				sites: instances.length + (cpa.state().instances?.length ?? 0),
				walletSites: instances.length,
				cpaSites: cpa.state().instances?.length ?? 0,
				low,
				errors,
			},
			// CPA（CliProxyAPI）额度：原 cpa-quota 插件的能力，独立数据源、独立配置
			cpa: { ...cpa.state(), startError: cpaStartError },
			// 悬浮球的统一视图：一个实例一个球，前端不再关心它来自钱包还是 CPA
			balls: buildBalls(instances, cpa.state()),
			refreshing,
			lastRefreshedAt,
			nextRefreshAt,
		};
	}

	// ── CPA（CliProxyAPI）委托 ──
	// CPA 有自己的实例列表、设置与刷新节奏，这里只做转发；state() 里已合并成 balls。

	async function saveCpaInstance(args) {
		await cpa.saveInstance(args ?? {});
		await refreshCpaOnly();
		return state();
	}

	async function updateCpaSettings(args) {
		await cpa.updateSettings(args ?? {});
		return state();
	}

	async function enableCpaUsage(args) {
		await cpa.enableUsage(args ?? {});
		await refreshCpaOnly();
		return state();
	}

	/** 只刷新 CPA（不动钱包站点），并等它落地，避免返回旧状态。 */
	async function refreshCpaOnly() {
		await cpa.refresh().catch(() => {});
	}

	/** 统一刷新：钱包 + CPA 并发，任何一个失败都不影响另一个。 */
	async function refreshAll() {
		const [walletResult] = await Promise.allSettled([refresh(), cpa.refresh()]);
		if (walletResult.status === 'rejected') throw walletResult.reason;
		return state();
	}

	return {
		start,
		stop,
		discover,
		refresh: refreshAll,
		saveManual,
		addInstance,
		updateSettings,
		setProviderEnabled,
		saveCpaInstance,
		updateCpaSettings,
		enableCpaUsage,
		state,
		get ready() {
			return ready;
		},
	};
}

module.exports = {
	// 供测试直接验证「选哪个账号」的规则
	pickRepresentativeAccount,
	accountRemaining, createService, pooledAll, serializeError, hostOf, CONCURRENCY };
