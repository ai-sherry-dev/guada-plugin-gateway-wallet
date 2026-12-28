/**
 * 聚合层：账号 ↔ 模型匹配、窗口分组、悬浮球级别。
 *
 * 级别语义：绿 ≥ lowPct 剩余，黄 < lowPct，红 全部耗尽/错误，灰 加载中/未配置密钥。
 * 悬浮球回答"我现在还能用多少"：先剔掉已耗尽的账号（CPA 会把它们冷却），再对能用的账号取
 * 「最紧迫窗口」的保守最小值；跨实例再取一次最小值。耗尽账号数通过 `blocked` 单独带给前端标红。
 */
'use strict';

const { text, seriesKey, windowSortRank, modelFamily, providerFamilyFromId, modelListMatches } = require('./util');
const { antigravityGroupForModel } = require('./parsers');

/** 低额度阈值默认值：剩余 ≥60% 绿，<60% 黄，耗尽/出错 红。 */
const LOW_PCT = 60;

function modelSpecificWindows(account, modelId) {
	const lower = text(modelId).toLowerCase();
	if (lower === '') return [];
	const series = seriesKey(lower);
	const rows = Array.isArray(account.windows) ? account.windows : [];
	return rows.filter((row) => {
		if (row.modelId !== null) {
			const rowModel = text(row.modelId).toLowerCase();
			if (rowModel === lower || seriesKey(rowModel) === series) return true;
		}
		if (Array.isArray(row.modelIds) && row.modelIds.some((id) => text(id).toLowerCase() === lower || seriesKey(text(id).toLowerCase()) === series)) return true;
		return Array.isArray(row.prefixes) && row.prefixes.some((prefix) => lower.startsWith(text(prefix).toLowerCase()));
	});
}

function providerMatchesFamily(provider, family) {
	if (family === '') return true;
	switch (provider) {
		case 'antigravity':
			return ['gemini', 'claude', 'gpt'].includes(family);
		case 'gemini':
		case 'gemini-cli':
			return family === 'gemini';
		case 'claude':
			return family === 'claude';
		case 'codex':
		case 'openai':
			return family === 'gpt';
		case 'kimi':
			return family === 'kimi';
		case 'xai':
			return family === 'xai';
		case 'qwen':
			return family === 'qwen';
		case 'iflow':
			return family === 'iflow';
		case 'glm':
			return family === 'glm';
		case 'deepseek':
			return family === 'deepseek';
		case 'vertex':
			return family === 'gemini' || family === 'claude';
		case 'interactions':
			return ['gemini', 'claude', 'gpt'].includes(family);
		default:
			return false;
	}
}

/** 注册表精确匹配 ∪（特定窗口 ∪ 泛厂商匹配）。 */
function familyMatches(list, modelId, family) {
	const specific = list.filter((account) => modelSpecificWindows(account, modelId).length > 0);
	const generic = list.filter((account) => {
		if (!providerMatchesFamily(account.provider, family)) return false;
		const rows = Array.isArray(account.windows) ? account.windows : [];
		// 一个账号若带着**其它**厂商的模型/前缀标签行，就不能再作为该模型的泛厂商账号兜底。
		const hasTaggedRows = rows.some((row) => row.modelId !== null || Array.isArray(row.modelIds) || Array.isArray(row.prefixes));
		return !hasTaggedRows;
	});
	return [...specific, ...generic];
}

/** 注册表精确匹配 ∪ 厂商候选——「使用中」层把非活跃账号折进来时的第 2/3 级兜底。 */
function accountsFallback(accounts, modelId, providerHint) {
	let family = modelFamily(modelId);
	if (family === '') family = providerFamilyFromId(providerHint);
	const usable = (list) => list.filter((account) => !account.disabled && !account.unavailable);
	const listed = accounts.filter((account) => Array.isArray(account.modelList) && account.modelList.length > 0);
	const exact = usable(listed).filter((account) => account.modelList.some((id) => modelListMatches(id, modelId)));
	if (exact.length > 0) return exact;
	const unlisted = accounts.filter((account) => !(Array.isArray(account.modelList) && account.modelList.length > 0));
	if (family === '') return usable(unlisted);
	return familyMatches(usable(unlisted), modelId, family);
}

/**
 * 服务指定模型的账号。`active` 只含用量账本验证过的账号（账本说明 CPA 正在往它们上面轮额度）；
 * `others` 是注册表/厂商候选。悬浮球级别聚合两者。
 */
