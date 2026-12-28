/**
 * 共享纯函数：类型容忍读取、窗口类型判定、套餐解析、JWT 声明、baseURL 归一化。
 *
 * 全部零依赖、无副作用，前端产物（Vue）与后端（Node）都能复用同一套语义。
 * 数据层只产出语言无关的结构（windowType / resetAt / 原始 label），本地化留给前端。
 */
'use strict';

const W5H = 5 * 60 * 60;
const W7D = 7 * 24 * 60 * 60;
const W28D = 28 * 24 * 60 * 60;
const W31D = 31 * 24 * 60 * 60;

const PLAN_LABELS = {
	free: 'Free',
	'free-tier': 'Free',
	plan_free: 'Free',
	basic: 'Basic',
	standard: 'Standard',
	team: 'Team',
	plan_pro: 'Pro',
	'g1-pro-tier': 'Pro',
	pro: 'Pro',
	plan_max: 'Max',
	max: 'Max',
	plan_team: 'Team',
	plus: 'Plus',
	// ChatGPT 的 ProLite 档位（Codex wham/usage 的 plan_type 实测值）
	prolite: 'ProLite',
	ultra: 'Ultra',
	'g1-ultra-tier': 'Ultra',
	'ultra-lite': 'Ultra Lite',
	'g1-ultra-lite-tier': 'Ultra Lite',
	paid: 'Paid',
	enterprise: 'Enterprise',
};

const PROVIDER_LABELS = {
	codex: 'Codex',
	antigravity: 'Antigravity',
	'gemini-cli': 'Gemini CLI',
	gemini: 'Gemini',
	claude: 'Claude',
	anthropic: 'Claude',
	kimi: 'Kimi',
	qwen: 'Qwen',
	glm: 'GLM',
	deepseek: 'DeepSeek',
	xai: 'xAI / Grok',
	grok: 'xAI / Grok',
	iflow: 'iFlow',
	vertex: 'Vertex',
	interactions: 'Interactions API',
	aistudio: 'AI Studio',
	'openai-compatibility': 'OpenAI-compatible',
	'openai-compatible': 'OpenAI-compatible',
	openai: 'OpenAI',
	'gemini-api': 'Gemini API',
	'opencode-go': 'OpenCode Go',
	copilot: 'GitHub Copilot',
	infistar: 'Infistar',
};

const clampPct = (v) => Math.max(0, Math.min(100, v));
const text = (v) => (typeof v === 'string' ? v.trim() : '');
const firstText = (...values) => {
	for (const v of values) {
		const t = text(v);
		if (t !== '') return t;
	}
	return '';
};
const numberOrNull = (v) => {
	if (typeof v === 'number' && Number.isFinite(v)) return v;
	if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
	return null;
};
const boolOf = (v) => v === true || v === 'true';
const flagOf = (v) => {
	if (v === true || v === 1 || v === '1') return true;
	if (v === false || v === 0 || v === '0') return false;
	if (typeof v === 'string') {
		const normalized = v.trim().toLowerCase();
		if (['true', 'yes', 'on'].includes(normalized)) return true;
		if (['false', 'no', 'off'].includes(normalized)) return false;
	}
	return undefined;
};

/** 把 provider/type 别名归一到内部键（anthropic→claude、grok→xai、zai→glm）。 */
const normalizeProvider = (value) => {
	const provider = text(value).toLowerCase();
	if (provider === 'anthropic' || provider === 'claude-code') return 'claude';
	if (provider === 'grok' || provider === 'x-ai' || provider === 'x.ai') return 'xai';
	if (provider === 'gemini-cli' || provider === 'gemini') return provider;
	if (provider === 'zai' || provider === 'zhipu' || provider === 'chatglm') return 'glm';
	return provider;
};

/** `0.75` / `75` / `"75%"` → 75；≤1 视为小数，>1 视为百分比。 */
function fractionPercent(value) {
	const rawText = text(value);
	if (rawText.endsWith('%')) {
		const percent = Number(rawText.slice(0, -1));
		return Number.isFinite(percent) ? clampPct(percent) : null;
	}
	const raw = numberOrNull(value);
	if (raw === null) return null;
	if (raw > 1 && raw <= 100) return clampPct(raw);
	return clampPct(raw * 100);
}

