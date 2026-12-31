/**
 * 测试用的假宿主 `ctx.providerHttp`（v6）。
 *
 * 刻意复刻 backend-ts/src/modules/plugins/runtime/provider-http.service.ts 的关键行为，
 * 这样测试才能证明「插件经宿主代发确实读得到账本」：
 *
 * - `describe(id)` / `listProviders()` 只给元信息，**不含 apiKey**（provider 缺 apiUrl/apiKey
 *   或 enabled=false 时返回 null，与宿主的 resolveProvider 一致）；
 * - `request(id, { method, path, baseUrlOverride, timeoutMs })` 自己合并
 *   `Authorization: Bearer <apiKey>` 与 provider headers 后发出，插件只拿到
 *   `{ statusCode, headers, body: Buffer }`；
 * - 地址拼接同样是 `root = /\/v1$/i.test(base) ? base : base + '/v1'`，`url = root + path`。
 *
 * 每次请求都记在 `calls` 里，便于断言插件发出去的到底是什么。
 */
'use strict';

const DEFAULT_TIMEOUT_MS = 120_000;

function normalizeBase(raw) {
	return String(raw || '').trim().replace(/\/+$/, '');
}

function normalizePath(raw) {
	const value = String(raw || '').trim();
	if (!value) throw new Error('provider request path must not be empty');
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) throw new Error('provider request path must be relative, not an absolute URL');
	const stripped = value.replace(/^\/+/, '');
	if (!stripped || stripped.includes('..')) throw new Error(`invalid provider request path: ${value}`);
	return `/${stripped}`;
}

function joinUrl(base, path) {
	const root = /\/v1$/i.test(base) ? base : `${base}/v1`;
	return `${root}${path}`;
}

function providerBaseUrl(provider) {
	const apiUrl = normalizeBase(provider?.apiUrl);
	if (!apiUrl) return '';
	if (provider?.protocol === 'openai' || provider?.protocol === 'openai-response') return apiUrl;
	try {
		return new URL(apiUrl).origin;
	} catch {
		return apiUrl;
	}
}

function describeProvider(provider) {
	return {
		id: String(provider.id),
		name: String(provider.name || provider.id),
		type: String(provider.type || 'openai'),
		protocol: String(provider.protocol || 'openai'),
		apiUrl: String(provider.apiUrl || '').trim(),
		baseUrl: providerBaseUrl(provider),
		hasCredentials: Boolean(String(provider.apiUrl || '').trim() && String(provider.apiKey || '').trim()),
	};
}

/**
 * @param {Record<string, { name?: string, apiUrl: string, apiKey: string, enabled?: boolean, protocol?: string, type?: string, headers?: Record<string,string> }>} providers
 */
function createFakeProviderHttp(providers = {}, options = {}) {
	const store = {};
	for (const [id, value] of Object.entries(providers ?? {})) {
		if (value === null || typeof value !== 'object') continue;
		store[id] = { ...value, id };
	}
	const calls = [];
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;

	function resolve(providerId) {
		const id = String(providerId || '').trim();
		const provider = store[id];
		if (!provider || provider.enabled === false) return null;
		if (!String(provider.apiUrl || '').trim() || !String(provider.apiKey || '').trim()) return null;
		return provider;
	}

	return {
		calls,
		listProviders: () =>
			Object.values(store)
				.filter((provider) => provider.enabled !== false)
				.map((provider) => describeProvider(provider)),
		describe(providerId) {
			const provider = resolve(providerId);
			return provider ? describeProvider(provider) : null;
		},
		async request(providerId, request) {
			const provider = resolve(providerId);
			if (!provider) throw new Error(`provider "${providerId}" is not available (missing, disabled, or incomplete credentials)`);
			const path = normalizePath(request.path);
			const base = normalizeBase(request.baseUrlOverride || providerBaseUrl(provider));
			const url = joinUrl(base, path);
			calls.push({ providerId, url, method: request.method, path: request.path, baseUrlOverride: request.baseUrlOverride });

			const controller = new AbortController();
			const timeoutMs = Number(request.timeoutMs) > 0 ? Number(request.timeoutMs) : DEFAULT_TIMEOUT_MS;
			const timer = setTimeout(() => controller.abort(new Error('provider request timeout')), timeoutMs);
			if (typeof timer.unref === 'function') timer.unref();
			try {
				const headers = { Accept: 'application/json', ...(provider.headers || {}), ...(request.headers || {}) };
				headers.Authorization = `Bearer ${String(provider.apiKey).trim().replace(/^Bearer\s+/i, '')}`;
				if (request.contentType) headers['Content-Type'] = request.contentType;
				const response = await fetchImpl(url, { method: request.method, headers, body: request.body, signal: controller.signal });
				return {
					statusCode: response.status,
					headers: Object.fromEntries(response.headers.entries()),
					body: Buffer.from(await response.arrayBuffer()),
				};
			} finally {
				clearTimeout(timer);
			}
		},
	};
}

module.exports = { createFakeProviderHttp, joinUrl, normalizePath, normalizeBase, providerBaseUrl };