function accountsForModelDetailed(accounts, modelId, providerHint = '', usage = null) {
	if (!Array.isArray(accounts)) return { active: [], others: [] };
	const usable = (list) => list.filter((account) => !account.disabled && !account.unavailable);

	// 第 1 层——正在使用（用量账本、窗口内、宽松模型匹配）。
	if (usage !== null && usage !== undefined && usage.activeNames.size > 0) {
		const act = usable(accounts)
			.filter((account) => usage.activeNames.has(account.name))
			.sort((x, y) => (usage.lastByAccount.get(y.name) ?? 0) - (usage.lastByAccount.get(x.name) ?? 0));
		const rest = usable(accounts).filter((account) => !usage.activeNames.has(account.name));
		return { active: act, others: accountsFallback(rest, modelId, providerHint) };
	}

	let family = modelFamily(modelId);
	if (family === '') family = providerFamilyFromId(providerHint);
	const listed = accounts.filter((account) => Array.isArray(account.modelList) && account.modelList.length > 0);
	const exact = usable(listed).filter((account) => account.modelList.some((id) => modelListMatches(id, modelId)));
	if (exact.length > 0) return { active: [], others: exact };
	const unlisted = accounts.filter((account) => !(Array.isArray(account.modelList) && account.modelList.length > 0));

	if (family === '') return { active: [], others: usable(unlisted) };
	return { active: [], others: familyMatches(usable(unlisted), modelId, family) };
}

/** 有活跃账号就聚合活跃账号，否则聚合注册表/厂商候选。 */
function accountsForModel(accounts, modelId, providerHint = '', usage = null) {
	const split = accountsForModelDetailed(accounts, modelId, providerHint, usage);
	return split.active.length > 0 ? split.active : split.others;
}

/** 约束当前模型的窗口行：账号级窗口 + 匹配的模型行。 */
function relevantWindows(account, modelId) {
	const rows = Array.isArray(account.windows) ? account.windows : [];
	const lower = text(modelId).toLowerCase();
	const series = seriesKey(lower);
	return rows.filter((w) => {
		if (modelId === '') return true;
		if (w.modelId === null) return w.prefixes === undefined || w.prefixes.some((prefix) => lower.startsWith(text(prefix).toLowerCase()));
		if (Array.isArray(w.modelIds) && w.modelIds.some((id) => text(id).toLowerCase() === lower || seriesKey(text(id).toLowerCase()) === series)) return true;
		const rowModel = text(w.modelId).toLowerCase();
		return rowModel === lower || seriesKey(rowModel) === series;
	});
}

function modelRowsForAccount(account, modelId) {
	const rows = relevantWindows(account, modelId);
	const specific = modelSpecificWindows(account, modelId);
	return specific.length > 0 ? specific : rows;
}

/** 按额度组归类并排序；组标签是英文规范名/上游原文，本地化留给前端。 */
function groupedRows(account, modelId = '') {
	const rows = modelRowsForAccount(account, modelId);
	const groups = new Map();
	for (const row of rows) {
		const fallback = row.modelId === null ? { id: '__account', label: '', description: '' } : antigravityGroupForModel(row.modelId, row.label);
		const groupId = row.groupId || fallback.id;
		let group = groups.get(groupId);
		if (group === undefined) {
			group = { id: groupId, label: row.groupLabel || fallback.label, description: row.groupDescription || fallback.description, rows: [] };
			groups.set(groupId, group);
		}
		group.rows.push(row);
	}
	for (const group of groups.values()) {
		group.rows.sort((left, right) => windowSortRank(left) - windowSortRank(right) || left.label.localeCompare(right.label));
	}
	// Antigravity 在一个 payload 里同时给 Gemini 和 Claude/GPT 组；兜底路径追加 Gemini 时保持它排前面。
	const groupRank = (group) => {
		const probe = `${group.id} ${group.label}`.toLowerCase();
		if (probe.includes('gemini')) return 0;
		if (probe.includes('claude') || probe.includes('gpt')) return 1;
		return 2;
	};
	return [...groups.values()].sort((left, right) => groupRank(left) - groupRank(right));
}

/** 账号是否被"卡住"：它的任一相关窗口已耗尽（CPA 会把它冷却，暂时路由不到它）。 */
function accountBlocked(account, modelId) {
	return modelRowsForAccount(account, modelId).some((w) => w.exhausted || (w.remainingPercent !== null && w.remainingPercent <= 0));
}

/**
 * 一个实例在给定模型下的级别。
 *
 * 头部数字回答的是"我现在还能用多少"，所以已耗尽的账号不计入：只要还有账号能用，就按能用的账号取
 * 最紧迫窗口的保守最小值；耗尽的账号数量通过 `blocked` 带给前端单独标红。
 * 使用中账号全部耗尽时，退回到其它还能用的账号。只有全部耗尽才是 0%。
 */
