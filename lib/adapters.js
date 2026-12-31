/**
 * 站点账本适配器：Sub2API / New API（含 One API 家族分支）/ DeepSeek 官方。
 *
 * 每个适配器只做一件事：拿 origin + 凭据读「这把 key 的账本」，返回结构化快照。
 * 站点没公布的字段一律省略（前端显示「—」），不猜、不按另一套程序换算。
 *
 * 凭据有两种形态（`getJson(origin, path, auth, params)` 的第三个参数）：
 * - 字符串：用户手动添加的站点，插件自己带 `Authorization: Bearer <apiKey>` 直连；
 * - 宿主代发器：宿主供应商（v6，插件拿不到 key），形如 `{ request(origin, path, params) }`，
 *   请求由宿主带上 Authorization 发出，插件只拿到状态码和响应体。
 * 无论哪种形态，完整 key 都不会出现在返回值/日志里。
 */
'use strict';

const { DEFAULT_QUOTA_PER_UNIT, num, round6, money, quotaToMoney } = require('./money');

const TIMEOUT_MS = 15_000;
const LOG_PAGE_SIZE = 100;
const LOG_MAX_PAGES = 20;
const DEEPSEEK_ORIGIN = 'https://api.deepseek.com';

let fetchImpl = globalThis.fetch;
function setFetch(fn) {
	fetchImpl = fn;
}

/** 统一错误：code 供前端本地化，detail 只做诊断（不含密钥）。 */
function walletError(code, detail, extra) {
	const error = new Error(code);
	error.code = code;
	if (detail !== undefined) error.detail = detail;
	if (extra) Object.assign(error, extra);
	return error;
}

/** 宿主代发器（v6 providerHttp）：`{ request(origin, path, params) → { statusCode, body } }`。 */
function isSender(auth) {
	return auth !== null && typeof auth === 'object' && typeof auth.request === 'function';
}

/** 凭据是否可用：非空字符串（手动站点）或宿主代发器。 */
function hasCredential(auth) {
	return isSender(auth) || (typeof auth === 'string' && auth !== '');
}

function isTimeoutError(error) {
	if (error === null || error === undefined) return false;
	if (error.name === 'AbortError') return true;
	// 宿主超时抛的是普通 Error('provider request timeout')
	return /timeout|timed out/i.test(String(error.message ?? ''));
}

/** 宿主返回的是 Buffer：转 utf8 后按原来的 JSON 语义处理（空/坏 JSON 当 {}）。 */
function parseBody(raw) {
	const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : typeof raw === 'string' ? raw : '';
	if (text.trim() === '') return {};
	try {
		const parsed = JSON.parse(text);
		return parsed !== null && typeof parsed === 'object' ? parsed : {};
	} catch {
		return {};
	}
}

/** 走宿主代发：拿状态码 + 响应体，错误码口径与直连时保持一致。 */
async function getJsonViaSender(origin, path, sender, params) {
	try {
		const response = await sender.request(origin, path, params);
		return { status: Number(response?.statusCode ?? 0), body: parseBody(response?.body) };
	} catch (error) {
		if (isTimeoutError(error)) throw walletError('timeout', `${origin}${path}`);
		throw walletError('unreachable', `${origin}${path}`);
	}
}

async function getJson(origin, path, auth, params = {}) {
	if (isSender(auth)) return getJsonViaSender(origin, path, auth, params);
	const url = new URL(path, origin);
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
	try {
		const headers = { accept: 'application/json' };
		if (typeof auth === 'string' && auth !== '') headers.authorization = `Bearer ${auth}`;
		const response = await fetchImpl(url, { headers, signal: controller.signal });
		const body = await response.json().catch(() => ({}));
		return { status: response.status, body: body !== null && typeof body === 'object' ? body : {} };
	} catch (error) {
		if (error?.name === 'AbortError') throw walletError('timeout', `${origin}${path}`);
		throw walletError('unreachable', `${origin}${path}`);
	} finally {
		clearTimeout(timer);
	}
}

const isOk = (status) => status >= 200 && status < 300;
const isNewApiOk = (status, body) => isOk(status) && body.success !== false && body.code !== false;

function maskKey(apiKey) {
	const last4 = String(apiKey || '').slice(-4);
	return String(apiKey || '').startsWith('sk-') ? `sk-••••${last4}` : `••••${last4}`;
}

