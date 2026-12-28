<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { createApi, daysText, errorMessage, fmtAgo, fmtMoney, langOf, levelColor, levelText, schemeLabel, type Lang } from './format';
import { useHostTheme } from './theme';
import type { HostProvider, PluginState } from './types';
import SiteDialog from './components/SiteDialog.vue';
import { logoFor } from './logos';

/**
 * 设置页（宿主 `settings` slot）：站点与密钥、阈值、自动发现开关。
 * API Key 只上行不回显——已保存的站点只显示脱敏值，输入框留空提交 = 保留原 Key。
 */
const props = withDefaults(defineProps<{ pluginId?: string; sessionId?: string | null; host?: any }>(), { pluginId: 'gateway-wallet' });

const api = createApi(props.pluginId, props.host || null);
const shared = (window as any).__GuaDaShared__;
const locale = ref<string>(shared?.runtime?.locale ?? '');
watch(
  () => shared?.runtime?.locale,
  (v) => {
    locale.value = v ?? '';
  },
);
const lang = computed<Lang>(() => langOf(locale.value));
const { isDark } = useHostTheme();

const state = ref<PluginState | null>(null);
const busy = ref(false);
const error = ref('');
const notice = ref('');
const now = ref(Date.now());
let noticeTimer = 0;

function flash(text: string) {
  notice.value = text;
  window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => {
    notice.value = '';
  }, 2500);
}

const form = reactive({ refreshMinutes: 10, lowCny: 5, lowUsd: 1, lowDays: 3 });
const dirty = computed(() => {
  const s = state.value?.settings;
  return !!s && (Number(form.refreshMinutes) !== s.refreshMinutes || Number(form.lowCny) !== s.lowCny || Number(form.lowUsd) !== s.lowUsd || Number(form.lowDays) !== s.lowDays);
});

/** Key 存储说明（悬停「?」显示）：分清两类来源，并给出本机目录方便自己找/删。 */
const keyStorageTip = computed(() => {
  const base = lang.value.zh
    ? '手动添加的 Key 写进本机 config.json；来自宿主供应商的 Key 每次向宿主现取、不落盘。都只在宿主进程内作为请求头使用，不回传页面、不写日志。'
    : 'Keys you add are written to the local config.json; provider keys are fetched on demand and never stored. Both stay inside the host process — never sent to the page, never logged.';
  return state.value?.dataDir ? `${base}\n${state.value.dataDir}` : base;
});

/* ── 悬浮球尺寸（即时生效，不需要点保存） ── */
const sizeOptions = computed(() => [
	{ value: 'sm', label: lang.value.t('小', 'S') },
	{ value: 'md', label: lang.value.t('中', 'M') },
	{ value: 'lg', label: lang.value.t('大', 'L') },
]);
const ballSize = computed(() => state.value?.settings?.ballSize ?? 'md');

async function pickSize(size: 'sm' | 'md' | 'lg') {
	if (ballSize.value === size) return;
	await run(async () => {
		applyState(await api.updateSettings({ ballSize: size }));
		// 悬浮球是另一个组件实例，通知它立刻重读（否则要等 30s 轮询）
		window.dispatchEvent(new CustomEvent('gdw:settings-updated'));
	});
}

function applyState(next: PluginState) {
  const unsaved = dirty.value;
  state.value = next;
  now.value = Date.now();
  if (!unsaved) Object.assign(form, next.settings);
  error.value = '';
}

async function run(fn: () => Promise<unknown>, done?: string): Promise<boolean> {
  busy.value = true;
  try {
    await fn();
    if (done) flash(done);
    return true;
  } catch (e) {
    error.value = errorMessage(e) || String(e);
    return false;
  } finally {
    busy.value = false;
  }
}

async function loadState() {
  try {
    applyState(await api.getState());
  } catch (e) {
    error.value = errorMessage(e) || String(e);
  }
}

