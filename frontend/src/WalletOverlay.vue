<script setup lang="ts">
import { computed, getCurrentInstance, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { createApi, errorMessage, fmtAgo, fmtCompact, fmtMoney, isAlert, langOf, levelColor, levelText } from './format';
import { useHostTheme } from './theme';
import type { PluginState } from './types';
import SiteCard from './components/SiteCard.vue';

const SETTINGS_COMPONENT = 'WalletSettings';

/**
 * 中转站余额悬浮窗：右下角常驻小球显示合计余额（低于阈值变黄/红），点开看每个站点的
 * 余额 / 今日实扣 / 累计已用 / 可撑天数 / 趋势。站点与密钥都在宿主设置页管理。
 */
const props = withDefaults(defineProps<{ pluginId?: string; sessionId?: string | null; host?: any }>(), { pluginId: 'gateway-wallet' });

const PLUGIN_ID = props.pluginId;
const UI_KEY = 'gdw:ui:v1';
const POLL_MS = 45_000;
const BALL = 50;
const PANEL_W = 380;

const api = createApi(PLUGIN_ID, props.host || null);
const shared = (window as any).__GuaDaShared__;
const locale = ref<string>(shared?.runtime?.locale ?? '');
watch(
  () => shared?.runtime?.locale,
  (v) => {
    locale.value = v ?? '';
  },
);
const lang = computed(() => langOf(locale.value));
const hasTitlebarIcon = !!(props.host && typeof props.host.registerTitlebarAction === 'function');
const { isDark } = useHostTheme();

interface UiState {
  bx: number;
  by: number;
  px: number;
  py: number;
  open: boolean;
}
function loadUi(): UiState {
  const fallback: UiState = { bx: window.innerWidth - BALL - 20, by: window.innerHeight - BALL - 64, px: 0, py: 0, open: false };
  try {
    const raw = window.localStorage.getItem(UI_KEY);
    return raw ? { ...fallback, ...JSON.parse(raw) } : fallback;
  } catch {
    return fallback;
  }
}
const ui = reactive<UiState>(loadUi());
let saveTimer = 0;
function saveUiSoon() {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(saveUiNow, 300);
}
function saveUiNow() {
  window.clearTimeout(saveTimer);
  try {
    window.localStorage.setItem(UI_KEY, JSON.stringify(ui));
  } catch {
    /* 存不下就算了 */
  }
}

const state = ref<PluginState | null>(null);
const refreshing = ref(false);
const loadError = ref('');
const now = ref(Date.now());

const instances = computed(() => state.value?.instances ?? []);

/**
 * 面板只展示「读得到东西」的站点；认不出程序 / 没有 Key / 连不上的收成底部一行小字，
 * 点它去设置页看详情（那里有完整的探测证据）。
 */
const readable = computed(() => instances.value.filter((item) => item.wallet !== null && item.error === null));
const unreadable = computed(() => instances.value.filter((item) => !(item.wallet !== null && item.error === null)));

/** 不可读站点的原因归类，便于一行话说清「为什么」。 */
const unreadableReason = computed(() => {
  const counts = new Map<string, number>();
  for (const item of unreadable.value) {
    const code = item.error?.code ?? (item.hasKey ? 'unknown' : 'no-credential');
    const label =
      code === 'web-session-only'
        ? lang.value.t('仅网页登录', 'web session only')
        : code === 'not-newapi'
          ? lang.value.t('自研面板', 'custom panel')
          : code === 'unknown-software' || code === 'no-signature'
            ? lang.value.t('认不出程序', 'unknown software')
            : code === 'no-credential'
              ? lang.value.t('没有 Key', 'no key')
              : code === 'unreachable' || code === 'timeout'
                ? lang.value.t('连不上', 'unreachable')
                : code.startsWith('http-')
                  ? `HTTP ${code.slice(5)}`
                  : lang.value.t('读取失败', 'failed');
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()].map(([label, n]) => (n > 1 ? `${label} ${n}` : label)).join(' · ');
});

const overall = computed(() => state.value?.overall ?? { cny: null, usd: null, sites: 0, low: 0, errors: 0 });
const settings = computed(() => state.value?.settings ?? { refreshMinutes: 10, lowCny: 5, lowUsd: 1, lowDays: 3, disabledProviders: [] });

/** 小球显示合计：优先人民币，其次美元；都没有就显示站点数。 */
const ballText = computed(() => {
  if (overall.value.cny) return fmtCompact(overall.value.cny);
  if (overall.value.usd) return fmtCompact(overall.value.usd);
  return instances.value.length === 0 ? '—' : String(instances.value.length);
});
/** 小球颜色取最差的可读站点：余额耗尽/偏低才算差；认不出的站点只进底部小字，不影响配色。 */
const worst = computed(() => {
  const levels = readable.value.map((item) => item.level);
  if (levels.some((level) => level === 'error' || level === 'empty')) return 'error' as const;
  if (levels.some((level) => level === 'low' || level === 'stale')) return 'low' as const;
  if (levels.length === 0) return 'pending' as const;
  if (levels.every((level) => level === 'pending')) return 'pending' as const;
  return 'ok' as const;
});
const ballColor = computed(() => levelColor(worst.value));

const alertCount = computed(() => readable.value.filter((item) => isAlert(item, settings.value)).length);

const title = computed(() => {
  const parts = [`${lang.value.t('中转余额', 'Relay balance')} · ${levelText(worst.value, lang.value)}`];
  if (overall.value.cny) parts.push(fmtMoney(overall.value.cny, lang.value));
  if (overall.value.usd) parts.push(fmtMoney(overall.value.usd, lang.value));
  return parts.join('\n');
});

function applyState(next: PluginState) {
  state.value = next;
  now.value = Date.now();
  loadError.value = '';
}

async function loadState() {
  try {
    applyState(await api.getState());
  } catch (error) {
    loadError.value = errorMessage(error) || String(error);
  }
}

/** 站点列表来自宿主供应商：读不到就跳过（后端 discover 是整表替换语义）。 */
async function discoverFromHost(force = false) {
  const providers = await api.loadHostProviders();
  if (providers === null) return;
  applyState(await api.discover(providers, force));
}

async function refreshNow() {
  refreshing.value = true;
  try {
    applyState(await api.refresh());
  } catch (error) {
    loadError.value = errorMessage(error) || String(error);
  } finally {
    refreshing.value = false;
  }
}

// ── 跳设置页 ──
const instance = getCurrentInstance();
function openSettings(): boolean {
  togglePanel(false);
  if (typeof props.host?.openSettings === 'function') {
    try {
      props.host.openSettings(PLUGIN_ID);
      return true;
    } catch {
      /* 回退到 $router */
    }
  }
  const router = (instance?.appContext?.config?.globalProperties as Record<string, any> | undefined)?.$router;
  if (router?.push) {
    void router.push({ name: 'SystemSettings', params: { tab: `plugin:${PLUGIN_ID}:${SETTINGS_COMPONENT}` } });
    return true;
  }
  loadError.value = lang.value.t('当前宿主不支持跳转，请手动打开：设置 → 插件 → 中转余额', 'Open Settings → Plugins → Relay balance manually');
  return false;
}

// ── 几何 ──
const panelEl = ref<HTMLElement | null>(null);
const rootZ = ref<number | undefined>(undefined);
const viewportW = ref(window.innerWidth);
const viewportH = ref(window.innerHeight);
const panelW = computed(() => Math.max(220, Math.min(PANEL_W, viewportW.value - 16)));

function clampBall() {
  ui.bx = Math.max(8, Math.min(ui.bx, viewportW.value - BALL - 8));
  ui.by = Math.max(8, Math.min(ui.by, viewportH.value - BALL - 8));
}
function clampPanel() {
  const w = panelW.value;
  const h = panelEl.value?.offsetHeight ?? 400;
  ui.px = Math.max(8, Math.min(ui.px, viewportW.value - w - 8));
  ui.py = Math.max(8, Math.min(ui.py, viewportH.value - Math.min(h, viewportH.value - 16) - 8));
  const overlapsX = ui.px < ui.bx + BALL && ui.px + w > ui.bx;
  if (overlapsX && ui.py + h > ui.by - 8 && ui.by - 8 - h >= 8) ui.py = ui.by - 8 - h;
}
function placePanel() {
  const w = panelW.value;
  const left = ui.bx - w - 10;
  const right = ui.bx + BALL + 10;
  if (left >= 8) ui.px = left;
  else if (right + w <= viewportW.value - 8) ui.px = right;
  else ui.px = Math.max(8, Math.min(ui.bx + BALL / 2 - w / 2, viewportW.value - w - 8));
  ui.py = ui.by;
  nextTick(clampPanel);
}

let resizeObserver: ResizeObserver | null = null;
watch(panelEl, (el) => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (el && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => clampPanel());
    resizeObserver.observe(el);
  }
});

