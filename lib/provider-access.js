/**
 * 宿主供应商访问（PluginApi v6）。
 *
 * v5 用 `api.getProviderCredentials(id)` 直接拿宿主供应商的 apiKey，再自己带
 * `Authorization: Bearer <key>` 去读账本。v6 **不向插件暴露 apiKey**，只给两件事：
 *
 *   ctx.providerHttp.describe(id)   → { id, name, apiUrl, hasCredentials }（不含 key）
 *   ctx.providerHttp.request(id, { method, path, baseUrlOverride, timeoutMs })
 *                                  → { statusCode, headers, body: Buffer }
 *
 * 这里把这两件事包成服务层要的样子：
 *
 *   describe(id)  → 元信息或 null（永远不抛）
 *   auth(id)      → 宿主代发器 { request(origin, path, params) } 或 null
 *
 * 代发器交给 adapters.getJson 用：调用方仍然只说「哪个 origin、哪个路径、什么参数」，
 * Authorization 由宿主在发送前合并，插件进程里始终没有明文 key。
 */
'use strict';

/** 与 adapters 的 TIMEOUT_MS 保持一致（账本接口都是小请求）。 */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * 宿主拼接请求地址的规则（backend-ts/src/modules/plugins/runtime/provider-http.service.ts）：
 *
 *     root = /\/v1$/i.test(base) ? base : `${base}/v1`
 *     url  = root + path
 *
 * 也就是 base 结尾不是 `/v1` 就**一定**插一个 `/v1`。而本插件的账本接口都在 `/api/...`、
 * `/user/balance`、`/v1/usage` 上，直接传面板 origin 会被拼成
 * `<origin>/v1/api/user/self`（真站点一律 404），余额就再也读不到了。
 *
 * 所以把「目标地址」整体放进 baseUrlOverride，并让它的结尾是 `/v1` —— 放在 fragment 里：
 * fragment 不会随请求发出，只是骗过上面那条 `/v1` 判断。再给一个只存在于 fragment 里的
 * path 交给宿主拼接：
 *
 *     baseUrlOverride = "https://relay.example.com/api/user/self?type=2#/v1"
 *     path            = "/ledger"
 *     → fetch("https://relay.example.com/api/user/self?type=2#/v1/ledger")
 *     → 实际请求 GET /api/user/self?type=2
 *
 * 宿主的 Authorization 合并、超时、响应大小限制照旧生效。
 */
const ENCODED_PATH = '/ledger';

/** 把「origin + path + 查询参数」编码成宿主能还原的 baseUrlOverride。 */
function encodeTarget(origin, path, params) {
	let target;
	try {
		target = new URL(path, origin);
	} catch {
		return null;
	}
	for (const [key, value] of Object.entries(params ?? {})) target.searchParams.set(key, String(value));
	target.hash = '/v1';
	return { baseUrlOverride: target.href, path: ENCODED_PATH };
}

/** 宿主代发器：一次调用 = 一个 GET，Authorization 由宿主补。 */
function createSender(providerHttp, providerId) {
	return {
		providerId,
		async request(origin, path, params) {
			const encoded = encodeTarget(origin, path, params);
			if (encoded === null) throw new Error(`gateway-wallet: invalid ledger target ${origin}${path}`);
			const response = await providerHttp.request(providerId, {
				method: 'GET',
				path: encoded.path,
				baseUrlOverride: encoded.baseUrlOverride,
				timeoutMs: REQUEST_TIMEOUT_MS,
			});
			return {
				statusCode: Number(response?.statusCode ?? 0),
				headers: response?.headers ?? {},
				body: response?.body,
			};
		},
	};
}

/**
 * 包一层 ctx.providerHttp。宿主没提供（未声明 permissions: ["net"]、老宿主）时，
 * describe 一律返回 null、auth 一律返回 null —— 与 v5 「拿不到凭据」的表现一致。
 */
function createProviderAccess(providerHttp) {
	const http = providerHttp !== null && typeof providerHttp === 'object' && typeof providerHttp.describe === 'function' ? providerHttp : null;
	const canRequest = http !== null && typeof http.request === 'function';

	/** 供应商元信息（不含 key）。找不到 / 停用 / 没凭据都返回 null 或 false。 */
	function describe(providerId) {
		const id = typeof providerId === 'string' ? providerId.trim() : '';
		if (id === '' || http === null) return null;
		let info;
		try {
			info = http.describe(id);
		} catch {
			return null;
		}
		if (info === null || typeof info !== 'object') return null;
		return {
			id: typeof info.id === 'string' && info.id !== '' ? info.id : id,
			name: typeof info.name === 'string' ? info.name : '',
			apiUrl: typeof info.apiUrl === 'string' ? info.apiUrl : '',
			hasCredentials: info.hasCredentials === true,
			// 宿主 v6 起会带脱敏尾号（sk-••••abcd）；老宿主没有这个字段 → null，前端自动留空
			keyHint: typeof info.keyHint === 'string' && info.keyHint !== '' ? info.keyHint : null,
		};
	}

	/** 宿主代发器；供应商不可用时返回 null（调用方按 no-credential 记账）。 */
	function auth(providerId) {
		if (!canRequest) return null;
		const info = describe(providerId);
		if (info === null || info.hasCredentials !== true) return null;
		return createSender(http, info.id);
	}

	return {
		describe,
		auth,
		get available() {
			return canRequest;
		},
	};
}

module.exports = { createProviderAccess, encodeTarget, ENCODED_PATH, REQUEST_TIMEOUT_MS };
