<script setup lang="ts">
import { computed, getCurrentInstance, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { createApi, errorMessage, fmtAgo, fmtCompact, fmtMoney, isAlert, langOf, levelColor, levelText } from './format';
import { useHostTheme } from './theme';
import type { CpaInstance, PluginState } from './types';
import SiteCard from './components/SiteCard.vue';
import BallRail from './components/BallRail.vue';

const SETTINGS_COMPONENT = 'WalletSettings';

/**
 * 中转站余额悬浮窗：右下角常驻小球显示合计余额（低于阈值变黄/红），点开看每个站点的
 * 余额 / 今日实扣 / 累计已用 / 可撑天数 / 趋势。站点与密钥都在宿主设置页管理。
 */
const props = withDefaults(defineProps<{ pluginId?: string; sessionId?: string | null; host?: any }>(), { pluginId: 'gateway-wallet' });

const PLUGIN_ID = props.pluginId;
const UI_KEY = 'gdw:ui:v1';
const POLL_MS = 45_000;
/** 球宽（rail 宽度）：竖排一列，球内是 logo + 数值 */
const BALL = 56;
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
  /** 贴哪一边：拖到左半屏吸附左边，右半屏吸附右边 */
  side: 'left' | 'right';
  /** 面板打开时定位到的球 */
  activeBall: string | null;
}
function loadUi(): UiState {
  const fallback: UiState = { bx: window.innerWidth - BALL - 16, by: window.innerHeight - 260, px: 0, py: 0, open: false, side: 'right', activeBall: null };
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

/** 小球颜色取最差的可读站点：余额耗尽/偏低才算差；认不出的站点只进底部小字，不影响配色。 */
const worst = computed(() => {
  const levels = readable.value.map((item) => item.level);
  if (levels.some((level) => level === 'error' || level === 'empty')) return 'error' as const;
  if (levels.some((level) => level === 'low' || level === 'stale')) return 'low' as const;
  if (levels.length === 0) return 'pending' as const;
  if (levels.every((level) => level === 'pending')) return 'pending' as const;
  return 'ok' as const;
});
const alertCount = computed(() => readable.value.filter((item) => isAlert(item, settings.value)).length);

/** CPA 实例（面板里的独立分区） */
const cpaInstances = computed(() => state.value?.cpa?.instances ?? []);

/** CPA 实例显示名：优先供应商名，否则用去掉协议的地址。 */
function cpaName(inst: CpaInstance): string {
  if (inst.provider?.name) return inst.provider.name;
  return String(inst.baseURL || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

/** CPA 的 level 字符串 → 面板/球的四档语义 */function cpaLevel(level: string): 'ok' | 'low' | 'empty' | 'error' | 'pending' {
  if (level === 'ok') return 'ok';
  if (level === 'low') return 'low';
  if (level === 'exhausted') return 'empty';
  if (level === 'nokey') return 'pending';
  return 'error';
}

/** 统一球列表：钱包站点 + CPA 实例，一个实例一个球（后端已算好，前端不再聚合）。 */
const balls = computed(() => state.value?.balls ?? []);

/** rail 总高：球 46 + 间距 6，用于贴边时算可拖范围。 */
const PILL_H = 46;
const PILL_GAP = 6;
const railHeight = computed(() => Math.max(PILL_H, balls.value.length * (PILL_H + PILL_GAP) - PILL_GAP));

/**
 * 点某个球：面板只显示这一条。
 * 比滚动定位更直接——不用猜用户想不想看别的站点，返回按钮一下就能回到全部。
 */
function pickBall(id: string) {
  ui.activeBall = ui.activeBall === id ? null : id;
  if (!ui.open) togglePanel(true);
  nextTick(clampPanel);
}

/** 当前聚焦的球（null = 显示全部） */
const focusedBall = computed(() => balls.value.find((b) => b.id === ui.activeBall) ?? null);
/** 聚焦到某个钱包站点时，只渲染那一条 */
const focusedWallet = computed(() => (focusedBall.value?.kind === 'wallet' ? readable.value.find((i) => i.key === focusedBall.value!.key) ?? null : null));
/** 聚焦到某个 CPA 实例时，只渲染那一条 */
const focusedCpa = computed(() => (focusedBall.value?.kind === 'cpa' ? cpaInstances.value.find((i) => i.key === focusedBall.value!.key) ?? null : null));
/** 面板是否处于「单条聚焦」模式 */
const focused = computed(() => focusedBall.value !== null);
/** 单条模式下的标题 */
const focusTitle = computed(() => focusedBall.value?.name ?? '');

function clearFocus() {
  ui.activeBall = null;
  nextTick(clampPanel);
}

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
  const h = railHeight.value;
  ui.bx = Math.max(8, Math.min(ui.bx, viewportW.value - BALL - 8));
  ui.by = Math.max(8, Math.min(ui.by, viewportH.value - h - 8));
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
  if (moved) snapToEdge();
  // 没拖动 = 点击某个球：打开面板并定位到那一条
  saveUiSoon();
}

/** 松手吸附：落在屏幕左半边贴左，右半边贴右（整体一起动，不各自吸附）。 */
function snapToEdge() {
  const centerX = ui.bx + BALL / 2;
  ui.side = centerX < viewportW.value / 2 ? 'left' : 'right';
  ui.bx = ui.side === 'left' ? 12 : viewportW.value - BALL - 12;
  clampBall();
  if (ui.open) nextTick(clampPanel);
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
const railStyle = computed(() => ({ left: `${ui.bx}px`, top: `${ui.by}px` }));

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
    <div class="gdw-rail-wrap" :style="railStyle" @pointerdown="beginBallDrag">
      <BallRail :balls="balls" :lang="lang" :side="ui.side" :active-id="ui.activeBall" @pick="pickBall" />
    </div>

    <section v-if="ui.open" ref="panelEl" class="gdw-panel" :style="panelStyle" role="dialog" aria-label="中转余额">
      <header class="gdw-hd" @pointerdown="beginPanelDrag">
        <div class="gdw-hd-title">
          <button v-if="focused" type="button" class="gdw-back" :title="lang.t('返回全部', 'Back to all')" @click="clearFocus">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
          </button>
          <span>{{ focused ? focusTitle : lang.t('供应商总览', 'Providers') }}</span>
        </div>
        <div v-if="!focused" class="gdw-hd-sum">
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
          <div v-if="!focused && readable.length === 0" class="gdw-empty">
            <p>{{ lang.t('这些站点都读不到余额', 'None of these sites expose a balance') }}</p>
            <p class="gdw-muted">{{ lang.t('去设置页看看每个站点的探测结果。', 'Open Settings to see the probe result for each site.') }}</p>
          </div>
          <!-- 聚焦模式：只显示被点的那一条 -->
          <SiteCard v-if="focusedWallet" :inst="focusedWallet" :settings="settings" :lang="lang" :now="now" :default-open="true" />

          <template v-if="!focused">
            <div v-for="inst in readable" :key="inst.key" :data-ball-id="`wallet:${inst.key}`" class="gdw-anchor">
              <SiteCard :inst="inst" :settings="settings" :lang="lang" :now="now" />
            </div>
          </template>
          <!-- CPA（CliProxyAPI）额度：与余额分开显示，不聚合成一个数字 -->
          <div v-if="focusedCpa" class="gdw-cpa-sec">
            <div class="gdw-cpa-card">
              <div class="gdw-cpa-hd">
                <span class="gdw-cpa-name" :title="focusedCpa.baseURL">{{ cpaName(focusedCpa) }}</span>
                <span class="gdw-cpa-pct" :style="{ color: levelColor(cpaLevel(focusedCpa.level.level)) }">
                  {{ focusedCpa.level.remaining === null ? '—' : `${Math.round(focusedCpa.level.remaining)}%` }}
                </span>
              </div>
              <div class="gdw-cpa-meta">
                <span v-if="focusedCpa.level.level === 'nokey'" class="gdw-cpa-warn">{{ lang.t('未配置管理密钥', 'no management key') }}</span>
                <span v-else-if="focusedCpa.quota?.error" class="gdw-cpa-warn">{{ focusedCpa.quota.error.message }}</span>
                <span v-else>{{ lang.t(`${focusedCpa.quota?.accounts?.length ?? 0} 个账号`, `${focusedCpa.quota?.accounts?.length ?? 0} accounts`) }}</span>
                <span class="gdw-cpa-ago">{{ fmtAgo(focusedCpa.quota?.fetchedAt ?? 0, lang, now) }}</span>
              </div>
            </div>
          </div>

          <div v-if="!focused && cpaInstances.length > 0" class="gdw-cpa-sec">
            <div class="gdw-cpa-sec-hd">
              {{ lang.t('CPA 额度', 'CPA quota') }}
              <span class="gdw-cpa-sec-sub">{{ lang.t(`${cpaInstances.length} 个实例`, `${cpaInstances.length} instances`) }}</span>
            </div>
            <div v-for="inst in cpaInstances" :key="inst.key" :data-ball-id="`cpa:${inst.key}`" class="gdw-cpa-card">
              <div class="gdw-cpa-hd">
                <span class="gdw-cpa-name" :title="inst.baseURL">{{ cpaName(inst) }}</span>
                <span class="gdw-cpa-pct" :style="{ color: levelColor(cpaLevel(inst.level.level)) }">
                  {{ inst.level.remaining === null ? '—' : `${Math.round(inst.level.remaining)}%` }}
                </span>
              </div>
              <div class="gdw-cpa-meta">
                <span v-if="inst.level.level === 'nokey'" class="gdw-cpa-warn">{{ lang.t('未配置管理密钥', 'no management key') }}</span>
                <span v-else-if="inst.quota?.error" class="gdw-cpa-warn">{{ inst.quota.error.message }}</span>
                <span v-else>{{ lang.t(`${inst.quota?.accounts?.length ?? 0} 个账号`, `${inst.quota?.accounts?.length ?? 0} accounts`) }}</span>
                <span class="gdw-cpa-ago">{{ fmtAgo(inst.quota?.fetchedAt ?? 0, lang, now) }}</span>
              </div>
            </div>
          </div>
          <button v-if="!focused && unreadable.length > 0" type="button" class="gdw-unreadable" @click="openSettings">
            <span>{{ lang.t(`另有 ${unreadable.length} 个站点无法识别`, `${unreadable.length} more not readable`) }}</span>
            <span class="gdw-unreadable-reason">{{ unreadableReason }}</span>
            <span class="gdw-unreadable-go">{{ lang.t('前往设置查看详情 ›', 'Details in Settings ›') }}</span>
          </button>
        </template>
      </div>

      <footer class="gdw-ft" @click="focused ? clearFocus() : openSettings()">
        <span v-if="focused">{{ lang.t('只看这一条 · 点此返回全部', 'Single item · click for all') }}</span>
        <span v-else>{{ lang.t(`${readable.length} 个站点 · ${cpaInstances.length} 个 CPA`, `${readable.length} sites · ${cpaInstances.length} CPA`) }}{{ alertCount > 0 ? lang.t(` · ${alertCount} 个需注意`, ` · ${alertCount} need attention`) : '' }}</span>
        <span class="gdw-ft-link">{{ fmtAgo(state?.lastRefreshedAt ?? 0, lang, now) }}</span>
      </footer>
    </section>
  </div>
</template>
