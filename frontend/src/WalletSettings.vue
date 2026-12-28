<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { createApi, daysText, errorMessage, fmtAgo, fmtMoney, langOf, levelColor, levelText, schemeLabel, type Lang } from './format';
import { useHostTheme } from './theme';
import type { HostProvider, PluginState } from './types';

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
const addUrl = ref('');
const addKey = ref('');
const addName = ref('');
const keys = reactive<Record<string, string>>({});
const confirmKey = ref('');

function submitAdd() {
  const origin = addUrl.value.trim();
  if (!origin) return;
  const key = addKey.value.trim();
  const name = addName.value.trim();
  addUrl.value = '';
  addKey.value = '';
  addName.value = '';
  void run(async () => applyState(await api.saveManual({ origin, apiKey: key, name })), lang.value.t('站点已添加', 'Site added'));
}

function submitKey(inst: PluginState['instances'][number]) {
  const value = (keys[inst.key] ?? '').trim();
  if (!value) return;
  void run(async () => applyState(await api.saveManual({ origin: inst.origin, apiKey: value, name: inst.name })), lang.value.t('Key 已保存', 'Key saved')).then((ok) => {
    if (ok) keys[inst.key] = '';
  });
}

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
    .map((provider) => ({
      provider,
      disabled: provider.id ? disabled.has(provider.id) : false,
      connected: (state.value?.instances ?? []).some((item) => item.providerId === provider.id),
      origin: String(provider.apiUrl || provider.apiBase || provider.baseUrl || ''),
      keyHint: (state.value?.instances ?? []).find((item) => item.providerId === provider.id)?.keyHint ?? null,
    }))
    .filter((row) => row.connected || row.disabled);
});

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

    <!-- 站点 -->
    <section class="gdw-card">
      <div class="gdw-card-hd">
        <h3>{{ lang.t('站点', 'Sites') }}</h3>
        <span class="gdw-card-sub">{{ lang.t('API Key 只保存在后端数据目录（0600），读取时只在本进程作为 Authorization 头使用，不会回传到页面。', 'API keys stay in the backend data directory (0600) and are only used as an Authorization header in the host process; they never reach the page.') }}</span>
      </div>

      <div v-if="(state?.instances.length ?? 0) === 0" class="gdw-blank">{{ lang.t('还没有站点。在下面添加，或让宿主供应商指向中转站。', 'No sites yet. Add one below, or point a host provider at a relay site.') }}</div>

      <div v-for="inst in state?.instances ?? []" :key="inst.key" class="gdw-site-row">
        <div class="gdw-site-hd">
          <i class="gdw-dot" :style="{ background: levelColor(inst.level) }" />
          <b class="gdw-site-name" :title="inst.origin">{{ inst.name }}</b>
          <span class="gdw-chip">{{ schemeLabel(inst.scheme, lang) }}</span>
          <span class="gdw-chip" :class="inst.level === 'ok' ? 'ok' : inst.level === 'error' || inst.level === 'empty' ? 'bad' : inst.level === 'pending' ? '' : 'warn'">{{ levelText(inst.level, lang) }}</span>
          <span class="gdw-chip">{{ inst.source === 'manual' ? lang.t('手动添加', 'manual') : lang.t('自动发现', 'discovered') }}</span>
          <span v-if="inst.wallet" class="gdw-site-amt">{{ fmtMoney(inst.wallet.remaining, lang) }}</span>
          <span v-if="inst.daysLeft !== null" class="gdw-chip" :class="typeof inst.daysLeft === 'number' && inst.daysLeft <= form.lowDays ? 'warn' : ''">{{ daysText(inst.daysLeft, lang) }}</span>
        </div>
        <div v-if="inst.error" class="gdw-inline bad">{{ inst.error.code === 'unknown-software' ? lang.t('认不出这个站的账本程序（不会硬猜数字）', 'Cannot identify the ledger software (will not guess)') : inst.error.message }}<span v-if="inst.error.detail"> · {{ inst.error.detail }}</span></div>
        <div class="gdw-site-input">
          <input v-model="keys[inst.key]" type="password" autocomplete="off" :placeholder="inst.hasKey ? lang.t('••••••••（已保存，留空则保留）', '•••••••• (saved; leave blank to keep)') : lang.t('API Key', 'API key')" @keydown.enter.prevent="submitKey(inst)" />
          <button type="button" class="gdw-btn" :disabled="busy || !(keys[inst.key] || '').trim()" @click="submitKey(inst)">{{ inst.hasKey ? lang.t('更新 Key', 'Update key') : lang.t('保存 Key', 'Save key') }}</button>
          <button v-if="inst.source === 'provider'" type="button" class="gdw-btn" :disabled="busy" @click="closeSite(inst)">{{ lang.t('关闭发现', 'Stop watching') }}</button>
          <button v-else type="button" class="gdw-btn danger" :disabled="busy" @click="removeSite(inst)">{{ confirmKey === inst.key ? lang.t('确认移除？', 'Confirm?') : lang.t('移除', 'Remove') }}</button>
        </div>
      </div>

      <div class="gdw-add">
        <div class="gdw-add-title">{{ lang.t('手动添加站点', 'Add a site manually') }}</div>
        <div class="gdw-site-input">
          <input v-model="addUrl" type="text" :placeholder="lang.t('站点地址，如 https://api.example.com/v1', 'Site URL, e.g. https://api.example.com/v1')" @keydown.enter.prevent="submitAdd" />
          <input v-model="addKey" type="password" autocomplete="off" :placeholder="lang.t('API Key（可稍后填）', 'API key (optional)')" @keydown.enter.prevent="submitAdd" />
          <input v-model="addName" type="text" class="gdw-name" :placeholder="lang.t('名称（可选）', 'Name (optional)')" @keydown.enter.prevent="submitAdd" />
          <button type="button" class="gdw-btn primary" :disabled="busy || !addUrl.trim()" @click="submitAdd">{{ lang.t('添加', 'Add') }}</button>
        </div>
      </div>
    </section>

    <!-- 自动发现 -->
    <section class="gdw-card">
      <div class="gdw-card-hd">
        <h3>{{ lang.t('自动发现', 'Auto-discovery') }}</h3>
        <span class="gdw-card-sub">{{ lang.t('只自动接入**认得出账本**的宿主供应商（New API / Sub2API / DeepSeek 官方）。认不出的不会自动进来白占列表，放在下面「可接入」里等你决定。', 'Only providers whose ledger software is recognised (New API / Sub2API / DeepSeek official) are watched automatically. Unrecognised ones wait under “Available to add”.') }}</span>
      </div>

      <div class="gdw-sub-title">{{ lang.t('已接入', 'Watched') }}</div>
      <div v-if="providersLoaded === false" class="gdw-blank small">{{ lang.t('读不到宿主的供应商列表（插件 API 不可用）。', 'Could not read the host provider list (plugin API unavailable).') }}</div>
      <div v-else-if="providerState.length === 0" class="gdw-blank small">{{ lang.t('还没有已接入的宿主供应商。', 'No host providers watched yet.') }}</div>
      <div v-for="row in providerState" :key="row.provider.id" class="gdw-prov">
        <span class="gdw-prov-name" :title="row.origin">{{ row.provider.name || row.provider.id }}</span>
        <span class="gdw-prov-url">{{ row.origin }}</span>
        <span class="gdw-chip" :class="row.connected ? 'ok' : ''">{{ row.connected ? lang.t('已接入', 'watched') : lang.t('已关闭', 'off') }}</span>
        <button v-if="row.connected" type="button" class="gdw-btn small" :disabled="busy" @click="toggleProvider(row.provider, false)">{{ lang.t('关闭', 'Disable') }}</button>
        <button v-else type="button" class="gdw-btn small" :disabled="busy" @click="toggleProvider(row.provider, true)">{{ lang.t('打开', 'Enable') }}</button>
      </div>

      <div class="gdw-sub-title">
        {{ lang.t('可接入', 'Available to add') }}
        <span v-if="candidates.length > 0" class="gdw-sub-count">{{ candidates.length }}</span>
      </div>
      <div v-if="candidates.length === 0" class="gdw-blank small">
        {{ providersLoaded === false ? lang.t('读不到宿主的供应商列表。', 'Could not read the host provider list.') : lang.t('没有待接入的供应商。', 'Nothing pending.') }}
      </div>
      <div v-for="item in candidates" :key="item.origin" class="gdw-prov is-candidate">
        <span class="gdw-prov-name" :title="item.origin">{{ item.name }}</span>
        <span class="gdw-prov-url" :title="item.detail">{{ reasonText(item.reason) }}</span>
        <span class="gdw-chip">{{ lang.t('未接入', 'not watched') }}</span>
        <button type="button" class="gdw-btn small" :disabled="busy || item.adopted" @click="adoptCandidate(item)">
          {{ item.adopted ? lang.t('已手动接入', 'added') : lang.t('仍要接入', 'Add anyway') }}
        </button>
      </div>

      <div class="gdw-card-ft">
        <button type="button" class="gdw-btn" :disabled="busy" @click="run(async () => { await discoverFromHost(true); await loadProviders(); }, lang.t('已重新探测', 'Re-probed'))">{{ lang.t('重新探测站点', 'Re-probe sites') }}</button>
      </div>
    </section>

    <section class="gdw-card legend">
      {{ lang.t('颜色：绿 正常，黄 余额偏低 / 可撑天数不足 / 刷新失败（仍显示上次数字），红 耗尽或读取失败，灰 读取中。今日实扣来自站点日志接口，站点不开放时会显示「—」。', 'Colors: green ok, yellow low balance / few days left / refresh failed (last numbers kept), red empty or failed, gray loading. Daily spend comes from the site log API and shows “—” when unavailable.') }}
    </section>
  </div>
</template>
