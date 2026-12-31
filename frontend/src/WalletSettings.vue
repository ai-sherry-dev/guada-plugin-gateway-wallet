<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { createApi, daysText, errorMessage, fmtAgo, fmtMoney, langOf, levelColor, levelText, schemeLabel, type Lang } from './format';
import { useHostTheme } from './theme';
import type { HostProvider, PluginState } from './types';
import SiteDialog from './components/SiteDialog.vue';
import { logoFor } from './logos';

/**
 * 设置页（宿主 `settings` slot）：站点与密钥、阈值、自动发现开关。
 * API Key 只上行不回显——已保存的站点只显示脱敏值，输入框留空提交 = 保留原 Key。
 */
const props = withDefaults(defineProps<{ pluginId?: string; sessionId?: string | null; host?: any }>(), { pluginId: 'gateway-wallet' });

const api = createApi(props.pluginId, props.host || null);
const shared = (window as any).__GuaDaShared__;
const locale = ref<string>(shared?.runtime?.locale ?? '');
watch(
  () => shared?.runtime?.locale,
  (v) => {
    locale.value = v ?? '';
  },
);
const lang = computed<Lang>(() => langOf(locale.value));
const { isDark } = useHostTheme();

const state = ref<PluginState | null>(null);
const busy = ref(false);
const error = ref('');
const notice = ref('');
const now = ref(Date.now());
let noticeTimer = 0;

function flash(text: string) {
  notice.value = text;
  window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => {
    notice.value = '';
  }, 2500);
}

const form = reactive({ refreshMinutes: 10, lowCny: 5, lowUsd: 1, lowDays: 3 });
const dirty = computed(() => {
  const s = state.value?.settings;
  return !!s && (Number(form.refreshMinutes) !== s.refreshMinutes || Number(form.lowCny) !== s.lowCny || Number(form.lowUsd) !== s.lowUsd || Number(form.lowDays) !== s.lowDays);
});

/** Key 存储说明（悬停「?」显示）：分清两类来源，并给出本机目录方便自己找/删。 */
const keyStorageTip = computed(() => {
  const base = lang.value.zh
    ? '手动添加的 Key 写进本机 config.json；来自宿主供应商的 Key 每次向宿主现取、不落盘。都只在宿主进程内作为请求头使用，不回传页面、不写日志。'
    : 'Keys you add are written to the local config.json; provider keys are fetched on demand and never stored. Both stay inside the host process — never sent to the page, never logged.';
  return state.value?.dataDir ? `${base}\n${state.value.dataDir}` : base;
});

/* ── 悬浮球尺寸（即时生效，不需要点保存） ── */
const sizeOptions = computed(() => [
	{ value: 'sm', label: lang.value.t('小', 'S') },
	{ value: 'md', label: lang.value.t('中', 'M') },
	{ value: 'lg', label: lang.value.t('大', 'L') },
]);
const ballSize = computed(() => state.value?.settings?.ballSize ?? 'md');

async function pickSize(size: 'sm' | 'md' | 'lg') {
	if (ballSize.value === size) return;
	await run(async () => {
		applyState(await api.updateSettings({ ballSize: size }));
		// 悬浮球是另一个组件实例，通知它立刻重读（否则要等 30s 轮询）
		window.dispatchEvent(new CustomEvent('gdw:settings-updated'));
	});
}

function applyState(next: PluginState) {
  const unsaved = dirty.value;
  state.value = next;
  now.value = Date.now();
  if (!unsaved) Object.assign(form, next.settings);
  error.value = '';
}

async function run(fn: () => Promise<unknown>, done?: string): Promise<boolean> {
  busy.value = true;
  try {
    await fn();
    if (done) flash(done);
    return true;
  } catch (e) {
    error.value = errorMessage(e) || String(e);
    return false;
  } finally {
    busy.value = false;
  }
}

async function loadState() {
  try {
    applyState(await api.getState());
  } catch (e) {
    error.value = errorMessage(e) || String(e);
  }
}

async function discoverFromHost(force = false) {
  const providers = await api.loadHostProviders();
  if (providers === null) return;
  applyState(await api.discover(providers, force));
}

/** 立即刷新所有实例（按钮在「实例」标题旁，不再占用设置项一行）。 */
async function refreshNow() {
	await run(async () => applyState(await api.refresh()), lang.value.t('已刷新', 'Refreshed'));
}

/* ── 阈值自动保存：改完停手 600ms 就写回，不用点按钮 ── */
const saving = ref(false);
const savedAt = ref(0);
/** 存完多久内还显示提示（毫秒） */
const SAVED_HINT_MS = 1600;
const justSaved = ref(false);
let justSavedTimer = 0;

async function saveSettings() {
	if (!dirty.value) return;
	saving.value = true;
	try {
		const next = await api.updateSettings({
			refreshMinutes: Number(form.refreshMinutes),
			lowCny: Number(form.lowCny),
			lowUsd: Number(form.lowUsd),
			lowDays: Number(form.lowDays),
		});
		applyState(next);
		if (state.value) Object.assign(form, state.value.settings);
		savedAt.value = Date.now();
		justSaved.value = true;
		window.clearTimeout(justSavedTimer);
		justSavedTimer = window.setTimeout(() => {
			justSaved.value = false;
		}, SAVED_HINT_MS);
	} catch (error) {
		error.value = errorMessage(error as Error, lang.value);
	} finally {
		saving.value = false;
	}
}

