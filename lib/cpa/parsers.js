/**
 * 各厂商额度响应 → 语言无关的窗口行（windowRow）。
 *
 * 覆盖 Codex(wham/usage)、Claude(oauth usage)、Antigravity(retrieveUserQuotaSummary →
 * fetchAvailableModels → retrieveUserQuota)、Gemini CLI、Kimi、xAI/Grok。
 * 行里只放结构化事实：windowType / resetAt(epoch ms) / 原始 label，文案与时间格式化留给前端。
 */
'use strict';

const {
	W5H,
	W7D,
	W28D,
	W31D,
	clampPct,
	text,
	firstText,
	numberOrNull,
	boolOf,
	flagOf,
	fractionPercent,
	windowTypeFromText,
	windowTypeFromSeconds,
	windowSortRank,
	getPath,
} = require('./util');

/** epoch 秒/毫秒 → epoch ms；无效返回 null。部分上游尽管字段名叫 _at 却给毫秒。 */
function resetFromUnix(ts) {
	const n = numberOrNull(ts);
	if (n === null || n <= 0) return null;
	const ms = n > 1e12 ? n : n * 1000;
	return Number.isNaN(new Date(ms).getTime()) ? null : ms;
}

/** "N 秒后重置" → epoch ms。 */
function resetFromSeconds(secs) {
	const n = numberOrNull(secs);
	if (n === null || n <= 0) return null;
	return Date.now() + n * 1000;
}

function resetFromISO(iso) {
	const raw = text(iso);
	if (raw === '') return null;
	const ms = Date.parse(raw);
	return Number.isNaN(ms) ? null : ms;
}

/**
 * 一行额度窗口，厂商无关。
 * - `label`：上游给的窗口名（可能为空，由前端按 windowType 兜底）
 * - `scope`：同一账号下多组限额的限定词（如 "Code review"、"Opus"），前端拼在窗口名前
 * - `resetAt`：重置时间 epoch ms；null 表示未知
 */
function windowRow({ id, label, scope, modelId, usedPercent, remainingPercent, resetAt, exhausted, windowType, groupId, groupLabel, groupDescription, modelIds, prefixes }) {
	const used = usedPercent === null || usedPercent === undefined ? null : clampPct(usedPercent);
	const resetMs = resetAt === undefined ? null : resetAt;
	return {
		id,
		label: label ?? '',
		scope: scope ?? '',
		modelId: modelId ?? null,
		modelIds: Array.isArray(modelIds) ? modelIds : undefined,
		prefixes: Array.isArray(prefixes) ? prefixes : undefined,
		groupId: groupId ?? null,
		groupLabel: groupLabel ?? '',
		groupDescription: groupDescription ?? '',
		windowType: windowType ?? windowTypeFromText(label ?? ''),
		usedPercent: used,
		remainingPercent: remainingPercent === null || remainingPercent === undefined ? (used === null ? null : clampPct(100 - used)) : clampPct(remainingPercent),
		resetAt: resetMs,
		exhausted: exhausted ?? (used !== null && used >= 100),
	};
}

// ── Codex / OpenAI ──

