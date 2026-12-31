'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createProviderAccess, encodeTarget, ENCODED_PATH } = require('../lib/provider-access');
const { joinUrl } = require('./fake-provider-http');
const A = require('../lib/adapters');

/** 复刻宿主的拼接：base 结尾不是 /v1 就补一个，再接 path。 */
const hostUrl = (request) => joinUrl(request.baseUrlOverride, request.path);

/**
 * 宿主真正发出去的请求目标。fragment 不会随请求发出（这正是编码能生效的原因），
 * 所以这里按 URL 语义把它去掉再看 path/query。
 */
const requestTarget = (request) => {
	const url = new URL(hostUrl(request));
	return `${url.origin}${url.pathname}${url.search}`;
};

test('账本地址编码：宿主补 /v1 的规则不会污染真实路径', () => {
	// New API 的账本在 /api/... 上：如果直接把 origin 当 baseUrlOverride，宿主会拼成
	// <origin>/v1/api/user/self（真站点 404），所以这里断言编码后请求的正是原地址。
	const cases = [
		['https://relay.example.com', '/api/user/self', {}, 'https://relay.example.com/api/user/self'],
		['https://relay.example.com', '/api/usage/token/', {}, 'https://relay.example.com/api/usage/token/'],
		['http://127.0.0.1:8080', '/user/balance', {}, 'http://127.0.0.1:8080/user/balance'],
		['https://relay.example.com', '/v1/usage', {}, 'https://relay.example.com/v1/usage'],
		['https://relay.example.com', '/api/log/self/stat', { type: 2, start_timestamp: 100, end_timestamp: 200 }, 'https://relay.example.com/api/log/self/stat?type=2&start_timestamp=100&end_timestamp=200'],
	];
	for (const [origin, path, params, expected] of cases) {
		const encoded = encodeTarget(origin, path, params);
		assert.equal(encoded.path, ENCODED_PATH);
		assert.equal(requestTarget(encoded), expected, `${origin}${path} 应请求到原地址`);
	}
});

test('账本地址编码：宿主的 Authorization / 超时仍然生效（插件不接触 key）', async () => {
	const calls = [];
	const providerHttp = {
		describe: () => ({ id: 'p1', name: '中转', apiUrl: 'https://relay.example.com/v1', baseUrl: 'https://relay.example.com/v1', hasCredentials: true }),
		request: async (providerId, request) => {
			calls.push({ providerId, request });
			return { statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, data: { quota: 1 } })) };
		},
	};
	const auth = createProviderAccess(providerHttp).auth('p1');
	const result = await A.getJson('https://relay.example.com', '/api/user/self', auth, {});
	assert.equal(result.status, 200);
	assert.deepEqual(result.body, { success: true, data: { quota: 1 } });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].providerId, 'p1');
	assert.equal(calls[0].request.method, 'GET');
	assert.equal(calls[0].request.timeoutMs, 15_000);
	assert.equal(requestTarget(calls[0].request), 'https://relay.example.com/api/user/self');
	// 插件侧发出的东西里不能出现 key（它根本没有 key）
	assert.equal(JSON.stringify(calls[0].request).includes('sk-'), false);
});

test('getJson：宿主代发超时 / 不可达 映射成与直连一致的错误码', async () => {
	const withError = (error) => ({
		describe: () => ({ id: 'p1', name: 'x', apiUrl: 'https://relay.example.com/v1', hasCredentials: true }),
		request: async () => {
			throw error;
		},
	});

	const timeoutErr = new Error('provider request timeout');
	await assert.rejects(A.getJson('https://relay.example.com', '/api/user/self', createProviderAccess(withError(timeoutErr)).auth('p1')), (error) => error.code === 'timeout');
	const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
	await assert.rejects(A.getJson('https://relay.example.com', '/api/user/self', createProviderAccess(withError(abortErr)).auth('p1')), (error) => error.code === 'timeout');
	const gone = new Error('provider "p1" is not available (missing, disabled, or incomplete credentials)');
	await assert.rejects(A.getJson('https://relay.example.com', '/api/user/self', createProviderAccess(withError(gone)).auth('p1')), (error) => error.code === 'unreachable');
});

test('getJson：直连（手动站点的 apiKey 字符串）行为不变', async (t) => {
	const { createSub2 } = require('./mock-sites');
	const site = await createSub2();
	t.after(() => site.close());
	const result = await A.getJson(site.origin, '/v1/usage', 'sk-manual-1111');
	assert.equal(result.status, 200);
	assert.equal(typeof result.body, 'object');
});

test('createProviderAccess：宿主没给 providerHttp 时安静降级（不抛、不崩）', () => {
	const access = createProviderAccess(undefined);
	assert.equal(access.describe('p1'), null);
	assert.equal(access.auth('p1'), null);
	assert.equal(access.available, false);

	const throwing = createProviderAccess({
		describe: () => {
			throw new Error('host exploded');
		},
		request: async () => ({}),
	});
	assert.equal(throwing.describe('p1'), null, '宿主抛错也只当没有');
	assert.equal(throwing.auth('p1'), null);
});

test('createProviderAccess：描述只透出元信息，缺凭据不给代发器', () => {
	const access = createProviderAccess({
		describe: (id) => {
			if (id === 'p1') {
				return { id: 'p1', name: '中转', type: 'openai', protocol: 'openai', apiUrl: 'https://relay.example.com/v1', baseUrl: 'https://relay.example.com/v1', hasCredentials: true, apiKey: 'sk-should-not-leak' };
			}
			if (id === 'p2') return { id: 'p2', name: '没 key 的站', apiUrl: 'https://nokey.example.com/v1', hasCredentials: false };
			return null;
		},
		request: async () => ({ statusCode: 200, body: Buffer.from('{}') }),
	});
	const info = access.describe('p1');
	assert.equal(info.hasCredentials, true);
	assert.equal(info.apiUrl, 'https://relay.example.com/v1');
	assert.equal(JSON.stringify(info).includes('sk-should-not-leak'), false, '元信息里不能带 key');
	assert.ok(access.auth('p1'));
	assert.equal(access.auth('p2'), null, '没有凭据的供应商不给代发器');
	assert.equal(access.describe('missing'), null);
});
