/**
 * CliProxyAPI 管理 API 客户端：指纹探测、api-call 代理、auth-files、用量队列。
 *
 * 数据路径对齐 CLIProxyAPI 管理端及其上游额度请求：
 *   GET /v0/management/auth-files → 对每个账号 POST /v0/management/api-call（`$TOKEN$` 替换）。
 * 所有网络调用都带超时——一个挂起的上游绝不能卡住整个刷新周期。
 */
'use strict';

const { text, firstText, numberOrNull, boolOf, baseKey, mgmtBase } = require('./util');

/** 单请求上限：一个挂起的上游不能拖住刷新周期（卡住的 refreshing 标志会阻塞之后所有刷新）。 */
const API_CALL_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 10_000;
const USAGE_QUEUE_PATH = '/v0/management/usage-queue?count=300';
const ACCOUNT_MODELS_TTL = 10 * 60 * 1000;
const USAGE_STATS_TTL = 10 * 60 * 1000;

let fetchImpl = globalThis.fetch;
/** 测试注入用：替换底层 fetch。 */
function setFetch(fn) {
	fetchImpl = fn;
}

/** 带 `code` 的错误，前端按 code 本地化，`detail` 仅用于诊断。 */
function codeError(code, message, extra) {
	const error = new Error(message);
	error.code = code;
	if (extra) Object.assign(error, extra);
	return error;
}

/** Error → 可经 RPC JSON 传输的普通对象。 */
function serializeError(error) {
	if (error === null || error === undefined) return null;
	if (typeof error === 'string') return { code: 'unknown', message: error };
	return {
		code: text(error.code) || 'unknown',
		message: String(error.message || error),
		...(error.status !== undefined ? { status: Number(error.status) } : {}),
	};
}

/** 读取响应体并尽量解析 JSON；非 2xx 抛带 status 的错误。 */
async function fetchJSON(url, init) {
	const response = await fetchImpl(url, init);
	const body = await response.text();
	let payload = null;
	try {
		payload = body === '' ? null : JSON.parse(body);
	} catch {
		payload = null;
	}
	if (!response.ok) {
		const detail =
			payload !== null && typeof payload === 'object' && payload.error !== undefined
				? typeof payload.error === 'object'
					? JSON.stringify(payload.error)
					: String(payload.error)
				: body.slice(0, 140);
		const error = codeError('http', `HTTP ${response.status}${detail !== '' ? `: ${detail}` : ''}`, {
			status: response.status,
		});
		throw error;
	}
	return payload;
}

/** 超时信封：`signal` 交给 fetch，`done()` 必须在 finally 里调用以清定时器。 */
function withTimeout(ms) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), ms);
	return { signal: controller.signal, done: () => clearTimeout(timer) };
}

/**
 * 管理 API 的通用请求：带 Bearer、带超时。超时抛 `timeout`，网络失败抛 `network`。
 */
async function mgmtRequest(instance, path, { method = 'GET', body, timeoutMs = API_CALL_TIMEOUT_MS } = {}) {
	const headers = { Authorization: `Bearer ${instance.managementKey}` };
	if (body !== undefined) headers['Content-Type'] = 'application/json';
	const t = withTimeout(timeoutMs);
	try {
		return await fetchJSON(`${instance.base}${path}`, {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			signal: t.signal,
		});
	} catch (error) {
		if (error?.name === 'AbortError') {
			throw codeError('timeout', `${path} did not respond within ${Math.round(timeoutMs / 1000)}s`, { path });
		}
		if (error?.code === 'http') throw error;
		throw codeError('network', String(error?.message || error), { path });
	} finally {
		t.done();
	}
}

async function apiCall(instance, payload, timeoutMs = API_CALL_TIMEOUT_MS) {
	const t = withTimeout(timeoutMs);
	try {
		return await fetchJSON(`${instance.base}/v0/management/api-call`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				...(instance.managementKey !== '' ? { Authorization: `Bearer ${instance.managementKey}` } : {}),
			},
			body: JSON.stringify(payload),
			signal: t.signal,
		});
	} catch (error) {
		if (error?.name === 'AbortError') {
			throw codeError('timeout', `upstream did not respond within ${Math.round(timeoutMs / 1000)}s`, {
				url: payload?.url,
			});
		}
		if (error?.code === 'http') throw error;
		throw codeError('network', String(error?.message || error), { url: payload?.url });
	} finally {
		t.done();
	}
}

