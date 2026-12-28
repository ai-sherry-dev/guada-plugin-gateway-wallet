'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const M = require('../lib/money');
const H = require('../lib/history');

test('money：按币种构造，缺值不伪造 0', () => {
	assert.deepEqual(M.money(12.5, 'CNY'), { display: 12.5, currency: 'CNY' });
	assert.deepEqual(M.money('3.25', 'USD'), { usd: 3.25, currency: 'USD' });
	assert.deepEqual(M.money('9', '￥'), { display: 9, currency: 'CNY' });
	assert.equal(M.money(undefined, 'CNY'), undefined);
	assert.equal(M.money('abc', 'CNY'), undefined);
	// 未知币种走 other，原样保留
	assert.deepEqual(M.money(5, 'JPY'), { other: 5, currency: 'JPY' });
});

test('quotaToMoney：默认 500000 额度/单位；price 存在时按 CNY 展示', () => {
	assert.deepEqual(M.quotaToMoney(500000), { quota: 500000, usd: 1, currency: 'USD' });
	assert.deepEqual(M.quotaToMoney(5000000, { quotaPerUnit: 500000, pricePerUnit: 1, displayCurrency: 'CNY' }), { quota: 5000000, usd: 10, display: 10, currency: 'CNY' });
	// 站点汇率 7.3：额度 → USD → CNY
	const cny = M.quotaToMoney(730000, { quotaPerUnit: 500000, pricePerUnit: 7.3, displayCurrency: 'CNY' });
	assert.equal(cny.usd, 1.46);
	assert.equal(cny.display, 10.658);
	assert.equal(M.quotaToMoney(undefined), undefined);
});

test('primaryOf / addMoney', () => {
	assert.deepEqual(M.primaryOf(M.money(8, 'CNY')), { amount: 8, currency: 'CNY' });
	assert.deepEqual(M.primaryOf(M.money(2, 'USD')), { amount: 2, currency: 'USD' });
	assert.equal(M.primaryOf(undefined), undefined);
	assert.deepEqual(M.addMoney(M.money(5, 'CNY'), M.money(3, 'CNY')), { display: 8, currency: 'CNY' });
	// 币种不同不相加（返回左值，不制造混合金额）
	assert.deepEqual(M.addMoney(M.money(5, 'CNY'), M.money(3, 'USD')), { display: 5, currency: 'CNY' });
});

test('history：同一天覆盖、跨日保留、超 90 天裁剪', () => {
	const day = 24 * 60 * 60 * 1000;
	const base = Date.parse('2026-01-01T10:00:00');
	const snapshots = {};
	H.record(snapshots, 'k', 100, 'CNY', base);
	H.record(snapshots, 'k', 90, 'CNY', base + 3600_000); // 同一天覆盖
	assert.equal(Object.keys(snapshots.k).length, 1);
	assert.equal(snapshots.k['2026-01-01'].amount, 90);
	H.record(snapshots, 'k', 80, 'CNY', base + day);
	assert.equal(Object.keys(snapshots.k).length, 2);
	// 非法金额不写
	H.record(snapshots, 'k', undefined, 'CNY', base + 2 * day);
	assert.equal(Object.keys(snapshots.k).length, 2);
	// 超过 90 天裁剪
	for (let i = 0; i < 100; i += 1) H.record(snapshots, 'k', 50, 'CNY', base + i * day);
	assert.equal(Object.keys(snapshots.k).length, 90);
});

test('dailyBurn：只把余额下降计入消耗，充值（上升）不算', () => {
	const day = 24 * 60 * 60 * 1000;
	const base = Date.parse('2026-02-01T09:00:00');
	const snapshots = {};
	// 100 → 90（-10）→ 200（充值，不算）→ 190（-10），跨 3 天 → 日均 6.67
	H.record(snapshots, 'k', 100, 'CNY', base);
	H.record(snapshots, 'k', 90, 'CNY', base + day);
	H.record(snapshots, 'k', 200, 'CNY', base + 2 * day);
	H.record(snapshots, 'k', 190, 'CNY', base + 3 * day);
	const burn = H.dailyBurn(snapshots, 'k', base + 3 * day);
	assert.equal(burn, Math.round((20 / 3) * 1e6) / 1e6);
	// 只有一条数据 → 不知道
	assert.equal(H.dailyBurn(snapshots, 'other', base), undefined);
	// 余额一直不变 → 没有消耗信息
	const flat = {};
	H.record(flat, 'f', 100, 'CNY', base);
	H.record(flat, 'f', 100, 'CNY', base + day);
	assert.equal(H.dailyBurn(flat, 'f', base + day), undefined);
});

test('daysLeft：优先历史日均，其次今日实扣，都没有返回 null', () => {
	assert.equal(H.daysLeft(100, undefined, 2.5), 40);
	assert.equal(H.daysLeft(100, 4, undefined), 25);
	assert.equal(H.daysLeft(100, 4, 2.5), 40);
	assert.equal(H.daysLeft(0, 4, 2), 0);
	assert.equal(H.daysLeft(100, undefined, undefined), null);
	assert.equal(H.daysLeft(undefined, 4, 2), null);
});

test('series：只回最近 N 天、按日期升序', () => {
	const day = 24 * 60 * 60 * 1000;
	const base = Date.parse('2026-03-10T12:00:00');
	const snapshots = {};
	for (let i = 0; i < 20; i += 1) H.record(snapshots, 'k', 100 - i, 'CNY', base + i * day);
	const points = H.series(snapshots, 'k', 7, base + 19 * day);
	assert.equal(points.length, 7);
	assert.ok(points[0].day < points[points.length - 1].day);
	assert.equal(points[points.length - 1].amount, 81);
});
