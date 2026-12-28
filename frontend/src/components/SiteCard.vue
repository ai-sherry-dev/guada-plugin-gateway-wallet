<script setup lang="ts">
import { computed, ref } from 'vue';
import type { InstanceState, PluginState, TokenBuckets } from '../types';
import { daysText, errorText, fmtAgo, fmtCount, fmtExpire, fmtMoney, isAlert, langOf, levelColor, levelText, schemeLabel, type Lang } from '../format';
import { logoFor } from '../logos';
import Sparkline from './Sparkline.vue';

/**
 * 一个站点的账本卡：余额 / 今日实扣 / 累计已用三个数字 + 可撑天数 + 趋势 + 令牌信息 + token 桶。
 * 站点没公布的字段显示「—」，错误时保留上次数字并说明原因。
 */
const props = defineProps<{
	inst: InstanceState;
	settings: PluginState['settings'];
	lang: Lang;
	now: number;
	/** 单条聚焦时默认展开（此时它是面板里唯一的内容） */
	defaultOpen?: boolean;
}>();

const open = ref(props.defaultOpen === true);
const wallet = computed(() => props.inst.wallet);
const color = computed(() => levelColor(props.inst.level));
const alert = computed(() => isAlert(props.inst, props.settings));
const unlimited = computed(() => wallet.value?.unlimited === true);

const who = computed(() => {
  const w = wallet.value;
  if (!w) return '';
  // 站名已经在标题里了，这里只放「账本程序 · 套餐」
  return [schemeLabel(w.scheme, props.lang), w.plan].filter((v) => v && v !== '').join(' · ');
});

const keyLine = computed(() => {
  const w = wallet.value;
  if (!w) return '';
  return [w.keyHint ?? props.inst.keyHint ?? '', w.keyName ? `${props.lang.zh ? '令牌' : 'key'} ${w.keyName}` : ''].filter(Boolean).join(' · ');
});

/** 令牌区只在站点真的公布了这些信息时出现。 */
const tokenRows = computed(() => {
  const w = wallet.value;
  if (!w) return [];
  const rows: Array<[string, string]> = [];
  if (w.unlimited) rows.push([props.lang.zh ? '额度' : 'quota', props.lang.zh ? '不限（这把 key）' : 'unlimited (this key)']);
  if (w.neverExpires) rows.push([props.lang.zh ? '到期' : 'expires', props.lang.zh ? '永不过期' : 'never']);
  else if (w.expiresAt) rows.push([props.lang.zh ? '到期' : 'expires', fmtExpire(w.expiresAt, props.lang)]);
  if (w.modelLimits && w.modelLimits.length > 0) rows.push([props.lang.zh ? '可用模型' : 'models', w.modelLimits.join(' · ')]);
  return rows;
});

const bucketRows = computed(() => {
  const w = wallet.value;
  if (!w) return [] as Array<{ title: string; rows: Array<[string, string]> }>;
  const build = (title: string, buckets: TokenBuckets | undefined) => {
    if (!buckets) return null;
    const rows: Array<[string, string]> = [];
    if (buckets.requests !== undefined) rows.push([props.lang.zh ? '请求' : 'requests', fmtCount(buckets.requests)]);
    if (buckets.inputTokens !== undefined) rows.push([props.lang.zh ? '输入' : 'input', fmtCount(buckets.inputTokens)]);
    if (buckets.outputTokens !== undefined) rows.push([props.lang.zh ? '输出' : 'output', fmtCount(buckets.outputTokens)]);
    if (buckets.cacheReadTokens !== undefined) rows.push([props.lang.zh ? '缓存读' : 'cache read', fmtCount(buckets.cacheReadTokens)]);
    if (buckets.totalTokens !== undefined) rows.push([props.lang.zh ? '合计 token' : 'total tokens', fmtCount(buckets.totalTokens)]);
    return rows.length > 0 ? { title, rows } : null;
  };
  return [build(props.lang.zh ? '今日用量' : 'today', w.todayTokens), build(props.lang.zh ? '累计用量' : 'total', w.totalTokens)].filter((v): v is { title: string; rows: Array<[string, string]> } => v !== null);
});