let ballDrag: { sx: number; sy: number; x: number; y: number } | null = null;
let moved = false;
let panelDrag: { sx: number; sy: number; x: number; y: number } | null = null;

function beginBallDrag(event: PointerEvent) {
  if (event.button !== 0) return;
  moved = false;
  ballDrag = { sx: event.clientX, sy: event.clientY, x: ui.bx, y: ui.by };
  window.addEventListener('pointermove', onBallMove);
  window.addEventListener('pointerup', onBallUp);
}
function onBallMove(event: PointerEvent) {
  if (!ballDrag) return;
  if (Math.abs(event.clientX - ballDrag.sx) + Math.abs(event.clientY - ballDrag.sy) > 3) moved = true;
  ui.bx = ballDrag.x + event.clientX - ballDrag.sx;
  ui.by = ballDrag.y + event.clientY - ballDrag.sy;
  clampBall();
}
function onBallUp() {
  ballDrag = null;
  window.removeEventListener('pointermove', onBallMove);
  window.removeEventListener('pointerup', onBallUp);
  if (!moved) togglePanel();
  saveUiSoon();
}
/** 键盘激活产生的 click（detail=0）；鼠标点击已在 pointerup 处理，避免双触发。 */
function onBallClick(event: MouseEvent) {
  if (event.detail === 0) togglePanel();
}
function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && ui.open) {
    togglePanel(false);
    event.stopPropagation();
  }
}