function parseCodexWindows(body) {
	const rate = body.rate_limit ?? body.rateLimit;
	const codeReviewRate = body.code_review_rate_limit ?? body.codeReviewRateLimit;
	const extras = body.additional_rate_limits ?? body.additionalRateLimits;
	const windows = [];

	const classify = (limitInfo) => {
		if (limitInfo === null || typeof limitInfo !== 'object') return { fiveHour: null, fiveHourType: '5h', secondary: null, secondaryType: '7d' };
		const primary = limitInfo.primary_window ?? limitInfo.primaryWindow;
		const secondary = limitInfo.secondary_window ?? limitInfo.secondaryWindow;
		const candidates = [primary, secondary].filter((raw) => raw !== null && typeof raw === 'object');
		// 窗口类型优先看它自己的时长；只有时长缺失时才退回「主窗口 = 5 小时」的惯例假设。
		const typeOf = (raw) => (raw !== null && typeof raw === 'object' ? windowTypeFromSeconds(raw.limit_window_seconds ?? raw.limitWindowSeconds) || '' : null);
		const findByType = (type) => candidates.find((raw) => typeOf(raw) === type) ?? null;
		const fiveHour = findByType('5h') ?? candidates.find((raw) => typeOf(raw) === '') ?? primary;
		// 只有一个周窗口的套餐（如 Codex ProLite）：主窗口就是周窗口，不能再标成 5 小时。
		const fiveHourType = fiveHour !== null && fiveHour !== undefined ? typeOf(fiveHour) || '5h' : '5h';
		const rest = candidates.filter((raw) => raw !== fiveHour);
		const secondaryWindow = rest.find((raw) => typeOf(raw) === '7d' || typeOf(raw) === '30d') ?? rest[0] ?? null;
		const secondaryType = (secondaryWindow !== null && secondaryWindow !== undefined ? typeOf(secondaryWindow) : '') || '7d';
		return { fiveHour, fiveHourType, secondary: secondaryWindow, secondaryType };
	};

	const addLimit = (limitInfo, prefix, scope) => {
		if (limitInfo === null || typeof limitInfo !== 'object') return;
		const classified = classify(limitInfo);
		const limitReached = boolOf(limitInfo.limit_reached ?? limitInfo.limitReached);
		const allowed = limitInfo.allowed;
		const parseWindow = (raw, id, type) => {
			if (raw === null || raw === undefined || typeof raw !== 'object') return;
			const used = numberOrNull(raw.used_percent ?? raw.usedPercent);
			const resetAt = resetFromUnix(raw.reset_at ?? raw.resetAt) ?? resetFromSeconds(raw.reset_after_seconds ?? raw.resetAfterSeconds);
			const noData = used === null && resetAt === null;
			const exhaustedHint = (limitReached || allowed === false) && resetAt !== null;
			windows.push(
				windowRow({
					id,
					scope,
					windowType: type,
					usedPercent: used ?? (exhaustedHint ? 100 : null),
					remainingPercent: null,
					resetAt,
					exhausted: used !== null ? used >= 100 : exhaustedHint && !noData,
				}),
			);
		};
		parseWindow(classified.fiveHour, `${prefix}-${classified.fiveHourType}`, classified.fiveHourType);
		parseWindow(classified.secondary, `${prefix}-${classified.secondaryType}`, classified.secondaryType);
	};

	addLimit(rate, 'code', '');
	addLimit(codeReviewRate, 'code-review', 'Code review');

	if (Array.isArray(extras)) {
		extras.forEach((item, index) => {
			if (item === null || typeof item !== 'object') return;
			const extraRate = item.rate_limit ?? item.rateLimit;
			const name = firstText(item.limit_name, item.limitName, item.metered_feature, item.meteredFeature, `extra-${index + 1}`);
			if (extraRate === null || typeof extraRate !== 'object') return;
			addLimit(extraRate, `extra:${name}`, name);
		});
	}
	return windows;
}

/**
 * 宽容读取 auth-file 的 `recent_requests` 快照：无论 CPA 哪个版本记成什么形状，
 * 都抽出按窗口的请求数，让没有上游额度接口的厂商也能显示 5 小时 / 7 天活动窗口。
 */
function parseRecentRequests(entry) {
	const raw = entry.recent_requests ?? entry.recentRequests;
	if (raw === null || raw === undefined) return null;
	const now = Date.now();
	if (Array.isArray(raw)) {
		let h5 = 0;
		let d7 = 0;
		let bucketCount = 0;
		for (const item of raw) {
			if (item !== null && typeof item === 'object') {
				const success = numberOrNull(item.success) ?? 0;
				const failed = numberOrNull(item.failed) ?? 0;
				const count = success + failed;
				if (count > 0) {
					bucketCount += count;
					continue;
				}
			}
			let ts = null;
			if (typeof item === 'number') ts = item > 1e12 ? item : item * 1000;
			else if (typeof item === 'string') {
				const parsed = new Date(item).getTime();
				if (!Number.isNaN(parsed)) ts = parsed;
			} else if (item !== null && typeof item === 'object') {
				const candidate = item.time ?? item.timestamp ?? item.at ?? item.ts ?? item.created_at ?? item.createdAt;
				const num = numberOrNull(candidate);
				if (num !== null) ts = num > 1e12 ? num : num * 1000;
				else if (typeof candidate === 'string') {
					const parsed = new Date(candidate).getTime();
					if (!Number.isNaN(parsed)) ts = parsed;
				}
			}
			if (ts === null) continue;
			const age = now - ts;
			if (age <= 5 * 3600 * 1000) h5 += 1;
			if (age <= 7 * 24 * 3600 * 1000) d7 += 1;
		}
		if (bucketCount > 0) return { h5: bucketCount, d7: bucketCount };
		return { h5, d7 };
	}
	if (typeof raw === 'object') {
		const pick = (regex) => {
			for (const [key, value] of Object.entries(raw)) {
				if (!regex.test(key)) continue;
				const num = numberOrNull(value);
				if (num !== null) return num;
			}
			return null;
		};
		const h5 = pick(/5|hour/i);
		const d7 = pick(/7|week|day/i);
		if (h5 !== null || d7 !== null) return { h5: h5 ?? 0, d7: d7 ?? 0 };
	}
	return null;
}

