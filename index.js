/**
 * 中转余额 — 后端半身。
 *
 * onLoad 只注册 RPC 与 slot；读盘、探测、定时刷新全部放 onStart。
 * 站点账本在后端读取：完整 apiKey 只在本进程内存里当 Authorization 头用，
 * 前端拿到的快照只有脱敏后的 keyHint。
 */
'use strict';

const path = require('node:path');

// 开发期 rescan：清掉本插件目录下的 require 缓存，让 lib/ 改动随重扫生效。
try {
	const pluginRoot = `${__dirname}${path.sep}`;
	for (const key of Object.keys(require.cache)) {
		if (key.startsWith(pluginRoot)) delete require.cache[key];
	}
} catch {
	/* 清理失败不影响加载 */
}

const { createService } = require('./lib/service');

const PLUGIN_ID = 'gateway-wallet';

class GatewayWalletPlugin {
	constructor() {
		this.manifest = {
			id: PLUGIN_ID,
			name: '余额聚合监控',
			version: '0.10.21',
			description: '余额聚合监控：中转站余额（New API / Sub2API / DeepSeek 官方）+ CPA 额度，每个实例一个小球，分离式竖排、整体拖拽',
			category: 'user',
			apiVersion: 4,
		};
		this.api = null;
		this.service = null;
	}

	async onLoad(api) {
		this.api = api;
		const getCredentials = (providerId) => {
			try {
				return api.getProviderCredentials(providerId);
			} catch {
				return null;
			}
		};

		api.registerRpc({
			get_state: async () => this.requireService().state(),
			discover: async (args) => this.requireService().discover({ providers: args?.providers }, { force: args?.force === true }),
			refresh: async () => this.requireService().refresh(),
			save_manual: async (args) => this.requireService().saveManual(args ?? {}),
			update_settings: async (args) => this.requireService().updateSettings(args ?? {}),
			set_provider: async (args) => this.requireService().setProviderEnabled(args ?? {}),
			// 统一添加入口：只给地址 + 密钥，类型由后端识别（中转站 / CPA）
			add_instance: async (args) => this.requireService().addInstance(args ?? {}),
			// CPA（CliProxyAPI）实例：添加/改密钥/移除；与钱包站点分开管理
			save_cpa_instance: async (args) => this.requireService().saveCpaInstance(args ?? {}),
			update_cpa_settings: async (args) => this.requireService().updateCpaSettings(args ?? {}),
			enable_cpa_usage: async (args) => this.requireService().enableCpaUsage(args ?? {}),
		});

		this.getCredentials = getCredentials;

		api.registerSlot({
			name: 'overlay',
			component: 'WalletOverlay',
			mode: 'single',
			order: 155,
			loadMode: 'immediate',
			meta: { label: '余额聚合监控' },
		});

		api.registerSlot({
			name: 'settings',
			component: 'WalletSettings',
			mode: 'list',
			order: 92,
			meta: { label: '余额聚合监控', group: 'plugin' },
		});

		api.registerSlot({
			name: 'shell.titlebar',
			component: 'WalletOverlay',
			mode: 'single',
			order: 155,
			loadMode: 'lazy',
			meta: { label: '余额聚合监控' },
		});
	}

	async onStart() {
		if (!this.api) return;
		this.service = createService({
			dataDir: this.api.getDataDir(),
			log: (line) => console.warn(line),
			getProviderCredentials: this.getCredentials ?? (() => null),
		});
		await this.service.start();
	}

	async release() {
		const service = this.service;
		this.service = null;
		await service?.stop();
	}

	async onStop() {
		await this.release();
	}

	async onUnload() {
		await this.release();
	}

	requireService() {
		if (!this.service) {
			const error = new Error('gateway-wallet: plugin not started');
			error.code = 'not_started';
			throw error;
		}
		return this.service;
	}
}

module.exports = GatewayWalletPlugin;
module.exports.default = GatewayWalletPlugin;
module.exports.GatewayWalletPlugin = GatewayWalletPlugin;
