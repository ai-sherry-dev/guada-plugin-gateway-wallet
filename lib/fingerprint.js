/**
 * 站点指纹：用**不带密钥**的路径是否存在来认出跑的是哪套账本程序。
 *
 * 存在 = 非 404 且传输成功（401/403/200 都算存在——很多站点把未鉴权访问拦成 403）。
 * 绝不按猜测换算额度：认不出就返回 unknown 并带上探测证据，让界面明说。
 */
'use strict';

const PROBE_MS = 8_000;
const CACHE_TTL_MS = 60 * 60 * 1000;

/** 软件 → 必需存在的路径 / 必需不存在的路径。 */
const SIGNATURES = [
	{ software: 'newapi', required: ['/api/status'], absent: ['/v1/usage'] },
	{ software: 'sub2api', required: ['/v1/usage'], absent: ['/api/status'] },
];

const PROBE_PATHS = [...new Set(SIGNATURES.flatMap((s) => [...s.required, ...s.absent]))];

/** origin → { software, at }。只缓存认出的程序（失败不缓存，避免一次抖动锁死一小时）。 */
const cache = new Map();

let fetchImpl = globalThis.fetch;
function setFetch(fn) {
	fetchImpl = fn;
}

const exists = (status) => typeof status === 'number' && status !== 404 && status !== 0;

async function probeStatus(origin, path) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), PROBE_MS);
	try {
		const response = await fetchImpl(new URL(path, origin), { headers: { accept: 'application/json' }, signal: controller.signal });
		return { status: response.status, text: await response.text().catch(() => '') };
	} catch {
		return { status: 0, text: '' };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * `/api/status` 是否真是 New API 家族：这条路径太常见（很多自研面板也有），
 * 必须看内容——New API 会带 `quota_per_unit` / `quota_unit` / `success` 这些特征字段。
 */
function looksLikeNewApiStatus(text) {
	if (typeof text !== 'string' || text === '') return false;
	return /"quota_per_unit"|"quota_unit"|"success"\s*:\s*true|"version"\s*:\s*"[^"]*(newapi|one-api|veloera|onehub|donehub|voapi)/i.test(text);
}

function summaryOf(statuses) {
	return Object.entries(statuses)
		.map(([path, item]) => `${path}=${item.status === 0 ? '×' : item.status}`)
		.join(' ');
}

function score(statuses) {
	// /api/status 的状态：undefined = 没探测、true = 像 New API、false = 有响应但不像
	const statusPath = statuses['/api/status'] ?? { status: 0, text: '' };
	const newApiStatus = statusPath.status === 0 ? undefined : looksLikeNewApiStatus(statusPath.text);
	const hits = [];
	for (const signature of SIGNATURES) {
		let disqualified = false;
		let agreed = 0;
		let total = 0;
		for (const path of signature.required) {
			total += 1;
			// newapi 的 /api/status 还要求内容像 New API（避免把自研面板误判）
			const ok = signature.software === 'newapi' && path === '/api/status' ? newApiStatus === true : exists(statuses[path].status);
			if (ok) agreed += 1;
			else disqualified = true;
		}
		for (const path of signature.absent) {
			total += 1;
			if (!exists(statuses[path].status)) agreed += 1;
			else disqualified = true;
		}
		if (!disqualified) hits.push({ software: signature.software, ratio: agreed / total });
	}
	const summary = summaryOf(statuses);
	if (hits.length === 0) {
		const values = Object.values(statuses).map((item) => item.status);
		if (values.every((status) => status === 0)) return { software: 'unknown', reason: 'unreachable', detail: summary };
		// 全部 404 = 三个探测路径都不存在，说明不像任何一套已知账本
		if (values.every((status) => status === 404)) return { software: 'unknown', reason: 'no-signature', detail: summary };
		// /api/status 有响应但内容不是 New API：自研面板或别的程序，不按 New API 口径去猜
		if (newApiStatus === false) return { software: 'unknown', reason: 'not-newapi', detail: summary };
		if (new Set(values).size === 1) return { software: 'unknown', reason: 'ambiguous', detail: summary };
		return { software: 'unknown', reason: 'no-signature', detail: summary };
	}
	hits.sort((a, b) => b.ratio - a.ratio);
	if (hits.length > 1 && hits[0].ratio === hits[1].ratio) return { software: 'unknown', reason: 'ambiguous', detail: summary };
	return { software: hits[0].software, detail: summary };
}

/** 探测一个 origin（结果按 TTL 缓存）。 */
async function fingerprintOrigin(origin, { force = false } = {}) {
	const hit = cache.get(origin);
	if (!force && hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) return { software: hit.software, detail: hit.detail, cached: true };
	const statuses = {};
	await Promise.all(
		PROBE_PATHS.map(async (path) => {
			statuses[path] = await probeStatus(origin, path);
		}),
	);
	const result = score(statuses);
	if (result.software === 'newapi' || result.software === 'sub2api') cache.set(origin, { software: result.software, detail: result.detail, at: Date.now() });
	return result;
}

/**
 * DeepSeek 官方：按 origin 认，不探测。
 * 注意只认 host:port —— 自建的 DeepSeek 兼容中转在别的地址，走指纹识别，
 * 认不出就明说「认不出程序」，不会按官方口径去读 /user/balance 猜余额。
 * `extraHosts` 供测试/私有部署显式放行（可写 host 或 host:port）。
 */
function isOfficialDeepSeek(origin, extraHosts = []) {
	try {
		const url = new URL(origin);
		const host = url.hostname.toLowerCase();
		const hostPort = `${host}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
		if (host === 'api.deepseek.com') return true;
		return extraHosts.some((item) => {
			const target = String(item).toLowerCase();
			return target === host || target === hostPort;
		});
	} catch {
		return false;
	}
}

function resetCache() {
	cache.clear();
}

module.exports = { PROBE_PATHS, SIGNATURES, CACHE_TTL_MS, fingerprintOrigin, isOfficialDeepSeek, resetCache, setFetch };
