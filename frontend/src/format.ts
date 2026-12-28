import type { HostProvider, InstanceState, Level, Money, PluginHost, PluginState } from './types';

export interface Lang {
  zh: boolean;
  t: (zh: string, en: string) => string;
}

export function langOf(locale: string | null | undefined): Lang {
  const zh = String(locale || navigator.language || 'zh').toLowerCase().startsWith('zh');
  return { zh, t: (a, b) => (zh ? a : b) };
}

/** 金额展示：CNY 用 ¥、USD 用 $，小于 1 保留 4 位；未知币种退成「N 币种」。缺值「—」。 */
export function fmtMoney(value: Money | null | undefined, lang?: Lang, opts?: { compact?: boolean }): string {
  if (!value) return '—';
  const fixed = (n: number) => (n !== 0 && Math.abs(n) < 1 ? n.toFixed(4) : n.toFixed(2));
  // compact：给悬浮球这种小尺寸用，一位小数（大额取整），避免 ¥1234.56 撑爆球
  const compact = (n: number) => (Math.abs(n) >= 1000 ? String(Math.round(n)) : Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(1));
  const fmt = opts?.compact ? compact : fixed;
  if (typeof value.display === 'number') {
    const symbol = (value.currency || 'CNY') === 'USD' ? '$' : '¥';
    return `${symbol}${fmt(value.display)}`;
  }
  if (typeof value.usd === 'number') return `${value.currency === 'CNY' ? '¥' : '$'}${fmt(value.usd)}`;
  if (typeof value.other === 'number') return `${fmt(value.other)} ${value.currency || ''}`.trim();
  if (typeof value.quota === 'number') return lang?.zh === false ? `${value.quota.toLocaleString()} quota` : `${value.quota.toLocaleString()} 额度`;
  return '—';
}

/** 小球/徽章上的紧凑金额：¥1.2k / ¥320。 */
export function fmtCompact(value: Money | null | undefined): string {
  if (!value) return '—';
  const amount = typeof value.display === 'number' ? value.display : typeof value.usd === 'number' ? value.usd : undefined;
  if (amount === undefined) return '—';
  const symbol = typeof value.display === 'number' && (value.currency || 'CNY') === 'CNY' ? '¥' : typeof value.usd === 'number' || value.currency === 'USD' ? '$' : '¥';
  const abs = Math.abs(amount);
  if (abs >= 10000) return `${symbol}${(amount / 1000).toFixed(1)}k`;
  if (abs >= 1000) return `${symbol}${(amount / 1000).toFixed(2)}k`;
  if (abs > 0 && abs < 1) return `${symbol}${amount.toFixed(2)}`;
  return `${symbol}${Math.round(amount)}`;
}

export function fmtCount(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString() : '—';
}

