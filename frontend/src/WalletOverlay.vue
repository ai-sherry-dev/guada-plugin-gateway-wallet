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
/** 球宽（rail 宽度） */
const BALL = 56;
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
	const fallback: UiState = { bx: window.innerWidth - BALL - 16, by: window.innerHeight - 240, side: 'right', open: null };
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
	saveTimer = window.setTimeout(() => {
		try {
			window.localStorage.setItem(UI_KEY, JSON.stringify(ui));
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

/** rail 总高（用于夹取） */
const railHeight = computed(() => Math.max(PILL_H, balls.value.length * (PILL_H + PILL_GAP) - PILL_GAP));

function clampBall() {
	const h = railHeight.value;
	ui.bx = Math.max(8, Math.min(ui.bx, viewportW.value - BALL - 8));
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
}

function onUp() {
	window.removeEventListener('pointermove', onMove);
	window.removeEventListener('pointerup', onUp);
	window.removeEventListener('pointercancel', onUp);
	const wasMoved = moved;
	const ballEl = drag?.ball ?? null;
	drag = null;
	railEl.value?.classList.remove('is-dragging');
	nextTick(() => {
		if (railEl.value) railEl.value.style.transition = '';
	});
	if (wasMoved) {
		// 松手吸附到就近一侧
		ui.side = ui.bx + BALL / 2 < viewportW.value / 2 ? 'left' : 'right';
		ui.bx = ui.side === 'left' ? 12 : viewportW.value - BALL - 12;
		clampBall();
		saveUiSoon();
		return;
	}
	// 没移动 = 点击
	const id = ballEl?.getAttribute('data-ball-id');
	if (id) toggleBall(id);
}

const railEl = ref<HTMLElement | null>(null);
const railStyle = computed(() => ({ left: `${ui.bx}px`, top: `${ui.by}px` }));

function onResize() {
	viewportW.value = window.innerWidth;
	viewportH.value = window.innerHeight;
	clampBall();
}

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
	if (hasTitlebarIcon) {
		disposeTitlebar = props.host.registerTitlebarAction(PLUGIN_ID, () => {
			if (balls.value.length === 0) return openSettings();
			ui.open = ui.open === null ? balls.value[0].id : null;
			saveUiSoon();
		});
	}
});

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
	window.removeEventListener('resize', onResize);
	window.removeEventListener('keydown', onKeydown);
	try {
		disposeTitlebar?.();
	} catch {
		/* 宿主已清理 */
	}
});
</script>

<template>
  <div class="gdw-root" :class="{ 'is-dark': isDark }">
    <div ref="railEl" class="gdw-rail-wrap" :style="railStyle" @pointerdown="beginDrag">
      <BallRail
        :balls="balls"
        :lang="lang"
        :side="ui.side"
        :expanded="ui.open"
        :now="now"
        @pick="toggleBall"
        @settings="openSettings"
      />
      <p v-if="loadError" class="gdw-boot-err">{{ loadError }}</p>
    </div>
  </div>
</template>
