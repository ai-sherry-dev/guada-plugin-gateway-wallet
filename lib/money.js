/**
 * 金额模型：站点账本里的一笔钱。
 *
 * 站点口径不同（Sub2API 直接给金额，New API 给内部额度 quota，DeepSeek 给 token 计价的账本），
 * 所以统一成 Money：{ quota?, usd?, display?, currency? }。
 * **缺字段表示站点没公布，不是 0**——前端据 undefined 显示「—」。
 */
'use strict';

/** New API 未公布 quota_per_unit 时的默认换算（1 单位 = 500000 额度）。 */
const DEFAULT_QUOTA_PER_UNIT = 500_000;

const CURRENCY_ALIASES = { '￥': 'CNY', RMB: 'CNY', 人民币: 'CNY', '$': 'USD', 美元: 'USD' };

function normalizeCurrency(value) {
	const raw = typeof value === 'string' ? value.trim().toUpperCase() : '';
	if (raw === '') return '';
	if (CURRENCY_ALIASES[raw] !== undefined) return CURRENCY_ALIASES[raw];
	if (raw === 'CNY' || raw === 'USD') return raw;
	// 其它币种原样保留（大写），用于「另有 XX 余额」这类展示
	return raw;
}

function num(value) {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string' && value.trim() !== '') {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

const round6 = (value) => Math.round(value * 1e6) / 1e6;

/**
 * 按币种构造金额。CNY 用 display（站点展示币），USD 用 usd，未知币种进 other。
 * 缺 amount 返回 undefined（不伪造 0）。
 */
function money(amount, currency) {
	const value = num(amount);
	if (value === undefined) return undefined;
	const cur = normalizeCurrency(currency) || 'USD';
	if (cur === 'CNY') return { display: round6(value), currency: 'CNY' };
	if (cur === 'USD') return { usd: round6(value), currency: 'USD' };
	return { other: round6(value), currency: cur };
}

/** New API 内部额度 → 金额。quota_per_unit 缺失时用默认值；price 存在时代表 1 USD 折多少元。 */
function quotaToMoney(quota, units) {
	const value = num(quota);
	if (value === undefined) return undefined;
	const perUnit = num(units?.quotaPerUnit) > 0 ? units.quotaPerUnit : DEFAULT_QUOTA_PER_UNIT;
	const usd = round6(value / perUnit);
	const price = num(units?.pricePerUnit);
	const currency = normalizeCurrency(units?.displayCurrency) || (price !== undefined ? 'CNY' : 'USD');
	if (price !== undefined && price > 0) {
		const display = round6(usd * price);
		return { quota: value, usd, display, currency: currency === 'USD' ? 'CNY' : currency };
	}
	return currency === 'CNY' ? { quota: value, usd, display: usd, currency: 'CNY' } : { quota: value, usd, currency: 'USD' };
}

/** 取一笔金额的主数值 + 币种，用于合计与阈值判断。 */
function primaryOf(value) {
	if (value === undefined || value === null) return undefined;
	if (typeof value.display === 'number') return { amount: value.display, currency: value.currency || 'CNY' };
	if (typeof value.usd === 'number') return { amount: value.usd, currency: 'USD' };
	if (typeof value.other === 'number') return { amount: value.other, currency: value.currency || '' };
	return undefined;
}

/** 金额相加（同币种）；任一为空返回另一个。 */
function addMoney(left, right) {
	if (left === undefined) return right;
	if (right === undefined) return left;
	const a = primaryOf(left);
	const b = primaryOf(right);
	if (a === undefined) return right;
	if (b === undefined) return left;
	if (a.currency !== b.currency) return left;
	return money(a.amount + b.amount, a.currency);
}

module.exports = { DEFAULT_QUOTA_PER_UNIT, normalizeCurrency, num, round6, money, quotaToMoney, primaryOf, addMoney };