function bucketOf(raw) {
	if (raw === null || typeof raw !== 'object') return undefined;
	const requests = num(raw.requests);
	const inputTokens = num(raw.input_tokens) ?? num(raw.inputTokens) ?? num(raw.prompt_tokens);
	const outputTokens = num(raw.output_tokens) ?? num(raw.outputTokens) ?? num(raw.completion_tokens);
	const cacheReadTokens = num(raw.cache_read_tokens) ?? num(raw.cached_tokens);
	const cacheWriteTokens = num(raw.cache_creation_tokens);
	const totalTokens = num(raw.total_tokens);
	if ([requests, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens].every((v) => v === undefined)) return undefined;
	return {
		...(requests !== undefined ? { requests } : {}),
		...(inputTokens !== undefined ? { inputTokens } : {}),
		...(outputTokens !== undefined ? { outputTokens } : {}),
		...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
		...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
		...(totalTokens !== undefined ? { totalTokens } : {}),
	};
}

// ── Sub2API：GET /v1/usage ──

function parseSub2(body) {
	const usage = body.usage !== null && typeof body.usage === 'object' ? body.usage : {};
	const todayRaw = usage.today !== null && typeof usage.today === 'object' ? usage.today : {};
	const totalRaw = usage.total !== null && typeof usage.total === 'object' ? usage.total : {};
	const unit = typeof body.unit === 'string' ? body.unit : undefined;
	const remaining = money(num(body.remaining) ?? num(body.balance), unit);
	const todayActual = num(todayRaw.actual_cost) ?? num(todayRaw.cost);
	const todayListCost = num(todayRaw.cost);
	const usedCost = num(totalRaw.actual_cost) ?? num(totalRaw.cost);
	const keyName = typeof body.api_key_name === 'string' ? body.api_key_name : typeof body.key_name === 'string' ? body.key_name : typeof body.name === 'string' ? body.name : undefined;
	const plan = typeof body.planName === 'string' && body.planName !== '' ? body.planName : typeof body.plan === 'string' && body.plan !== '' ? body.plan : undefined;
	const today = money(todayActual, unit);
	const todayList = todayListCost !== undefined && todayActual !== undefined && todayListCost !== todayActual ? money(todayListCost, unit) : undefined;
	const todayRequests = num(todayRaw.requests);
	const rpm = num(usage.rpm);
	const tpm = num(usage.tpm);
	const todayTokens = bucketOf(todayRaw);
	const totalTokens = bucketOf(totalRaw);
	return {
		scheme: 'sub2api',
		...(keyName !== undefined && keyName !== '' ? { keyName } : {}),
		...(plan !== undefined ? { plan } : {}),
		...(remaining !== undefined ? { remaining } : {}),
		...(usedCost !== undefined ? { used: money(usedCost, unit) } : {}),
		todayAvailable: today !== undefined,
		...(today !== undefined ? { today: { ...today, ...(todayRequests !== undefined ? { requests: todayRequests } : {}) } } : {}),
		...(todayList !== undefined ? { todayList } : {}),
		...(todayTokens !== undefined ? { todayTokens } : {}),
		...(totalTokens !== undefined ? { totalTokens } : {}),
		...(rpm !== undefined || tpm !== undefined ? { rate: { ...(rpm !== undefined ? { rpm } : {}), ...(tpm !== undefined ? { tpm } : {}) } } : {}),
		...(today === undefined ? { todayUnavailableReason: 'no-today-bucket' } : {}),
		isAvailable: body.isValid !== false,
	};
}

async function readSub2(origin, auth) {
	const { status, body } = await getJson(origin, '/v1/usage', auth);
	if (!isOk(status)) throw walletError(`http-${status}`, `${origin}/v1/usage`);
	return parseSub2(body);
}

// ── New API（含 One API / Veloera / OneHub / DoneHub 等分支）：GET /api/usage/token/ ──

async function readUnits(origin) {
	try {
		const { status, body } = await getJson(origin, '/api/status', undefined);
		const data = body.data !== null && typeof body.data === 'object' ? body.data : body;
		if (!isNewApiOk(status, body)) return { quotaPerUnit: DEFAULT_QUOTA_PER_UNIT, displayCurrency: 'USD' };
		const quotaPerUnit = num(data.quota_per_unit) ?? DEFAULT_QUOTA_PER_UNIT;
		const pricePerUnit = num(data.price);
		const displayType = typeof data.quota_display_type === 'string' ? data.quota_display_type : undefined;
		const upper = (displayType || '').toUpperCase();
		const displayCurrency = upper === 'CNY' || displayType === '￥' || displayType === '人民币' ? 'CNY' : upper === 'USD' ? 'USD' : pricePerUnit !== undefined ? 'CNY' : 'USD';
		return { quotaPerUnit: quotaPerUnit > 0 ? quotaPerUnit : DEFAULT_QUOTA_PER_UNIT, ...(pricePerUnit !== undefined ? { pricePerUnit } : {}), displayCurrency };
	} catch {
		return { quotaPerUnit: DEFAULT_QUOTA_PER_UNIT, displayCurrency: 'USD' };
	}
}