let autoSaveTimer = 0;
watch(
	() => [form.refreshMinutes, form.lowCny, form.lowUsd, form.lowDays],
	() => {
		if (!dirty.value) return;
		window.clearTimeout(autoSaveTimer);
		autoSaveTimer = window.setTimeout(() => void saveSettings(), 600);
	},
);

// ── 手动站点 ──
const confirmKey = ref('');

function removeSite(inst: PluginState['instances'][number]) {
  if (confirmKey.value !== inst.key) {
    confirmKey.value = inst.key;
    return;
  }
  confirmKey.value = '';
  void run(async () => applyState(await api.saveManual({ origin: inst.origin, remove: true })), lang.value.t('站点已移除', 'Site removed'));
}

function closeSite(inst: PluginState['instances'][number]) {
  if (!inst.providerId) return;
  void run(async () => applyState(await api.setProvider({ providerId: inst.providerId, enabled: false })), lang.value.t('已关闭自动发现', 'Discovery disabled'));
}

// ── 弹窗（站点 Key / 新增站点） ──
const dialogOpen = ref(false);
const dialogMode = ref<'key' | 'add'>('add');
const dialogSite = ref<PluginState['instances'][number] | null>(null);
/** 配置 CPA 密钥时的目标地址（null = 这次是中转站） */
const dialogCpaUrl = ref<string | null>(null);
const dialogError = ref('');

function openKeyDialog(inst: PluginState['instances'][number]) {
  dialogMode.value = 'key';
  dialogSite.value = inst;
  dialogCpaUrl.value = null;
  dialogError.value = '';
  dialogOpen.value = true;
}

function openAddDialog() {
  dialogMode.value = 'add';
  dialogSite.value = null;
  dialogCpaUrl.value = null;
  dialogError.value = '';
  dialogOpen.value = true;
}

/**
 * 弹窗提交。新增时不问类型：交给后端 `add_instance` 自己识别
 * （New API / Sub2API / DeepSeek 官方 → 钱包站点；CPA → CPA 实例）。
 * 成功后用返回的 added 信息告诉用户「识别成了什么」。
 */
async function onDialogSubmit(value: { origin: string; apiKey: string; name: string }) {
	dialogError.value = '';
	let detected = '';
	const ok = await run(async () => {
		if (dialogMode.value === 'add') {
			const next = (await api.addInstance(value)) as PluginState & { added?: { kind: string; scheme: string } };
			applyState(next);
			const label =
				next.added?.scheme === 'newapi'
					? 'New API'
					: next.added?.scheme === 'sub2api'
						? 'Sub2API'
						: next.added?.scheme === 'deepseek'
							? lang.value.t('DeepSeek 官方', 'DeepSeek official')
							: next.added?.scheme === 'cpa'
								? 'CPA'
								: '';
			detected = label ? lang.value.t(`已识别为 ${label}`, `Detected as ${label}`) : '';
			return;
		}
		// 配置密钥：CPA 目标走 CPA，其余走钱包
		if (dialogCpaUrl.value !== null) {
			applyState(await api.saveCpaInstance({ baseURL: dialogCpaUrl.value, managementKey: value.apiKey }));
			return;
		}
		applyState(await api.saveManual({ origin: value.origin, apiKey: value.apiKey, name: value.name }));
	});
	if (ok) {
		dialogOpen.value = false;
		flash(dialogMode.value === 'add' ? detected || lang.value.t('已添加', 'Added') : lang.value.t('已保存', 'Saved'));
	} else {
		dialogError.value = error.value;
	}
}

// ── 宿主供应商（自动发现） ──
const providers = ref<HostProvider[]>([]);
/** null = 还没读到宿主列表（或读取失败），与「确实没有供应商」区分开。 */
const providersLoaded = ref<boolean | null>(null);

/** 已接入的宿主供应商（能在实例列表里对上 providerId）。 */
const adoptedProviders = computed(() => {
  const seen = new Set((state.value?.instances ?? []).map((item) => item.providerId).filter(Boolean));
  return providers.value.filter((provider) => provider.id && seen.has(provider.id));
});

/** 认不出的候选：默认不接入，想试可以手动接入。 */
const candidates = computed(() => state.value?.candidates ?? []);

/** 已接入的宿主供应商（能在实例列表里对上 providerId）。 */const providerState = computed(() => {
  const disabled = new Set(state.value?.settings.disabledProviders ?? []);
  return providers.value
    .map((provider) => {
      const inst = (state.value?.instances ?? []).find((item) => item.providerId === provider.id);
      return {
        provider,
        disabled: provider.id ? disabled.has(provider.id) : false,
        connected: !!inst,
        origin: String(provider.apiUrl || provider.apiBase || provider.baseUrl || ''),
        keyHint: inst?.keyHint ?? null,
        // 面板类型：已接入的从实例取，未接入的从候选里取（logo 用）
        scheme: inst?.scheme ?? (state.value?.candidates ?? []).find((c) => c.providerId === provider.id)?.scheme ?? null,
      };
    })
    .filter((row) => row.connected || row.disabled);
});