async function discoverFromHost(force = false) {
  const providers = await api.loadHostProviders();
  if (providers === null) return;
  applyState(await api.discover(providers, force));
}

/* ── 阈值自动保存：改完停手 600ms 就写回，不用点按钮 ── */
const saving = ref(false);
const savedAt = ref(0);
/** 存完多久内还显示提示（毫秒） */
const SAVED_HINT_MS = 1600;
const justSaved = ref(false);
let justSavedTimer = 0;

async function saveSettings() {
	if (!dirty.value) return;
	saving.value = true;
	try {
		const next = await api.updateSettings({
			refreshMinutes: Number(form.refreshMinutes),
			lowCny: Number(form.lowCny),
			lowUsd: Number(form.lowUsd),
			lowDays: Number(form.lowDays),
		});
		applyState(next);
		if (state.value) Object.assign(form, state.value.settings);
		savedAt.value = Date.now();
		justSaved.value = true;
		window.clearTimeout(justSavedTimer);
		justSavedTimer = window.setTimeout(() => {
			justSaved.value = false;
		}, SAVED_HINT_MS);
	} catch (error) {
		error.value = errorMessage(error as Error, lang.value);
	} finally {
		saving.value = false;
	}
}

let autoSaveTimer = 0;
watch(
	() => [form.refreshMinutes, form.lowCny, form.lowUsd, form.lowDays],
	() => {
		if (!dirty.value) return;
		window.clearTimeout(autoSaveTimer);
		autoSaveTimer = window.setTimeout(() => void saveSettings(), 600);
	},
);

// ── 手动站点 ──
const confirmKey = ref('');

function removeSite(inst: PluginState['instances'][number]) {
  if (confirmKey.value !== inst.key) {
    confirmKey.value = inst.key;
    return;
  }
  confirmKey.value = '';
  void run(async () => applyState(await api.saveManual({ origin: inst.origin, remove: true })), lang.value.t('站点已移除', 'Site removed'));
}

function closeSite(inst: PluginState['instances'][number]) {
  if (!inst.providerId) return;
  void run(async () => applyState(await api.setProvider({ providerId: inst.providerId, enabled: false })), lang.value.t('已关闭自动发现', 'Discovery disabled'));
}

// ── 弹窗（站点 Key / 新增站点） ──
const dialogOpen = ref(false);
const dialogMode = ref<'key' | 'add'>('add');
const dialogSite = ref<PluginState['instances'][number] | null>(null);
/** 配置 CPA 密钥时的目标地址（null = 这次是中转站） */
const dialogCpaUrl = ref<string | null>(null);
const dialogError = ref('');

function openKeyDialog(inst: PluginState['instances'][number]) {
  dialogMode.value = 'key';
  dialogSite.value = inst;
  dialogCpaUrl.value = null;
  dialogError.value = '';
  dialogOpen.value = true;
}

function openAddDialog() {
  dialogMode.value = 'add';
  dialogSite.value = null;
  dialogCpaUrl.value = null;
  dialogError.value = '';
  dialogOpen.value = true;
}

/**
 * 弹窗提交。新增时不问类型：交给后端 `add_instance` 自己识别
 * （New API / Sub2API / DeepSeek 官方 → 钱包站点；CPA → CPA 实例）。
 * 成功后用返回的 added 信息告诉用户「识别成了什么」。
 */
