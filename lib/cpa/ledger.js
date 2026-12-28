/**
 * 用量账本：回答「哪些账号真正在服务」。
 *
 * CPA 的 usage-queue 每个请求出一条记录（auth_index、model、timestamp、tokens、failed）；
 * 插件是它唯一的消费者，所以每个刷新周期弹一次队列，按实例保留 7 天 / 4000 条历史。
 * 记录按稳定的 auth 文件名归属（auth_index 会重排，文件名不会）。
 * 存储在 dataDir/ledger/<base>.json，不再依赖浏览器 localStorage。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { text, numberOrNull, baseKey, modelListMatches } = require('./util');
const { popUsageQueue } = require('./cpa-client');
const { accountDisplayName } = require('./accounts');

const LEDGER_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const LEDGER_MAX_EVENTS = 4000;
const ACTIVE_WINDOW = 24 * 60 * 60 * 1000;
/** 「使用中」窗口跟随卡片刷新间隔（由 service 设置），含义是「当前刷新周期内服务过」。 */
const DEFAULT_USAGE_WINDOW = ACTIVE_WINDOW;

function safeFileName(base) {
	return encodeURIComponent(base).replace(/[*?"<>|\\|]/g, '_');
}

/**
 * @param {string} dir 账本目录（dataDir/ledger）
 * @param {{ windowMs?: number }} [options]
 */
function createLedger(dir, options = {}) {
	let usageWindowMs = options.windowMs ?? DEFAULT_USAGE_WINDOW;
	/** base → { fp: string[], ev: Array<{t,m,a,f,k}> } */
	const memory = new Map();
	/** base → 已落盘的 JSON 文本，内容没变就不重复写。 */
	const persisted = new Map();
	const loading = new Map();

	const fileOf = (base) => path.join(dir, `${safeFileName(base)}.json`);

	async function ensure(base) {
		if (memory.has(base)) return memory.get(base);
		let pending = loading.get(base);
		if (pending === undefined) {
			pending = (async () => {
				let parsed = { fp: [], ev: [] };
				try {
					const raw = await fs.promises.readFile(fileOf(base), 'utf8');
					if (raw.trim() !== '') {
						const candidate = JSON.parse(raw);
						if (candidate !== null && typeof candidate === 'object' && Array.isArray(candidate.ev) && Array.isArray(candidate.fp)) parsed = candidate;
					}
					persisted.set(base, JSON.stringify(parsed));
				} catch {
					/* 文件不存在 / 损坏 → 从空账本开始 */
				}
				memory.set(base, parsed);
				return parsed;
			})();
			loading.set(base, pending);
		}
		return pending;
	}

	async function persist(base) {
		const ledger = memory.get(base);
		if (ledger === undefined) return;
		const serialized = JSON.stringify(ledger);
		if (persisted.get(base) === serialized) return;
		persisted.set(base, serialized);
		try {
			await fs.promises.mkdir(dir, { recursive: true });
			const target = fileOf(base);
			const tmp = `${target}.${process.pid}.tmp`;
			await fs.promises.writeFile(tmp, serialized, { mode: 0o600 });
			await fs.promises.rename(tmp, target);
		} catch {
			/* 写盘失败——内存账本仍覆盖本次会话 */
		}
	}

	/**
	 * 弹 CPA 用量队列并折进账本。记录通过当前 entry 列表归到 auth 文件名下；
	 * 未知 index 与无模型名的记录丢弃。
	 * @returns {Promise<number>} 新增记录数
	 */
	async function poll(instance, entries) {
		const base = baseKey(instance.baseURL);
		const ledger = await ensure(base);
		const nameByIndex = new Map(entries.map((e) => [String(e.auth_index ?? e.authIndex ?? ''), accountDisplayName(e)]));
		let records;
		try {
			records = await popUsageQueue(instance);
		} catch {
			return 0;
		}
		if (!Array.isArray(records) || records.length === 0) return 0;
		const now = Date.now();
		const fpSet = new Set(ledger.fp);
		let added = 0;
		for (const rec of records) {
			if (rec === null || typeof rec !== 'object') continue;
			const name = nameByIndex.get(String(rec.auth_index ?? ''));
			if (name === undefined || name === '') continue;
			const t = Date.parse(rec.timestamp);
			if (!Number.isFinite(t) || now - t > LEDGER_MAX_AGE) continue;
			const m = text(rec.model);
			if (m === '') continue;
			const f = rec.failed === true || rec.failed === 1 ? 1 : 0;
			const fp = `${t}:${name}:${m}:${f}`;
			if (fpSet.has(fp)) continue;
			fpSet.add(fp);
			ledger.fp.push(fp);
			ledger.ev.push({ t, m, a: name, f, k: Math.max(0, Math.round(numberOrNull(rec.tokens?.total_tokens) ?? 0)) });
			added += 1;
		}
		if (added > 0) {
			ledger.ev.sort((x, y) => x.t - y.t);
			const cutoff = now - LEDGER_MAX_AGE;
			if (ledger.ev.some((e) => e.t < cutoff) || ledger.ev.length > LEDGER_MAX_EVENTS) {
				ledger.ev = ledger.ev.filter((e) => e.t >= cutoff);
				if (ledger.ev.length > LEDGER_MAX_EVENTS) ledger.ev = ledger.ev.slice(ledger.ev.length - LEDGER_MAX_EVENTS);
				ledger.fp = ledger.ev.map((e) => `${e.t}:${e.a}:${e.m}:${e.f}`);
			}
			await persist(base);
		}
		return added;
	}

	const ledgerOf = (base) => memory.get(base) ?? { fp: [], ev: [] };

	/** 窗口内**任意**活动的账号 → 最后使用时间。 */
	function activeNamesAny(base, now = Date.now()) {
		const cutoff = now - usageWindowMs;
		const lastByAccount = new Map();
		for (const ev of ledgerOf(base).ev) {
			if (ev.t < cutoff) continue;
			const prev = lastByAccount.get(ev.a);
			if (prev === undefined || ev.t > prev) lastByAccount.set(ev.a, ev.t);
		}
		return lastByAccount;
	}

	/** 窗口内服务过**指定模型**的账号 → 最后使用时间。 */
	function activeNames(base, modelId, now = Date.now()) {
		const cutoff = now - usageWindowMs;
		const lastByAccount = new Map();
		for (const ev of ledgerOf(base).ev) {
			if (ev.t < cutoff || !modelListMatches(ev.m, modelId)) continue;
			const prev = lastByAccount.get(ev.a);
			if (prev === undefined || ev.t > prev) lastByAccount.set(ev.a, ev.t);
		}
		return lastByAccount;
	}

	/** 某账号近 24h 的请求数 / token 总量 / 最后使用时间。 */
	function accountStats(base, name, now = Date.now()) {
		const cutoff = now - ACTIVE_WINDOW;
		let count = 0;
		let tokens = 0;
		let lastTs = 0;
		for (const ev of ledgerOf(base).ev) {
			if (ev.a !== name || ev.t < cutoff) continue;
			count += 1;
			tokens += ev.k;
			if (ev.t > lastTs) lastTs = ev.t;
		}
		return { count, tokens, lastTs };
	}

	function count24h(base, now = Date.now()) {
		const cutoff = now - ACTIVE_WINDOW;
		return ledgerOf(base).ev.filter((ev) => ev.t >= cutoff).length;
	}

	/** 为一组 base 预载账本，之后统计函数可同步读取。 */
	async function preload(bases) {
		await Promise.all([...new Set(bases)].filter((b) => b !== '').map((b) => ensure(b).catch(() => null)));
	}

	function setWindow(ms) {
		if (Number.isFinite(ms) && ms > 0) usageWindowMs = ms;
	}

	/** 账本内容摘要，供 RPC 快照使用（不暴露原始事件）。 */
	function summary(base, now = Date.now()) {
		const active = activeNamesAny(base, now);
		return {
			active: Object.fromEntries(active),
			count24h: count24h(base, now),
		};
	}

	/** 移除某实例的账本文件（实例被删除时）。 */
	async function remove(base) {
		memory.delete(base);
		persisted.delete(base);
		try {
			await fs.promises.rm(fileOf(base), { force: true });
		} catch {
			/* 不存在就算了 */
		}
	}

	return { poll, preload, activeNamesAny, activeNames, accountStats, count24h, summary, setWindow, remove };
}

module.exports = { createLedger, LEDGER_MAX_AGE, LEDGER_MAX_EVENTS, ACTIVE_WINDOW, DEFAULT_USAGE_WINDOW };