// ── Antigravity / Gemini ──

/** 模型所属额度组；标签用英文规范名，前端按语言本地化。 */
function antigravityGroupForModel(modelId, label) {
	const id = `${text(modelId)} ${text(label)}`.toLowerCase();
	if (id.includes('claude') || id.includes('gpt')) {
		return { id: 'claude-gpt', label: 'Claude and GPT models', description: '' };
	}
	if (id.includes('gemini')) {
		return { id: 'gemini', label: 'Gemini models', description: '' };
	}
	return { id: 'other', label: 'Other models', description: '' };
}

function antigravitySummaryRows(body) {
	const groups = Array.isArray(body.groups)
		? body.groups
		: Array.isArray(body.quota?.groups)
			? body.quota.groups
			: Array.isArray(body.data?.groups)
				? body.data.groups
				: [];
	const rows = [];
	groups.forEach((group, groupIndex) => {
		if (group === null || typeof group !== 'object') return;
		const groupLabel = firstText(group.displayName, group.display_name, group.name, `Quota Group ${groupIndex + 1}`);
		const groupId = text(group.id) || groupLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || `group-${groupIndex + 1}`;
		const groupDescription = firstText(group.description);
		const groupText = `${groupLabel} ${groupDescription}`.toLowerCase();
		const prefixes =
			groupText.includes('claude') || groupText.includes('gpt') ? ['claude', 'gpt'] : groupText.includes('gemini') ? ['gemini'] : undefined;
		const buckets = Array.isArray(group.buckets) ? group.buckets : [];
		buckets.forEach((bucket, bucketIndex) => {
			if (bucket === null || typeof bucket !== 'object') return;
			const fraction = fractionPercent(bucket.remainingFraction ?? bucket.remaining_fraction);
			const resetAt = resetFromISO(firstText(bucket.resetTime, bucket.reset_time));
			const type =
				windowTypeFromText(bucket.window, bucket.windowType, bucket.window_type, bucket.displayName, bucket.display_name, bucket.label) ||
				windowTypeFromSeconds(bucket.windowSeconds ?? bucket.window_seconds ?? bucket.limitWindowSeconds ?? bucket.limit_window_seconds) ||
				'';
			if (fraction === null && resetAt === null) return;
			rows.push(
				windowRow({
					id: `ag-summary:${groupId}:${firstText(bucket.bucketId, bucket.bucket_id, `${type || 'bucket'}-${bucketIndex + 1}`)}`,
					label: firstText(bucket.displayName, bucket.display_name, bucket.label),
					usedPercent: fraction === null ? null : 100 - fraction,
					remainingPercent: fraction,
					resetAt,
					windowType: type,
					groupId,
					groupLabel,
					groupDescription,
					prefixes,
				}),
			);
		});
	});
	return rows;
}

function antigravityModelRows(body) {
	const models = body.models;
	if (models === null || typeof models !== 'object') return [];
	const rows = [];
	const entries = Array.isArray(models) ? models.map((raw, index) => [String(index), raw]) : Object.entries(models);
	for (const [key, raw] of entries) {
		if (raw === null || typeof raw !== 'object') continue;
		const modelId = firstText(raw.modelId, raw.model_id, raw.id, raw.name, raw.model, key);
		if (modelId === '') continue;
		const quota = raw.quotaInfo ?? raw.quota_info ?? raw;
		const fraction = fractionPercent(
			quota.remainingFraction ?? quota.remaining_fraction ?? quota.remaining ?? raw.remainingFraction ?? raw.remaining_fraction ?? raw.remaining,
		);
		const amount = numberOrNull(quota.remainingAmount ?? quota.remaining_amount ?? raw.remainingAmount ?? raw.remaining_amount);
		const resetAt = resetFromISO(firstText(quota.resetTime, quota.reset_time, raw.resetTime, raw.reset_time));
		if (fraction === null && resetAt === null) continue;
		const remainingPercent = fraction === null && amount !== null && amount <= 0 ? 0 : fraction;
		const group = antigravityGroupForModel(modelId, raw.displayName ?? raw.display_name ?? raw.name);
		rows.push(
			windowRow({
				id: `ag:${modelId}`,
				label: firstText(raw.displayName, raw.display_name, raw.name, modelId),
				modelId,
				groupId: group.id,
				groupLabel: group.label,
				groupDescription: group.description,
				usedPercent: remainingPercent === null ? null : 100 - remainingPercent,
				remainingPercent,
				resetAt,
			}),
		);
	}
	return rows;
}