async function onDialogSubmit(value: { origin: string; apiKey: string; name: string }) {
	dialogError.value = '';
	let detected = '';
	const ok = await run(async () => {
		if (dialogMode.value === 'add') {
			const next = (await api.addInstance(value)) as PluginState & { added?: { kind: string; scheme: string } };
			applyState(next);
			const label =
				next.added?.scheme === 'newapi'
					? 'New API'
					: next.added?.scheme === 'sub2api'
						? 'Sub2API'
						: next.added?.scheme === 'deepseek'
							? lang.value.t('DeepSeek 官方', 'DeepSeek official')
							: next.added?.scheme === 'cpa'
								? 'CPA'
								: '';
			detected = label ? lang.value.t(`已识别为 ${label}`, `Detected as ${label}`) : '';
			return;
		}
		// 配置密钥：CPA 目标走 CPA，其余走钱包
		if (dialogCpaUrl.value !== null) {
			applyState(await api.saveCpaInstance({ baseURL: dialogCpaUrl.value, managementKey: value.apiKey }));
			return;
		}
		applyState(await api.saveManual({ origin: value.origin, apiKey: value.apiKey, name: value.name }));
	});
	if (ok) {
		dialogOpen.value = false;
		flash(dialogMode.value === 'add' ? detected || lang.value.t('已添加', 'Added') : lang.value.t('已保存', 'Saved'));
	} else {
		dialogError.value = error.value;
	}
}

// ── 宿主供应商（自动发现） ──
const providers = ref<HostProvider[]>([]);
/** null = 还没读到宿主列表（或读取失败），与「确实没有供应商」区分开。 */
const providersLoaded = ref<boolean | null>(null);

/** 已接入的宿主供应商（能在实例列表里对上 providerId）。 */
const adoptedProviders = computed(() => {
  const seen = new Set((state.value?.instances ?? []).map((item) => item.providerId).filter(Boolean));
  return providers.value.filter((provider) => provider.id && seen.has(provider.id));
});

/** 认不出的候选：默认不接入，想试可以手动接入。 */
const candidates = computed(() => state.value?.candidates ?? []);

/** 已接入的宿主供应商（能在实例列表里对上 providerId）。 */const providerState = computed(() => {
  const disabled = new Set(state.value?.settings.disabledProviders ?? []);
  return providers.value
    .map((provider) => {
      const inst = (state.value?.instances ?? []).find((item) => item.providerId === provider.id);
      return {
        provider,
        disabled: provider.id ? disabled.has(provider.id) : false,
        connected: !!inst,
        origin: String(provider.apiUrl || provider.apiBase || provider.baseUrl || ''),
        keyHint: inst?.keyHint ?? null,
        // 面板类型：已接入的从实例取，未接入的从候选里取（logo 用）
        scheme: inst?.scheme ?? (state.value?.candidates ?? []).find((c) => c.providerId === provider.id)?.scheme ?? null,
      };
    })
    .filter((row) => row.connected || row.disabled);
});

/* ── CPA（CliProxyAPI）实例：可以有多个，各配各的管理密钥 ── */
const cpaInstances = computed(() => state.value?.cpa?.instances ?? []);

/** 配置某个 CPA 实例的管理密钥：走与站点同一个弹窗（key 模式 + cpaBaseUrl） */
function openCpaKey(inst: { baseURL: string }) {
	dialogMode.value = 'key';
	dialogSite.value = null;
	dialogCpaUrl.value = inst.baseURL;
	dialogError.value = '';
	dialogOpen.value = true;
}

/** 移除一个 CPA 实例 */
async function removeCpa(inst: { baseURL: string }) {
	await run(async () => applyState(await api.saveCpaInstance({ baseURL: inst.baseURL, remove: true })), lang.value.t('已移除', 'Removed'));
}