/* ── CPA（CliProxyAPI）实例：可以有多个，各配各的管理密钥 ── */
const cpaInstances = computed(() => state.value?.cpa?.instances ?? []);

/** 配置某个 CPA 实例的管理密钥：走与站点同一个弹窗（key 模式 + cpaBaseUrl） */
function openCpaKey(inst: { baseURL: string }) {
	dialogMode.value = 'key';
	dialogSite.value = null;
	dialogCpaUrl.value = inst.baseURL;
	dialogError.value = '';
	dialogOpen.value = true;
}

/** 移除一个 CPA 实例 */
async function removeCpa(inst: { baseURL: string }) {
	await run(async () => applyState(await api.saveCpaInstance({ baseURL: inst.baseURL, remove: true })), lang.value.t('已移除', 'Removed'));
}

/** CPA 实例显示名：优先供应商名，否则去掉协议的地址 */
function cpaName(inst: { baseURL: string; provider?: { name: string } | null }): string {
	if (inst.provider?.name) return inst.provider.name;
	return String(inst.baseURL || '')
		.replace(/^https?:\/\//, '')
		.replace(/\/+$/, '');
}

/** CPA level → 四档语义（与钱包一致） */
function cpaLevel(level: string): 'ok' | 'low' | 'empty' | 'error' | 'pending' {
	if (level === 'ok') return 'ok';
	if (level === 'low') return 'low';
	if (level === 'exhausted') return 'empty';
	if (level === 'nokey') return 'pending';
	return 'error';
}

/** 认不出的原因一句话。 */
function reasonText(reason: string): string {
  const zh = lang.value.zh;
  if (reason === 'web-session-only') return zh ? '额度只对网页登录态开放' : 'quota only via web session';
  if (reason === 'not-newapi') return zh ? '/api/status 不像 New API（自研面板）' : '/api/status is not New API';
  if (reason === 'no-signature') return zh ? '没有已知的账本接口' : 'no known ledger endpoint';
  if (reason === 'unreachable') return zh ? '连不上' : 'unreachable';
  if (reason === 'ambiguous') return zh ? '探测结果不明确' : 'ambiguous probe';
  return reason;
}

/** 用户显式把「认不出」的候选接入（当作手动站点，失败会在卡片上说明原因）。 */
function adoptCandidate(candidate: { origin: string; name: string }) {
  void run(async () => applyState(await api.saveManual({ origin: candidate.origin, name: candidate.name })), lang.value.t('已接入', 'Adopted'));
}

function toggleProvider(provider: HostProvider, enabled: boolean) {
  if (!provider.id) return;
  void run(async () => applyState(await api.setProvider({ providerId: provider.id, enabled })), enabled ? lang.value.t('已开启', 'Enabled') : lang.value.t('已关闭', 'Disabled'));
}

async function loadProviders() {
  const list = await api.loadHostProviders();
  providers.value = list ?? [];
  providersLoaded.value = list !== null;
}

let pollTimer = 0;
let tickTimer = 0;
onMounted(() => {
  void loadState();
  void loadProviders();
  void discoverFromHost(false).catch(() => {});
  pollTimer = window.setInterval(() => void loadState(), 45_000);
  tickTimer = window.setInterval(() => {
    now.value = Date.now();
  }, 1000);
});
onUnmounted(() => {
  window.clearInterval(pollTimer);
  window.clearInterval(tickTimer);
  window.clearTimeout(noticeTimer);
  window.removeEventListener('resize', drawTreeLines);
});

/**
 * 统一的实例行：中转站和 CPA 两套数据源映射成同一套卡片字段。
 *
 * 卡片结构完全一致（主值 / 标签 / 三格数据 / 底部操作），内容按类型填：
 * 中转站是「今日实扣 · 累计已用 · 可撑天数」，CPA 是「账号 · 今日请求 · 刷新」。
 */
interface WindowRow {
	key: string;
	label: string;
	remaining: number | null;
	pct: number;
	tone: 'ok' | 'warn' | 'bad';
	reset: string;
}

interface AccountRow {
	key: string;
	name: string;
	provider: string;
	windows: WindowRow[];
}

interface SettingRow {
	id: string;
	kind: 'wallet' | 'cpa';
	name: string;
	subtitle: string;
	logo: { src: string; label: string } | null;
	schemeLabel: string;
	levelLabel: string;
	bad: boolean;
	/** 右侧主值 */
	main: string;
	mainTone: 'ok' | 'warn' | 'bad' | 'muted';
	/** 中间摘要（收起态） */
	summary: string;
	/** 左侧小标签（如「官方」「New API」） */
	badge: string;
	/** 账号数（仅 CPA 多账户显示） */
	countTag: string;
	/** 多账户 CPA 才可展开 */
	expandable: boolean;
	expanded: boolean;
	accounts: AccountRow[];
	error: string;
	hasKey: boolean;
	removable: boolean;
	removeLabel: string;
	configure: () => void;
	remove: () => void;
}

/** 展开状态只存在内存里：每次进设置页默认收起，避免把一堆账号全摊开。 */
const expandedIds = ref<string[]>([]);
function toggleRow(row: SettingRow) {
	if (!row.expandable) return;
	expandedIds.value = expandedIds.value.includes(row.id)
		? expandedIds.value.filter((id) => id !== row.id)
		: [...expandedIds.value, row.id];
	nextTick(() => drawTreeLines());
}

/* ── 账户连接线：主干锁死在图标中心，圆角弯出横接到每张账户卡左边 ── */
const listRef = ref<HTMLElement | null>(null);

/** 同步直接画（nextTick 后 DOM 已就位）：不依赖 rAF，避免后台窗口 rAF 节流 + 轮询触发取消导致连线永远不出现。 */
function drawTreeLines() {
	const root = listRef.value;
	if (!root) return;
	root.querySelectorAll('.gdw-rsvg').forEach((el) => el.remove());
	root.querySelectorAll<HTMLElement>('.gdw-rcard.is-open').forEach((card) => {
		const items = [...card.querySelectorAll<HTMLElement>('.gdw-racct')];
		const icon = card.querySelector<HTMLElement>('.gdw-rlogo');
		if (items.length === 0 || !icon) return;

		const cr = card.getBoundingClientRect();
		const iconR = icon.getBoundingClientRect();
		const x = +(iconR.left + iconR.width / 2 - cr.left).toFixed(2);
		const topY = +(iconR.bottom - cr.top + 4).toFixed(1);
		const pts = items.map((el) => {
			const r = el.getBoundingClientRect();
			return { x: +(r.left - cr.left).toFixed(1), y: +(r.top - cr.top + r.height / 2).toFixed(1) };
		});
		const last = pts[pts.length - 1];
		// 圆角半径不超过到卡边的距离，避免缩进很小时反向折回
		const R = Math.max(3, Math.min(12, (last.x - x) * 0.6));

		const ns = 'http://www.w3.org/2000/svg';
		const svg = document.createElementNS(ns, 'svg');
		svg.setAttribute('class', 'gdw-rsvg');
		svg.setAttribute('width', String(Math.ceil(cr.width)));
		svg.setAttribute('height', String(Math.ceil(cr.height)));
		const mk = (d: string) => {
			const p = document.createElementNS(ns, 'path');
			p.setAttribute('d', d);
			p.setAttribute('fill', 'none');
			return p;
		};
		svg.appendChild(mk(`M ${x} ${topY} L ${x} ${last.y - R} A ${R} ${R} 0 0 0 ${x + R} ${last.y} L ${last.x} ${last.y}`));
		for (let i = 0; i < pts.length - 1; i += 1) {
			const t = pts[i];
			svg.appendChild(mk(`M ${x} ${t.y - R} A ${R} ${R} 0 0 0 ${x + R} ${t.y} L ${t.x} ${t.y}`));
		}
		card.prepend(svg);
	});
}

onMounted(() => {
	drawTreeLines();
	window.addEventListener('resize', drawTreeLines);
});

/** 窗口标签与后端 cpaWindowLabel 同一套口径（不引后端模块，保持前端独立）。 */
function windowLabel(w: { windowType?: string; label?: string }) {
	const t = String(w.windowType || '').toLowerCase();
	if (t === '5h' || t === 'five_hour' || t === 'fivehour') return lang.value.t('5 小时', '5-hour');
	if (t === '7d' || t === 'weekly' || t === 'week') return lang.value.t('周限额', 'Weekly');
	return String(w.label || '').trim() || (t || lang.value.t('额度', 'quota'));
}

const winTone = (v: number) => (v >= 80 ? ('ok' as const) : v >= 40 ? ('warn' as const) : ('bad' as const));

function fmtResetAt(ts: number | null | undefined) {
	if (!ts) return '';
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, '0');
	const diff = ts - now.value;
	const mins = Math.round(diff / 60000);
	const rel = diff <= 0
		? lang.value.t('已重置', 'reset')
		: mins < 60
			? lang.value.t(`${mins} 分钟后`, `in ${mins}m`)
			: mins < 1440
				? lang.value.t(`${Math.round(mins / 60)} 小时后`, `in ${Math.round(mins / 60)}h`)
				: lang.value.t(`${Math.round(mins / 1440)} 天后`, `in ${Math.round(mins / 1440)}d`);
	return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} ${rel}`;
}

const rows = computed<SettingRow[]>(() => {
	const list: SettingRow[] = [];

	for (const inst of state.value?.instances ?? []) {
		const id = `wallet:${inst.key}`;
		const mainVal = inst.wallet ? fmtMoney(inst.wallet.remaining, lang.value) : '—';
		const tone: SettingRow['mainTone'] =
			inst.level === 'error' || inst.level === 'empty'
				? 'bad'
				: inst.level === 'low' || inst.level === 'stale'
					? 'warn'
					: inst.level === 'ok'
						? 'ok'
						: 'muted';
		const parts = [
			inst.wallet ? lang.value.t(`余额 ${mainVal}`, `Bal ${mainVal}`) : '',
			inst.wallet?.todayAvailable ? lang.value.t(`今日 ${fmtMoney(inst.wallet.today, lang.value)}`, `Today ${fmtMoney(inst.wallet.today, lang.value)}`) : '',
			inst.daysLeft !== null && inst.daysLeft !== undefined ? lang.value.t(`可撑 ${daysText(inst.daysLeft, lang.value)}`, `${daysText(inst.daysLeft, lang.value)} left`) : '',
		].filter(Boolean);
		list.push({
			id,
			kind: 'wallet',
			name: inst.name,
			subtitle: inst.origin,
			logo: logoFor(inst.scheme),
			schemeLabel: schemeLabel(inst.scheme, lang.value),
			levelLabel: levelText(inst.level, lang.value),
			bad: inst.level === 'error' || inst.level === 'empty',
			main: mainVal,
			mainTone: tone,
			summary: parts.length ? parts.join(' · ') : levelText(inst.level, lang.value),
			badge: inst.scheme === 'deepseek' ? lang.value.t('官方', 'Official') : schemeLabel(inst.scheme, lang.value),
			countTag: '',
			expandable: false,
			expanded: false,
			accounts: [],
			error: inst.error
				? inst.error.code === 'unknown-software'
					? lang.value.t('认不出这个面板的账本接口', 'Unknown ledger endpoint for this panel')
					: inst.error.message
				: '',
			hasKey: inst.hasKey,
			removable: true,
			removeLabel:
				inst.source === 'provider'
					? lang.value.t('关闭', 'Stop')
					: confirmKey.value === inst.key
						? lang.value.t('确认移除？', 'Confirm?')
						: lang.value.t('移除', 'Remove'),
			configure: () => openKeyDialog(inst),
			remove: () => (inst.source === 'provider' ? closeSite(inst) : removeSite(inst)),
		});
	}

	for (const inst of cpaInstances.value) {
		const id = `cpa:${inst.key}`;
		const level = cpaLevel(inst.level.level);
		const rawAccounts = (inst.quota?.accounts ?? []).filter((a) => a && !a.error);

		const accounts: AccountRow[] = rawAccounts.map((a, idx) => {
			const rawWins = Array.isArray((a as { windows?: unknown[] }).windows)
				? ((a as { windows: { windowType?: string; label?: string; remainingPercent?: number | null; resetAt?: number | null }[] }).windows)
				: [];
			const windows: WindowRow[] = rawWins
				.filter((w) => w && typeof w.remainingPercent === 'number')
				.map((w, wIdx) => {
					const rem = w.remainingPercent as number;
					return {
						key: `${idx}-${wIdx}`,
						label: windowLabel(w),
						remaining: rem,
						pct: Math.max(0, Math.min(100, rem)),
						tone: winTone(rem),
						reset: fmtResetAt(w.resetAt ?? null),
					};
				});
			return {
				key: String(a.name || idx),
				name: String(a.name || lang.value.t('未命名账号', 'unnamed')),
				provider: String((a as { provider?: string }).provider || ''),
				windows,
			};
		});

		// 代表账户：剔除有 0% 窗口的号 → 取最紧窗口最小者；全是 0% 时退回全体
		const levelOf = (acc: AccountRow) => (acc.windows.length ? Math.min(...acc.windows.map((w) => w.remaining ?? 0)) : null);
		const withVal = accounts.map((acc) => ({ acc, v: levelOf(acc) })).filter((x): x is { acc: AccountRow; v: number } => x.v !== null);
		const healthy = withVal.filter((x) => x.v > 0);
		const pool = (healthy.length ? healthy : withVal).slice().sort((a, b) => a.v - b.v);
		const rep = pool[0]?.acc ?? null;
		const repVal = pool[0]?.v ?? null;

		const expandable = accounts.length > 1;
		const expanded = expandable && expandedIds.value.includes(id);

		let summary = '';
		if (rep) {
			summary = rep.windows.length
				? rep.windows.map((w) => `${w.label} ${w.remaining}%`).join(' · ')
				: lang.value.t(`账号 ${rep.name}`, `Account ${rep.name}`);
		} else {
			summary = inst.quota?.error
				? inst.quota.error.message
				: inst.hasKey
					? lang.value.t('尚未读到账号额度', 'Quota not loaded yet')
					: lang.value.t('未配置管理密钥', 'No management key');
		}
		// 有代表账号时：多账号写「账号 <name> · 各窗口」，单账号写「<name> · 各窗口」
		if (rep && rep.windows.length) {
			const label = expandable ? lang.value.t(`账号 ${rep.name}`, `Account ${rep.name}`) : rep.name;
			summary = `${label} · ${summary}`;
		}

		const mainTone: SettingRow['mainTone'] =
			repVal === null ? 'muted' : repVal >= 80 ? 'ok' : repVal >= 40 ? 'warn' : 'bad';

		list.push({
			id,
			kind: 'cpa',
			name: cpaName(inst),
			subtitle: inst.baseURL,
			logo: logoFor('cpa'),
			schemeLabel: 'CPA',
			levelLabel: levelText(level, lang.value),
			bad: level === 'error' || level === 'empty',
			main: repVal === null ? '—' : `${Math.round(repVal)}%`,
			mainTone,
			summary,
			badge: '',
			countTag: accounts.length > 0 ? lang.value.t(`${accounts.length} 个账号`, `${accounts.length} accounts`) : '',
			expandable,
			expanded,
			accounts,
			error: inst.quota?.error ? inst.quota.error.message : inst.hasKey ? '' : lang.value.t('未配置管理密钥', 'No management key'),
			hasKey: inst.hasKey,
			removable: true,
			removeLabel: lang.value.t('移除', 'Remove'),
			configure: () => openCpaKey(inst),
			remove: () => removeCpa(inst),
		});
	}

	return list;
});

watch(
	() => rows.value.map((r) => `${r.id}:${r.expanded}:${r.accounts.length}`).join('|'),
	() => nextTick(() => drawTreeLines()),
);
</script>

<template>
  <div class="gdw-page" :class="{ 'is-dark': isDark }">
    <header class="gdw-page-hd">
      <div class="gdw-page-title">
        <h2>{{ lang.t('余额聚合监控', 'Balance Monitor') }}</h2>
        <p>{{ lang.t('余额与今日实扣直接读各面板的账本。支持 New API（含 One API 家族分支）、Sub2API、DeepSeek 官方，以及 CPA 额度。', 'Balance and daily spend are read from each panel’s own ledger. Supports New API (and the One API family), Sub2API, DeepSeek official, and CPA quota.') }}</p>
      </div>
      <div class="gdw-page-kpis">
        <div class="gdw-kpi">
          <span class="gdw-kpi-v">{{ fmtMoney(state?.overall.cny ?? null, lang) }}</span>
          <span class="gdw-kpi-l">{{ lang.t('人民币合计', 'CNY total') }}</span>
        </div>
        <div class="gdw-kpi">
          <span class="gdw-kpi-v">{{ fmtMoney(state?.overall.usd ?? null, lang) }}</span>
          <span class="gdw-kpi-l">{{ lang.t('美元合计', 'USD total') }}</span>
        </div>
        <div class="gdw-kpi">
          <span class="gdw-kpi-v">{{ state?.overall.sites ?? 0 }}</span>
          <span class="gdw-kpi-l">{{ lang.t('实例', 'instances') }}</span>
        </div>
        <div class="gdw-kpi">
          <span class="gdw-kpi-v small">{{ state ? fmtAgo(state.lastRefreshedAt, lang, now) : '—' }}</span>
          <span class="gdw-kpi-l">{{ lang.t('上次读取', 'last read') }}</span>
        </div>
      </div>
    </header>

    <div v-if="error" class="gdw-alert bad">{{ error }}</div>
    <div v-else-if="notice" class="gdw-alert ok">{{ notice }}</div>

    <!-- 刷新与提醒：对齐宿主设置页的分组 + 行式设置项 -->
    <section class="gdw-set-group">
      <h3 class="gdw-set-title">{{ lang.t('刷新与提醒', 'Refresh & alerts') }}</h3>
      <div class="gdw-set-card">
        <div class="gdw-set-row">
          <div class="gdw-set-label">
            <span class="gdw-set-name">{{ lang.t('刷新间隔', 'Refresh interval') }}</span>
            <span class="gdw-set-desc">{{ lang.t('1–1440 分钟，默认 10。余额与额度按此周期重新拉取。', '1–1440 minutes, default 10.') }}</span>
          </div>
          <div class="gdw-set-ctrl">
            <GdInputNumber v-model="form.refreshMinutes" :min="1" :max="1440" :step="1" style="width: 132px">
              <template #suffix><span class="gdw-set-unit">{{ lang.t('分钟', 'min') }}</span></template>
            </GdInputNumber>
          </div>
        </div>

        <div class="gdw-set-row">
          <div class="gdw-set-label">
            <span class="gdw-set-name">{{ lang.t('人民币余额下限', 'CNY low balance') }}</span>
            <span class="gdw-set-desc">{{ lang.t('余额低于此值时小球变黄，默认 ¥5。', 'Turns yellow below this. Default ¥5.') }}</span>
          </div>
          <div class="gdw-set-ctrl">
            <GdInputNumber v-model="form.lowCny" :min="0" :step="0.5" style="width: 132px">
              <template #suffix><span class="gdw-set-unit">¥</span></template>
            </GdInputNumber>
          </div>
        </div>

        <div class="gdw-set-row">
          <div class="gdw-set-label">
            <span class="gdw-set-name">{{ lang.t('美元余额下限', 'USD low balance') }}</span>
            <span class="gdw-set-desc">{{ lang.t('余额低于此值时小球变黄，默认 $1。', 'Turns yellow below this. Default $1.') }}</span>
          </div>
          <div class="gdw-set-ctrl">
            <GdInputNumber v-model="form.lowUsd" :min="0" :step="0.5" style="width: 132px">
              <template #suffix><span class="gdw-set-unit">$</span></template>
            </GdInputNumber>
          </div>
        </div>

        <div class="gdw-set-row">
          <div class="gdw-set-label">
            <span class="gdw-set-name">{{ lang.t('可撑天数下限', 'Days-left threshold') }}</span>
            <span class="gdw-set-desc">{{ lang.t('按日均消耗估算，低于此值提醒，默认 3 天。', 'Estimated from daily burn; default 3 days.') }}</span>
          </div>
          <div class="gdw-set-ctrl">
            <GdInputNumber v-model="form.lowDays" :min="0" :step="1" style="width: 132px">
              <template #suffix><span class="gdw-set-unit">{{ lang.t('天', 'd') }}</span></template>
            </GdInputNumber>
          </div>
        </div>

        <div class="gdw-set-row">
          <div class="gdw-set-label">
            <span class="gdw-set-name">{{ lang.t('悬浮球尺寸', 'Ball size') }}</span>
            <span class="gdw-set-desc">{{ lang.t('只影响悬浮球大小，不影响卡片内容。', 'Affects only the ball size.') }}</span>
          </div>
          <div class="gdw-set-ctrl" :class="{ 'is-busy': busy }">
            <GdViewSwitch :model-value="ballSize" :items="sizeOptions" size="small" @update:model-value="pickSize($event as 'sm' | 'md' | 'lg')" />
          </div>
        </div>
      </div>
    </section>

    <!-- 实例：中转站 + CPA 一套卡片模板 -->
    <section class="gdw-section">
      <div class="gdw-section-hd">
        <h3>{{ lang.t('实例', 'Instances') }}</h3>
        <div class="gdw-section-actions">
          <span v-if="saving || justSaved" class="gdw-autosave" :class="{ 'is-saving': saving }">
            {{ saving ? lang.t('保存中…', 'Saving…') : lang.t('已保存', 'Saved') }}
          </span>
          <GdButton size="small" :disabled="busy || !!state?.refreshing" @click="refreshNow">
            <template #icon>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="gdw-refresh-icon" aria-hidden="true">
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
            </template>
            {{ state?.refreshing ? lang.t('刷新中…', 'Refreshing…') : lang.t('刷新', 'Refresh') }}
          </GdButton>
          <GdButton size="small" type="primary" @click="openAddDialog">{{ lang.t('添加', 'Add') }}</GdButton>
          <GdTooltip placement="top" :content="keyStorageTip">
            <button type="button" class="gdw-info" :aria-label="lang.t('Key 存在哪里', 'Where keys are stored')">?</button>
          </GdTooltip>
        </div>
      </div>

      <GdEmpty v-if="rows.length === 0" :description="lang.t('还没有实例。点右上角「添加」，或让宿主供应商指向中转站。', 'No instances yet. Use “Add”, or point a host provider at a relay site.')" />

      <div ref="listRef" class="gdw-rows">
        <div
          v-for="row in rows"
          :key="row.id"
          class="gdw-rcard"
          :class="{ 'is-open': row.expanded, 'is-bad': row.bad }"
          :data-row-id="row.id"
        >
          <div
            class="gdw-rhead"
            :class="{ 'is-clickable': row.expandable }"
            :role="row.expandable ? 'button' : undefined"
            :aria-expanded="row.expandable ? row.expanded : undefined"
            @click="toggleRow(row)"
          >
            <img v-if="row.logo" class="gdw-rlogo" :src="row.logo.src" :alt="row.logo.label" :title="row.logo.label" />
            <b class="gdw-rname" :title="row.subtitle">{{ row.name }}</b>
            <span v-if="row.badge" class="gdw-rtag">{{ row.badge }}</span>
            <span v-if="row.countTag" class="gdw-rtag is-count">{{ row.countTag }}</span>
            <span class="gdw-rsum" :title="row.summary">{{ row.summary }}</span>

            <span class="gdw-rright" @click.stop>
              <span class="gdw-rmain" :class="`tone-${row.mainTone}`" :title="row.levelLabel">{{ row.main }}</span>
              <GdButton size="small" @click="row.configure()">{{ row.hasKey ? lang.t('配置', 'Configure') : lang.t('设置 Key', 'Set key') }}</GdButton>
              <GdButton v-if="row.removable" size="small" :type="row.kind === 'wallet' && row.removeLabel !== lang.t('关闭', 'Stop') ? 'danger' : undefined" :disabled="busy" @click="row.remove()">{{ row.removeLabel }}</GdButton>
              <span v-if="row.expandable" class="gdw-rcaret" aria-hidden="true">⌄</span>
            </span>
          </div>

          <p v-if="row.error" class="gdw-rerr">{{ row.error }}</p>

          <div v-if="row.expanded" class="gdw-rbody">
            <div class="gdw-rtree">
              <div v-for="a in row.accounts" :key="a.key" class="gdw-racct">
                <div class="gdw-racct-hd">
                  <b class="gdw-racct-name" :title="a.name">{{ a.name }}</b>
                  <span v-if="a.provider" class="gdw-racct-prov">{{ a.provider }}</span>
                </div>
                <div v-for="w in a.windows" :key="w.key" class="gdw-rwin">
                  <div class="gdw-rwin-hd">
                    <span class="gdw-rwin-lbl">{{ w.label }}</span>
                    <b class="gdw-rwin-val" :class="w.tone">{{ w.remaining === null ? '—' : `${Math.round(w.remaining)}%` }}</b>
                    <span v-if="w.reset" class="gdw-rwin-reset">{{ w.reset }}</span>
                  </div>
                  <div class="gdw-rwin-bar" :class="w.tone"><i :style="{ width: `${w.pct}%` }" /></div>
                </div>
                <p v-if="a.windows.length === 0" class="gdw-rwin-empty">{{ lang.t('这个账号暂时没有可读额度', 'No readable quota windows') }}</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 自动发现：分组卡片 -->
    <section class="gdw-section">
      <div class="gdw-section-hd">
        <h3>{{ lang.t('自动发现', 'Auto-discovery') }}</h3>
        <GdButton size="small" :disabled="busy" @click="run(async () => { await discoverFromHost(true); await loadProviders(); }, lang.t('已重新探测', 'Re-probed'))">{{ lang.t('重新探测', 'Re-probe') }}</GdButton>
      </div>

      <div class="gdw-sub-title">{{ lang.t('已接入', 'Watched') }}<span v-if="providerState.length" class="gdw-sub-count">{{ providerState.length }}</span></div>
      <GdEmpty v-if="providersLoaded === false" :description="lang.t('读不到宿主的供应商列表。', 'Could not read the host provider list.')" />
      <p v-else-if="providerState.length === 0" class="gdw-empty-line">{{ lang.t('还没有已接入的宿主供应商。', 'No host providers watched yet.') }}</p>
      <div v-else class="gdw-mini-grid">
        <div v-for="row in providerState" :key="row.provider.id" class="gdw-mini-card">
          <div class="gdw-mini-hd">
            <img v-if="logoFor(row.scheme)" class="gdw-mini-logo" :src="logoFor(row.scheme)!.src" :alt="logoFor(row.scheme)!.label" />
            <b :title="row.origin">{{ row.provider.name || row.provider.id }}</b>
            <GdTag size="small" :type="row.connected ? 'success' : 'info'">{{ row.connected ? lang.t('已接入', 'watched') : lang.t('已关闭', 'off') }}</GdTag>
          </div>
          <div class="gdw-mini-url">{{ row.origin }}</div>
          <div class="gdw-mini-ft">
            <GdButton v-if="row.connected" size="small" :disabled="busy" @click="toggleProvider(row.provider, false)">{{ lang.t('关闭', 'Disable') }}</GdButton>
            <GdButton v-else size="small" :disabled="busy" @click="toggleProvider(row.provider, true)">{{ lang.t('打开', 'Enable') }}</GdButton>
          </div>
        </div>
      </div>

      <div class="gdw-sub-title">{{ lang.t('可接入', 'Available to add') }}<span v-if="candidates.length" class="gdw-sub-count">{{ candidates.length }}</span></div>
      <p v-if="candidates.length === 0" class="gdw-empty-line">{{ providersLoaded === false ? lang.t('读不到宿主的供应商列表。', 'Could not read the host provider list.') : lang.t('没有待接入的供应商。', 'Nothing pending.') }}</p>
      <div v-else class="gdw-mini-grid">
        <div v-for="item in candidates" :key="item.origin" class="gdw-mini-card is-candidate">
          <div class="gdw-mini-hd">
            <img v-if="logoFor(item.scheme ?? null)" class="gdw-mini-logo" :src="logoFor(item.scheme ?? null)!.src" :alt="logoFor(item.scheme ?? null)!.label" />
            <b :title="item.origin">{{ item.name }}</b>
            <GdTag size="small" type="info">{{ lang.t('未接入', 'not watched') }}</GdTag>
          </div>
          <div class="gdw-mini-url" :title="item.detail">{{ reasonText(item.reason) }}</div>
          <div class="gdw-mini-ft">
            <GdButton size="small" :disabled="busy || item.adopted" @click="adoptCandidate(item)">{{ item.adopted ? lang.t('已接入', 'added') : lang.t('仍要接入', 'Add anyway') }}</GdButton>
          </div>
        </div>
      </div>
    </section>

    <section class="gdw-card legend">
      {{ lang.t('颜色：绿 正常，黄 余额偏低 / 可撑天数不足 / 刷新失败（仍显示上次数字），红 耗尽或读取失败，灰 读取中。今日实扣来自站点日志接口，站点不开放时会显示「—」。', 'Colors: green ok, yellow low balance / few days left / refresh failed (last numbers kept), red empty or failed, gray loading. Daily spend comes from the site log API and shows “—” when unavailable.') }}
    </section>
  </div>

    <!-- 站点弹窗（Key / 新增） -->
    <SiteDialog
      v-model="dialogOpen"
      :mode="dialogMode"
      :site="dialogSite"
      :cpa-base-url="dialogCpaUrl"
      :lang="lang"
      :busy="busy"
      :error="dialogError"
      @submit="onDialogSubmit"
    />
</template>