/** 令牌到期：站点用 0 / -1 表示永不过期。 */
function expiryOf(raw) {
	const value = num(raw);
	if (value === undefined) return {};
	if (value === 0 || value === -1) return { neverExpires: true };
	const ms = value > 1e12 ? value : value * 1000;
	return Number.isFinite(ms) && ms > 0 ? { expiresAt: ms } : {};
}

function parseModelLimits(data) {
	if (data.model_limits_enabled !== true) return undefined;
	const raw = data.model_limits;
	if (typeof raw === 'string' && raw.trim() !== '') {
		const names = raw.split(/[,，]/).map((part) => part.trim()).filter(Boolean);
		return names.length > 0 ? names : undefined;
	}
	if (Array.isArray(raw)) {
		const names = raw.filter((item) => typeof item === 'string' && item !== '');
		return names.length > 0 ? names : undefined;
	}
	if (raw !== null && typeof raw === 'object') {
		const names = Object.entries(raw)
			.filter(([, allowed]) => allowed === true || allowed === 1 || allowed === 'true')
			.map(([name]) => name);
		return names.length > 0 ? names : undefined;
	}
	return undefined;
}

/** New API 的「今日消费」没有统一接口：统计 → 聚合 → 日志翻页，三级降级。 */
async function readToday(origin, auth, units, fromMs, toMs) {
	const from = Math.floor(fromMs / 1000);
	const to = Math.floor(toMs / 1000) + 60;

	const tryStat = async () => {
		const { status, body } = await getJson(origin, '/api/log/self/stat', auth, { type: 2, start_timestamp: from, end_timestamp: to });
		if (!isNewApiOk(status, body)) return undefined;
		const data = body.data !== null && typeof body.data === 'object' ? body.data : {};
		const moneyValue = quotaToMoney(num(data.quota), units);
		if (moneyValue === undefined) return undefined;
		return { money: moneyValue, requests: num(data.count) };
	};
	const tryAggregate = async () => {
		const { status, body } = await getJson(origin, '/api/data/self', auth, { start_timestamp: from, end_timestamp: to, default_time: 'day' });
		if (!isNewApiOk(status, body)) return undefined;
		const rows = Array.isArray(body.data) ? body.data : [];
		if (rows.length === 0) return undefined;
		let quota = 0;
		let requests = 0;
		for (const row of rows) {
			if (row === null || typeof row !== 'object') continue;
			quota += num(row.quota) ?? 0;
			requests += num(row.count) ?? 0;
		}
		const moneyValue = quotaToMoney(quota, units);
		return moneyValue === undefined ? undefined : { money: moneyValue, ...(requests > 0 ? { requests } : {}) };
	};
	const tryLogs = async () => {
		let quota = 0;
		let requests = 0;
		for (let page = 1; page <= LOG_MAX_PAGES; page += 1) {
			const { status, body } = await getJson(origin, '/api/log/token', auth, { p: page, page_size: LOG_PAGE_SIZE, type: 2, start_timestamp: from, end_timestamp: to });
			if (!isNewApiOk(status, body)) return undefined;
			const payload = body.data;
			const items = Array.isArray(payload) ? payload : Array.isArray(payload?.items) ? payload.items : [];
			for (const item of items) {
				if (item === null || typeof item !== 'object') continue;
				quota += num(item.quota) ?? 0;
				requests += 1;
			}
			if (items.length < LOG_PAGE_SIZE) {
				const moneyValue = quotaToMoney(quota, units);
				return moneyValue === undefined ? undefined : { money: moneyValue, requests };
			}
		}
		return undefined;
	};

	for (const attempt of [tryStat, tryAggregate, tryLogs]) {
		try {
			const hit = await attempt();
			if (hit !== undefined) return hit;
		} catch {
			/* 站点可能关掉了用户态统计，继续下一级 */
		}
	}
	return { reason: 'gateway-logs-unavailable' };
}

/**
 * New API 的令牌额度：`/api/usage/token/` 是标准路径；部分分支（如带"用户中心"改版的）
 * 只保留 `/api/user/self`，两者字段不同，这里各解析一遍。
 */
async function readTokenUsage(origin, auth) {
	const attempts = [];
	let usage = await getJson(origin, '/api/usage/token/', auth);
	if (!isNewApiOk(usage.status, usage.body)) usage = await getJson(origin, '/api/usage/token', auth);
	if (isNewApiOk(usage.status, usage.body) && usage.body.data !== null && typeof usage.body.data === 'object') {
		attempts.push({ source: 'token', data: usage.body.data });
	}
	// 改版分支：/api/user/self 里 username/额度字段挂在 data 上（有的站点把 token 接口去掉了）
	const self = await getJson(origin, '/api/user/self', auth);
	if (isNewApiOk(self.status, self.body) && self.body.data !== null && typeof self.body.data === 'object') {
		// 只有真的带额度字段时才把它当账本，避免把「用户资料接口」误读成余额
		const data = self.body.data;
		if (num(data.quota) !== undefined || num(data.total_available) !== undefined || num(data.total_granted) !== undefined) {
			attempts.push({ source: 'self', data });
		}
	}
	return { attempts, status: usage.status };
}

