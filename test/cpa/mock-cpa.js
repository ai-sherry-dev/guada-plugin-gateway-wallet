/**
 * 进程内 mock CliProxyAPI：刚够插件使用的管理 API——根路径指纹、401 鉴权、auth-files、
 * 每账号模型表、用量队列，以及经 /v0/management/api-call 转发的各厂商上游额度探测。
 * 上游响应形状对齐参考实现 tests/mock-cpa.mjs。
 *
 *   const cpa = await createMockCpa();           // 随机端口
 *   cpa.base                                     // http://127.0.0.1:<port>
 *   cpa.key                                      // management key
 *   await cpa.close();
 */
'use strict';

const { createServer } = require('node:http');

const jwt = (claims) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`;

function upstream(status, body) {
	return { status_code: status, body: JSON.stringify(body) };
}

/** 让测试能覆盖「上游返回格式各异」的解析器，返回体可在测试里按 auth_index 覆写。 */
async function createMockCpa(options = {}) {
	const managementKey = options.managementKey ?? 'mock-key';
	const authFiles = options.authFiles ?? {
		files: [
			{ auth_index: 'ag-1', name: 'antigravity-demo@example.com', provider: 'antigravity', status: 'available', project_id: 'demo-project-1' },
			{ auth_index: 'ag-2', name: 'antigravity-second@example.com', provider: 'antigravity', status: 'available', project_id: 'demo-project-2' },
			{
				auth_index: 'codex-1',
				name: 'codex-demo@example.com',
				provider: 'codex',
				status: 'available',
				id_token: jwt({ chatgpt_account_id: 'demo-account-1', 'https://api.openai.com/auth': { chatgpt_account_id: 'demo-account-1' } }),
			},
			{ auth_index: 'claude-1', name: 'claude-demo@example.com', provider: 'claude', status: 'available' },
			{ auth_index: 'kimi-1', name: 'kimi-demo@example.com', provider: 'kimi', status: 'available' },
			{ auth_index: 'xai-1', name: 'xai-demo@example.com', provider: 'xai', status: 'available', sub: 'user-1' },
			{ auth_index: 'gem-1', name: 'gemini-cli@example.com', provider: 'gemini-cli', status: 'available', project_id: 'demo-project-3' },
			{ auth_index: 'qwen-1', name: 'qwen-demo@example.com', provider: 'qwen', status: 'error', status_message: 'quota exceeded' },
		],
	};
	/** auth 文件名 → 该账号路由的模型 id 列表。 */
	const accountModels = options.accountModels ?? {
		'antigravity-demo@example.com': ['gemini-3-pro', 'claude-sonnet-5', 'gpt-5.5'],
		'codex-demo@example.com': ['gpt-5.5', 'gpt-5.5-mini'],
		'claude-demo@example.com': ['claude-sonnet-5'],
	};
	let usageStatsEnabled = options.usageStatsEnabled ?? true;
	/** 待弹出的用量记录；测试通过 pushUsage 追加。 */
	let usageQueue = options.usageQueue ?? [];
	/** 测试钩子：按需篡改某个上游的返回。 */
	const overrides = new Map();
	/** 记录收到的 api-call，便于断言请求头/载荷。 */
	const apiCalls = [];
	const badKeyAttempts = { count: 0 };

	function handleApiCall(body) {
		apiCalls.push(body);
		const url = String(body.url ?? '');
		const override = overrides.get(url);
		if (override !== undefined) {
			const out = override(body);
			if (out !== undefined) return out;
		}
		// api-call 转发的上游请求体在 `data` 字段里（JSON 字符串）
		let payload = {};
		try {
			payload = typeof body.data === 'string' ? JSON.parse(body.data) : (body.data ?? {});
		} catch {
			payload = {};
		}
		if (url.includes('wham/usage')) {
			return upstream(200, {
				plan_type: 'plus',
				rate_limit: {
					allowed: true,
					primary_window: { used_percent: 42.5, limit_window_seconds: 18000, reset_after_seconds: 4700 },
					secondary_window: { used_percent: 81.2, limit_window_seconds: 604800, reset_after_seconds: 480000 },
				},
			});
		}
		if (url.includes('loadCodeAssist')) {
			return upstream(200, {
				currentTier: { id: 'free-tier', name: 'Free' },
				paidTier: { id: 'g1-pro-tier', name: 'Google One' },
				cloudaicompanionProject: payload.project || 'demo-project-1',
			});
		}
		if (url.includes('retrieveUserQuotaSummary')) {
			// 第二个 Antigravity 账号（demo-project-2）额度更紧，用来验证保守聚合
			const tight = payload.project === 'demo-project-2';
			return upstream(200, {
				groups: [
					{
						displayName: 'Gemini models',
						description: 'Models within this group: Gemini Flash, Gemini Pro',
						buckets: [
							{ bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: tight ? 0.55 : 0.75, resetTime: new Date(Date.now() + 2.4 * 3600 * 1000).toISOString() },
							{ bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: tight ? 0.31 : 0.9, resetTime: new Date(Date.now() + 4.6 * 24 * 3600 * 1000).toISOString() },
						],
					},
					{
						displayName: 'Claude and GPT models',
						description: 'Models within this group: Claude Opus, GPT-OSS',
						buckets: [
							{ bucketId: 'claude-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: tight ? 0.12 : 0.75, resetTime: new Date(Date.now() + 1.3 * 3600 * 1000).toISOString() },
							{ bucketId: 'claude-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.66, resetTime: new Date(Date.now() + 3.2 * 24 * 3600 * 1000).toISOString() },
						],
					},
				],
			});
		}
		if (url.includes('retrieveUserQuota?') || url.endsWith(':retrieveUserQuota')) {
			return upstream(200, {
				buckets: [
					{ modelId: 'gemini-3-pro', remainingFraction: 0.6, resetTime: new Date(Date.now() + 2 * 3600 * 1000).toISOString() },
					{ modelId: 'gemini-3-flash', remainingFraction: 0.8, resetTime: new Date(Date.now() + 2 * 3600 * 1000).toISOString() },
				],
			});
		}
		if (url.includes('api.anthropic.com/api/oauth/usage')) {
			return upstream(200, {
				five_hour: { utilization: 25, resets_at: new Date(Date.now() + 2 * 3600 * 1000).toISOString() },
				seven_day: { utilization: 43, resets_at: new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString() },
			});
		}
		if (url.includes('api.anthropic.com/api/oauth/profile')) {
			return upstream(200, { account: { has_claude_max: true } });
		}
		if (url.includes('api.kimi.com/coding/v1/usages')) {
			return upstream(200, { limits: [{ name: 'Weekly limit', used: 20, limit: 100, reset_in: 2.2 * 3600 }] });
		}
		if (url.includes('cli-chat-proxy.grok.com/v1/billing')) {
			if (url.includes('format=credits')) return upstream(200, { config: { creditUsagePercent: 35, currentPeriod: { end: new Date(Date.now() + 4 * 86400000).toISOString() } } });
			return upstream(200, { config: { monthlyLimit: { val: 1000 }, used: { val: 250 }, currentPeriod: { end: new Date(Date.now() + 10 * 86400000).toISOString() } } });
		}
		if (url === 'https://api.x.ai/v1/me') return upstream(200, { sub: 'user-1', name: 'xai-demo' });
		if (url === 'https://api.x.ai/v1/chat/completions') return upstream(200, { id: 'chatcmpl-mock', choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }], usage: { total_tokens: 2 } });
		return upstream(404, 'no probe for this upstream in the mock');
	}

	const server = createServer((req, res) => {
		const json = (status, payload) => {
			res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'x-cpa-version': '6.0.0-mock' });
			res.end(JSON.stringify(payload));
		};
		const key = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
		if (req.url === '/') return json(200, { endpoints: ['/v1/chat/completions', '/v0/management'], message: 'CLI Proxy API Server' });
		if (req.url === '/v0/management/usage-statistics-enabled') {
			if (req.method === 'PUT') {
				if (key !== managementKey) return json(401, { error: 'invalid management key' });
				return readBody(req).then((raw) => {
					try {
						usageStatsEnabled = JSON.parse(raw || '{}').value === true;
						json(200, { 'usage-statistics-enabled': usageStatsEnabled });
					} catch {
						json(400, { error: 'invalid body' });
					}
				});
			}
			if (key !== managementKey) {
				badKeyAttempts.count += 1;
				return json(401, { error: 'missing management key' });
			}
			return json(200, { 'usage-statistics-enabled': usageStatsEnabled, logging: true });
		}
		if (req.url.startsWith('/v0/management/auth-files/models')) {
			if (key !== managementKey) return json(401, { error: 'invalid management key' });
			const name = new URL(req.url, 'http://x').searchParams.get('name') ?? '';
			return json(200, { models: (accountModels[name] ?? []).map((id) => ({ id })) });
		}
		if (req.url.startsWith('/v0/management/usage-queue')) {
			if (key !== managementKey) return json(401, { error: 'invalid management key' });
			const records = usageQueue;
			usageQueue = [];
			return json(200, records);
		}
		if (req.url === '/v0/management/auth-files') {
			if (key !== managementKey) return json(401, { error: 'invalid management key' });
			return json(200, authFiles);
		}
		if (req.url === '/v0/management/api-call' && req.method === 'POST') {
			if (key !== managementKey) return json(401, { error: 'invalid management key' });
			return readBody(req).then((raw) => {
				try {
					json(200, handleApiCall(JSON.parse(raw ?? '{}')));
				} catch (error) {
					json(500, { error: String(error) });
				}
			});
		}
		json(404, { error: 'not found' });
	});

	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();
	const base = `http://127.0.0.1:${port}`;

	return {
		base,
		key: managementKey,
		apiCalls,
		badKeyAttempts,
		pushUsage(records) {
			usageQueue.push(...records);
		},
		setUsageStats(value) {
			usageStatsEnabled = value;
		},
		/** 覆写某个上游 URL 的返回：`override(url, (body) => ({status_code, body}))`。 */
		override(url, fn) {
			overrides.set(url, fn);
		},
		clearOverrides() {
			overrides.clear();
		},
		close() {
			// 全局 fetch（undici）会保留 keep-alive 连接；不主动断开会让 server.close() 等到超时
			server.closeAllConnections?.();
			return new Promise((resolve) => server.close(() => resolve()));
		},
	};
}

function readBody(req) {
	return new Promise((resolve) => {
		let raw = '';
		req.on('data', (chunk) => {
			raw += chunk;
		});
		req.on('end', () => resolve(raw));
	});
}

module.exports = { createMockCpa };