function levelFor(state, modelId, providerHint = '', usage = null, lowPct = LOW_PCT) {
	if (state === undefined || state === null) return { level: 'pending', remaining: null, blocked: 0 };
	if (state.state === 'nokey') return { level: 'nokey', remaining: null, blocked: 0 };
	if (state.state === 'error') return { level: 'error', remaining: null, blocked: 0 };
	const isEnabled = (account) => !account.disabled && !account.unavailable;
	const matching = accountsForModel(state.accounts, modelId, providerHint, usage).filter(isEnabled);
	let blocked = matching.filter((account) => accountBlocked(account, modelId));
	let usable = matching.filter((account) => !blocked.includes(account));
	if (usable.length === 0 && blocked.length > 0) {
		// 首选（使用中）账号全部耗尽：看看其它账号还能不能用
		const rest = accountsForModel(state.accounts, modelId, providerHint, null).filter((account) => isEnabled(account) && !matching.includes(account));
		const restBlocked = rest.filter((account) => accountBlocked(account, modelId));
		blocked = [...blocked, ...restBlocked];
		usable = rest.filter((account) => !restBlocked.includes(account));
	}
	const blockedCount = blocked.length;
	const rows = [];
	for (const account of usable) {
		for (const w of modelRowsForAccount(account, modelId)) rows.push(w);
	}
	// 没有任何额度行可算：全部账号都耗尽才是 0%；还有能用的账号但额度未知、同时有账号耗尽 → 只提醒"偏低"不给数字
	// （能用的账号额度未知，不能假装知道剩多少）；都没有信号时灰是诚实的圆环。
	if (rows.length === 0) {
		if (usable.length === 0) return blockedCount > 0 ? { level: 'exhausted', remaining: 0, blocked: blockedCount } : { level: 'pending', remaining: null, blocked: 0 };
		if (blockedCount > 0) return { level: 'low', remaining: null, blocked: blockedCount };
		return { level: 'ok', remaining: null, blocked: 0 };
	}
	const quotaRows = rows.filter((row) => row.remainingPercent !== null);
	if (quotaRows.length === 0) return { level: blockedCount > 0 ? 'low' : 'pending', remaining: null, blocked: blockedCount };
	// 圆环只代表一个窗口。优先厂商暴露的最短/最紧迫窗口，再退到每周/每月。
	// 多账号仍在该窗口内保守聚合。
	const preferredRank = Math.min(...quotaRows.map(windowSortRank));
	const selectedRows = quotaRows.filter((row) => windowSortRank(row) === preferredRank);
	let min = 100;
	let exhausted = false;
	for (const row of selectedRows) {
		if (row.remainingPercent < min) min = row.remainingPercent;
		if (row.exhausted || row.remainingPercent <= 0) exhausted = true;
	}
	if (exhausted) return { level: 'exhausted', remaining: min, blocked: blockedCount };
	if (min < lowPct) return { level: 'low', remaining: min, blocked: blockedCount };
	return { level: 'ok', remaining: min, blocked: blockedCount };
}

/**
 * 跨实例聚合出悬浮球状态。保守：取所有有数据实例的最小剩余（已耗尽账号在各实例内已被剔除）；
 * 只有全部已配密钥的实例都出错才显示 error，否则以有数据者为准。`blocked` 汇总耗尽账号数。
 */
function overallLevel(instanceStates, lowPct = LOW_PCT) {
	const list = Array.isArray(instanceStates) ? instanceStates : [];
	if (list.length === 0) return { level: 'none', remaining: null, accounts: 0, attention: 0, blocked: 0 };
	let min = null;
	let anyData = false;
	let errors = 0;
	let keyed = 0;
	let accounts = 0;
	let attention = 0;
	let blocked = 0;
	for (const item of list) {
		if (!item || !item.quota) continue;
		if (item.quota.state === 'ok') {
			keyed += 1;
			accounts += Array.isArray(item.quota.accounts) ? item.quota.accounts.length : 0;
		} else if (item.quota.state === 'error') {
			keyed += 1;
			errors += 1;
			continue;
		} else continue;
		const level = item.level ?? levelFor(item.quota, '', '', null, lowPct);
		if (level.level === 'error') errors += 1;
		blocked += Number(level.blocked) || 0;
		if (level.remaining !== null) {
			anyData = true;
			if (min === null || level.remaining < min) min = level.remaining;
		}
		// 有耗尽账号的实例也值得提醒，哪怕它整体还有额度
		if (level.level === 'exhausted' || level.level === 'low' || (Number(level.blocked) || 0) > 0) attention += 1;
	}
	if (keyed > 0 && errors === keyed) return { level: 'error', remaining: null, accounts, attention, blocked };
	if (!anyData) return { level: keyed > 0 ? 'pending' : 'nokey', remaining: null, accounts, attention, blocked };
	if (min <= 0) return { level: 'exhausted', remaining: min, accounts, attention, blocked };
	if (min < lowPct) return { level: 'low', remaining: min, accounts, attention, blocked };
	return { level: 'ok', remaining: min, accounts, attention, blocked };
}

module.exports = {
	LOW_PCT,
	modelSpecificWindows,
	providerMatchesFamily,
	familyMatches,
	accountsFallback,
	accountsForModelDetailed,
	accountsForModel,
	relevantWindows,
	modelRowsForAccount,
	groupedRows,
	levelFor,
	overallLevel,
};
