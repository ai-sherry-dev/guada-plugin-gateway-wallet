<script setup lang="ts">
import { computed } from 'vue';
import { logoFor } from '../logos';
import { fmtAgo, fmtMoney, levelColor, type Lang } from '../format';
import type { Ball } from '../types';

/**
 * 分离式悬浮球 + 就地展开卡。
 *
 * 收起态只有 logo 和数值；点开后在球旁展开一张卡片，补上收起态看不到的信息
 * （中转站：今日/累计/可撑；CPA：5 小时与周额度、进度条、下次重置）。
 * 不做跨实例聚合——订阅额度和余额量纲不同，加在一起没有意义。
 */
const props = defineProps<{
  balls: Ball[];
  lang: Lang;
  side: 'left' | 'right';
  /** 当前展开的球 id（一次只开一个） */
  expanded: string | null;
  now: number;
}>();

const emit = defineEmits<{
  (e: 'pick', id: string): void;
  (e: 'settings'): void;
  (e: 'dragstart', event: PointerEvent): void;
}>();

function ballText(ball: Ball): string {
	if (ball.value === null) return '—';
	if (ball.value.type === 'money') return fmtMoney(ball.value.money, props.lang, { compact: true });
	return `${Math.round(ball.value.percent ?? 0)}%`;
}

function ballTitle(ball: Ball): string {
	if (ball.error) return `${ball.name} · ${ball.error}`;
	if (ball.value === null) return props.lang.t(`${ball.name} · 无数据`, `${ball.name} · no data`);
	if (ball.value.type === 'money') return `${ball.name} · ${fmtMoney(ball.value.money, props.lang)}`;
	return `${ball.name} · ${props.lang.t('剩余额度', 'remaining')} ${Math.round(ball.value.percent ?? 0)}%`;
}

/** 重置时间：MM/DD HH:mm + 相对倒计时。 */
function resetText(ts: number | null): { abs: string; rel: string } {
	if (!ts) return { abs: '', rel: '' };
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, '0');
	const abs = `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
	const diff = ts - props.now;
	if (diff <= 0) return { abs, rel: props.lang.t('已重置', 'reset') };
	const mins = Math.round(diff / 60000);
	const rel = mins < 60 ? props.lang.t(`${mins} 分钟后`, `in ${mins}m`) : mins < 1440 ? props.lang.t(`${Math.round(mins / 60)} 小时后`, `in ${Math.round(mins / 60)}h`) : props.lang.t(`${Math.round(mins / 1440)} 天后`, `in ${Math.round(mins / 1440)}d`);
	return { abs, rel };
}

/** 进度条颜色：≥80 绿、40–79 黄、<40 红（与面板截图里的配色一致）。 */
function meterTone(remaining: number | null): 'ok' | 'warn' | 'bad' {
	if (remaining === null) return 'ok';
	if (remaining >= 80) return 'ok';
	if (remaining >= 40) return 'warn';
	return 'bad';
}

const items = computed(() =>
	props.balls.map((ball) => {
		const windows = (ball.detail?.windows ?? []).slice(0, 3).map((w) => ({
			label: props.lang.zh ? w.label : w.labelEn || w.label,
			remaining: w.remaining,
			pct: w.remaining === null ? 0 : Math.max(0, Math.min(100, w.remaining)),
			tone: meterTone(w.remaining),
			reset: resetText(w.resetAt),
		}));
		return {
			ball,
			logo: logoFor(ball.scheme),
			color: levelColor(ball.level),
			text: ballText(ball),
			title: ballTitle(ball),
			open: props.expanded === ball.id,
			windows,
			today: ball.detail?.today ?? null,
			used: ball.detail?.used ?? null,
			daysLeft: ball.detail?.daysLeft ?? null,
			kindLabel: ball.detail?.kindLabel ?? '',
			account: ball.detail?.account ?? '',
			accounts: ball.detail?.accounts ?? 0,
			ago: fmtAgo(ball.detail?.fetchedAt ?? 0, props.lang, props.now),
		};
	}),
);
</script>

<template>
  <div class="gdw-rail" :class="`side-${side}`">
    <div v-for="item in items" :key="item.ball.id" class="gdw-rail-row">
      <button
        type="button"
        class="gdw-pill"
        :class="{ 'is-active': item.open, 'is-bad': item.ball.level === 'error' }"
        :data-ball-id="item.ball.id"
        :style="{ '--gdw-pill-color': item.color }"
        :title="item.title"
        :aria-label="item.title"
        :aria-expanded="item.open"
        @pointerdown="emit('dragstart', $event)"
        @click="emit('pick', item.ball.id)"
      >
        <img v-if="item.logo" class="gdw-pill-logo" :src="item.logo.src" :alt="item.logo.label" />
        <span v-else class="gdw-pill-text" aria-hidden="true">{{ item.ball.kind === 'cpa' ? 'CPA' : '—' }}</span>
        <span class="gdw-pill-val">{{ item.text }}</span>
      </button>

      <!-- 就地展开：贴着球的一张卡片 -->
      <section v-if="item.open" class="gdw-peek" :class="`side-${side}`" role="dialog" :aria-label="item.ball.name">
        <!-- CPA：每个窗口一行 + 进度条 -->
        <template v-if="item.ball.kind === 'cpa'">
          <div v-for="w in item.windows" :key="w.label" class="gdw-win">
            <div class="gdw-win-hd">
              <span class="gdw-win-label">{{ w.label }}</span>
              <b class="gdw-win-val">{{ w.remaining === null ? '—' : `${Math.round(w.remaining)}%` }}</b>
              <em v-if="w.reset.abs" class="gdw-win-reset">{{ w.reset.abs }}<template v-if="w.reset.rel"> · {{ w.reset.rel }}</template></em>
            </div>
            <div class="gdw-meter" :class="w.tone"><i :style="{ width: `${w.pct}%` }" /></div>
          </div>
          <p v-if="item.windows.length === 0" class="gdw-peek-err">{{ lang.t('暂无窗口数据', 'No window data') }}</p>
        </template>

        <!-- 中转站：今日 / 累计 / 可撑 -->
        <template v-else>
          <dl class="gdw-facts">
            <div>
              <dt>{{ lang.t('今日实扣', 'today') }}</dt>
              <dd>{{ item.today ? fmtMoney(item.today, lang) : '—' }}</dd>
            </div>
            <div>
              <dt>{{ lang.t('累计已用', 'used') }}</dt>
              <dd>{{ fmtMoney(item.used, lang) }}</dd>
            </div>
            <div>
              <dt>{{ lang.t('可撑', 'left') }}</dt>
              <dd>{{ item.daysLeft === null ? '—' : lang.t(`${item.daysLeft} 天`, `${item.daysLeft}d`) }}</dd>
            </div>
          </dl>
        </template>

        <p v-if="item.ball.error" class="gdw-peek-err">{{ item.ball.error }}</p>

        <footer class="gdw-peek-ft">
          <span class="gdw-peek-who">{{ item.kindLabel || item.ball.name }}<template v-if="item.account"> · {{ item.account }}</template></span>
          <span v-if="item.ball.kind === 'cpa' && item.accounts > 0" class="gdw-peek-chip">{{ lang.t(`${item.accounts} 个账号`, `${item.accounts} accounts`) }}</span>
          <span class="gdw-peek-ago">{{ item.ago }}</span>
          <button type="button" class="gdw-gear" :title="lang.t('插件设置', 'Settings')" :aria-label="lang.t('插件设置', 'Settings')" @click.stop="emit('settings')">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></svg>
          </button>
        </footer>
      </section>
    </div>
  </div>
</template>
