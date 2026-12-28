<script setup lang="ts">
import { computed } from 'vue';
import { logoFor } from '../logos';
import { fmtMoney, levelColor, type Lang } from '../format';
import type { Ball } from '../types';

/**
 * 分离式悬浮球：一个实例一个球，竖排一列，整体拖拽。
 *
 * 为什么不做整体聚合：订阅额度（CPA 的百分比）和余额（中转站金额）量纲不同，
 * 加在一起没有意义。分开显示后，用户扫一眼就知道「哪个还有多少」。
 */
const props = defineProps<{
  balls: Ball[];
  lang: Lang;
  /** 贴哪一边：决定球上文字的朝向与圆角 */
  side: 'left' | 'right';
  /** 当前打开面板时高亮的球 id */
  activeId?: string | null;
}>();

const emit = defineEmits<{
  (e: 'pick', id: string): void;
  (e: 'dragstart', event: PointerEvent): void;
}>();

/** 球上显示的短信息：金额取整到一位小数，百分比取整。 */
function ballText(ball: Ball): string {
	if (ball.value === null) return '—';
	if (ball.value.type === 'money') return fmtMoney(ball.value.money, props.lang, { compact: true });
	return `${Math.round(ball.value.percent)}%`;
}

function ballTitle(ball: Ball): string {
	if (ball.error) return `${ball.name} · ${ball.error}`;
	if (ball.value === null) return props.lang.t(`${ball.name} · 无数据`, `${ball.name} · no data`);
	if (ball.value.type === 'money') return `${ball.name} · ${fmtMoney(ball.value.money, props.lang)}`;
	return `${ball.name} · ${props.lang.t('剩余额度', 'remaining')} ${Math.round(ball.value.percent)}%`;
}

const items = computed(() =>
	props.balls.map((ball) => ({
		ball,
		logo: logoFor(ball.scheme),
		color: levelColor(ball.level),
		text: ballText(ball),
		title: ballTitle(ball),
	})),
);
</script>

<template>
  <div class="gdw-rail" :class="`side-${side}`">
    <button
      v-for="item in items"
      :key="item.ball.id"
      type="button"
      class="gdw-pill"
      :class="{ 'is-active': activeId === item.ball.id, 'is-bad': item.ball.level === 'error' }"
      :data-ball-id="item.ball.id"
      :style="{ '--gdw-pill-color': item.color }"
      :title="item.title"
      :aria-label="item.title"
      @pointerdown="emit('dragstart', $event)"
      @click="emit('pick', item.ball.id)"
    >
      <img v-if="item.logo" class="gdw-pill-logo" :src="item.logo.src" :alt="item.logo.label" />
      <span v-else class="gdw-pill-text" aria-hidden="true">{{ item.ball.kind === 'cpa' ? 'CPA' : '—' }}</span>
      <span class="gdw-pill-val">{{ item.text }}</span>
    </button>
  </div>
</template>
