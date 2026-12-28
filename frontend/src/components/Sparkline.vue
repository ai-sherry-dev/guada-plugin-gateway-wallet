<script setup lang="ts">
import { computed } from 'vue';
import type { HistoryPoint } from '../types';

/** 余额曲线：把每日快照画成一条折线，面积做淡淡填充。少于两个点不画（不假装有趋势）。 */
const props = defineProps<{ points: HistoryPoint[]; color: string }>();

const W = 100;
const H = 26;

const path = computed(() => {
  const points = props.points.slice(-14);
  if (points.length < 2) return null;
  const values = points.map((p) => p.amount);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || Math.max(1, max * 0.1);
  const stepX = W / (points.length - 1);
  const y = (v: number) => H - 2 - ((v - min) / span) * (H - 4);
  const coords = points.map((p, i) => `${(i * stepX).toFixed(2)},${y(p.amount).toFixed(2)}`);
  return { line: `M${coords.join(' L')}`, area: `M0,${H} L${coords.join(' L')} L${W},${H} Z`, last: points[points.length - 1] };
});
</script>

<template>
  <svg v-if="path" class="gdw-spark" :viewBox="`0 0 ${W} ${H}`" preserveAspectRatio="none" aria-hidden="true">
    <path :d="path.area" :fill="color" opacity="0.12" />
    <path :d="path.line" fill="none" :stroke="color" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke" />
  </svg>
  <div v-else class="gdw-spark-empty">{{ points.length === 1 ? '今天开始记录' : '暂无趋势' }}</div>
</template>