function geminiBucketRows(body) {
	const buckets = Array.isArray(body.buckets) ? body.buckets : [];
	// 同一 bucket 形状（同模型 + 同窗口）可能在上游响应里重复；保留保守的那一条而不是渲染两行。
	const rows = new Map();
	for (const bucket of buckets) {
		if (bucket === null || typeof bucket !== 'object') continue;
		const modelId = firstText(bucket.modelId, bucket.model_id);
		if (!/^(?:gemini|gemma)/i.test(modelId)) continue;
		const fraction = fractionPercent(bucket.remainingFraction ?? bucket.remaining_fraction ?? bucket.remaining);
		const resetAt = resetFromISO(firstText(bucket.resetTime, bucket.reset_time));
		if (fraction === null && resetAt === null) continue;
		const group = antigravityGroupForModel(modelId, modelId);
		const type = windowTypeFromText(bucket.window, bucket.windowType, bucket.label, bucket.displayName, bucket.display_name) || '5h';
		const id = `gem:${modelId}:${type}`;
		const previous = rows.get(id);
		if (previous === undefined) {
			rows.set(
				id,
				windowRow({
					id,
					label: firstText(bucket.displayName, bucket.display_name, bucket.label),
					modelId: modelId.replace(/_vertex$/, ''),
					groupId: group.id,
					groupLabel: group.label,
					groupDescription: group.description,
					windowType: type,
					usedPercent: fraction === null ? null : 100 - fraction,
					remainingPercent: fraction,
					resetAt,
				}),
			);
		} else if (fraction !== null && (previous.remainingPercent === null || fraction < previous.remainingPercent)) {
			rows.set(id, {
				...previous,
				usedPercent: 100 - fraction,
				remainingPercent: fraction,
				exhausted: previous.exhausted || fraction <= 0,
			});
		}
	}
	return [...rows.values()];
}

/**
 * `retrieveUserQuota` 对每个 Gemini 模型各给一个 bucket 且不带窗口元数据。
 * 把这些 bucket 折成组级行，面板只显示一个 Gemini 窗口而不是几十条一样的按模型行。
 * 剩余比例取最小值——对悬浮球来说是保守值。
 */
function geminiGroupFallbackRows(body) {
	const buckets = Array.isArray(body.buckets) ? body.buckets : [];
	const stats = new Map();
	const now = Date.now();
	for (const bucket of buckets) {
		if (bucket === null || typeof bucket !== 'object') continue;
		const modelId = firstText(bucket.modelId, bucket.model_id);
		if (!/^(?:gemini|gemma)/i.test(modelId)) continue;
		const fraction = fractionPercent(bucket.remainingFraction ?? bucket.remaining_fraction ?? bucket.remaining);
		if (fraction === null) continue;
		const resetAt = resetFromISO(firstText(bucket.resetTime, bucket.reset_time));
		// Gemini Code Assist 暴露滚动 5 小时桶；更长的重置只在 Google 改套餐结构时出现。
		const type = resetAt === null || resetAt - now <= 8 * 60 * 60 * 1000 ? '5h' : '7d';
		let entry = stats.get(type);
		if (entry === undefined) {
			entry = { remaining: fraction, resetAt, models: [] };
			stats.set(type, entry);
		} else {
			entry.remaining = Math.min(entry.remaining, fraction);
			if (resetAt !== null && (entry.resetAt === null || resetAt < entry.resetAt)) entry.resetAt = resetAt;
		}
		entry.models.push(modelId);
	}
	const rows = [];
	for (const [type, entry] of stats) {
		rows.push(
			windowRow({
				id: `gem:group:${type}`,
				groupId: 'gemini',
				groupLabel: 'Gemini models',
				windowType: type,
				modelIds: entry.models,
				prefixes: ['gemini', 'gemma'],
				usedPercent: 100 - entry.remaining,
				remainingPercent: entry.remaining,
				resetAt: entry.resetAt,
			}),
		);
	}
	rows.sort((left, right) => windowSortRank(left) - windowSortRank(right));
	return rows;
}

// ── Claude ──

