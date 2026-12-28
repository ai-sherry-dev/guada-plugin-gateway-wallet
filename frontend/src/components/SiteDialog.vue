<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { InstanceState } from '../types';
import { type Lang } from '../format';

/**
 * 站点弹窗（复用宿主 Gd 组件）：
 *  - `key`：为已有站点设置/更新 API Key（已保存时留空 = 保留）
 *  - `add`：手动新增站点（地址 + Key + 名称）
 *
 * 设置页平时不显示输入框（一屏全是密钥框太重），点「配置」/「添加站点」才打开。
 */
const props = defineProps<{
  modelValue: boolean;
  mode: 'key' | 'add';
  site?: InstanceState | null;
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

const title = computed(() => (props.mode === 'add' ? props.lang.t('添加站点', 'Add a site') : props.lang.t('设置 API Key', 'Set API key')));
const canSubmit = computed(() => {
  if (props.busy) return false;
  if (props.mode === 'add') return origin.value.trim() !== '';
  return apiKey.value.trim() !== '' || (props.site?.hasKey ?? false);
});
const keyPlaceholder = computed(() => (props.site?.hasKey ? props.lang.t('已保存，留空则保留', 'saved — leave blank to keep') : 'sk-…'));

watch(
  () => props.modelValue,
  async (open) => {
    if (!open) return;
    apiKey.value = '';
    origin.value = props.mode === 'add' ? '' : props.site?.origin ?? '';
    name.value = props.mode === 'add' ? '' : props.site?.name ?? '';
    await nextTick();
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
      <p v-if="mode === 'key' && site" class="gdw-dialog-site">{{ site.name }} · {{ site.origin }}</p>

      <GdFormField v-if="mode === 'add'" :label="lang.t('站点地址', 'Site URL')" required>
        <GdInput v-model="origin" placeholder="https://api.example.com/v1" @keydown.enter="submit" />
      </GdFormField>

      <GdFormField :label="lang.t('API Key', 'API key')" :error="error">
        <GdInput v-model="apiKey" type="password" :placeholder="keyPlaceholder" @keydown.enter="submit" />
      </GdFormField>

      <GdFormField v-if="mode === 'add'" :label="lang.t('名称（可选）', 'Name (optional)')">
        <GdInput v-model="name" :placeholder="lang.t('例如：主力中转', 'e.g. main relay')" @keydown.enter="submit" />
      </GdFormField>

      <p class="gdw-dialog-note">
        {{ mode === 'add'
          ? lang.t('会先识别站点跑的是哪套账本（New API / Sub2API / DeepSeek 官方），认不出时说明原因，不会硬猜余额。Key 会写进本机插件数据目录的 config.json，只在宿主进程内使用。', 'The ledger software is identified first; if unknown, it says so instead of guessing. The key is written to config.json in the local plugin data directory and only used inside the host process.')
          : lang.t('Key 会写进本机插件数据目录的 config.json，只在宿主进程内作为请求头使用，不会回传到页面，也不写日志。', 'The key is written to config.json in the local plugin data directory and only used as a request header inside the host process — never sent to the page, never logged.') }}
      </p>
    </div>

    <template #footer>
      <GdButton :disabled="busy" @click="close">{{ lang.t('取消', 'Cancel') }}</GdButton>
      <GdButton type="primary" :loading="busy" :disabled="!canSubmit" @click="submit">{{ mode === 'add' ? lang.t('添加', 'Add') : lang.t('保存', 'Save') }}</GdButton>
    </template>
  </GdDialog>
</template>
