'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');

const { createMockCpa } = require('./mock-cpa');
const C = require('../../lib/cpa/cpa-client');

/** 普通 OpenAI 兼容服务：管理路由 404、无 CPA 签名头。 */
async function createPlainServer() {
	const server = createServer((req, res) => {
		if (req.url === '/v1/chat/completions') {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			return res.end(JSON.stringify({ ok: true }));
		}
		res.writeHead(404, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ error: 'not found' }));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return { base: `http://127.0.0.1:${server.address().port}`, close: () => closeServer(server) };
}

function closeServer(server) {
	server.closeAllConnections?.();
	return new Promise((r) => server.close(() => r()));
}

/** 永远挂起不响应的服务，用来验证超时。 */
async function createHangingServer() {
	const server = createServer(() => {
		/* 永不回复 */
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return { base: `http://127.0.0.1:${server.address().port}`, close: () => closeServer(server) };
}

test('probeCpa：CPA → cpa；普通服务 → no；未监听端口 → unreachable', async (t) => {
	const cpa = await createMockCpa();
	const plain = await createPlainServer();
	t.after(async () => {
		await cpa.close();
		await plain.close();
	});
	assert.equal(await C.probeCpa(cpa.base), 'cpa');
	assert.equal(await C.probeCpa(`${plain.base}`), 'no');
	// 根路径探测就命中，不该再打管理路由触发 CPA 的暴力破解保护
	assert.equal(cpa.badKeyAttempts.count, 0);

	// 找一个没人监听的端口
	const probe = createServer();
	await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
	const { port } = probe.address();
	await new Promise((resolve) => probe.close(() => resolve()));
	assert.equal(await C.probeCpa(`http://127.0.0.1:${port}`), 'unreachable');
});

test('probeCpa 对无签名头、非 404 的含糊响应返回 unknown', async (t) => {
	const server = createServer((req, res) => {
		res.writeHead(200, { 'Content-Type': 'text/html' });
		res.end('<html>welcome</html>');
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => closeServer(server));
	assert.equal(await C.probeCpa(`http://127.0.0.1:${server.address().port}`), 'unknown');
});

test('apiCall / unwrapApiCall：成功、上游非 2xx、空载荷、超时', async (t) => {
	const cpa = await createMockCpa();
	const hang = await createHangingServer();
	t.after(async () => {
		await cpa.close();
		await hang.close();
	});
	const inst = { baseURL: cpa.base, base: cpa.base, managementKey: cpa.key };

	const res = await C.apiCall(inst, { auth_index: 'kimi-1', method: 'GET', url: 'https://api.kimi.com/coding/v1/usages', header: { Authorization: 'Bearer $TOKEN$' } });
	const body = C.unwrapApiCall(res);
	assert.ok(Array.isArray(body.limits));

	// 上游 404 → code=upstream + status
	const missing = await C.apiCall(inst, { auth_index: 'kimi-1', method: 'GET', url: 'https://example.invalid/nope', header: {} });
	assert.throws(() => C.unwrapApiCall(missing), (e) => e.code === 'upstream' && e.status === 404);

	// 401 管理 key 无效 → code=http + status 401
	await assert.rejects(C.apiCall({ ...inst, managementKey: 'wrong' }, { auth_index: 'x', method: 'GET', url: 'https://example.invalid/', header: {} }), (e) => e.code === 'http' && e.status === 401);

	// 空载荷：空串不是对象 → 拒绝；数组是合法上游载荷（与参考实现一致）→ 放行
	assert.throws(() => C.unwrapApiCall({ status_code: 200, body: '' }), (e) => e.code === 'upstream_empty');
	assert.throws(() => C.unwrapApiCall({ status_code: 200, body: null }), (e) => e.code === 'upstream_empty');
	assert.deepEqual(C.unwrapApiCall({ status_code: 200, body: '[]' }), []);

	// 挂起 → timeout：让 api-call 端点本身指向永不响应的服务，用 300ms 上限缩短测试
	await assert.rejects(C.apiCall({ ...inst, base: hang.base }, { auth_index: 'x', method: 'GET', url: 'https://x/', header: {} }, 300), (e) => e.code === 'timeout');
	// 网络不可达 → network
	await assert.rejects(C.apiCall({ ...inst, base: 'http://127.0.0.1:1', managementKey: 'k' }, { url: 'https://x/', header: {} }, 2000), (e) => e.code === 'network');
});

test('unwrapNestedPayload 解开包装层并在特征键处停下', () => {
	assert.deepEqual(C.unwrapNestedPayload({ body: { groups: [] } }), { groups: [] });
	assert.deepEqual(C.unwrapNestedPayload(JSON.stringify({ data: { buckets: [1] } })), { buckets: [1] });
	assert.deepEqual(C.unwrapNestedPayload({ body: { data: { result: { five_hour: { utilization: 1 } } } } }), { five_hour: { utilization: 1 } });
	assert.deepEqual(C.unwrapNestedPayload({ unrelated: true }), { unrelated: true });
	assert.deepEqual(C.unwrapNestedPayload('not json'), 'not json');
	assert.deepEqual(C.unwrapNestedPayload([1, 2]), [1, 2]);
});

test('management 辅助：模型表缓存、usage-statistics 读写、错误序列化', async (t) => {
	const cpa = await createMockCpa();
	t.after(() => cpa.close());
	C.resetCaches();
	const inst = { baseURL: cpa.base, base: cpa.base, managementKey: cpa.key };

	assert.deepEqual(await C.loadAccountModelList(inst, { name: 'codex-demo@example.com' }), ['gpt-5.5', 'gpt-5.5-mini']);
	assert.equal(await C.loadAccountModelList(inst, { name: 'unknown@example.com' }), null);
	assert.equal(await C.loadAccountModelList(inst, {}), null);

	assert.equal(await C.usageStatsEnabledFor(inst, 'k'), true);
	cpa.setUsageStats(false);
	assert.equal(await C.enableUsageStats(inst), undefined);
	assert.equal(await C.usageStatsEnabledFor(inst, 'k'), true);
	assert.equal(await C.usageStatsEnabledFor({ ...inst, managementKey: '' }, 'k2'), null);

	assert.deepEqual(C.serializeError(Object.assign(new Error('boom'), { code: 'http', status: 401 })), { code: 'http', message: 'boom', status: 401 });
	assert.deepEqual(C.serializeError('plain'), { code: 'unknown', message: 'plain' });
	assert.deepEqual(C.serializeError(new Error('bare')), { code: 'unknown', message: 'bare' });
	assert.equal(C.serializeError(null), null);
});
