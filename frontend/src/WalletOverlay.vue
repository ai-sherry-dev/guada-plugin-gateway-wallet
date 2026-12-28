<script setup lang="ts">
import { computed, getCurrentInstance, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { createApi, errorMessage, langOf } from './format';
import { useHostTheme } from './theme';
import type { PluginState } from './types';
import BallRail from './components/BallRail.vue';

/**
 * 悬浮球（分离式）+ 就地展开卡。
 *
 * 交互：点球 → 该球旁展开卡片（再点收起）；拖动球列 → 整列移动、松手贴边；
 * 卡片里的齿轮 → 跳到宿主设置页的插件分组。
 * 没有「大面板」这一层了。
 */
const props = defineProps<{ host?: any }>();
const PLUGIN_ID = 'gateway-wallet';
const UI_KEY = 'gdw:ui:v2';
/** 胶囊默认宽度（实际宽度随内容变化，用 railW() 取真实值） */
const BALL_FALLBACK = 84;
const PILL_H = 46;
const PILL_GAP = 6;

const api = createApi(PLUGIN_ID, props.host || null);
const shared = (window as any).__GuaDaShared__;
const locale = ref<string>(shared?.runtime?.locale ?? '');
watch(
	() => shared?.runtime?.locale,
	(next: string) => {
		locale.value = next ?? '';
	},
);
const lang = computed(() => langOf(locale.value));
const { isDark } = useHostTheme();

interface UiState {
	bx: number;
	by: number;
	side: 'left' | 'right';
	/** 展开的球 id */
	open: string | null;
}
function loadUi(): UiState {
	// 首次加载时 DOM 还没有胶囊，用兜底宽度估位置；挂载后会按真实宽度夹取
	const fallback: UiState = { bx: window.innerWidth - BALL_FALLBACK - 16, by: window.innerHeight - 240, side: 'right', open: null };
	try {
		const raw = window.localStorage.getItem(UI_KEY);
		// 只恢复位置与贴边方向；展开状态不恢复——否则刷新后卡片自带展开，
		// 用户第一次点球其实是在收起，看着像"点不开"。
		const saved = raw ? JSON.parse(raw) : null;
		return saved ? { ...fallback, bx: saved.bx ?? fallback.bx, by: saved.by ?? fallback.by, side: saved.side ?? fallback.side, open: null } : fallback;
	} catch {
		return fallback;
	}
}
const ui = reactive<UiState>(loadUi());
let saveTimer = 0;
function saveUiSoon() {
	window.clearTimeout(saveTimer);
	saveTimer = window.setTimeout(() => {
		try {
			window.localStorage.setItem(UI_KEY, JSON.stringify({ bx: ui.bx, by: ui.by, side: ui.side }));
		} catch {
			/* 存不下就算了 */
		}
	}, 300);
}

const state = ref<PluginState | null>(null);
const now = ref(Date.now());
const loadError = ref('');
const viewportW = ref(window.innerWidth);
const viewportH = ref(window.innerHeight);

const balls = computed(() => state.value?.balls ?? []);

/** 悬浮球尺寸档位（设置页可切），CSS 用 data-size 驱动三档变量 */
const ballSize = computed(() => state.value?.settings?.ballSize ?? 'md');

// 设置页改完尺寸后立即重算位置（不必等下一轮轮询）
watch(ballSize, () => {
	nextTick(() => {
		clampBall();
		clampPeek();
		saveUiSoon();
	});
});

/** rail 总高（用于夹取） */
const railHeight = computed(() => Math.max(PILL_H, balls.value.length * (PILL_H + PILL_GAP) - PILL_GAP));

function clampBall() {
	const h = railHeight.value;
	ui.bx = Math.max(8, Math.min(ui.bx, viewportW.value - railW() - 8));
	ui.by = Math.max(8, Math.min(ui.by, viewportH.value - h - 8));
}

async function loadState() {
	try {
		state.value = await api.getState();
		now.value = Date.now();
		loadError.value = '';
	} catch (error) {
		loadError.value = errorMessage(error, lang.value);
	}
}

/** 拖拽结束后紧接着的 click 不能当点击处理 */
let suppressClick = false;

/** 展开方向跟随当前位置（不再吸附，只决定卡片往哪边长） */
function syncSide() {
	ui.side = ui.bx + railW() / 2 < viewportW.value / 2 ? 'left' : 'right';
}

function onBallClick(id: string) {
	if (suppressClick) return;
	toggleBall(id);
}

function toggleBall(id: string) {
	ui.open = ui.open === id ? null : id;
	saveUiSoon();
}

function openSettings() {
	ui.open = null;
	saveUiSoon();
	const host = props.host;
	if (host && typeof host.openSettings === 'function') host.openSettings(PLUGIN_ID);
	else if (host && typeof host.openPanel === 'function') host.openPanel(PLUGIN_ID);
}

// ── 拖拽：只有真的拖动才改定位 ──
let drag: { sx: number; sy: number; bx: number; by: number; ball: HTMLElement | null } | null = null;
let moved = false;

function beginDrag(event: PointerEvent) {
	if (event.button !== 0) return;
	const ball = (event.target as HTMLElement)?.closest?.('.gdw-pill') as HTMLElement | null;
	// 只记录起点，不碰布局，保证「点击不位移」
	drag = { sx: event.clientX, sy: event.clientY, bx: ui.bx, by: ui.by, ball };
	moved = false;
	window.addEventListener('pointermove', onMove);
	window.addEventListener('pointerup', onUp);
	window.addEventListener('pointercancel', onUp);
}

function onMove(event: PointerEvent) {
	if (!drag) return;
	const dx = event.clientX - drag.sx;
	const dy = event.clientY - drag.sy;
	if (!moved && Math.abs(dx) + Math.abs(dy) <= 4) return;
	if (!moved) {
		moved = true;
		const wrap = railEl.value;
		if (wrap) {
			// 首次越过阈值：锁定当前位置再切到 left/top
			const r = wrap.getBoundingClientRect();
			drag.bx = r.left;
			drag.by = r.top;
			drag.sx = event.clientX;
			drag.sy = event.clientY;
			wrap.style.transition = 'none';
			wrap.classList.add('is-dragging');
		}
	}
	ui.bx = drag.bx + (event.clientX - drag.sx);
	ui.by = drag.by + (event.clientY - drag.sy);
	clampBall();
	syncSide();
}

function onUp() {
	window.removeEventListener('pointermove', onMove);
	window.removeEventListener('pointerup', onUp);
	window.removeEventListener('pointercancel', onUp);
	const wasMoved = moved;
	drag = null;
	railEl.value?.classList.remove('is-dragging');
	nextTick(() => {
		if (railEl.value) railEl.value.style.transition = '';
	});
	if (!wasMoved) return; // 没拖动：点击由 click 事件处理，这里什么都不做

	// 拖动结束：保持当前位置（不做边缘吸附），只记下贴哪边决定展开方向
	suppressClick = true;
	window.setTimeout(() => {
		suppressClick = false;
	}, 320);
	syncSide();
	clampBall();
	saveUiSoon();
}

const railEl = ref<HTMLElement | null>(null);
/** 胶囊实际宽度（内容不同宽度不同，夹取和贴边都要用真实值） */
function railW(): number {
	const w = railEl.value?.offsetWidth ?? 0;
	return w > 0 ? w : BALL_FALLBACK;
}
const railStyle = computed(() => ({ left: `${ui.bx}px`, top: `${ui.by}px` }));

function onResize() {
	viewportW.value = window.innerWidth;
	viewportH.value = window.innerHeight;
	clampBall();
	clampPeek();
}

/**
 * 展开卡垂直夹取：球贴近屏幕顶/底时，卡片居中展开会超屏。
 * 只调整卡片的 margin-top（不改它的 transform，避开入场动画），把卡片夹回屏幕内。
 */
let peekClampTimer = 0;
function applyPeekShift(shiftPx: number) {
	const wrap = railEl.value;
	if (!wrap) return;
	for (const row of wrap.querySelectorAll<HTMLElement>('.gdw-rail-row')) {
		const peek = row.querySelector<HTMLElement>('.gdw-peek');
		if (!peek) continue;
		if (shiftPx === 0) peek.style.removeProperty('margin-top');
		else peek.style.marginTop = `${Math.round(shiftPx)}px`;
	}
}

function clampPeek() {
	window.clearTimeout(peekClampTimer);
	peekClampTimer = window.setTimeout(() => {
		const wrap = railEl.value;
		if (!wrap) return;
		// 不读 transform 下的 getBoundingClientRect（入场动画未完成时读数不准）：
		// 用行几何中心 + offsetHeight 算自然居中位置，幂等写入一次 margin-top。
		applyPeekShift(0);
		const peek = wrap.querySelector<HTMLElement>('.gdw-peek');
		if (!peek) return;
		const row = peek.closest<HTMLElement>('.gdw-rail-row');
		if (!row) return;
		const rowR = row.getBoundingClientRect();
		const h = peek.offsetHeight;
		const naturalTop = rowR.top + rowR.height / 2 - h / 2;
		const minTop = 8;
		const maxTop = window.innerHeight - h - 8;
		const desiredTop = Math.max(minTop, Math.min(naturalTop, maxTop));
		const shift = desiredTop - naturalTop;
		applyPeekShift(Math.abs(shift) < 1 ? 0 : shift);
	}, 0);
}

watch(() => [ui.open, balls.value.length, ballSize.value], () => {
	nextTick(() => clampPeek());
});

let poll: number | undefined;
let tick: number | undefined;
const hasTitlebarIcon = !!(props.host && typeof props.host.registerTitlebarAction === 'function');
let disposeTitlebar: (() => void) | void | undefined;

onMounted(() => {
	clampBall();
	void loadState();
	poll = window.setInterval(() => void loadState(), 30000);
	tick = window.setInterval(() => {
		now.value = Date.now();
	}, 30000);
	window.addEventListener('resize', onResize);
	window.addEventListener('keydown', onKeydown);
	window.addEventListener('gdw:settings-updated', onSettingsUpdated);
	if (hasTitlebarIcon) {
		disposeTitlebar = props.host.registerTitlebarAction(PLUGIN_ID, () => {
			if (balls.value.length === 0) return openSettings();
			ui.open = ui.open === null ? balls.value[0].id : null;
			saveUiSoon();
		});
	}
});

/** 设置页改了尺寸/阈值：立刻重读，别等下一轮轮询 */
function onSettingsUpdated() {
	void loadState();
}

function onKeydown(event: KeyboardEvent) {
	if (event.key === 'Escape' && ui.open !== null) {
		ui.open = null;
		saveUiSoon();
		event.stopPropagation();
	}
}

onUnmounted(() => {
	window.clearInterval(poll);
	window.clearInterval(tick);
	window.clearTimeout(peekClampTimer);
	window.removeEventListener('resize', onResize);
	window.removeEventListener('keydown', onKeydown);
	window.removeEventListener('gdw:settings-updated', onSettingsUpdated);
	try {
		disposeTitlebar?.();
	} catch {
		/* 宿主已清理 */
	}
});
</script>

<template>
  <div class="gdw-root" :class="{ 'is-dark': isDark }" :data-size="ballSize">
    <div ref="railEl" class="gdw-rail-wrap" :style="railStyle" @pointerdown="beginDrag">
      <BallRail
        :balls="balls"
        :lang="lang"
        :side="ui.side"
        :expanded="ui.open"
        :now="now"
        @pick="onBallClick"
        @settings="openSettings"
      />
      <p v-if="loadError" class="gdw-boot-err">{{ loadError }}</p>
    </div>
  </div>
</template>