const CLAUDE_SCOPES = {
	seven_day_oauth_apps: 'OAuth apps',
	seven_day_opus: 'Opus',
	seven_day_sonnet: 'Sonnet',
	seven_day_cowork: 'Cowork',
	iguana_necktie: 'Fable',
};

function parseClaudeRows(body) {
	const rows = [];
	const windows = [
		['five_hour', '5h'],
		['seven_day', '7d'],
		['seven_day_oauth_apps', '7d'],
		['seven_day_opus', '7d'],
		['seven_day_sonnet', '7d'],
		['seven_day_cowork', '7d'],
		['iguana_necktie', '7d'],
	];
	for (const [key, type] of windows) {
		const raw = body[key];
		if (raw === null || typeof raw !== 'object') continue;
		const rawUsed = numberOrNull(raw.utilization);
		const used = rawUsed === null ? null : rawUsed <= 1 ? rawUsed * 100 : rawUsed;
		const resetAt = resetFromISO(firstText(raw.resets_at, raw.resetAt, raw.reset_time));
		if (used === null && resetAt === null) continue;
		rows.push(
			windowRow({
				id: `claude:${key}`,
				scope: CLAUDE_SCOPES[key] ?? '',
				windowType: type,
				usedPercent: used,
				remainingPercent: used === null ? null : 100 - clampPct(used),
				resetAt,
			}),
		);
	}
	if (Array.isArray(body.limits)) {
		const fable = body.limits.find((limit) => {
			const kind = text(limit?.kind).toLowerCase();
			const model = text(limit?.scope?.model?.display_name).toLowerCase();
			return kind === 'weekly_scoped' && (model === 'fable' || model === 'fable 5');
		});
		if (fable !== undefined) {
			const rawUsed = numberOrNull(fable.percent);
			const used = rawUsed === null ? null : rawUsed <= 1 ? rawUsed * 100 : rawUsed;
			const resetAt = resetFromISO(firstText(fable.resets_at, fable.resetAt));
			if (used !== null || resetAt !== null) {
				rows.push(
					windowRow({
						id: 'claude:seven-day-fable',
						scope: 'Fable',
						windowType: '7d',
						usedPercent: used,
						remainingPercent: used === null ? null : 100 - clampPct(used),
						resetAt,
					}),
				);
			}
		}
	}
	const extra = body.extra_usage;
	if (extra !== null && typeof extra === 'object') {
		const limit = numberOrNull(extra.monthly_limit);
		const used = numberOrNull(extra.used_credits);
		if (limit !== null && limit > 0 && used !== null) {
			rows.push(
				windowRow({
					id: 'claude:extra-monthly',
					scope: 'Extra usage',
					windowType: '30d',
					usedPercent: clampPct((used / limit) * 100),
					remainingPercent: clampPct(((limit - used) / limit) * 100),
				}),
			);
		}
	}
	// 同一个 weekly scoped limit 可能同时以 `iguana_necktie` 和 `limits[]` 条目出现；
	// 每个标签只保留一条保守行。
	const unique = new Map();
	for (const row of rows) {
		const key = `${row.scope}|${row.windowType}`.toLowerCase();
		const previous = unique.get(key);
		if (previous === undefined) {
			unique.set(key, row);
			continue;
		}
		if (row.remainingPercent !== null && (previous.remainingPercent === null || row.remainingPercent < previous.remainingPercent)) {
			unique.set(key, {
				...previous,
				usedPercent: row.usedPercent,
				remainingPercent: row.remainingPercent,
				exhausted: previous.exhausted || row.exhausted,
				resetAt: previous.resetAt !== null ? previous.resetAt : row.resetAt,
			});
		}
	}
	return [...unique.values()];
}

// ── Kimi ──

function durationSeconds(value, unit) {
	const duration = numberOrNull(value);
	if (duration === null || duration <= 0) return null;
	const normalized = text(unit).toLowerCase().replace(/^time_unit_/, '');
	if (normalized.startsWith('second')) return duration;
	if (normalized.startsWith('hour')) return duration * 60 * 60;
	if (normalized.startsWith('day')) return duration * 24 * 60 * 60;
	if (normalized.startsWith('week')) return duration * 7 * 24 * 60 * 60;
	return duration * 60;
}

