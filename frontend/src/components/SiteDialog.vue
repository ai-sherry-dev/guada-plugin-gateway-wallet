<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { InstanceState } from '../types';
import { type Lang } from '../format';

/**
 * 统一的实例弹窗：中转站与 CPA 用同一套表单，只是字段语义不同。
 *
 * - `key` 模式：给已有实例设置/更新密钥（已保存时留空 = 保留）
 * - `add` 模式：新增实例，顶部可切换「中转站 / CPA」
 */
const props = defineProps<{
  modelValue: boolean;
  mode: 'key' | 'add';
  /** key 模式下针对的实例（中转站） */
  site?: InstanceState | null;
  /** key 模式下如果是 CPA，传它的地址 */
  cpaBaseUrl?: string | null;
  lang: Lang;
  busy: boolean;
  error?: string;
}>();
const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void;
  (e: 'submit', value: { kind: 'relay' | 'cpa'; origin: string; apiKey: string; name: string }): void;
}>();

const kind = ref<'relay' | 'cpa'>('relay');
const apiKey = ref('');
const origin = ref('');
const name = ref('');

const isCpa = computed(() => (props.mode === 'key' ? !!props.cpaBaseUrl : kind.value === 'cpa'));
const title = computed(() => {
  if (props.mode === 'key') return isCpa.value ? props.lang.t('配置 CPA 密钥', 'Configure CPA key') : props.lang.t('设置 API Key', 'Set API key');
  return props.lang.t('添加实例', 'Add an instance');
});

const urlLabel = computed(() => (isCpa.value ? props.lang.t('CPA 地址', 'CPA base URL') : props.lang.t('站点地址', 'Site URL')));
const keyLabel = computed(() => (isCpa.value ? props.lang.t('管理密钥', 'Management key') : props.lang.t('API Key', 'API key')));
const urlPlaceholder = computed(() => (isCpa.value ? 'http://127.0.0.1:8317' : 'https://api.example.com/v1'));

const canSubmit = computed(() => {
  if (props.busy) return false;
  if (props.mode === 'add') return origin.value.trim() !== '' && (isCpa.value ? apiKey.value.trim() !== '' : true);
  return apiKey.value.trim() !== '' || (props.site?.hasKey ?? false);
});

const keyPlaceholder = computed(() => {
  const saved = props.mode === 'key' ? (isCpa.value ? true : (props.site?.hasKey ?? false)) : false;
  return saved ? props.lang.t('已保存，留空则保留', 'saved — leave blank to keep') : 'sk-…';
});

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    apiKey.value = '';
    kind.value = props.cpaBaseUrl ? 'cpa' : 'relay';
    origin.value = props.mode === 'add' ? '' : (props.cpaBaseUrl ?? props.site?.origin ?? '');
    name.value = props.mode === 'add' ? '' : (props.site?.name ?? '');
  },
);

const close = () => emit('update:modelValue', false);
const submit = () => {
  if (!canSubmit.value) return;
  emit('submit', { kind: isCpa.value ? 'cpa' : 'relay', origin: origin.value.trim(), apiKey: apiKey.value.trim(), name: name.value.trim() });
};
</script>

<template>
  <GdDialog :model-value="modelValue" :title="title" size="sm" append-to-body @update:model-value="emit('update:modelValue', $event)">
    <div class="gdw-dialog">
      <!-- 新增时选类型；配置密钥时类型由来源决定 -->
      <div v-if="mode === 'add'" class="gdw-kind-switch">
        <button type="button" class="gdw-kind-opt" :class="{ 'is-on': kind === 'relay' }" @click="kind = 'relay'">
          <b>{{ lang.t('中转站', 'Relay site') }}</b>
          <small>{{ lang.t('New API / Sub2API / DeepSeek 官方', 'New API / Sub2API / DeepSeek') }}</small>
        </button>
        <button type="button" class="gdw-kind-opt" :class="{ 'is-on': kind === 'cpa' }" @click="kind = 'cpa'">
          <b>CPA</b>
          <small>{{ lang.t('CliProxyAPI 额度', 'CliProxyAPI quota') }}</small>
        </button>
      </div>

      <p v-if="mode === 'key' && (site || cpaBaseUrl)" class="gdw-dialog-site">{{ site?.name ?? cpaBaseUrl }} · {{ cpaBaseUrl ?? site?.origin }}</p>

      <GdFormField :label="urlLabel" :required="mode === 'add'">
        <GdInput v-model="origin" :placeholder="urlPlaceholder" :disabled="mode === 'key'" @keydown.enter="submit" />
      </GdFormField>

      <GdFormField :label="keyLabel" :error="error">
        <GdInput v-model="apiKey" type="password" :placeholder="keyPlaceholder" @keydown.enter="submit" />
      </GdFormField>

      <GdFormField v-if="mode === 'add' && kind === 'relay'" :label="lang.t('名称（可选）', 'Name (optional)')">
        <GdInput v-model="name" :placeholder="lang.t('例如：主力中转', 'e.g. main relay')" @keydown.enter="submit" />
      </GdFormField>

      <p class="gdw-dialog-note">
        {{ isCpa
          ? lang.t('管理密钥存在本机插件数据目录，只在后端作为请求头使用；每个 CPA 实例在悬浮窗里单独占一个球。', 'The key stays in the local plugin data directory and is only used as a request header. Each CPA instance gets its own floating ball.')
          : lang.t('会先识别站点跑的是哪套账本（New API / Sub2API / DeepSeek 官方），认不出时说明原因，不会硬猜余额。', 'The ledger software is identified first; if unknown, it says so instead of guessing.') }}
      </p>
    </div>

    <template #footer>
      <GdButton :disabled="busy" @click="close">{{ lang.t('取消', 'Cancel') }}</GdButton>
      <GdButton type="primary" :loading="busy" :disabled="!canSubmit" @click="submit">{{ mode === 'add' ? lang.t('添加', 'Add') : lang.t('保存', 'Save') }}</GdButton>
    </template>
  </GdDialog>
</template>
