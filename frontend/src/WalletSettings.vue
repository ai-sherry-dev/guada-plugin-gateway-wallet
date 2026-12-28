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

async function saveSettings() {
  const ok = await run(async () => applyState(await api.updateSettings({ refreshMinutes: Number(form.refreshMinutes), lowCny: Number(form.lowCny), lowUsd: Number(form.lowUsd), lowDays: Number(form.lowDays) })), lang.value.t('设置已保存', 'Saved'));
  if (ok && state.value) Object.assign(form, state.value.settings);
}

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
const dialogError = ref('');

function openKeyDialog(inst: PluginState['instances'][number]) {
  dialogMode.value = 'key';
  dialogSite.value = inst;
  dialogError.value = '';
  dialogOpen.value = true;
}

function openAddDialog() {
  dialogMode.value = 'add';
  dialogSite.value = null;
  dialogError.value = '';
  dialogOpen.value = true;
}

/** 弹窗提交：新增站点 / 更新 Key。成功才关闭，失败把错误留在弹窗里。 */
async function onDialogSubmit(value: { origin: string; apiKey: string; name: string }) {
  dialogError.value = '';
  const ok = await run(async () => {
    const next = await api.saveManual(
      dialogMode.value === 'add' ? { origin: value.origin, apiKey: value.apiKey, name: value.name } : { origin: value.origin, apiKey: value.apiKey, name: value.name },
    );
    applyState(next);
  });
  if (ok) {
    dialogOpen.value = false;
    flash(dialogMode.value === 'add' ? lang.value.t('站点已添加', 'Site added') : lang.value.t('Key 已保存', 'Key saved'));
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
/** 弹窗状态：editing === null 表示「添加」，否则是在配置该实例 */
const cpaDialogOpen = ref(false);
const cpaEditing = ref<{ baseURL: string } | null>(null);
const cpaUrl = ref('');
const cpaKey = ref('');
const cpaDialogError = ref('');

const cpaDialogTitle = computed(() =>
	cpaEditing.value === null ? lang.value.t('添加 CPA 实例', 'Add a CPA instance') : lang.value.t('配置 CPA 密钥', 'Configure CPA key'),
);

function openCpaAdd() {
	cpaEditing.value = null;
	cpaUrl.value = '';
	cpaKey.value = '';
	cpaDialogError.value = '';
	cpaDialogOpen.value = true;
}

function openCpaKey(inst: { baseURL: string }) {
	cpaEditing.value = inst;
	cpaUrl.value = inst.baseURL;
	cpaKey.value = '';
	cpaDialogError.value = '';
	cpaDialogOpen.value = true;
}

const cpaCanSubmit = computed(() => !busy.value && cpaUrl.value.trim() !== '' && (cpaEditing.value !== null || cpaKey.value.trim() !== ''));

async function submitCpa() {
	if (!cpaCanSubmit.value) return;
	cpaDialogError.value = '';
	const ok = await run(async () =>
		applyState(await api.saveCpaInstance({ baseURL: cpaUrl.value.trim(), managementKey: cpaKey.value.trim() })),
	);
	if (ok) {
		cpaDialogOpen.value = false;
		flash(cpaEditing.value === null ? lang.value.t('CPA 实例已添加', 'CPA instance added') : lang.value.t('密钥已保存', 'Key saved'));
	} else {
		cpaDialogError.value = error.value;
	}
}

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
</script>

<template>
  <div class="gdw-page" :class="{ 'is-dark': isDark }">
    <header class="gdw-page-hd">
      <div class="gdw-page-title">
        <h2>{{ lang.t('中转余额', 'Relay balance') }}</h2>
        <p>{{ lang.t('读站点账本上的真实余额与今日实扣（不是本地 token 估算）。支持 New API（含 One API 家族分支）、Sub2API、DeepSeek 官方；认不出程序时会明说，不会硬猜数字。', 'Reads the real balance and daily spend from the site ledger (not a local token estimate). Supports New API (and One API family), Sub2API and DeepSeek official. Unknown software is reported, never guessed.') }}</p>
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
          <span class="gdw-kpi-l">{{ lang.t('站点', 'sites') }}</span>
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
          <input v-model.number="form.refreshMinutes" type="number" min="1" max="1440" />
          <small>{{ lang.t('1–1440，默认 10。', '1–1440, default 10.') }}</small>
        </label>
        <label class="gdw-field">
          <span>{{ lang.t('人民币余额下限（¥）', 'CNY low balance') }}</span>
          <input v-model.number="form.lowCny" type="number" min="0" step="0.5" />
          <small>{{ lang.t('低于此值变黄，默认 ¥5。', 'Turns yellow below this. Default ¥5.') }}</small>
        </label>
        <label class="gdw-field">
          <span>{{ lang.t('美元余额下限（$）', 'USD low balance') }}</span>
          <input v-model.number="form.lowUsd" type="number" min="0" step="0.5" />
          <small>{{ lang.t('默认 $1。', 'Default $1.') }}</small>
        </label>
        <label class="gdw-field">
          <span>{{ lang.t('可撑天数下限（天）', 'Days-left threshold') }}</span>
          <input v-model.number="form.lowDays" type="number" min="0" step="1" />
          <small>{{ lang.t('按日均消耗估算，低于此值提醒，默认 3 天。', 'Estimated from daily burn; alerts below this. Default 3 days.') }}</small>
        </label>
      </div>
      <div class="gdw-card-ft">
        <button type="button" class="gdw-btn primary" :disabled="!dirty || busy" @click="saveSettings">{{ lang.t('保存', 'Save') }}</button>
        <button type="button" class="gdw-btn" :disabled="busy || !!state?.refreshing" @click="run(async () => applyState(await api.refresh()), lang.t('已刷新', 'Refreshed'))">{{ state?.refreshing ? lang.t('刷新中…', 'Refreshing…') : lang.t('立即刷新', 'Refresh now') }}</button>
      </div>
    </section>

    <!-- 站点：一个供应商一张卡 -->
    <section class="gdw-section">
      <div class="gdw-section-hd">
        <h3>{{ lang.t('站点', 'Sites') }}</h3>
        <GdButton size="small" type="primary" @click="openAddDialog">{{ lang.t('添加站点', 'Add site') }}</GdButton>
        <GdTooltip placement="top" :content="keyStorageTip">
          <button type="button" class="gdw-info" :aria-label="lang.t('Key 存在哪里', 'Where keys are stored')">?</button>
        </GdTooltip>
      </div>

      <GdEmpty v-if="(state?.instances.length ?? 0) === 0" :description="lang.t('还没有站点。点右上角「添加站点」，或让宿主供应商指向中转站。', 'No sites yet. Use “Add site”, or point a host provider at a relay site.')" />

      <div class="gdw-grid">
        <article v-for="inst in state?.instances ?? []" :key="inst.key" class="gdw-site-card" :class="{ 'is-bad': inst.level === 'error' || inst.level === 'empty' }">
          <header class="gdw-site-card-hd">
            <img v-if="logoFor(inst.scheme)" class="gdw-site-logo" :src="logoFor(inst.scheme)!.src" :alt="logoFor(inst.scheme)!.label" :title="logoFor(inst.scheme)!.label" />
            <b class="gdw-site-card-name" :title="inst.origin">{{ inst.name }}</b>
            <i class="gdw-dot" :style="{ background: levelColor(inst.level) }" :title="levelText(inst.level, lang)" />
            <span v-if="inst.wallet" class="gdw-site-card-amt" :style="{ color: levelColor(inst.level) }">{{ fmtMoney(inst.wallet.remaining, lang) }}</span>
            <span v-else class="gdw-site-card-amt muted">—</span>
          </header>

          <div class="gdw-site-card-tags">
            <GdTag size="small" type="info">{{ schemeLabel(inst.scheme, lang) }}</GdTag>
            <GdTag size="small" :type="inst.level === 'ok' ? 'success' : inst.level === 'pending' ? 'info' : inst.level === 'low' || inst.level === 'stale' ? 'warning' : 'danger'">{{ levelText(inst.level, lang) }}</GdTag>
            <GdTag size="small" type="info">{{ inst.source === 'manual' ? lang.t('手动添加', 'manual') : lang.t('自动发现', 'discovered') }}</GdTag>
          </div>

          <dl class="gdw-site-card-facts">
            <div>
              <dt>{{ lang.t('今日实扣', 'today') }}</dt>
              <dd>{{ inst.wallet?.todayAvailable ? fmtMoney(inst.wallet.today, lang) : '—' }}</dd>
            </div>
            <div>
              <dt>{{ lang.t('累计已用', 'used') }}</dt>
              <dd>{{ fmtMoney(inst.wallet?.used ?? null, lang) }}</dd>
            </div>
            <div>
              <dt>{{ lang.t('可撑', 'left') }}</dt>
              <dd>{{ inst.daysLeft === null ? '—' : daysText(inst.daysLeft, lang) }}</dd>
            </div>
          </dl>

          <p v-if="inst.error" class="gdw-site-card-err">
            {{ inst.error.code === 'unknown-software' ? lang.t('认不出账本程序（不会硬猜数字）', 'Unknown ledger software (will not guess)') : inst.error.message }}
          </p>

          <footer class="gdw-site-card-ft">
            <span class="gdw-site-card-key">{{ inst.keyHint ?? lang.t('未设置 Key', 'no key') }}</span>
            <GdButton size="small" @click="openKeyDialog(inst)">{{ inst.hasKey ? lang.t('配置', 'Configure') : lang.t('设置 Key', 'Set key') }}</GdButton>
            <GdButton v-if="inst.source === 'provider'" size="small" :disabled="busy" @click="closeSite(inst)">{{ lang.t('关闭', 'Stop') }}</GdButton>
            <GdButton v-else size="small" type="danger" :disabled="busy" @click="removeSite(inst)">{{ confirmKey === inst.key ? lang.t('确认移除？', 'Confirm?') : lang.t('移除', 'Remove') }}</GdButton>
          </footer>
        </article>
      </div>
    </section>

    <!-- CPA 实例（CliProxyAPI）：独立数据源，与中转站余额并列 -->
    <section class="gdw-section">
      <div class="gdw-section-hd">
        <h3>{{ lang.t('CPA 额度', 'CPA quota') }}</h3>
        <GdButton size="small" type="primary" @click="openCpaAdd">{{ lang.t('添加 CPA', 'Add CPA') }}</GdButton>
      </div>

      <p v-if="cpaInstances.length === 0" class="gdw-empty-line">
        {{ lang.t('还没有 CPA 实例。添加 CliProxyAPI 的地址与管理密钥后，每个实例会在悬浮窗里单独占一个球。', 'No CPA instances yet. Add a CliProxyAPI base URL and management key; each instance gets its own floating ball.') }}
      </p>

      <div class="gdw-grid">
        <article v-for="inst in cpaInstances" :key="inst.key" class="gdw-site-card">
          <header class="gdw-site-card-hd">
            <span class="gdw-cpa-badge">CPA</span>
            <b class="gdw-site-card-name" :title="inst.baseURL">{{ cpaName(inst) }}</b>
            <span class="gdw-site-card-amt" :style="{ color: levelColor(cpaLevel(inst.level.level)) }">
              {{ inst.level.remaining === null ? '—' : `${Math.round(inst.level.remaining)}%` }}
            </span>
          </header>
          <div class="gdw-site-card-tags">
            <GdTag size="small" type="info">{{ lang.t(`${inst.quota?.accounts?.length ?? 0} 个账号`, `${inst.quota?.accounts?.length ?? 0} accounts`) }}</GdTag>
            <GdTag v-if="!inst.hasKey" size="small" type="warning">{{ lang.t('缺管理密钥', 'no key') }}</GdTag>
            <GdTag v-if="inst.quota?.stale" size="small" type="warning">{{ lang.t('旧数据', 'stale') }}</GdTag>
          </div>
          <p class="gdw-site-card-err" v-if="inst.quota?.error">{{ inst.quota.error.message }}</p>
          <footer class="gdw-site-card-ft">
            <span class="gdw-site-card-key">{{ inst.hasKey ? lang.t('已保存密钥', 'key saved') : lang.t('未设置密钥', 'no key') }}</span>
            <GdButton size="small" @click="openCpaKey(inst)">{{ lang.t('配置', 'Configure') }}</GdButton>
            <GdButton size="small" type="danger" :disabled="busy" @click="removeCpa(inst)">{{ lang.t('移除', 'Remove') }}</GdButton>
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

    <!-- CPA 弹窗（添加 / 配置密钥） -->
    <GdDialog v-model="cpaDialogOpen" :title="cpaDialogTitle" size="sm" append-to-body>
      <div class="gdw-dialog">
        <GdFormField :label="lang.t('CPA 地址', 'CPA base URL')" required>
          <GdInput v-model="cpaUrl" placeholder="http://127.0.0.1:8317" :disabled="cpaEditing !== null" @keydown.enter="submitCpa" />
        </GdFormField>
        <GdFormField :label="lang.t('管理密钥', 'Management key')" :error="cpaDialogError">
          <GdInput v-model="cpaKey" type="password" :placeholder="cpaEditing ? lang.t('留空则保留已保存的密钥', 'leave blank to keep') : 'management key'" @keydown.enter="submitCpa" />
        </GdFormField>
        <p class="gdw-dialog-note">
          {{ lang.t('管理密钥存在本机插件数据目录，只在后端作为请求头使用；每个 CPA 实例在悬浮窗里单独占一个球。', 'The key stays in the local plugin data directory and is only used as a request header. Each CPA instance gets its own floating ball.') }}
        </p>
      </div>
      <template #footer>
        <GdButton :disabled="busy" @click="cpaDialogOpen = false">{{ lang.t('取消', 'Cancel') }}</GdButton>
        <GdButton type="primary" :loading="busy" :disabled="!cpaCanSubmit" @click="submitCpa">{{ lang.t('保存', 'Save') }}</GdButton>
      </template>
    </GdDialog>

    <!-- 站点弹窗（Key / 新增） -->
    <SiteDialog
      v-model="dialogOpen"
      :mode="dialogMode"
      :site="dialogSite"
      :lang="lang"
      :busy="busy"
      :error="dialogError"
      @submit="onDialogSubmit"
    />
</template>