function windowTypeFromText(...values) {
	const normalized = values.map((value) => text(value).toLowerCase()).filter(Boolean).join(' ');
	if (/(?:^|[^0-9])5\s*[-_ ]?(?:h|hour|hours)|five\s*[-_ ]?hour|5小时/.test(normalized)) return '5h';
	if (/7\s*[-_ ]?(?:d|day|days)|weekly|week|每周|7天/.test(normalized)) return '7d';
	if (/(?:28|29|30|31)\s*[-_ ]?(?:d|day|days)|monthly|month|每月|月度/.test(normalized)) return '30d';
	if (/daily|day|每日|每天/.test(normalized)) return '1d';
	return '';
}

function windowTypeFromSeconds(value) {
	const seconds = numberOrNull(value);
	if (seconds === null) return '';
	if (seconds === W5H) return '5h';
	if (seconds === W7D) return '7d';
	if (seconds >= W28D && seconds <= W31D) return '30d';
	if (seconds <= 24 * 60 * 60) return '1d';
	return '';
}

/** 窗口排序：5 小时 → 每周 → 每月 → 每日；其它/健康检查排最后。 */
function windowSortRank(row) {
	if (row.windowType === '5h') return 0;
	if (row.windowType === '7d') return 1;
	if (row.windowType === '30d') return 2;
	if (row.windowType === '1d') return 3;
	return 99;
}

function getPath(obj, path) {
	let cur = obj;
	for (const key of path) {
		if (cur === null || typeof cur !== 'object') return undefined;
		cur = cur[key];
	}
	return cur;
}

/**
 * 归一上游的套餐/档位标识。CPA auth-files 没有统一的 plan 字段，
 * 这里同时接受人类可读标签与 Antigravity 的稳定 tier id。
 */
function normalizePlanToken(value) {
	const raw = text(value);
	if (raw === '') return '';
	const key = raw.toLowerCase().replace(/[\s_]+/g, '-');
	if (PLAN_LABELS[key] !== undefined) return key;
	if (/g1[- ]?ultra[- ]?lite|ultra[- ]?lite|ultralite/.test(key)) return 'ultra-lite';
	if (/g1[- ]?ultra|ultra/.test(key)) return 'ultra';
	if (/g1[- ]?pro|(^|[- ])pro($|[- ]|plan|tier)/.test(key)) return 'pro';
	if (/free[- ]?tier|(^|[- ])free($|[- ]|plan|tier)/.test(key)) return 'free';
	if (/plus/.test(key)) return 'plus';
	if (/max/.test(key)) return 'max';
	if (/team/.test(key)) return 'team';
	if (/enterprise/.test(key)) return 'enterprise';
	return '';
}

/** 解析一个 plan 形状的值，但不把邮箱/账号名误判为套餐。 */
function planValue(value, field = '') {
	if (typeof value === 'string') {
		const raw = text(value);
		if (raw === '') return '';
		const normalized = normalizePlanToken(raw);
		if (normalized !== '') return normalized;
		return /plan|tier|subscription|membership/i.test(field) ? raw : '';
	}
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return '';
	for (const [key, candidate] of [
		['plan', value.plan],
		['plan_type', value.plan_type],
		['planType', value.planType],
		['tier_name', value.tier_name],
		['tierName', value.tierName],
		['tier_id', value.tier_id],
	]) {
		const resolved = planValue(candidate, key);
		if (resolved !== '') return resolved;
	}
	if (/plan|tier|subscription|membership/i.test(field)) {
		for (const [key, candidate] of [
			['name', value.name],
			['id', value.id],
		]) {
			const resolved = planValue(candidate, key);
			if (resolved !== '') return resolved;
		}
	}
	return '';
}

/**
 * 从 auth-file 或上游 profile 里提取套餐。付费档位故意排在 current/default 之前：
 * Antigravity 响应可能同时带 `currentTier: free-tier` 和付费的 `paidTier: g1-pro-tier`。
 */