const rateText = computed(() => {
  const rate = wallet.value?.rate;
  if (!rate) return '';
  const parts: string[] = [];
  if (rate.rpm !== undefined) parts.push(`RPM ${fmtCount(rate.rpm)}`);
  if (rate.tpm !== undefined) parts.push(`TPM ${fmtCount(rate.tpm)}`);
  return parts.join(' · ');
});

/** 趋势图两侧的最小/最大余额，让折线有参照（否则看着像一条无意义的斜线）。 */
const historyMin = computed(() => (props.inst.history.length > 0 ? Math.min(...props.inst.history.map((p) => p.amount)) : 0));
const historyMax = computed(() => (props.inst.history.length > 0 ? Math.max(...props.inst.history.map((p) => p.amount)) : 0));
</script>

<template>
  <section class="gdw-site" :class="{ alert }">
    <header class="gdw-site-hd" @click="open = !open">
      <img v-if="logoFor(inst.scheme)" class="gdw-site-logo" :src="logoFor(inst.scheme)!.src" :alt="logoFor(inst.scheme)!.label" :title="logoFor(inst.scheme)!.label" />
      <i v-else class="gdw-dot" :style="{ background: color }" />
      <b class="gdw-site-name" :title="inst.origin">{{ inst.name }}</b>
      <i v-if="logoFor(inst.scheme)" class="gdw-dot" :style="{ background: color }" />
      <span class="gdw-chip">{{ schemeLabel(inst.scheme, lang) }}</span>
      <span class="gdw-chip" :class="inst.level === 'ok' ? 'ok' : inst.level === 'low' || inst.level === 'stale' ? 'warn' : inst.level === 'error' || inst.level === 'empty' ? 'bad' : ''">{{ levelText(inst.level, lang) }}</span>
      <span v-if="inst.daysLeft !== null" class="gdw-chip" :class="typeof inst.daysLeft === 'number' && inst.daysLeft <= settings.lowDays ? 'warn' : ''">{{ daysText(inst.daysLeft, lang) }}</span>
      <i class="gdw-caret" :class="{ open }" />
    </header>

    <div v-if="!inst.hasKey" class="gdw-need">
      <span>{{ lang.t('这个站点还没有 API Key', 'No API key for this site') }}</span>
    </div>
    <div v-else-if="inst.error" class="gdw-err">
      <p>{{ errorText(inst.error, lang) }}</p>
      <p v-if="inst.stale" class="gdw-muted">{{ lang.t('下面是上次成功读到的数字。', 'Showing the last successful read.') }} · {{ fmtAgo(inst.fetchedAt, lang, now) }}</p>
      <p v-else-if="inst.error.detail" class="gdw-muted">{{ inst.error.detail }}</p>
    </div>

    <template v-if="wallet">
      <div class="gdw-who">{{ who }}<span v-if="keyLine"> · {{ keyLine }}</span></div>

      <div class="gdw-stats">
        <div class="gdw-stat" :class="{ low: alert && inst.level !== 'ok' }">
          <div class="gdw-stat-v" :style="{ color }">{{ unlimited && !wallet.remaining ? lang.t('不限', 'unlimited') : fmtMoney(wallet.remaining, lang) }}</div>
          <div class="gdw-stat-l">{{ lang.t('余额', 'balance') }}</div>
        </div>
        <div class="gdw-stat">
          <div class="gdw-stat-v">{{ wallet.todayAvailable ? fmtMoney(wallet.today, lang) : '—' }}</div>
          <div class="gdw-stat-l">{{ lang.t('今日实扣', 'today spend') }}</div>
        </div>
        <div class="gdw-stat">
          <div class="gdw-stat-v">{{ fmtMoney(wallet.used, lang) }}</div>
          <div class="gdw-stat-l">{{ lang.t('累计已用', 'used') }}</div>
        </div>
      </div>

      <div class="gdw-spark-row">
        <Sparkline :points="inst.history" :color="color" />
      </div>
      <div v-if="inst.history.length >= 2" class="gdw-spark-axis">
        <span>{{ fmtMoney({ display: historyMin, currency: inst.history[inst.history.length - 1].currency }, lang) }}</span>
        <span>{{ lang.t(`近 ${inst.history.length} 天余额`, `balance · last ${inst.history.length} days`) }}</span>
        <span>{{ fmtMoney({ display: historyMax, currency: inst.history[inst.history.length - 1].currency }, lang) }}</span>
      </div>

      <p v-if="wallet.todayList" class="gdw-muted">{{ lang.t(`今日标价 ${fmtMoney(wallet.todayList, lang)}，上面是站点实扣。`, `List price today ${fmtMoney(wallet.todayList, lang)}; the figure above is actual spend.`) }}</p>
      <p v-else-if="!wallet.todayAvailable && wallet.todayUnavailableReason === 'official-no-today'" class="gdw-muted">{{ lang.t('官方余额接口不提供今日消费。', 'The official balance API has no daily spend.') }}</p>
      <p v-else-if="!wallet.todayAvailable && wallet.todayUnavailableReason" class="gdw-muted">{{ lang.t('站点没有开放今日日志。', 'This site does not expose daily logs.') }}</p>
      <p v-if="wallet.isAvailable === false" class="gdw-warn">{{ lang.t('这把 key 当前不可用。', 'This key is currently unavailable.') }}</p>
      <p v-if="wallet.unlimited && !wallet.remaining" class="gdw-muted">{{ lang.t('这把 key 额度不限，站点账户余额读不到。', 'The key is unlimited; the account balance is not exposed.') }}</p>
      <p v-for="item in wallet.otherBalances ?? []" :key="item.currency" class="gdw-muted">
        {{ lang.t(`另有 ${item.currency} ${fmtMoney(item.remaining, lang)}`, `Also ${item.currency} ${fmtMoney(item.remaining, lang)}`) }}
      </p>
      <p v-if="(wallet.granted || wallet.toppedUp) && open" class="gdw-muted">
        <template v-if="wallet.granted">{{ lang.t('赠金', 'granted') }} {{ fmtMoney(wallet.granted, lang) }}</template>
        <template v-if="wallet.granted && wallet.toppedUp"> · </template>
        <template v-if="wallet.toppedUp">{{ lang.t('充值', 'topped up') }} {{ fmtMoney(wallet.toppedUp, lang) }}</template>
      </p>

      <template v-if="open">
        <div v-if="tokenRows.length > 0" class="gdw-block">
          <div class="gdw-block-t">{{ lang.t('令牌', 'Token') }}</div>
          <div v-for="[k, v] in tokenRows" :key="k" class="gdw-row"><span>{{ k }}</span><span class="gdw-row-v">{{ v }}</span></div>
        </div>
        <div v-for="group in bucketRows" :key="group.title" class="gdw-block">
          <div class="gdw-block-t">{{ group.title }}</div>
          <div v-for="[k, v] in group.rows" :key="k" class="gdw-row"><span>{{ k }}</span><span class="gdw-row-v">{{ v }}</span></div>
        </div>
        <div v-if="rateText" class="gdw-block">
          <div class="gdw-block-t">{{ lang.t('速率', 'Rate') }}</div>
          <div class="gdw-row"><span>{{ rateText }}</span></div>
        </div>
      </template>

      <footer class="gdw-site-ft">
        <span>{{ inst.host }} · {{ inst.stale ? lang.t('上次读取', 'last read') : lang.t('从站点账本读取', 'read from ledger') }} {{ fmtAgo(inst.fetchedAt, lang, now) }}</span>
        <button type="button" class="gdw-link" @click="open = !open">{{ open ? lang.t('收起', 'less') : lang.t('更多', 'more') }}</button>
      </footer>
    </template>
  </section>
</template>