/** api-call 响应体：`{status_code, body}`，body 是 JSON 字符串或对象。非 2xx 抛 `upstream`。 */
function unwrapApiCall(response) {
	const status = numberOrNull(response?.status_code ?? response?.statusCode) ?? 0;
	let body = response?.body;
	if (typeof body === 'string') {
		try {
			body = JSON.parse(body);
		} catch {
			/* 保留原始字符串走错误路径 */
		}
	}
	if (status < 200 || status >= 300) {
		const detail = typeof body === 'string' ? body.slice(0, 140) : JSON.stringify(body ?? {}).slice(0, 140);
		throw codeError('upstream', `upstream HTTP ${status}${detail !== '' ? `: ${detail}` : ''}`, { status });
	}
	if (body === null || typeof body !== 'object') throw codeError('upstream_empty', 'upstream returned an empty payload');
	return body;
}

/** 解开偶发的 management/HTTP 包装层，拿到真正的 JSON 上游体。 */
function unwrapNestedPayload(value) {
	let current = value;
	for (let depth = 0; depth < 3; depth += 1) {
		if (typeof current === 'string') {
			try {
				current = JSON.parse(current);
			} catch {
				return value;
			}
		}
		if (current === null || typeof current !== 'object' || Array.isArray(current)) return current;
		if (
			['groups', 'models', 'currentTier', 'paidTier', 'cloudaicompanionProject', 'config', 'limits', 'rate_limit', 'five_hour', 'buckets'].some(
				(key) => Object.prototype.hasOwnProperty.call(current, key),
			)
		)
			return current;
		const nested = current.body ?? current.data ?? current.result;
		if (nested === undefined || nested === current || nested === null) return current;
		current = nested;
	}
	return current;
}

/**
 * 把一个 baseURL 指纹识别为 CliProxyAPI 实例。信号来自管理 API：未鉴权 GET 管理路由在
 * CPA 上会回 401 + management-key 错误，普通 OpenAI 兼容服务则回 404 / HTML / 其它。
 * @returns {Promise<'cpa'|'no'|'unknown'|'unreachable'>}
 */
async function probeCpa(base) {
	const t = withTimeout(PROBE_TIMEOUT_MS);
	try {
		// 安全检查：先打未鉴权的根路径。真 CPA 对 GET / 回 200 OK +
		// {"endpoints":[...],"message":"CLI Proxy API Server"} 并带自定义 CORS 头。
		// 对 /v0/management/ 不带 key 请求会触发 CPA 的暴力破解保护（issue #4013），
		// 5 次后封客户端 IP。
		try {
			const rootRes = await fetchImpl(`${base}/`, { method: 'GET', signal: t.signal });
			const rh = rootRes.headers;
			if (rh && (rh.has('x-cpa-version') || rh.has('x-cpa-commit') || rh.has('x-cpa-support-plugin'))) {
				return 'cpa';
			}
			const rBody = await rootRes.text();
			if (/cli proxy api|cliproxyapi/i.test(rBody)) return 'cpa';
		} catch (error) {
			if (error?.name === 'AbortError') return 'unreachable';
			/* 根路径检查失败，落到下面的兜底探测 */
		}

		const response = await fetchImpl(`${base}/v0/management/usage-statistics-enabled`, { method: 'GET', signal: t.signal });
		// CPA 在所有响应（含 401/403/500）上都带显式签名头。
		const h = response.headers;
		if (h && (h.has('x-cpa-version') || h.has('x-cpa-commit') || h.has('x-cpa-support-plugin'))) {
			return 'cpa';
		}
		const body = await response.text();
		if (response.status === 401 || response.status === 403) {
			return /management|unauthor|banned|too many|failed attempts/i.test(body) ? 'cpa' : 'unknown';
		}
		if (response.status === 404) return 'no';
		// 2xx 只有在内容具备 CPA 特征时才算：孤立的 `true`/`false` 在很多无关 JSON 里都有。
		if (response.status >= 200 && response.status < 300 && /management|logging|"enabled"\s*:|usage-statistics/i.test(body)) return 'cpa';
		return 'unknown';
	} catch (error) {
		if (error?.name === 'AbortError') return 'unreachable';
		return /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(String(error?.message || error)) ? 'unreachable' : 'unknown';
	} finally {
		t.done();
	}
}