function extractPlan(...sources) {
	const paths = [
		['paidTier'],
		['paid_tier'],
		['subscription'],
		['plan'],
		['plan_type'],
		['planType'],
		['tier'],
		['tier_name'],
		['tierName'],
		['tier_id'],
		['tierId'],
		['currentTier'],
		['current_tier'],
		['account', 'subscription'],
		['account', 'plan'],
		['account', 'plan_type'],
		['account', 'tier'],
		['organization', 'subscription'],
		['organization', 'plan'],
		['metadata', 'subscription'],
		['metadata', 'plan'],
		['metadata', 'plan_type'],
		['metadata', 'tier'],
		['attributes', 'subscription'],
		['attributes', 'plan'],
		['attributes', 'plan_type'],
		['attributes', 'tier'],
		['account_type'],
	];
	for (const source of sources) {
		if (source === null || source === undefined) continue;
		const direct = planValue(source, 'plan');
		if (direct !== '') return direct;
		if (typeof source !== 'object' || Array.isArray(source)) continue;
		for (const path of paths) {
			const candidate = getPath(source, path);
			const resolved = planValue(candidate, path[path.length - 1]);
			if (resolved !== '') return resolved;
		}
	}
	return '';
}

/** 匹配用 baseKey：去协议、去 www.、去末尾斜杠与 `/v1`，转小写。 */
function baseKey(raw) {
	let s = text(raw);
	if (s === '') return '';
	s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
	s = s.replace(/^(www\.)?/i, '');
	s = s.replace(/\/+$/, '');
	s = s.replace(/\/v1$/i, '');
	return s.toLowerCase();
}

/**
 * 管理 API 的基地址：去末尾斜杠与惯例的 OpenAI 兼容 `/v1` 后缀——
 * 管理路由固定在 `{origin}/v0/management/...`，从不在 `/v1` 之下。
 */
function mgmtBase(raw) {
	return text(raw).replace(/\/+$/, '').replace(/\/v1$/i, '');
}

function hostOf(raw) {
	const s = text(raw).replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
	const slash = s.indexOf('/');
	return (slash === -1 ? s : s.slice(0, slash)).toLowerCase();
}

/** 去掉末尾的 effort/variant 后缀，让同系列模型落到一起。 */
function seriesKey(id) {
	return text(id)
		.toLowerCase()
		.replace(/-(extra-low|high|low|medium|thinking|preview|tiered|agent)$/i, '');
}

/** 解析 JWT 形状的字符串或直通对象为 claims（用于 Codex 账号 id）。 */
function jwtClaims(value) {
	const raw = text(value);
	if (raw === '') return null;
	if (raw.startsWith('{')) {
		try {
			return JSON.parse(raw);
		} catch {
			return null;
		}
	}
	const parts = raw.split('.');
	if (parts.length < 2) return null;
	try {
		return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
	} catch {
		return null;
	}
}

/**
 * Codex auth file 对应的 ChatGPT 账号 id。管理 API 把 `id_token` 暴露为
 * **已解析**的 claims 对象（不是 JWT 字符串），新版 CPA 也接受 `tokens.account_id`，
 * 这里覆盖所有形状。
 */
function claimsOf(value) {
	if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value;
	if (typeof value === 'string') return jwtClaims(value);
	return null;
}

function codexAccountId(entry) {
	const direct = firstText(
		entry.chatgpt_account_id,
		entry.account_id,
		getPath(entry, ['tokens', 'account_id']),
		getPath(entry, ['tokens', 'chatgpt_account_id']),
		getPath(entry, ['metadata', 'account_id']),
		getPath(entry, ['attributes', 'account_id']),
	);
	if (direct !== '') return direct;
	const candidates = [
		entry.id_token,
		getPath(entry, ['tokens', 'id_token']),
		getPath(entry, ['metadata', 'id_token']),
		getPath(entry, ['attributes', 'id_token']),
	];
	for (const candidate of candidates) {
		const claims = claimsOf(candidate);
		if (claims === null) continue;
		const directClaim = text(claims.chatgpt_account_id);
		if (directClaim !== '') return directClaim;
		const auth = claims['https://api.openai.com/auth'];
		if (auth !== null && typeof auth === 'object') {
			const nestedId = text(auth.chatgpt_account_id);
			if (nestedId !== '') return nestedId;
		}
	}
	return '';
}