function beginPanelDrag(event: PointerEvent) {
  if (event.button !== 0) return;
  if ((event.target as HTMLElement)?.closest('button, input, a, select')) return;
  panelDrag = { sx: event.clientX, sy: event.clientY, x: ui.px, y: ui.py };
  window.addEventListener('pointermove', onPanelMove);
  window.addEventListener('pointerup', onPanelUp);
}
function onPanelMove(event: PointerEvent) {
  if (!panelDrag) return;
  ui.px = panelDrag.x + event.clientX - panelDrag.sx;
  ui.py = panelDrag.y + event.clientY - panelDrag.sy;
  clampPanel();
}
function onPanelUp() {
  panelDrag = null;
  window.removeEventListener('pointermove', onPanelMove);
  window.removeEventListener('pointerup', onPanelUp);
  saveUiSoon();
}

function togglePanel(force?: boolean) {
  const next = force ?? !ui.open;
  if (next && !ui.open) {
    rootZ.value = 2147483000;
    window.setTimeout(() => {
      rootZ.value = undefined;
    }, 0);
    if (ui.px === 0 && ui.py === 0) placePanel();
    nextTick(clampPanel);
    void discoverFromHost(false).catch(() => {});
    void loadState();
  }
  ui.open = next;
  saveUiSoon();
}

function onResize() {
  viewportW.value = window.innerWidth;
  viewportH.value = window.innerHeight;
  clampBall();
  if (ui.open) clampPanel();
}

const panelStyle = computed(() => ({ left: `${ui.px}px`, top: `${ui.py}px`, width: `${panelW.value}px` }));
const ballStyle = computed(() => ({ left: `${ui.bx}px`, top: `${ui.by}px` }));

let pollTimer = 0;
let tickTimer = 0;
let disposeTitlebar: (() => void) | null = null;

onMounted(() => {
  clampBall();
  void loadState().then(() => discoverFromHost(false).catch(() => {}));
  pollTimer = window.setInterval(() => void loadState(), POLL_MS);
  tickTimer = window.setInterval(() => {
    now.value = Date.now();
  }, 1000);
  window.addEventListener('resize', onResize);
  window.addEventListener('keydown', onKeydown);
  if (hasTitlebarIcon) {
    try {
      disposeTitlebar = props.host.registerTitlebarAction(PLUGIN_ID, () => togglePanel(true)) || null;
    } catch {
      disposeTitlebar = null;
    }
  }
});

onUnmounted(() => {
  window.clearInterval(pollTimer);
  window.clearInterval(tickTimer);
  window.clearTimeout(saveTimer);
  resizeObserver?.disconnect();
  resizeObserver = null;
  window.removeEventListener('resize', onResize);
  window.removeEventListener('keydown', onKeydown);
  window.removeEventListener('pointermove', onBallMove);
  window.removeEventListener('pointerup', onBallUp);
  window.removeEventListener('pointermove', onPanelMove);
  window.removeEventListener('pointerup', onPanelUp);
  saveUiNow();
  try {
    disposeTitlebar?.();
  } catch {
    /* 宿主已清理 */
  }
});
</script>

