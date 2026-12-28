/**
 * 持久化：全部落在 dataDir，不写安装目录。
 *
 *   cpa-config.json        设置 + 手动添加的实例（含 management key）
 *   cpa-probe-cache.json   baseURL → CPA 指纹结论
 *   cpa-snapshot.json      每个实例最后一次成功的额度快照（重启后先显示旧数据）
 *   ledger/<base>.json 用量账本（见 ledger.js）
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { text, numberOrNull, baseKey, mgmtBase } = require('./util');

const DEFAULTS = Object.freeze({ refreshMinutes: 10, usageWindowMinutes: 1440, lowPct: 60 });
const REFRESH_MIN = 1;
const REFRESH_MAX = 1440;
const WINDOW_MIN = 5;
const WINDOW_MAX = 10080;
const LOW_MIN = 1;
const LOW_MAX = 80;

const clamp = (value, min, max, fallback) => {
	const n = numberOrNull(value);
	return n !== null && n >= min ? Math.min(max, n) : fallback;
};

/** 归一一条手动实例：baseURL 必须非空，key 为字符串。 */
function normalizeInstance(value) {
	const source = value !== null && typeof value === 'object' ? value : {};
	const baseURL = text(source.baseURL ?? source.baseUrl);
	return {
		baseURL,
		managementKey: text(source.managementKey ?? source.management_key ?? source.key),
		addedAt: numberOrNull(source.addedAt) ?? 0,
	};
}

/** 对任意输入都产出合法配置；对自己的输出幂等。 */
function normalizeConfig(value) {
	const source = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
	const byKey = new Map();
	for (const raw of Array.isArray(source.instances) ? source.instances : []) {
		const inst = normalizeInstance(raw);
		const key = baseKey(inst.baseURL);
		if (key === '') continue;
		byKey.set(key, inst); // 后者（更高优先级）覆盖前者
	}
	// 被隐藏的自动发现实例：只记 baseURL，匹配键现算；去重
	const ignored = [];
	const ignoredKeys = new Set();
	for (const raw of Array.isArray(source.ignored) ? source.ignored : []) {
		const baseURL = typeof raw === 'string' ? text(raw) : text(raw?.baseURL);
		const key = baseKey(baseURL);
		if (key === '' || ignoredKeys.has(key)) continue;
		ignoredKeys.add(key);
		ignored.push({ baseURL });
	}
	return {
		refreshMinutes: clamp(source.refreshMinutes, REFRESH_MIN, REFRESH_MAX, DEFAULTS.refreshMinutes),
		usageWindowMinutes: clamp(source.usageWindowMinutes, WINDOW_MIN, WINDOW_MAX, DEFAULTS.usageWindowMinutes),
		lowPct: clamp(source.lowPct, LOW_MIN, LOW_MAX, DEFAULTS.lowPct),
		instances: [...byKey.values()],
		ignored,
	};
}

/** 把手动实例展开成运行态形状：`base` 为管理 API 基地址，`key` 为匹配键。 */
function materialize(instance) {
	return {
		key: baseKey(instance.baseURL),
		baseURL: instance.baseURL,
		base: mgmtBase(instance.baseURL),
		managementKey: instance.managementKey,
	};
}

async function readJSON(file, fallback) {
	try {
		const raw = await fs.promises.readFile(file, 'utf8');
		if (raw.trim() === '') return fallback;
		const parsed = JSON.parse(raw);
		return parsed ?? fallback;
	} catch {
		return fallback;
	}
}

/** 原子写：先写 tmp 再 rename；0600 防止密钥被同机其它用户读到。 */
async function writeJSON(file, value) {
	const tmp = `${file}.${process.pid}.tmp`;
	await fs.promises.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
	await fs.promises.rename(tmp, file);
}

function createStore(dataDir) {
	const fileOf = {
		config: path.join(dataDir, 'cpa-config.json'),
		probe: path.join(dataDir, 'cpa-probe-cache.json'),
		snapshot: path.join(dataDir, 'cpa-snapshot.json'),
	};
	return {
		async init() {
			await fs.promises.mkdir(dataDir, { recursive: true });
		},
		async loadConfig() {
			return normalizeConfig(await readJSON(fileOf.config, {}));
		},
		async saveConfig(config) {
			await writeJSON(fileOf.config, normalizeConfig(config));
		},
		async loadProbeCache() {
			const raw = await readJSON(fileOf.probe, {});
			return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
		},
		async saveProbeCache(cache) {
			await writeJSON(fileOf.probe, cache);
		},
		async loadSnapshot() {
			const raw = await readJSON(fileOf.snapshot, {});
			return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
		},
		async saveSnapshot(snapshot) {
			await writeJSON(fileOf.snapshot, snapshot);
		},
	};
}

module.exports = {
	DEFAULTS,
	REFRESH_MIN,
	REFRESH_MAX,
	WINDOW_MIN,
	WINDOW_MAX,
	LOW_MIN,
	LOW_MAX,
	normalizeInstance,
	normalizeConfig,
	materialize,
	createStore,
};
