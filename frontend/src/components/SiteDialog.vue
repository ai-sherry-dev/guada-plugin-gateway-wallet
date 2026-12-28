<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { InstanceState } from '../types';
import { type Lang } from '../format';

/**
 * 实例弹窗。**不问类型**——用户只填地址和密钥，后端自己判断这是
 * New API / Sub2API / DeepSeek 官方 还是 CPA（它们本质上都是反代或官方端点，
 * 让用户去选类型只是把插件该干的识别工作推给用户）。
 *
 * - `key` 模式：给已有实例设置/更新密钥（已保存时留空 = 保留）
 * - `add` 模式：新增，地址 + 密钥（名称可选）
 */
const props = defineProps<{
  modelValue: boolean;
  mode: 'key' | 'add';
  site?: InstanceState | null;
  /** key 模式下如果目标是 CPA，传它的地址 */
  cpaBaseUrl?: string | null;
  lang: Lang;
  busy: boolean;
  error?: string;
}>();
const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void;
  (e: 'submit', value: { origin: string; apiKey: string; name: string }): void;
}>();

const apiKey = ref('');
const origin = ref('');
const name = ref('');

const isCpaTarget = computed(() => props.mode === 'key' && !!props.cpaBaseUrl);
const title = computed(() => {
  if (props.mode === 'add') return props.lang.t('添加实例', 'Add an instance');
  return isCpaTarget.value ? props.lang.t('配置管理密钥', 'Configure management key') : props.lang.t('设置 API Key', 'Set API key');
});

/** 密钥的称呼随目标变：CPA 叫管理密钥，中转站叫 API Key */
const keyLabel = computed(() => (isCpaTarget.value ? props.lang.t('管理密钥', 'Management key') : props.lang.t('密钥', 'Key')));
const keyPlaceholder = computed(() => {
  const saved = props.mode === 'key';
  return saved ? props.lang.t('已保存，留空则保留', 'saved — leave blank to keep') : props.lang.t('sk-… 或 CPA 管理密钥', 'sk-… or CPA management key');
});

const canSubmit = computed(() => {
  if (props.busy) return false;
  if (props.mode === 'add') return origin.value.trim() !== '';
  return apiKey.value.trim() !== '' || (props.site?.hasKey ?? false) || isCpaTarget.value;
});

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    apiKey.value = '';
    origin.value = props.mode === 'add' ? '' : (props.cpaBaseUrl ?? props.site?.origin ?? '');
    name.value = props.mode === 'add' ? '' : (props.site?.name ?? '');
  },
);

const close = () => emit('update:modelValue', false);
const submit = () => {
  if (!canSubmit.value) return;
  emit('submit', { origin: origin.value.trim(), apiKey: apiKey.value.trim(), name: name.value.trim() });
};
</script>

<template>
  <GdDialog :model-value="modelValue" :title="title" size="sm" append-to-body @update:model-value="emit('update:modelValue', $event)">
    <div class="gdw-dialog">
      <p v-if="mode === 'key' && (site || cpaBaseUrl)" class="gdw-dialog-site">{{ site?.name ?? cpaBaseUrl }} · {{ cpaBaseUrl ?? site?.origin }}</p>

      <GdFormField :label="lang.t('地址', 'Address')" :required="mode === 'add'">
        <GdInput v-model="origin" placeholder="https://api.example.com/v1" :disabled="mode === 'key'" @keydown.enter="submit" />
      </GdFormField>

      <GdFormField :label="keyLabel" :error="error">
        <GdInput v-model="apiKey" type="password" :placeholder="keyPlaceholder" @keydown.enter="submit" />
      </GdFormField>

      <GdFormField v-if="mode === 'add'" :label="lang.t('名称（可选）', 'Name (optional)')">
        <GdInput v-model="name" :placeholder="lang.t('例如：主力中转', 'e.g. main relay')" @keydown.enter="submit" />
      </GdFormField>

      <p class="gdw-dialog-note">
        {{ mode === 'add'
          ? lang.t('保存后自动识别面板类型（New API / Sub2API / DeepSeek 官方 / CPA），认不出会说明原因。', 'Detects the panel type on save (New API / Sub2API / DeepSeek official / CPA); if it cannot, it says why.')
          : lang.t('密钥只存在本机插件数据目录，仅在宿主进程内作为请求头使用。', 'The key stays in the local plugin data directory and is only used as a request header in the host process.') }}
      </p>
    </div>

    <template #footer>
      <GdButton :disabled="busy" @click="close">{{ lang.t('取消', 'Cancel') }}</GdButton>
      <GdButton type="primary" :loading="busy" :disabled="!canSubmit" @click="submit">{{ mode === 'add' ? lang.t('添加', 'Add') : lang.t('保存', 'Save') }}</GdButton>
    </template>
  </GdDialog>
</template>