async function readNewApi(origin, auth, { now = Date.now(), dayStartMs } = {}) {
	if (!hasCredential(auth)) throw walletError('no-credential', origin);
	const units = await readUnits(origin);
	const { attempts, status } = await readTokenUsage(origin, auth);
	if (attempts.length === 0) {
		const self = await getJson(origin, '/api/user/self', auth);
		// 带 key 仍返回“用户未登录”：站点只认网页会话，不开放 API 额度（不是 key 配错）
		if (self.status === 401 && /登录|login|unauthor/i.test(JSON.stringify(self.body))) {
			throw walletError('web-session-only', `${origin}/api/user/self`);
		}
		throw walletError(`http-${status}`, `${origin}/api/usage/token/`);
	}
	const { data } = attempts[0];
	const granted = num(data.total_granted) ?? num(data.quota);
	const usedQuota = num(data.total_used) ?? num(data.used_quota);
	const available = num(data.total_available) ?? num(data.quota);
	const unlimited = data.unlimited_quota === true;
	const keyName = typeof data.name === 'string' && data.name !== '' ? data.name : typeof data.username === 'string' && data.username !== '' ? data.username : undefined;
	// unlimited_quota 只说明「这把 key 没有额度上限」，不是站点账户余额无限——余额留空。
	const remaining = unlimited ? undefined : quotaToMoney(available ?? (granted !== undefined && usedQuota !== undefined ? granted - usedQuota : undefined), units);
	const todayResult = await readToday(origin, auth, units, dayStartMs ?? dayStartMsOf(now), now);
	const todayOk = !('reason' in todayResult);
	const modelLimits = parseModelLimits(data);
	return {
		scheme: 'newapi',
		...(keyName !== undefined ? { keyName } : {}),
		...(remaining !== undefined ? { remaining } : {}),
		...(usedQuota !== undefined ? { used: quotaToMoney(usedQuota, units) } : {}),
		todayAvailable: todayOk,
		...(todayOk ? { today: { ...todayResult.money, ...(todayResult.requests !== undefined ? { requests: todayResult.requests } : {}) } } : {}),
		...(!todayOk ? { todayUnavailableReason: todayResult.reason } : {}),
		...expiryOf(data.expires_at),
		...(modelLimits !== undefined ? { modelLimits } : {}),
		unlimited,
		isAvailable: unlimited || (available ?? 0) > 0,
	};
}

// ── DeepSeek 官方：GET /user/balance ──

async function readDeepSeek(origin, auth) {
	const { status, body } = await getJson(origin, '/user/balance', auth);
	if (!isOk(status)) throw walletError(`http-${status}`, `${origin}/user/balance`);
	const infos = Array.isArray(body.balance_infos) ? body.balance_infos.filter((row) => row !== null && typeof row === 'object') : [];
	const cny = infos.find((row) => String(row.currency || '').toUpperCase() === 'CNY');
	const raw = cny ?? infos[0];
	const currency = typeof raw?.currency === 'string' ? raw.currency : 'CNY';
	const total = num(raw?.total_balance);
	if (total === undefined) throw walletError('unparsed-balance', `${origin}/user/balance`);
	const otherBalances = infos
		.filter((row) => row !== raw)
		.map((row) => ({ currency: String(row.currency || '').toUpperCase(), remaining: money(num(row.total_balance), row.currency) }))
		.filter((row) => row.currency !== '' && row.remaining !== undefined);
	return {
		scheme: 'deepseek',
		remaining: money(total, currency),
		...(num(raw?.granted_balance) !== undefined ? { granted: money(num(raw.granted_balance), currency) } : {}),
		...(num(raw?.topped_up_balance) !== undefined ? { toppedUp: money(num(raw.topped_up_balance), currency) } : {}),
		...(otherBalances.length > 0 ? { otherBalances } : {}),
		todayAvailable: false,
		todayUnavailableReason: 'official-no-today',
		isAvailable: body.is_available === true || total > 0,
	};
}

function dayStartMsOf(now) {
	const date = new Date(now);
	date.setHours(0, 0, 0, 0);
	return date.getTime();
}

/** 站点软件 → 适配器。 */
const READERS = { sub2api: readSub2, newapi: readNewApi, deepseek: readDeepSeek };

module.exports = {
	DEEPSEEK_ORIGIN,
	READERS,
	maskKey,
	walletError,
	dayStartMsOf,
	getJson,
	isSender,
	hasCredential,
	parseSub2,
	readSub2,
	readNewApi,
	readTokenUsage,
	readDeepSeek,
	readToday,
	readUnits,
	parseModelLimits,
	expiryOf,
	bucketOf,
	setFetch,
};
