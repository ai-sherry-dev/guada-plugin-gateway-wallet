/**
 * 余额历史：每天一条快照 → 余额曲线、日均消耗、「约可撑 N 天」。
 *
 * 快照按「实例 key」保存，只记主金额（amount + currency）。
 * 日均消耗优先用快照差值的下降部分（充值造成的上升不计入消耗）；历史不足时退回站点给的今日实扣。
 */
'use strict';

const MAX_DAYS = 90;

const dayKey = (ts) => {
	const date = new Date(ts);
	const pad = (n) => String(n).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

/** 记一条今天的快照（同一天覆盖，保留最近 MAX_DAYS 天）。 */
function record(snapshots, key, amount, currency, now = Date.now()) {
	if (typeof amount !== 'number' || !Number.isFinite(amount) || typeof currency !== 'string' || currency === '') return snapshots;
	const series = snapshots[key] !== null && typeof snapshots[key] === 'object' ? snapshots[key] : {};
	series[dayKey(now)] = { amount: Math.round(amount * 1e6) / 1e6, currency };
	const days = Object.keys(series).sort();
	if (days.length > MAX_DAYS) for (const old of days.slice(0, days.length - MAX_DAYS)) delete series[old];
	snapshots[key] = series;
	return snapshots;
}

/** 最近 N 天的曲线（缺失的日子跳过，只回有数据的点）。 */
function series(snapshots, key, days = 14, now = Date.now()) {
	const source = snapshots[key] !== null && typeof snapshots[key] === 'object' ? snapshots[key] : {};
	const from = now - (days - 1) * 24 * 60 * 60 * 1000;
	return Object.entries(source)
		.filter(([day]) => day >= dayKey(from))
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([day, value]) => ({ day, amount: value.amount, currency: value.currency }));
}

/**
 * 日均消耗：把相邻两天的余额差按下降部分累计，除以它跨越的天数。
 * 只有一天数据或没有下降时返回 undefined（不假装知道）。
 */
function dailyBurn(snapshots, key, now = Date.now()) {
	const points = series(snapshots, key, 14, now);
	if (points.length < 2) return undefined;
	let spent = 0;
	let span = 0;
	for (let i = 1; i < points.length; i += 1) {
		const prev = points[i - 1];
		const curr = points[i];
		if (prev.currency !== curr.currency) continue;
		const gap = Math.max(1, Math.round((Date.parse(curr.day) - Date.parse(prev.day)) / (24 * 60 * 60 * 1000)));
		span += gap;
		if (curr.amount < prev.amount) spent += prev.amount - curr.amount;
	}
	if (span === 0) return undefined;
	const burn = spent / span;
	return burn > 0 ? Math.round(burn * 1e6) / 1e6 : undefined;
}

/**
 * 「约可撑 N 天」：余额 / 日均消耗。
 * 日均消耗优先历史差值，其次站点今日实扣（视作一天消耗）。两者都没有则返回 null（未知）。
 */
function daysLeft(remaining, todaySpent, burn) {
	if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return null;
	if (remaining <= 0) return 0;
	const perDay = typeof burn === 'number' && burn > 0 ? burn : typeof todaySpent === 'number' && todaySpent > 0 ? todaySpent : undefined;
	if (perDay === undefined) return null;
	return Math.round((remaining / perDay) * 10) / 10;
}

/** 丢弃某实例的历史（站点被移除时）。 */
function forget(snapshots, key) {
	delete snapshots[key];
	return snapshots;
}

module.exports = { MAX_DAYS, dayKey, record, series, dailyBurn, daysLeft, forget };