function codexPlanFromEntry(entry) {
	const candidates = [
		entry.id_token,
		getPath(entry, ['tokens', 'id_token']),
		getPath(entry, ['metadata', 'id_token']),
		getPath(entry, ['attributes', 'id_token']),
	]
		.map(claimsOf)
		.filter((claims) => claims !== null);
	return extractPlan(...candidates);
}

/**
 * 声明的模型 id 与选中模型之间的宽松匹配：精确、同系列（去 effort 后缀），
 * 或选中 id 以声明别名开头（声明 `gemini-3.7-flash` 覆盖选中 `gemini-3.7-flash-high`）。
 * 反方向**不**匹配——只声明 `gpt-5.5-mini` 的账号不服务 `gpt-5.5`。
 */
function modelListMatches(listedId, modelId) {
	const a = text(listedId).toLowerCase();
	const b = text(modelId).toLowerCase();
	if (a === '' || b === '') return false;
	if (a === b || seriesKey(a) === seriesKey(b)) return true;
	return b.startsWith(`${a}-`);
}

function modelFamily(modelId) {
	const lower = text(modelId).toLowerCase();
	if (lower === '') return '';
	if (/(?:grok|xai)/.test(lower)) return 'xai';
	if (/(?:kimi|moonshot)/.test(lower)) return 'kimi';
	if (/(?:qwen|qwq)/.test(lower)) return 'qwen';
	if (/(?:iflow)/.test(lower)) return 'iflow';
	if (/(?:glm|chatglm|zhipu)/.test(lower)) return 'glm';
	if (/(?:deepseek)/.test(lower)) return 'deepseek';
	if (/(?:gemini|gemma)/.test(lower)) return 'gemini';
	if (/(?:claude|sonnet|opus|haiku|fable)/.test(lower)) return 'claude';
	if (/(?:gpt|openai|codex)/.test(lower) || /(?:^|[-_:/.])o[1-4](?:$|[-_:/.])/.test(lower)) return 'gpt';
	return '';
}

/** 账号过滤的第二信号：服务该模型的 provider id（自定义路由名往往看不出厂商）。 */
function providerFamilyFromId(providerId) {
	const p = text(providerId).toLowerCase();
	if (/(?:anthropic|claude)/.test(p)) return 'claude';
	if (/(?:gemini)/.test(p)) return 'gemini';
	if (/(?:codex|openai|gpt)/.test(p)) return 'gpt';
	if (/(?:kimi|moonshot)/.test(p)) return 'kimi';
	if (/(?:grok|xai)/.test(p)) return 'xai';
	if (/(?:qwen)/.test(p)) return 'qwen';
	if (/(?:iflow)/.test(p)) return 'iflow';
	if (/(?:deepseek)/.test(p)) return 'deepseek';
	if (/(?:glm|zai|zhipu)/.test(p)) return 'glm';
	return '';
}

/** `Promise.all`，但最多同时 `limit` 个在飞。 */
async function pooledAll(items, limit, worker) {
	const results = new Array(items.length);
	let cursor = 0;
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (cursor < items.length) {
			const index = cursor;
			cursor += 1;
			results[index] = await worker(items[index], index);
		}
	});
	await Promise.all(runners);
	return results;
}

module.exports = {
	W5H,
	W7D,
	W28D,
	W31D,
	PLAN_LABELS,
	PROVIDER_LABELS,
	clampPct,
	text,
	firstText,
	numberOrNull,
	boolOf,
	flagOf,
	normalizeProvider,
	fractionPercent,
	windowTypeFromText,
	windowTypeFromSeconds,
	windowSortRank,
	getPath,
	normalizePlanToken,
	planValue,
	extractPlan,
	baseKey,
	mgmtBase,
	hostOf,
	seriesKey,
	jwtClaims,
	claimsOf,
	codexAccountId,
	codexPlanFromEntry,
	modelListMatches,
	modelFamily,
	providerFamilyFromId,
	pooledAll,
};
