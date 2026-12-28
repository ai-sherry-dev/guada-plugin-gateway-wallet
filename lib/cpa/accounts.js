/**
 * 账号级额度查询：对 CPA 的每个 auth-file 按厂商走对应的上游额度接口。
 *
 * 上游探测全部经 CPA 的 `POST /v0/management/api-call` 转发（`$TOKEN$` 替换为账号 token），
 * 所以管理密钥永远不离开 CPA。并发走有界池——几十个 auth file 不能变成几十个并发上游请求。
 */
'use strict';

const {
	text,
	firstText,
	numberOrNull,
	flagOf,
	baseKey,
	normalizeProvider,
	extractPlan,
	codexAccountId,
	codexPlanFromEntry,
	getPath,
	pooledAll,
} = require('./util');
const { apiCall, unwrapApiCall, unwrapNestedPayload, codeError, serializeError, listAuthFiles, loadAccountModelList, usageStatsEnabledFor, agEndpointByBase } = require('./cpa-client');
const parsers = require('./parsers');

const UPSTREAM = {
	codexUsage: 'https://chatgpt.com/backend-api/wham/usage',
	claudeProfile: 'https://api.anthropic.com/api/oauth/profile',
	claudeUsage: 'https://api.anthropic.com/api/oauth/usage',
	// 订阅端点由 daily Cloud Code host 提供，与官方管理中心实现一致。
	googleLoad: 'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
	googleQuota: 'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota',
	antigravityModels: [
		'https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
		'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
	],
	// daily/sandbox host 现在只返回 "Claude and GPT models" 组；cloudcode-pa 仍服务 Gemini 组。
	// 先查它，让干净的组级桶赢过按模型的兜底。
	antigravityQuota: [
		'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
		'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
		'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary',
	],
	kimiUsage: 'https://api.kimi.com/coding/v1/usages',
	xaiBillingWeekly: 'https://cli-chat-proxy.grok.com/v1/billing?format=credits',
	xaiBillingMonthly: 'https://cli-chat-proxy.grok.com/v1/billing',
	xaiMe: 'https://api.x.ai/v1/me',
	xaiChat: 'https://api.x.ai/v1/chat/completions',
	xaiPaidHealthModel: 'grok-4.5',
};
const AG_META = { ideType: 'ANTIGRAVITY', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' };
const GEMINI_META = { ideType: 'IDE_UNSPECIFIED', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' };
const ACCOUNT_PROBE_CONCURRENCY = 5;

/** `${baseKey}\0${auth_index}` → 上次成功解析出的套餐。 */
const planByAccountKey = new Map();

/** 一个 auth-file 的显示名——必须与账本的名字解析保持一致（pollUsageEvents 把队列记录归到同一个名字）。 */
function accountDisplayName(entry) {
	return firstText(entry.label, entry.email, entry.account_email, entry.name, entry.id, firstText(entry.auth_index, entry.authIndex), 'unknown');
}

function googleHeaders(metadata) {
	const headers = {
		Authorization: 'Bearer $TOKEN$',
		'Content-Type': 'application/json',
	};
	if (metadata !== undefined) {
		headers['User-Agent'] = 'google-api-nodejs-client/9.15.1';
		headers['X-Goog-Api-Client'] = 'google-cloud-sdk vscode_cloudshelleditor/0.1';
		headers['Client-Metadata'] = JSON.stringify(metadata);
	}
	return headers;
}

async function loadCodeAssist(instance, authIndex, metadata, projectID) {
	const request = { metadata };
	if (projectID !== '') request.cloudaicompanionProject = projectID;
	const headers =
		metadata?.ideType === 'ANTIGRAVITY'
			? {
					Authorization: 'Bearer $TOKEN$',
					'Content-Type': 'application/json',
					'User-Agent': 'antigravity/cli/1.0.13 (aidev_client; os_type=darwin; arch=arm64)',
				}
			: googleHeaders(metadata);
	const rawBody = unwrapApiCall(
		await apiCall(instance, {
			auth_index: authIndex,
			method: 'POST',
			url: UPSTREAM.googleLoad,
			header: headers,
			data: JSON.stringify(request),
		}),
	);
	const body = unwrapNestedPayload(rawBody);
	const record = body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {};
	const project = record.cloudaicompanionProject ?? record.cloudaicompanion_project;
	return {
		body: record,
		projectID: typeof project === 'object' && project !== null ? firstText(project.id) : firstText(project),
	};
}

/**
 * 付费 Grok 账号不暴露免费档的计费计数。官方管理中心把 `grok-4.5` ping 成功视为健康额度，
 * 这里同样让账号保持可见且为绿色，而不是标成不支持/错误。
 */
async function queryXaiPaidHealth(instance, authIndex, headers) {
	const [profileResult, chatResult] = await Promise.allSettled([
		apiCall(
			instance,
			{
				auth_index: authIndex,
				method: 'GET',
				url: UPSTREAM.xaiMe,
				header: { Authorization: 'Bearer $TOKEN$', accept: 'application/json' },
			},
			15_000,
		),
		apiCall(
			instance,
			{
				auth_index: authIndex,
				method: 'POST',
				url: UPSTREAM.xaiChat,
				header: { ...headers, 'Content-Type': 'application/json' },
				data: JSON.stringify({
					model: UPSTREAM.xaiPaidHealthModel,
					messages: [{ role: 'user', content: 'ping' }],
					max_tokens: 1,
					stream: false,
				}),
			},
			15_000,
		),
	]);
	if (chatResult.status === 'rejected') throw chatResult.reason;
	unwrapApiCall(chatResult.value);
	// profile 只用于诊断，付费账号健康并不需要它；有的厂商授权 chat 但隐藏 /v1/me。
	if (profileResult.status === 'fulfilled') {
		try {
			unwrapApiCall(profileResult.value);
		} catch {
			/* 可选 */
		}
	}
	return parsers.windowRow({ id: 'xai:paid-health', windowType: 'health', usedPercent: 0, remainingPercent: 100, resetAt: null });
}

async function queryAccount(instance, entry) {
	const provider = normalizeProvider(firstText(entry.provider, entry.type));
	const authIndex = firstText(entry.auth_index, entry.authIndex);
	const planKey = authIndex === '' ? '' : `${baseKey(instance.baseURL)}\u0000${authIndex}`;
	const account = {
		name: accountDisplayName(entry),
		provider,
		authIndex,
		modelList: null,
		status: firstText(entry.status),
		statusMessage: firstText(entry.status_message, entry.statusMessage),
		disabled: entry.disabled === true || entry.disabled === 'true',
		unavailable: entry.unavailable === true || entry.unavailable === 'true',
		recent: parsers.parseRecentRequests(entry),
		plan: extractPlan(entry) || codexPlanFromEntry(entry) || (planKey !== '' ? planByAccountKey.get(planKey) ?? '' : ''),
		windows: [],
		error: null,
	};
	// CPA 把哪些模型路由到该账号——最权威的过滤信号。用该账号所属实例的管理密钥读取；
	// 失败只意味着该账号退回到按厂商名过滤。
	account.modelList = await loadAccountModelList(instance, entry);
	const rememberPlan = () => {
		if (planKey !== '' && account.plan !== '') planByAccountKey.set(planKey, account.plan);
	};
	if (authIndex === '') {
		account.error = serializeError(codeError('missing_auth_index', 'missing auth_index'));
		return account;
	}
	try {
		if (provider === 'codex') {
			// 找不到 id 不致命：有些 CPA 部署在服务端绑定了账号，不带 Chatgpt-Account-Id 头试一次，
			// 让上游拒绝作为账号错误浮出来。
			const accountID = codexAccountId(entry);
			const usageHeaders = {
				Authorization: 'Bearer $TOKEN$',
				'Content-Type': 'application/json',
				'User-Agent': 'codex_cli_rs/0.76.0 (Debian 13.0.0; x86_64) WindowsTerminal',
			};
			if (accountID !== '') usageHeaders['Chatgpt-Account-Id'] = accountID;
			const body = unwrapNestedPayload(
				unwrapApiCall(
					await apiCall(instance, {
						auth_index: authIndex,
						method: 'GET',
						url: UPSTREAM.codexUsage,
						header: usageHeaders,
					}),
				),
			);
			account.windows = parsers.parseCodexWindows(body);
			account.plan = extractPlan(body) || account.plan;
		} else if (provider === 'claude') {
			const [usageResult, profileResult] = await Promise.allSettled([
				apiCall(instance, {
					auth_index: authIndex,
					method: 'GET',
					url: UPSTREAM.claudeUsage,
					header: { Authorization: 'Bearer $TOKEN$', 'Content-Type': 'application/json', 'anthropic-beta': 'oauth-2025-04-20' },
				}),
				apiCall(instance, {
					auth_index: authIndex,
					method: 'GET',
					url: UPSTREAM.claudeProfile,
					header: { Authorization: 'Bearer $TOKEN$', 'Content-Type': 'application/json', 'anthropic-beta': 'oauth-2025-04-20' },
				}),
			]);
			if (usageResult.status === 'rejected') throw usageResult.reason;
			account.windows = parsers.parseClaudeRows(unwrapNestedPayload(unwrapApiCall(usageResult.value)));
			if (profileResult.status === 'fulfilled') {
				const profileStatus = numberOrNull(profileResult.value?.status_code ?? profileResult.value?.statusCode) ?? 0;
				if (profileStatus >= 200 && profileStatus < 300) {
					try {
						const profile = unwrapApiCall(profileResult.value);
						const hasMax = flagOf(getPath(profile, ['account', 'has_claude_max']));
						const hasPro = flagOf(getPath(profile, ['account', 'has_claude_pro']));
						const organizationType = text(getPath(profile, ['organization', 'organization_type'])).toLowerCase();
						const subscriptionStatus = text(getPath(profile, ['organization', 'subscription_status'])).toLowerCase();
						const profilePlan =
							hasMax === true
								? 'plan_max'
								: hasPro === true
									? 'plan_pro'
									: organizationType === 'claude_team' && subscriptionStatus === 'active'
										? 'plan_team'
										: hasMax === false && hasPro === false
											? 'plan_free'
											: '';
						account.plan = profilePlan || extractPlan(profile) || account.plan;
					} catch {
						/* usage 是权威数据；畸形的 profile 不能把它藏起来 */
					}
				}
			}
		} else if (provider === 'antigravity') {
			let projectID = firstText(
				entry.project_id,
				entry.projectId,
				getPath(entry, ['metadata', 'project_id']),
				getPath(entry, ['metadata', 'projectId']),
				getPath(entry, ['attributes', 'project_id']),
				getPath(entry, ['attributes', 'projectId']),
				getPath(entry, ['attributes', 'gemini_virtual_project']),
			);
			let optionalTierPromise = null;
			if (projectID === '') {
				const loaded = await loadCodeAssist(instance, authIndex, AG_META, '');
				projectID = loaded.projectID;
				account.plan = extractPlan(loaded.body) || account.plan;
			} else if (account.plan === '') {
				// auth-file 常有 project ID 但没有订阅档位。机会性地加载它；
				// 额度抓取必须在这个可选查询进行的同时继续。对齐官方订阅请求：
				// tier 端点只需要 Antigravity metadata，不需要额度 project id。
				optionalTierPromise = loadCodeAssist(instance, authIndex, AG_META, '')
					.then((loaded) => extractPlan(loaded.body))
					.catch(() => '');
			}
			if (projectID === '') {
				account.error = serializeError(codeError('missing_project_id', 'missing project_id'));
				return account;
			}
			// 可选的订阅档位查询与额度抓取并行；返回前收口，保证 RPC 快照里带上它。
			const finish = async () => {
				if (optionalTierPromise !== null) account.plan = account.plan || (await optionalTierPromise);
				rememberPlan();
				return account;
			};
			let lastError = null;
			const agCacheKey = baseKey(instance.baseURL);
			const agUrls = [...UPSTREAM.antigravityQuota, ...UPSTREAM.antigravityModels];
			const agPreferred = agEndpointByBase.get(agCacheKey);
			const agOrdered = agPreferred === undefined ? agUrls : [agPreferred, ...agUrls.filter((url) => url !== agPreferred)];
			let partialSummary = null;
			for (const url of agOrdered) {
				if (partialSummary !== null && !url.includes('retrieveUserQuotaSummary')) continue;
				try {
					const summaryEndpoint = url.includes('retrieveUserQuotaSummary');
					const body = unwrapNestedPayload(
						unwrapApiCall(
							await apiCall(instance, {
								auth_index: authIndex,
								method: 'POST',
								url,
								header: {
									Authorization: 'Bearer $TOKEN$',
									'Content-Type': 'application/json',
									'User-Agent': summaryEndpoint ? 'antigravity/cli/1.0.13 (aidev_client; os_type=darwin; arch=arm64)' : 'antigravity/1.11.5 windows/amd64',
								},
								data: JSON.stringify({ project: projectID }),
							}),
						),
					);
					account.plan = extractPlan(body) || account.plan;
					const summaryRows = summaryEndpoint ? parsers.antigravitySummaryRows(body) : [];
					if (summaryRows.length > 0) {
						const hasGemini = summaryRows.some((r) => r.groupId === 'gemini' || r.prefixes?.includes('gemini'));
						if (hasGemini) {
							account.windows = summaryRows;
							agEndpointByBase.set(agCacheKey, url);
							return finish();
						}
						// 部分区域 host（daily/sandbox）丢掉了 Gemini 组，而 cloudcode-pa 仍服务它。
						// 接受无 Gemini 的结果前继续探测其它 summary host。
						if (partialSummary === null) partialSummary = { rows: summaryRows, url };
						continue;
					}
					const modelRows = parsers.antigravityModelRows(body);
					if (modelRows.length > 0) {
						account.windows = modelRows;
						agEndpointByBase.set(agCacheKey, url);
						return finish();
					}
				} catch (error) {
					lastError = error;
				}
			}
			if (partialSummary !== null) {
				account.windows = partialSummary.rows;
				agEndpointByBase.set(agCacheKey, partialSummary.url);
				rememberPlan();
				// 没有 summary host 暴露 Gemini 组。retrieveUserQuota 仍带按模型的 Gemini 桶；
				// 把它们折成一条组级行，而不是每个模型渲染一行。
				try {
					const gemBody = unwrapNestedPayload(
						unwrapApiCall(
							await apiCall(instance, {
								auth_index: authIndex,
								method: 'POST',
								url: UPSTREAM.googleQuota,
								header: {
									Authorization: 'Bearer $TOKEN$',
									'Content-Type': 'application/json',
									'User-Agent': 'antigravity/cli/1.0.13 (aidev_client; os_type=darwin; arch=arm64)',
								},
								data: JSON.stringify({ project: projectID }),
							}),
						),
					);
					const gemRows = parsers.geminiGroupFallbackRows(gemBody);
					if (gemRows.length > 0) account.windows = [...partialSummary.rows, ...gemRows];
				} catch {
					/* 补充的 Gemini 额度读取是尽力而为 */
				}
				return finish();
			}
			throw lastError ?? codeError('upstream', 'no Antigravity quota endpoint answered');
		} else if (provider === 'gemini-cli' || provider === 'gemini') {
			let projectID = firstText(
				entry.project_id,
				entry.projectId,
				getPath(entry, ['metadata', 'project_id']),
				getPath(entry, ['metadata', 'projectId']),
				getPath(entry, ['attributes', 'project_id']),
				getPath(entry, ['attributes', 'projectId']),
				getPath(entry, ['attributes', 'gemini_virtual_project']),
			);
			if (projectID === '') {
				const loaded = await loadCodeAssist(instance, authIndex, GEMINI_META, '');
				projectID = loaded.projectID;
			}
			if (projectID === '') {
				account.error = serializeError(codeError('missing_project_id', 'missing project_id'));
				return account;
			}
			account.windows = parsers.geminiBucketRows(
				unwrapNestedPayload(
					unwrapApiCall(
						await apiCall(instance, {
							auth_index: authIndex,
							method: 'POST',
							url: UPSTREAM.googleQuota,
							header: googleHeaders({ ...GEMINI_META, duetProject: projectID }),
							data: JSON.stringify({ project: projectID }),
						}),
					),
				),
			);
		} else if (provider === 'kimi') {
			const body = unwrapNestedPayload(
				unwrapApiCall(
					await apiCall(instance, {
						auth_index: authIndex,
						method: 'GET',
						url: UPSTREAM.kimiUsage,
						header: { Authorization: 'Bearer $TOKEN$' },
					}),
				),
			);
			account.windows = parsers.parseKimiRows(body);
		} else if (provider === 'xai') {
			const headers = {
				Authorization: 'Bearer $TOKEN$',
				'x-xai-token-auth': 'xai-grok-cli',
				'x-grok-client-version': '0.2.91',
				accept: '*/*',
				'user-agent': 'grok-pager/0.2.91 grok-shell/0.2.91 (windows; amd64)',
			};
			const userId = firstText(entry.sub, entry.subject, entry.user_id, entry.userId, getPath(entry, ['metadata', 'sub']), getPath(entry, ['metadata', 'user_id']), getPath(entry, ['attributes', 'sub']));
			if (userId !== '') headers['x-userid'] = userId;
			const [weeklyResult, monthlyResult] = await Promise.allSettled([
				apiCall(instance, { auth_index: authIndex, method: 'GET', url: UPSTREAM.xaiBillingWeekly, header: headers }),
				apiCall(instance, { auth_index: authIndex, method: 'GET', url: UPSTREAM.xaiBillingMonthly, header: headers }),
			]);
			const rows = new Map();
			const addBillingRows = (result, periodType) => {
				if (result.status !== 'fulfilled') return;
				try {
					for (const row of parsers.parseXaiRows(unwrapNestedPayload(unwrapApiCall(result.value)), periodType)) rows.set(row.id, row);
				} catch {
					/* 401/空的计费响应落到付费健康检查 */
				}
			};
			addBillingRows(weeklyResult, 'weekly');
			addBillingRows(monthlyResult, 'monthly');
			account.windows = [...rows.values()];
			if (account.windows.length === 0) {
				try {
					account.windows = [await queryXaiPaidHealth(instance, authIndex, headers)];
					account.plan = account.plan || 'paid';
				} catch (healthError) {
					if (weeklyResult.status === 'rejected' && monthlyResult.status === 'rejected') throw weeklyResult.reason ?? healthError;
				}
			}
		}
		// 其它 CPA 厂商即便上游没有额度接口，也会带账号状态和近期请求桶出现。
	} catch (error) {
		account.error = serializeError(error);
	}
	rememberPlan();
	return account;
}

/**
 * 刷新一个实例：auth-files → （尽力）弹用量队列 → 有界并发查每个账号。
 * `hooks.pollUsage(instance, entries)` 可选；用量记账绝不能打断额度刷新。
 */
async function refreshInstance(instance, hooks = {}) {
	if (instance.managementKey === '') {
		return { state: 'nokey', error: serializeError(codeError('nokey', 'management key not configured')), accounts: [], fetchedAt: Date.now(), usageStatsEnabled: null };
	}
	const entries = await listAuthFiles(instance);
	let usageStatsEnabled = null;
	try {
		usageStatsEnabled = await usageStatsEnabledFor(instance, baseKey(instance.baseURL));
		if (usageStatsEnabled !== false && typeof hooks.pollUsage === 'function') await hooks.pollUsage(instance, entries);
	} catch {
		/* 用量记账绝不能打断额度刷新 */
	}
	const accounts = await pooledAll(entries, ACCOUNT_PROBE_CONCURRENCY, (entry) => queryAccount(instance, entry));
	return { state: 'ok', error: null, accounts, fetchedAt: Date.now(), usageStatsEnabled };
}

/** 测试用：清空模块级缓存。 */
function resetCaches() {
	planByAccountKey.clear();
}

module.exports = {
	UPSTREAM,
	AG_META,
	GEMINI_META,
	ACCOUNT_PROBE_CONCURRENCY,
	accountDisplayName,
	queryAccount,
	refreshInstance,
	resetCaches,
};