async function listAuthFiles(instance) {
	const files = await mgmtRequest(instance, '/v0/management/auth-files');
	const entries = Array.isArray(files?.files) ? files.files : [];
	return entries.filter((entry) => entry !== null && typeof entry === 'object');
}

/** baseKey → 上次返回可用额度行的 Antigravity 端点；先试它可以让其它账号省掉 5 个端点的遍历。 */
const agEndpointByBase = new Map();

/** 每账号的服务模型注册表缓存：`baseKey\0<auth 文件名>` → {at, ids}。 */
const accountModelsByKey = new Map();

/**
 * 读取 CPA 路由到该账号的模型（`GET /v0/management/auth-files/models?name=…`）——
 * 与 CPA 自己路由用的是同一张表。按账号缓存让刷新保持轻量；失败的查询不缓存，下次重试。
 */
async function loadAccountModelList(instance, entry) {
	// 以 auth 文件名作键——CPA 重排索引时它稳定；auth_index 会随账号增删而移动。
	const name = firstText(entry.name, entry.id);
	if (name === '') return null;
	const key = `${baseKey(instance.baseURL)}\u0000${name}`;
	const hit = accountModelsByKey.get(key);
	if (hit !== undefined && Date.now() - hit.at < ACCOUNT_MODELS_TTL) return hit.ids;
	try {
		const payload = await mgmtRequest(instance, `/v0/management/auth-files/models?name=${encodeURIComponent(name)}`);
		const rows = Array.isArray(payload?.models) ? payload.models : [];
		const ids = rows.map((m) => (typeof m === 'string' ? text(m) : firstText(m?.id, m?.name, m?.display_name))).filter((id) => id !== '');
		const out = ids.length > 0 ? ids : null;
		if (out !== null) accountModelsByKey.set(key, { at: Date.now(), ids: out });
		return out;
	} catch {
		return null;
	}
}

const usageStatsMemory = new Map();

/** CPA 是否开启了 usage-statistics；查询失败返回 null（视为未知，不阻断）。 */
async function usageStatsEnabledFor(instance, base) {
	if (instance.managementKey === '') return null;
	const hit = usageStatsMemory.get(base);
	if (hit !== undefined && Date.now() - hit.at < USAGE_STATS_TTL) return hit.enabled;
	try {
		const payload = await mgmtRequest(instance, '/v0/management/usage-statistics-enabled');
		// CPA 的 GET 用 kebab-case 字段名返回。
		const enabled = boolOf(payload?.['usage-statistics-enabled'] ?? payload?.enabled);
		usageStatsMemory.set(base, { at: Date.now(), enabled });
		return enabled;
	} catch {
		usageStatsMemory.set(base, { at: Date.now(), enabled: null });
		return null;
	}
}

/** 一键开启：PUT 同时写 CPA 配置（持久化）与内存开关，队列立即开始出记录。 */
async function enableUsageStats(instance) {
	await mgmtRequest(instance, '/v0/management/usage-statistics-enabled', { method: 'PUT', body: { value: true } });
	usageStatsMemory.delete(baseKey(instance.baseURL));
}

/** 弹出 CPA 用量队列（读取即消费）。 */
async function popUsageQueue(instance) {
	const records = await mgmtRequest(instance, USAGE_QUEUE_PATH);
	return Array.isArray(records) ? records : [];
}

/** 测试用：清空模块级缓存。 */
function resetCaches() {
	agEndpointByBase.clear();
	accountModelsByKey.clear();
	usageStatsMemory.clear();
}

module.exports = {
	API_CALL_TIMEOUT_MS,
	PROBE_TIMEOUT_MS,
	codeError,
	serializeError,
	setFetch,
	resetCaches,
	fetchJSON,
	apiCall,
	unwrapApiCall,
	unwrapNestedPayload,
	probeCpa,
	listAuthFiles,
	loadAccountModelList,
	usageStatsEnabledFor,
	enableUsageStats,
	popUsageQueue,
	agEndpointByBase,
};