export function fmtAgo(ts: number, lang: Lang, now = Date.now()): string {
  if (!ts) return lang.zh ? '尚未读取' : 'not read yet';
  const seconds = Math.max(0, Math.round((now - ts) / 1000));
  if (seconds < 90) return lang.zh ? '刚刚' : 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return lang.zh ? `${minutes} 分钟前` : `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return lang.zh ? `${hours} 小时前` : `${hours}h ago`;
  return lang.zh ? `${Math.round(hours / 24)} 天前` : `${Math.round(hours / 24)}d ago`;
}

export function fmtExpire(at: number, lang: Lang): string {
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return lang.zh ? `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` : date.toLocaleDateString();
}

export function schemeLabel(scheme: InstanceState['scheme'], lang: Lang): string {
  if (scheme === 'sub2api') return 'Sub2API';
  if (scheme === 'newapi') return lang.zh ? 'New API' : 'New API';
  if (scheme === 'deepseek') return lang.zh ? 'DeepSeek 官方' : 'DeepSeek';
  return lang.zh ? '未识别' : 'unknown';
}

/** 级别 → 颜色（绿/黄/红/灰）；stale 是「有旧数据但这次刷新失败」，按黄色提示。 */
export function levelColor(level: Level): string {
  if (level === 'ok') return 'var(--g-ok)';
  if (level === 'low') return 'var(--g-warn)';
  if (level === 'empty' || level === 'error') return 'var(--g-bad)';
  if (level === 'stale') return 'var(--g-warn)';
  return 'var(--g-fg3)';
}

export function levelText(level: Level, lang: Lang): string {
  if (level === 'ok') return lang.zh ? '正常' : 'ok';
  if (level === 'low') return lang.zh ? '余额偏低' : 'low';
  if (level === 'empty') return lang.zh ? '余额耗尽' : 'empty';
  if (level === 'error') return lang.zh ? '读取失败' : 'error';
  if (level === 'stale') return lang.zh ? '刷新失败' : 'stale';
  return lang.zh ? '读取中' : 'loading';
}

/** 后端错误码 → 人话。认不出程序时把探测证据一起显示出来。 */
export function errorText(error: InstanceState['error'], lang: Lang): string {
  if (!error) return '';
  const zh = lang.zh;
  switch (error.code) {
    case 'no-credential':
      return zh ? '这个站点没有可用的 API Key。' : 'No API key for this site.';
    case 'unknown-software':
      return zh ? '认不出这个站跑的是哪套账本，不会硬猜数字。' : 'Cannot identify the ledger software; not guessing.';
    case 'web-session-only':
      return zh ? '这个站只对网页登录态开放额度接口，API Key 读不到余额。' : 'This site only exposes quota to a web session; an API key cannot read the balance.';
    case 'not-newapi':
      return zh ? '这个站有 /api/status 但不像 New API（自研面板），插件不支持读它的余额。' : 'This site has /api/status but is not New API (custom panel); reading its balance is unsupported.';
    case 'unreachable':
      return zh ? '连不上站点。' : 'Site unreachable.';
    case 'timeout':
      return zh ? '站点响应超时。' : 'Site timed out.';
    case 'unparsed-balance':
      return zh ? '余额接口返回了，但对不上已知字段。' : 'Balance response did not match known fields.';
    case 'invalid-origin':
      return zh ? '站点地址无效。' : 'Invalid site address.';
    case 'invalid-provider':
      return zh ? '供应商无效。' : 'Invalid provider.';
    case 'not_started':
      return zh ? '插件尚未启动。' : 'Plugin not started.';
    default:
      if (/^http-(\d+)$/.test(error.code)) {
        const status = error.code.slice(5);
        return zh ? `站点返回 HTTP ${status}。` : `Site returned HTTP ${status}.`;
      }
      return error.message || error.code;
  }
}

export function daysText(days: number | null, lang: Lang): string {
  if (days === null) return '—';
  if (days <= 0) return lang.zh ? '已耗尽' : 'empty';
  if (days >= 365) return lang.zh ? '一年以上' : '>1y';
  return lang.zh ? `约 ${days < 1 ? days.toFixed(1) : Math.round(days)} 天` : `~${days < 1 ? days.toFixed(1) : Math.round(days)}d`;
}

/** 站点级别的「要不要提醒」：余额低于阈值、或可撑天数低于阈值。 */
export function isAlert(inst: InstanceState, settings: PluginState['settings']): boolean {
  if (inst.level === 'low' || inst.level === 'empty' || inst.level === 'error') return true;
  if (typeof inst.daysLeft === 'number' && inst.daysLeft <= settings.lowDays) return true;
  return false;
}

// ── 宿主 API ──

export interface Api {
  call: <T>(method: string, args?: unknown) => Promise<T>;
  getState: () => Promise<PluginState>;
  discover: (providers: HostProvider[], force?: boolean) => Promise<PluginState>;
  refresh: () => Promise<PluginState>;
  saveManual: (args: { origin: string; apiKey?: string; name?: string; remove?: boolean }) => Promise<PluginState>;
  addInstance: (args: { origin: string; apiKey: string; name?: string }) => Promise<PluginState & { added?: { kind: string; scheme: string; name: string } }>;
  updateSettings: (patch: Partial<PluginState['settings']>) => Promise<PluginState>;
  setProvider: (args: { providerId: string; enabled: boolean }) => Promise<PluginState>;
  saveCpaInstance: (args: { baseURL: string; managementKey?: string; remove?: boolean; unignore?: boolean }) => Promise<PluginState>;
  updateCpaSettings: (patch: { refreshMinutes?: number; lowPct?: number }) => Promise<PluginState>;
  enableCpaUsage: (args: { baseURL: string }) => Promise<PluginState>;
  loadHostProviders: () => Promise<HostProvider[] | null>;
}

export function createApi(pluginId: string, host: PluginHost | null): Api {
  const shared = (window as any).__GuaDaShared__;
  const call = <T>(method: string, args?: unknown): Promise<T> => {
    if (host && typeof host.call === 'function') return host.call(pluginId, method, args) as Promise<T>;
    const base = shared?.pluginApi;
    if (!base) return Promise.reject(new Error(`${pluginId}: host plugin API unavailable`));
    return base.call(pluginId, method, args) as Promise<T>;
  };
  return {
    call,
    getState: () => call<PluginState>('get_state'),
    discover: (providers, force = false) => call<PluginState>('discover', { providers, force }),
    refresh: () => call<PluginState>('refresh'),
    saveManual: (args) => call<PluginState>('save_manual', args),
    // 统一添加：只给地址 + 密钥，类型由后端识别
    addInstance: (args) => call<PluginState & { added?: { kind: string; scheme: string; name: string } }>('add_instance', args),
    updateSettings: (patch) => call<PluginState>('update_settings', patch),
    setProvider: (args) => call<PluginState>('set_provider', args),
    // CPA（CliProxyAPI）实例：与钱包站点分开管理，支持多个实例
    saveCpaInstance: (args) => call<PluginState>('save_cpa_instance', args),
    updateCpaSettings: (patch) => call<PluginState>('update_cpa_settings', patch),
    enableCpaUsage: (args) => call<PluginState>('enable_cpa_usage', args),
    loadHostProviders: async () => {
      const base = shared?.pluginApi;
      if (!base) return null;
      let payload: any;
      try {
        if (typeof base._request === 'function') payload = await base._request('/providers');
        else {
          const baseURL = String(base.baseURL || '/api/v1').replace(/\/$/, '');
          const response = await fetch(`${baseURL}/providers`, { credentials: 'include' });
          if (!response.ok) return null;
          payload = await response.json();
        }
      } catch {
        return null;
      }
      const list = [payload, payload?.items, payload?.providers].find((value) => Array.isArray(value));
      if (!list) return null;
      return list
        .filter((p: any) => p && typeof p === 'object')
        .map((p: any) => ({ id: p.id, name: p.name, apiUrl: p.apiUrl, apiBase: p.apiBase, baseUrl: p.baseUrl, isActive: p.isActive }));
    },
  };
}

export function errorMessage(error: unknown): string {
  const anyError = error as any;
  return String(anyError?.data?.message ?? anyError?.message ?? anyError ?? '');
}