<template>
  <div class="gdw-root" :class="{ 'is-dark': isDark }" :style="{ zIndex: rootZ || undefined }">
    <button
      class="gdw-ball"
      type="button"
      :style="{ ...ballStyle, '--gdw-ball-color': ballColor }"
      :title="title"
      :aria-label="title"
      :aria-expanded="ui.open"
      @pointerdown="beginBallDrag"
      @click="onBallClick"
    >
      <span class="gdw-ball-value">{{ ballText }}</span>
      <span v-if="alertCount > 0" class="gdw-ball-dot" />
    </button>

    <section v-if="ui.open" ref="panelEl" class="gdw-panel" :style="panelStyle" role="dialog" aria-label="中转余额">
      <header class="gdw-hd" @pointerdown="beginPanelDrag">
        <div class="gdw-hd-title">{{ lang.t('中转余额', 'Relay balance') }}</div>
        <div class="gdw-hd-sum">
          <span v-if="overall.cny" class="gdw-hd-amt">{{ fmtMoney(overall.cny, lang) }}</span>
          <span v-if="overall.usd" class="gdw-hd-amt">+{{ fmtMoney(overall.usd, lang) }}</span>
          <span v-if="!overall.cny && !overall.usd" class="gdw-hd-amt muted">—</span>
        </div>
        <div class="gdw-hd-acts">
          <button type="button" class="gdw-hbtn" :disabled="refreshing" :title="lang.t('立即刷新', 'Refresh')" @click="refreshNow">
            <svg :class="{ 'gdw-spin': refreshing }" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.6-6.4M21 4v5h-5" /></svg>
          </button>
          <button type="button" class="gdw-hbtn" :title="lang.t('设置：站点与密钥', 'Settings: sites & keys')" @click="openSettings">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></svg>
          </button>
          <button type="button" class="gdw-hbtn" :title="lang.t('收起', 'Close')" @click="togglePanel(false)">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        </div>
      </header>

      <div class="gdw-body">
        <div v-if="loadError" class="gdw-banner">{{ loadError }}</div>
        <div v-if="!state" class="gdw-empty">{{ lang.t('读取中…', 'Loading…') }}</div>
        <div v-else-if="instances.length === 0" class="gdw-empty">
          <p>{{ lang.t('还没有站点', 'No sites yet') }}</p>
          <p class="gdw-muted">{{ lang.t('在设置里添加站点地址与 API Key，或让宿主的模型供应商指向 New API / Sub2API。', 'Add a site URL and API key in Settings, or point a host provider at a New API / Sub2API site.') }}</p>
          <button type="button" class="gdw-btn primary" @click="openSettings">{{ lang.t('打开设置', 'Open settings') }}</button>
        </div>
        <template v-else>
          <div v-if="readable.length === 0" class="gdw-empty">
            <p>{{ lang.t('这些站点都读不到余额', 'None of these sites expose a balance') }}</p>
            <p class="gdw-muted">{{ lang.t('去设置页看看每个站点的探测结果。', 'Open Settings to see the probe result for each site.') }}</p>
          </div>
          <SiteCard v-for="inst in readable" :key="inst.key" :inst="inst" :settings="settings" :lang="lang" :now="now" />
          <button v-if="unreadable.length > 0" type="button" class="gdw-unreadable" @click="openSettings">
            <span>{{ lang.t(`另有 ${unreadable.length} 个站点无法识别`, `${unreadable.length} more not readable`) }}</span>
            <span class="gdw-unreadable-reason">{{ unreadableReason }}</span>
            <span class="gdw-unreadable-go">{{ lang.t('前往设置查看详情 ›', 'Details in Settings ›') }}</span>
          </button>
        </template>
      </div>

      <footer class="gdw-ft" @click="openSettings">
        <span>{{ lang.t(`${readable.length} 个站点`, `${readable.length} sites`) }}{{ alertCount > 0 ? lang.t(` · ${alertCount} 个需注意`, ` · ${alertCount} need attention`) : '' }}</span>
        <span class="gdw-ft-link">{{ fmtAgo(state?.lastRefreshedAt ?? 0, lang, now) }}</span>
      </footer>
    </section>
  </div>
</template>
