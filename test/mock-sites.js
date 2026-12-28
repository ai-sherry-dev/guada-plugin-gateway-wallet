/**
 * 测试用 mock 站点：伪 Sub2API / 伪 New API / 伪 DeepSeek 官方。
 * 每个都只实现插件真正会打的路径，并允许测试按需改响应（模拟「统计接口缺失」等降级场景）。
 *
 *   const site = await createMockSite('newapi', { ... });
 *   site.origin  // http://127.0.0.1:<port>
 *   site.close()
 */
'use strict';

const { createServer } = require('node:http');

function send(res, status, payload) {
	res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
	res.end(payload === undefined ? '' : JSON.stringify(payload));
}

async function listen(handler) {
	const server = createServer(handler);
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return {
		server,
		origin: `http://127.0.0.1:${server.address().port}`,
		close: () =>
			new Promise((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve());
			}),
	};
}

const readJson = (req) =>
	new Promise((resolve) => {
		let raw = '';
		req.on('data', (chunk) => {
			raw += chunk;
		});
		req.on('end', () => resolve(raw));
	});

/** 伪 Sub2API：只有 /v1/usage。 */
async function createSub2(overrides = {}) {
	const state = {
		usage: {
			remaining: 88.5,
			unit: 'CNY',
			api_key_name: 'sk-demo',
			planName: '标准版',
			isValid: true,
			usage: { today: { actual_cost: 1.2, cost: 1.5, requests: 9, input_tokens: 1200, output_tokens: 800, total_tokens: 2000 }, total: { actual_cost: 42, cost: 50 }, rpm: 12, tpm: 34000 },
		},
		...overrides,
	};
	const site = await listen((req, res) => {
		const url = new URL(req.url, 'http://x');
		if (url.pathname === '/v1/usage') {
			if (state.requireKey !== false && !String(req.headers.authorization || '').startsWith('Bearer ')) return send(res, 401, { error: 'unauthorized' });
			return send(res, 200, state.usage);
		}
		return send(res, 404, { error: 'not found' });
	});
	return { ...site, state };
}

/** 伪 New API：/api/status + /api/usage/token/ + 今日统计三级降级。 */
async function createNewApi(options = {}) {
	const state = {
		quotaPerUnit: 500000,
		price: 1,
		displayType: 'CNY',
		token: { name: 'sk-demo', total_granted: 10000000, total_used: 2500000, total_available: 7500000, unlimited_quota: false, expires_at: -1 },
		/** stat = /api/log/self/stat；aggregate = /api/data/self；logs = /api/log/token */
		today: { mode: options.todayMode || 'stat', quota: 500000, count: 12 },
		...options,
	};
	const site = await listen(async (req, res) => {
		const url = new URL(req.url, 'http://x');
		const authed = String(req.headers.authorization || '').startsWith('Bearer ');
		if (url.pathname === '/api/status') {
			if (state.hideStatus) return send(res, 404, { error: 'not found' });
			return send(res, 200, { success: true, data: { quota_per_unit: state.quotaPerUnit, price: state.price, quota_display_type: state.displayType } });
		}
		if (url.pathname === '/api/usage/token/' || url.pathname === '/api/usage/token') {
			if (!authed) return send(res, 401, { success: false, message: 'unauthorized' });
			// 改版分支：没有标准令牌接口
			if (state.usageTokenMode === 'missing') return send(res, 404, { success: false, message: 'Not Found' });
			return send(res, 200, { success: true, data: state.token });
		}
		if (url.pathname === '/api/user/self') {
			// web-session-only：连 Bearer key 也不认
			if (state.userSelfMode === 'session-only') return send(res, 401, { message: '用户未登录。' });
			if (!authed) return send(res, 401, { success: false, message: 'unauthorized' });
			return send(res, 200, { success: true, data: state.userSelf ?? {} });
		}
		if (url.pathname === '/api/log/self/stat') {
			if (!authed) return send(res, 401, { success: false });
			if (state.today.mode !== 'stat') return send(res, 404, { success: false, message: 'not found' });
			return send(res, 200, { success: true, data: { quota: state.today.quota, count: state.today.count } });
		}
		if (url.pathname === '/api/data/self') {
			if (!authed) return send(res, 401, { success: false });
			if (state.today.mode !== 'aggregate') return send(res, 404, { success: false, message: 'not found' });
			return send(res, 200, { success: true, data: [{ quota: state.today.quota / 2, count: Math.floor(state.today.count / 2) }, { quota: state.today.quota / 2, count: Math.ceil(state.today.count / 2) }] });
		}
		if (url.pathname === '/api/log/token') {
			if (!authed) return send(res, 401, { success: false });
			if (state.today.mode !== 'logs') return send(res, 404, { success: false, message: 'not found' });
			const page = Number(url.searchParams.get('p') || '1');
			const pageSize = Number(url.searchParams.get('page_size') || '100');
			const total = state.today.count;
			const items = [];
			for (let i = 0; i < total; i += 1) items.push({ quota: state.today.quota / total });
			const start = (page - 1) * pageSize;
			return send(res, 200, { success: true, data: items.slice(start, start + pageSize) });
		}
		return send(res, 404, { error: 'not found' });
	});
	return { ...site, state };
}

/** 伪 DeepSeek 官方。 */
async function createDeepSeek(options = {}) {
	const state = {
		body: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '36.80', granted_balance: '6.80', topped_up_balance: '30.00' }, { currency: 'USD', total_balance: '2.10' }] },
		...options,
	};
	const site = await listen((req, res) => {
		const url = new URL(req.url, 'http://x');
		if (url.pathname === '/user/balance') {
			if (!String(req.headers.authorization || '').startsWith('Bearer ')) return send(res, 401, { error: 'unauthorized' });
			return send(res, 200, state.body);
		}
		return send(res, 404, { error: 'not found' });
	});
	return { ...site, state };
}

/** 认不出程序的站点：所有探测路径都 404。 */
async function createUnknown() {
	return listen((req, res) => send(res, 404, { error: 'not found' }));
}

/** 伪装成 /api/status 200 的自研面板：路径在、内容不是 New API。 */
async function createCustomPanel() {
	const site = await listen((req, res) => {
		const url = new URL(req.url, 'http://x');
		if (url.pathname === '/api/status') return send(res, 200, { code: 0, data: { site_name: '自研聚合' }, message: 'ok' });
		return send(res, 404, { error: 'not found' });
	});
	return { ...site, state: {} };
}

module.exports = { createSub2, createNewApi, createDeepSeek, createUnknown, createCustomPanel, readJson };