/** CPA 实例显示名：优先供应商名，否则去掉协议的地址 */
function cpaName(inst: { baseURL: string; provider?: { name: string } | null }): string {
	if (inst.provider?.name) return inst.provider.name;
	return String(inst.baseURL || '')
		.replace(/^https?:\/\//, '')
		.replace(/\/+$/, '');
}

/** CPA level → 四档语义（与钱包一致） */
function cpaLevel(level: string): 'ok' | 'low' | 'empty' | 'error' | 'pending' {
	if (level === 'ok') return 'ok';
	if (level === 'low') return 'low';
	if (level === 'exhausted') return 'empty';
	if (level === 'nokey') return 'pending';
	return 'error';
}

/** 认不出的原因一句话。 */
function reasonText(reason: string): string {
  const zh = lang.value.zh;
  if (reason === 'web-session-only') return zh ? '额度只对网页登录态开放' : 'quota only via web session';
  if (reason === 'not-newapi') return zh ? '/api/status 不像 New API（自研面板）' : '/api/status is not New API';
  if (reason === 'no-signature') return zh ? '没有已知的账本接口' : 'no known ledger endpoint';
  if (reason === 'unreachable') return zh ? '连不上' : 'unreachable';
  if (reason === 'ambiguous') return zh ? '探测结果不明确' : 'ambiguous probe';
  return reason;
}

/** 用户显式把「认不出」的候选接入（当作手动站点，失败会在卡片上说明原因）。 */
function adoptCandidate(candidate: { origin: string; name: string }) {
  void run(async () => applyState(await api.saveManual({ origin: candidate.origin, name: candidate.name })), lang.value.t('已接入', 'Adopted'));
}

function toggleProvider(provider: HostProvider, enabled: boolean) {
  if (!provider.id) return;
  void run(async () => applyState(await api.setProvider({ providerId: provider.id, enabled })), enabled ? lang.value.t('已开启', 'Enabled') : lang.value.t('已关闭', 'Disabled'));
}

async function loadProviders() {
  const list = await api.loadHostProviders();
  providers.value = list ?? [];
  providersLoaded.value = list !== null;
}

let pollTimer = 0;
let tickTimer = 0;
onMounted(() => {
  void loadState();
  void loadProviders();
  void discoverFromHost(false).catch(() => {});
  pollTimer = window.setInterval(() => void loadState(), 45_000);
  tickTimer = window.setInterval(() => {
    now.value = Date.now();
  }, 1000);
});
onUnmounted(() => {
  window.clearInterval(pollTimer);
  window.clearInterval(tickTimer);
  window.clearTimeout(noticeTimer);
});

/**
 * 统一的实例行：中转站和 CPA 两套数据源映射成同一套卡片字段。
 *
 * 卡片结构完全一致（主值 / 标签 / 三格数据 / 底部操作），内容按类型填：
 * 中转站是「今日实扣 · 累计已用 · 可撑天数」，CPA 是「账号 · 今日请求 · 刷新」。
 */
interface SettingRow {
	id: string;
	kind: 'wallet' | 'cpa';
	kindLabel: string;
	name: string;
	subtitle: string;
	logo: { src: string; label: string } | null;
	main: string;
	color: string;
	levelLabel: string;
	bad: boolean;
	tags: { text: string; type: 'info' | 'success' | 'warning' | 'danger' }[];
	facts: { label: string; value: string }[];
	error: string;
	keyHint: string;
	hasKey: boolean;
	removable: boolean;
	removeLabel: string;
	configure: () => void;
	remove: () => void;
}

const rows = computed<SettingRow[]>(() => {
	const list: SettingRow[] = [];

	for (const inst of state.value?.instances ?? []) {
		list.push({
			id: `wallet:${inst.key}`,
			kind: 'wallet',
			kindLabel: lang.value.t('中转', 'relay'),
			name: inst.name,
			subtitle: inst.origin,
			logo: logoFor(inst.scheme),
			main: inst.wallet ? fmtMoney(inst.wallet.remaining, lang.value) : '—',
			color: levelColor(inst.level),
			levelLabel: levelText(inst.level, lang.value),
			bad: inst.level === 'error' || inst.level === 'empty',
			tags: [
				{ text: schemeLabel(inst.scheme, lang.value), type: 'info' },
				{
					text: levelText(inst.level, lang.value),
					type: inst.level === 'ok' ? 'success' : inst.level === 'pending' ? 'info' : inst.level === 'low' || inst.level === 'stale' ? 'warning' : 'danger',
				},
				{ text: inst.source === 'manual' ? lang.value.t('手动', 'manual') : lang.value.t('自动发现', 'discovered'), type: 'info' },
			],
			facts: [
				{ label: lang.value.t('今日实扣', 'today'), value: inst.wallet?.todayAvailable ? fmtMoney(inst.wallet.today, lang.value) : '—' },
				{ label: lang.value.t('累计已用', 'used'), value: fmtMoney(inst.wallet?.used ?? null, lang.value) },
				{ label: lang.value.t('可撑', 'left'), value: inst.daysLeft === null ? '—' : daysText(inst.daysLeft, lang.value) },
			],
			error: inst.error
				? inst.error.code === 'unknown-software'
					? lang.value.t('认不出这个面板的账本接口', 'Unknown ledger endpoint for this panel')
					: inst.error.message
				: '',
			keyHint: inst.keyHint ?? lang.value.t('未设置 Key', 'no key'),
			hasKey: inst.hasKey,
			removable: true,
			removeLabel:
				inst.source === 'provider'
					? lang.value.t('关闭', 'Stop')
					: confirmKey.value === inst.key
						? lang.value.t('确认移除？', 'Confirm?')
						: lang.value.t('移除', 'Remove'),
			configure: () => openKeyDialog(inst),
			remove: () => (inst.source === 'provider' ? closeSite(inst) : removeSite(inst)),
		});
	}

	for (const inst of cpaInstances.value) {
		const level = cpaLevel(inst.level.level);
		// 与悬浮球保持一致：用「代表账号」的值与窗口，而不是实例级聚合值
		const ball = (state.value?.balls ?? []).find((b) => b.id === `cpa:${inst.key}`);
		const repPercent = ball?.value && ball.value.type === 'percent' ? ball.value.percent : inst.level.remaining;
		const wins = ball?.detail?.windows ?? [];
		const winFacts = wins.length > 0
			? wins.slice(0, 3).map((w) => ({ label: w.label, value: w.remaining === null ? '—' : `${Math.round(w.remaining)}%` }))
			: [
					{ label: lang.value.t('账号', 'accounts'), value: String(inst.quota?.accounts?.length ?? 0) },
					{ label: lang.value.t('今日请求', 'today'), value: inst.usage?.count24h ? String(inst.usage.count24h) : '—' },
					{ label: lang.value.t('刷新', 'age'), value: fmtAgo(inst.quota?.fetchedAt ?? 0, lang.value, now.value) },
				];
		list.push({
			id: `cpa:${inst.key}`,
			kind: 'cpa',
			kindLabel: 'CPA',
			name: cpaName(inst),
			subtitle: inst.baseURL,
			logo: logoFor('cpa'),
			main: repPercent === null || repPercent === undefined ? '—' : `${Math.round(repPercent)}%`,
			color: levelColor(level),
			levelLabel: levelText(level, lang.value),
			bad: level === 'error' || level === 'empty',
			tags: [
				{ text: 'CPA', type: 'info' },
				{
					text: levelText(level, lang.value),
					type: level === 'ok' ? 'success' : level === 'pending' ? 'info' : level === 'low' ? 'warning' : 'danger',
				},
				...(inst.quota?.stale ? [{ text: lang.value.t('旧数据', 'stale'), type: 'warning' as const }] : []),
			],
			facts: winFacts,
			error: inst.quota?.error ? inst.quota.error.message : inst.hasKey ? '' : lang.value.t('未配置管理密钥', 'No management key'),
			keyHint: inst.hasKey ? lang.value.t('已保存密钥', 'key saved') : lang.value.t('未设置密钥', 'no key'),
			hasKey: inst.hasKey,
			removable: true,
			removeLabel: lang.value.t('移除', 'Remove'),
			configure: () => openCpaKey(inst),
			remove: () => removeCpa(inst),
		});
	}

	return list;
});
</script>

<template>
  <div class="gdw-page" :class="{ 'is-dark': isDark }">
    <header class="gdw-page-hd">
      <div class="gdw-page-title">
        <h2>{{ lang.t('供应商总览', 'Providers') }}</h2>
        <p>{{ lang.t('余额与今日实扣直接读各面板的账本。支持 New API（含 One API 家族分支）、Sub2API、DeepSeek 官方，以及 CPA 额度。', 'Balance and daily spend are read from each panel’s own ledger. Supports New API (and the One API family), Sub2API, DeepSeek official, and CPA quota.') }}</p>
      </div>
      <div class="gdw-page-kpis">
        <div class="gdw-kpi">
          <span class="gdw-kpi-v">{{ fmtMoney(state?.overall.cny ?? null, lang) }}</span>
          <span class="gdw-kpi-l">{{ lang.t('人民币合计', 'CNY total') }}</span>
        </div>
        <div class="gdw-kpi">
          <span class="gdw-kpi-v">{{ fmtMoney(state?.overall.usd ?? null, lang) }}</span>
          <span class="gdw-kpi-l">{{ lang.t('美元合计', 'USD total') }}</span>
        </div>
        <div class="gdw-kpi">
          <span class="gdw-kpi-v">{{ state?.overall.sites ?? 0 }}</span>
          <span class="gdw-kpi-l">{{ lang.t('实例', 'instances') }}</span>
        </div>
        <div class="gdw-kpi">
          <span class="gdw-kpi-v small">{{ state ? fmtAgo(state.lastRefreshedAt, lang, now) : '—' }}</span>
          <span class="gdw-kpi-l">{{ lang.t('上次读取', 'last read') }}</span>
        </div>
      </div>
    </header>

    <div v-if="error" class="gdw-alert bad">{{ error }}</div>
    <div v-else-if="notice" class="gdw-alert ok">{{ notice }}</div>

    <!-- 阈值 -->
    <section class="gdw-card">
      <div class="gdw-card-hd">
        <h3>{{ lang.t('刷新与提醒', 'Refresh & alerts') }}</h3>
        <span class="gdw-card-sub">{{ lang.t('余额低于阈值、或可撑天数低于阈值时，小球变黄并在按钮上打点。', 'The ball turns yellow (with a dot) when a balance or remaining-days falls below its threshold.') }}</span>
      </div>
      <div class="gdw-form-grid">
        <label class="gdw-field">
          <span>{{ lang.t('刷新间隔（分钟）', 'Refresh (minutes)') }}</span>
          <GdInputNumber v-model="form.refreshMinutes" :min="1" :max="1440" :step="1" size="small" />
          <small>{{ lang.t('1–1440，默认 10。', '1–1440, default 10.') }}</small>
        </label>
        <label class="gdw-field">
          <span>{{ lang.t('人民币余额下限（¥）', 'CNY low balance') }}</span>
          <GdInputNumber v-model="form.lowCny" :min="0" :step="0.5" size="small" />
          <small>{{ lang.t('低于此值变黄，默认 ¥5。', 'Turns yellow below this. Default ¥5.') }}</small>
        </label>
        <label class="gdw-field">
          <span>{{ lang.t('美元余额下限（$）', 'USD low balance') }}</span>
          <GdInputNumber v-model="form.lowUsd" :min="0" :step="0.5" size="small" />
          <small>{{ lang.t('默认 $1。', 'Default $1.') }}</small>
        </label>
        <label class="gdw-field">
          <span>{{ lang.t('可撑天数下限（天）', 'Days-left threshold') }}</span>
          <GdInputNumber v-model="form.lowDays" :min="0" :step="1" size="small" />
          <small>{{ lang.t('按日均消耗估算，低于此值提醒，默认 3 天。', 'Estimated from daily burn; alerts below this. Default 3 days.') }}</small>
        </label>
      </div>
      <div class="gdw-size-row">
        <span class="gdw-size-label">{{ lang.t('悬浮球尺寸', 'Ball size') }}</span>
        <GdSegmented :model-value="ballSize" :options="sizeOptions" :disabled="busy" @update:model-value="pickSize($event as 'sm' | 'md' | 'lg')" />
        <small>{{ lang.t('只影响悬浮球大小，不影响卡片内容。', 'Affects only the ball size.') }}</small>
        <span v-if="saving || justSaved" class="gdw-autosave" :class="{ 'is-saving': saving }">
          {{ saving ? lang.t('保存中…', 'Saving…') : lang.t('已保存', 'Saved') }}
        </span>
        <button type="button" class="gdw-btn" :disabled="busy || !!state?.refreshing" @click="run(async () => applyState(await api.refresh()), lang.t('已刷新', 'Refreshed'))">{{ state?.refreshing ? lang.t('刷新中…', 'Refreshing…') : lang.t('立即刷新', 'Refresh now') }}</button>
      </div>
    </section>

    <!-- 实例：中转站 + CPA 一套卡片模板 -->
    <section class="gdw-section">
      <div class="gdw-section-hd">
        <h3>{{ lang.t('实例', 'Instances') }}</h3>
        <GdButton size="small" type="primary" @click="openAddDialog">{{ lang.t('添加', 'Add') }}</GdButton>
        <GdTooltip placement="top" :content="keyStorageTip">
          <button type="button" class="gdw-info" :aria-label="lang.t('Key 存在哪里', 'Where keys are stored')">?</button>
        </GdTooltip>
      </div>

      <GdEmpty v-if="rows.length === 0" :description="lang.t('还没有实例。点右上角「添加」，或让宿主供应商指向中转站。', 'No instances yet. Use “Add”, or point a host provider at a relay site.')" />

      <div class="gdw-grid">
        <article v-for="row in rows" :key="row.id" class="gdw-site-card" :class="{ 'is-bad': row.bad }">
          <header class="gdw-site-card-hd">
            <img v-if="row.logo" class="gdw-site-logo" :src="row.logo.src" :alt="row.logo.label" :title="row.logo.label" />
            <span v-else class="gdw-kind-badge" :class="row.kind">{{ row.kindLabel }}</span>
            <b class="gdw-site-card-name" :title="row.subtitle">{{ row.name }}</b>
            <i class="gdw-dot" :style="{ background: row.color }" :title="row.levelLabel" />
            <span class="gdw-site-card-amt" :style="{ color: row.color }">{{ row.main }}</span>
          </header>

          <div class="gdw-site-card-tags">
            <GdTag v-for="tag in row.tags" :key="tag.text" size="small" :type="tag.type">{{ tag.text }}</GdTag>
          </div>

          <dl class="gdw-site-card-facts">
            <div v-for="fact in row.facts" :key="fact.label">
              <dt>{{ fact.label }}</dt>
              <dd>{{ fact.value }}</dd>
            </div>
          </dl>

          <p v-if="row.error" class="gdw-site-card-err">{{ row.error }}</p>

          <footer class="gdw-site-card-ft">
            <span class="gdw-site-card-key">{{ row.keyHint }}</span>
            <GdButton size="small" @click="row.configure()">{{ row.hasKey ? lang.t('配置', 'Configure') : lang.t('设置 Key', 'Set key') }}</GdButton>
            <GdButton v-if="row.removable" size="small" type="danger" :disabled="busy" @click="row.remove()">{{ row.removeLabel }}</GdButton>
          </footer>
        </article>
      </div>
    </section>

    <!-- 自动发现：分组卡片 -->
    <section class="gdw-section">
      <div class="gdw-section-hd">
        <h3>{{ lang.t('自动发现', 'Auto-discovery') }}</h3>
        <GdButton size="small" :disabled="busy" @click="run(async () => { await discoverFromHost(true); await loadProviders(); }, lang.t('已重新探测', 'Re-probed'))">{{ lang.t('重新探测', 'Re-probe') }}</GdButton>
      </div>

      <div class="gdw-sub-title">{{ lang.t('已接入', 'Watched') }}<span v-if="providerState.length" class="gdw-sub-count">{{ providerState.length }}</span></div>
      <GdEmpty v-if="providersLoaded === false" :description="lang.t('读不到宿主的供应商列表。', 'Could not read the host provider list.')" />
      <p v-else-if="providerState.length === 0" class="gdw-empty-line">{{ lang.t('还没有已接入的宿主供应商。', 'No host providers watched yet.') }}</p>
      <div v-else class="gdw-mini-grid">
        <div v-for="row in providerState" :key="row.provider.id" class="gdw-mini-card">
          <div class="gdw-mini-hd">
            <img v-if="logoFor(row.scheme)" class="gdw-mini-logo" :src="logoFor(row.scheme)!.src" :alt="logoFor(row.scheme)!.label" />
            <b :title="row.origin">{{ row.provider.name || row.provider.id }}</b>
            <GdTag size="small" :type="row.connected ? 'success' : 'info'">{{ row.connected ? lang.t('已接入', 'watched') : lang.t('已关闭', 'off') }}</GdTag>
          </div>
          <div class="gdw-mini-url">{{ row.origin }}</div>
          <div class="gdw-mini-ft">
            <GdButton v-if="row.connected" size="small" :disabled="busy" @click="toggleProvider(row.provider, false)">{{ lang.t('关闭', 'Disable') }}</GdButton>
            <GdButton v-else size="small" :disabled="busy" @click="toggleProvider(row.provider, true)">{{ lang.t('打开', 'Enable') }}</GdButton>
          </div>
        </div>
      </div>

      <div class="gdw-sub-title">{{ lang.t('可接入', 'Available to add') }}<span v-if="candidates.length" class="gdw-sub-count">{{ candidates.length }}</span></div>
      <p v-if="candidates.length === 0" class="gdw-empty-line">{{ providersLoaded === false ? lang.t('读不到宿主的供应商列表。', 'Could not read the host provider list.') : lang.t('没有待接入的供应商。', 'Nothing pending.') }}</p>
      <div v-else class="gdw-mini-grid">
        <div v-for="item in candidates" :key="item.origin" class="gdw-mini-card is-candidate">
          <div class="gdw-mini-hd">
            <img v-if="logoFor(item.scheme ?? null)" class="gdw-mini-logo" :src="logoFor(item.scheme ?? null)!.src" :alt="logoFor(item.scheme ?? null)!.label" />
            <b :title="item.origin">{{ item.name }}</b>
            <GdTag size="small" type="info">{{ lang.t('未接入', 'not watched') }}</GdTag>
          </div>
          <div class="gdw-mini-url" :title="item.detail">{{ reasonText(item.reason) }}</div>
          <div class="gdw-mini-ft">
            <GdButton size="small" :disabled="busy || item.adopted" @click="adoptCandidate(item)">{{ item.adopted ? lang.t('已接入', 'added') : lang.t('仍要接入', 'Add anyway') }}</GdButton>
          </div>
        </div>
      </div>
    </section>

    <section class="gdw-card legend">
      {{ lang.t('颜色：绿 正常，黄 余额偏低 / 可撑天数不足 / 刷新失败（仍显示上次数字），红 耗尽或读取失败，灰 读取中。今日实扣来自站点日志接口，站点不开放时会显示「—」。', 'Colors: green ok, yellow low balance / few days left / refresh failed (last numbers kept), red empty or failed, gray loading. Daily spend comes from the site log API and shows “—” when unavailable.') }}
    </section>
  </div>

    <!-- 站点弹窗（Key / 新增） -->
    <SiteDialog
      v-model="dialogOpen"
      :mode="dialogMode"
      :site="dialogSite"
      :cpa-base-url="dialogCpaUrl"
      :lang="lang"
      :busy="busy"
      :error="dialogError"
      @submit="onDialogSubmit"
    />
</template>