function parseKimiRows(body) {
	const rows = [];
	const limits = Array.isArray(body.limits) ? body.limits : [];
	const add = (data, index, duration, unit) => {
		if (data === null || typeof data !== 'object') return;
		const limit = numberOrNull(data.limit);
		const used = numberOrNull(data.used);
		const remaining = numberOrNull(data.remaining);
		let remainingPercent = null;
		let usedPercent = null;
		if (limit !== null && limit > 0) {
			if (remaining !== null) remainingPercent = clampPct((remaining / limit) * 100);
			else if (used !== null) {
				usedPercent = clampPct((used / limit) * 100);
				remainingPercent = 100 - usedPercent;
			}
		}
		const resetSeconds = numberOrNull(data.reset_in ?? data.resetIn ?? data.ttl);
		const resetAt = resetFromISO(firstText(data.reset_at, data.resetAt, data.reset_time, data.resetTime)) ?? resetFromSeconds(resetSeconds);
		const rawLabel = firstText(data.name, data.title, data.scope);
		const type = windowTypeFromText(rawLabel) || windowTypeFromSeconds(durationSeconds(duration, unit)) || '';
		if (remainingPercent === null && usedPercent === null && resetAt === null) return;
		rows.push(
			windowRow({
				id: `kimi:${index}`,
				label: rawLabel,
				windowType: type,
				usedPercent,
				remainingPercent,
				resetAt,
			}),
		);
	};
	limits.forEach((item, index) => {
		const detail = item?.detail && typeof item.detail === 'object' ? item.detail : item;
		const window = item?.window && typeof item.window === 'object' ? item.window : {};
		const duration = window.duration ?? item?.duration ?? detail?.duration;
		const unit = window.timeUnit ?? item?.timeUnit ?? detail?.timeUnit;
		add(detail, index, duration, unit);
	});
	if (body.usage !== null && typeof body.usage === 'object') {
		add(body.usage, rows.length, null, null);
	}
	return rows;
}

// ── xAI / Grok ──

function parseXaiRows(body, periodType) {
	const config = body.config !== null && typeof body.config === 'object' ? body.config : body;
	if (config === null || typeof config !== 'object') return [];
	const rows = [];
	const period = config.currentPeriod ?? config.current_period ?? {};
	const periodReset = resetFromISO(firstText(period.end, config.billingPeriodEnd, config.billing_period_end));
	const creditUsage = numberOrNull(config.creditUsagePercent ?? config.credit_usage_percent);
	if (creditUsage !== null && periodType !== 'monthly') {
		rows.push(
			windowRow({
				id: 'xai:weekly',
				windowType: '7d',
				usedPercent: creditUsage,
				remainingPercent: 100 - clampPct(creditUsage),
				resetAt: periodReset,
			}),
		);
	}
	const monthlyLimitRaw = config.monthlyLimit ?? config.monthly_limit;
	const monthlyLimit = monthlyLimitRaw !== null && typeof monthlyLimitRaw === 'object' ? numberOrNull(monthlyLimitRaw.val) : numberOrNull(monthlyLimitRaw);
	const usedRaw = config.used;
	const used = usedRaw !== null && typeof usedRaw === 'object' ? numberOrNull(usedRaw.val) : numberOrNull(usedRaw);
	if (monthlyLimit !== null && monthlyLimit > 0 && used !== null) {
		rows.push(
			windowRow({
				id: 'xai:monthly',
				windowType: '30d',
				usedPercent: clampPct((used / monthlyLimit) * 100),
				remainingPercent: clampPct(((monthlyLimit - used) / monthlyLimit) * 100),
				resetAt: periodType === 'monthly' ? periodReset : null,
			}),
		);
	}
	const productsRaw = config.productUsage ?? config.product_usage;
	const products = Array.isArray(productsRaw) ? productsRaw : [];
	products.forEach((item, index) => {
		if (item === null || typeof item !== 'object') return;
		const usage = numberOrNull(item.usagePercent ?? item.usage_percent);
		if (usage === null) return;
		rows.push(
			windowRow({
				id: `xai:product:${index}`,
				scope: firstText(item.product, `product ${index + 1}`),
				windowType: '7d',
				usedPercent: usage,
				remainingPercent: 100 - clampPct(usage),
				resetAt: periodReset,
			}),
		);
	});
	return rows;
}

module.exports = {
	resetFromUnix,
	resetFromSeconds,
	resetFromISO,
	windowRow,
	parseCodexWindows,
	parseRecentRequests,
	antigravityGroupForModel,
	antigravitySummaryRows,
	antigravityModelRows,
	geminiBucketRows,
	geminiGroupFallbackRows,
	parseClaudeRows,
	parseKimiRows,
	parseXaiRows,
};
