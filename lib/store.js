/**
 * 持久化：全部落在 dataDir（`plugins-data/gateway-wallet`），不写安装目录。
 *
 *   config.json          阈值 / 刷新间隔 / 手动站点（含 apiKey；写入 mode 0600，NTFS 上不生效）
 *   snapshots.json       每日余额快照（key → { 'YYYY-MM-DD': { amount, currency } }），保留 90 天
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { num } = require('./money');

const DEFAULTS = Object.freeze({ refreshMinutes: 10, lowCny: 5, lowUsd: 1, lowDays: 3, ballSize: 'md' });
/** 悬浮球尺寸档位：小 / 中 / 大 */
const BALL_SIZES = ['sm', 'md', 'lg'];
const HISTORY_MAX_DAYS = 90;

const clamp = (value, min, max, fallback) => {
	const n = num(value);
	return n !== null && n !== undefined && n >= min ? Math.min(max, n) : fallback;
};

/** 站点地址归一：只留 origin（协议 + host[:port]），保持小写 scheme/host。 */
function originOf(raw) {
	const text = typeof raw === 'string' ? raw.trim() : '';
	if (text === '') return '';
	try {
		return new URL(text).origin;
	} catch {
		return '';
	}
}

/** 保留原始 baseURL（含 /v1），用于「上次发现的供应商」重放。 */
function originOrRaw(raw) {
	const text = typeof raw === 'string' ? raw.trim() : '';
	return text;
}

function normalizeManual(value) {
	const source = value !== null && typeof value === 'object' ? value : {};
	const origin = originOf(source.origin ?? source.baseURL ?? source.url);
	const apiKey = typeof source.apiKey === 'string' ? source.apiKey.trim() : '';
	const name = typeof source.name === 'string' ? source.name.trim() : '';
	return { origin, apiKey, name, addedAt: num(source.addedAt) ?? 0 };
}

/** 对任意输入都产出合法配置；对自己的输出幂等。 */
function normalizeConfig(value) {
	const source = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
	const byOrigin = new Map();
	for (const raw of Array.isArray(source.manual) ? source.manual : []) {
		const item = normalizeManual(raw);
		if (item.origin === '') continue;
		byOrigin.set(item.origin, item);
	}
	// 关掉自动发现的宿主供应商（按 provider id）
	const disabledProviders = [...new Set((Array.isArray(source.disabledProviders) ? source.disabledProviders : []).map((id) => String(id || '').trim()).filter(Boolean))];
	return {
		ballSize: BALL_SIZES.includes(source.ballSize) ? source.ballSize : DEFAULTS.ballSize,
		refreshMinutes: clamp(source.refreshMinutes, 1, 1440, DEFAULTS.refreshMinutes),
		lowCny: clamp(source.lowCny, 0, 100000, DEFAULTS.lowCny),
		lowUsd: clamp(source.lowUsd, 0, 100000, DEFAULTS.lowUsd),
		lowDays: clamp(source.lowDays, 0, 365, DEFAULTS.lowDays),
		manual: [...byOrigin.values()],
		disabledProviders,
		// 上次发现到的宿主供应商（id + 名称 + 地址）：插件重启后据此自动重放，
		// 不必等用户打开一次面板才出现在悬浮球里。
		knownProviders: [...new Map((Array.isArray(source.knownProviders) ? source.knownProviders : [])
			.map((raw) => {
				const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
				const apiUrl = originOrRaw(raw?.apiUrl);
				return id === '' || apiUrl === '' ? null : [id, { id, name: typeof raw?.name === 'string' ? raw.name : '', apiUrl }];
			})
			.filter(Boolean)).values()],
		// 上次探测到的全部候选（含认不出 / 读不到的）：重启后「可接入」列表不会变空
		knownCandidates: [...new Map((Array.isArray(source.knownCandidates) ? source.knownCandidates : [])
			.map((raw) => {
				const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
				const apiUrl = originOrRaw(raw?.apiUrl);
				if (id === '' || apiUrl === '') return null;
				return [id, {
					id,
					name: typeof raw?.name === 'string' ? raw.name : '',
					apiUrl,
					scheme: typeof raw?.scheme === 'string' ? raw.scheme : null,
					reason: typeof raw?.reason === 'string' ? raw.reason : '',
					detail: typeof raw?.detail === 'string' ? raw.detail : '',
					hasKey: raw?.hasKey === true,
				}];
			})
			.filter(Boolean)).values()],
	};
}

async function readJson(file, fallback) {
	try {
		const raw = await fs.promises.readFile(file, 'utf8');
		if (raw.trim() === '') return fallback;
		const parsed = JSON.parse(raw);
		return parsed ?? fallback;
	} catch {
		return fallback;
	}
}

async function writeJson(file, value) {
	const tmp = `${file}.${process.pid}.tmp`;
	await fs.promises.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
	await fs.promises.rename(tmp, file);
}

function createStore(dataDir) {
	const files = { config: path.join(dataDir, 'config.json'), snapshots: path.join(dataDir, 'snapshots.json') };
	return {
		async init() {
			await fs.promises.mkdir(dataDir, { recursive: true });
		},
		async loadConfig() {
			return normalizeConfig(await readJson(files.config, {}));
		},
		async saveConfig(config) {
			await writeJson(files.config, normalizeConfig(config));
		},
		async loadSnapshots() {
			const raw = await readJson(files.snapshots, {});
			return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
		},
		async saveSnapshots(snapshots) {
			await writeJson(files.snapshots, snapshots);
		},
	};
}

module.exports = { DEFAULTS, HISTORY_MAX_DAYS, originOf, normalizeConfig, normalizeManual, createStore };
