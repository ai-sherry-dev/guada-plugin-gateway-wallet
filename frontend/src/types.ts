/** 与后端 lib/service.js `state()` 对齐的快照类型（不含完整密钥）。 */

export type Level = 'ok' | 'low' | 'empty' | 'error' | 'stale' | 'pending';

export interface Money {
  quota?: number;
  usd?: number;
  display?: number;
  currency?: string;
  other?: number;
}

export interface TokenBuckets {
  requests?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
}

export interface Wallet {
  scheme: 'sub2api' | 'newapi' | 'deepseek';
  remaining?: Money;
  granted?: Money;
  toppedUp?: Money;
  otherBalances?: Array<{ currency: string; remaining: Money }>;
  today?: Money & { requests?: number };
  todayList?: Money;
  used?: Money;
  todayTokens?: TokenBuckets;
  totalTokens?: TokenBuckets;
  rate?: { rpm?: number; tpm?: number };
  todayAvailable: boolean;
  todayUnavailableReason?: string;
  unlimited?: boolean;
  isAvailable?: boolean;
  plan?: string;
  keyName?: string;
  keyHint?: string;
  expiresAt?: number;
  neverExpires?: boolean;
  modelLimits?: string[];
  origin: string;
  name: string;
}

export interface WalletError {
  code: string;
  message: string;
  detail?: string;
}

export interface HistoryPoint {
  day: string;
  amount: number;
  currency: string;
}

export interface InstanceState {
  key: string;
  origin: string;
  host: string;
  name: string;
  source: 'provider' | 'manual';
  providerId: string | null;
  scheme: 'sub2api' | 'newapi' | 'deepseek' | null;
  hasKey: boolean;
  keyHint: string | null;
  level: Level;
  daysLeft: number | null;
  wallet: Wallet | null;
  error: WalletError | null;
  fetchedAt: number;
  stale: boolean;
  history: HistoryPoint[];
}

/** 宿主供应商里「认不出账本」的候选：默认不接入，用户想试可以手动接入。 */
export interface Candidate {
  providerId: string;
  name: string;
  origin: string;
  hasKey: boolean;
  /** 认出的面板类型（null = 认不出） */
  scheme?: string | null;
  reason: string;
  detail: string;
  adopted: boolean;
}

export interface PluginState {
  now: number;
  /** 本机插件数据目录（保存手动添加站点的 Key） */
  dataDir?: string;
  settings: { refreshMinutes: number; lowCny: number; lowUsd: number; lowDays: number; disabledProviders: string[]; ballSize?: 'sm' | 'md' | 'lg' };
  instances: InstanceState[];
  candidates: Candidate[];
  /** 统一球列表：一个实例一个球（钱包 + CPA） */
  balls?: Ball[];
  /** CPA 额度子状态 */
  cpa?: CpaState;
  overall: { cny: Money | null; usd: Money | null; sites: number; low: number; errors: number };
  refreshing: boolean;
  lastRefreshedAt: number;
  nextRefreshAt: number;
}

export interface PluginHost {
  call?: (pluginId: string, method: string, args?: unknown) => Promise<any>;
  url?: (pluginId: string, path: string) => string;
  openSettings?: (pluginId: string) => void;
  registerTitlebarAction?: (pluginId: string, handler: () => void) => (() => void) | void;
}

export interface HostProvider {
  id: string;
  name: string;
  apiUrl?: string;
  apiBase?: string;
  baseUrl?: string;
  isActive?: boolean;
}

/* ── 统一悬浮球（一个实例一个球） ── */

export interface BallValue {
  type: 'money' | 'percent';
  money?: Money;
  percent?: number;
}

export interface BallWindow {
  label: string;
  labelEn?: string;
  remaining: number | null;
  resetAt: number | null;
}

export interface BallDetail {
  /** 面板类型标签（DeepSeek 官方 / New API …） */
  kindLabel?: string;
  /** 中转站：今日实扣 / 累计已用 / 可撑天数 */
  today?: Money | null;
  used?: Money | null;
  daysLeft?: number | null;
  levelLabel?: string;
  /** CPA：代表账户、账号数、窗口列表 */
  account?: string;
  accounts?: number;
  /** 每个账户一行：该账户最紧的那个窗口 */
  accountsList?: {
    name: string;
    label: string;
    labelEn?: string;
    remaining: number;
    resetAt: number | null;
    exhausted: boolean;
  }[];
  windows?: BallWindow[];
  fetchedAt?: number;
}

export interface Ball {
  /** `wallet:<key>` 或 `cpa:<key>` */
  id: string;
  kind: 'wallet' | 'cpa';
  key: string;
  name: string;
  subtitle: string;
  /** 面板软件：deepseek / newapi / sub2api / cpa / null（决定球上的 logo） */
  scheme: string | null;
  level: Level;
  value: BallValue | null;
  daysLeft: number | null;
  error: string | null;
  /** 展开卡片用的细节 */
  detail?: BallDetail;
}

/* ── CPA（CliProxyAPI）额度 ── */

export interface CpaAccount {
  name: string;
  error?: { code: string; message: string; detail?: string } | null;
  windows?: { label: string; remaining: number | null }[];
  [k: string]: unknown;
}

export interface CpaInstance {
  key: string;
  baseURL: string;
  hasKey: boolean;
  manual: boolean;
  provider: { id: string; name: string } | null;
  verdict: string | null;
  level: { level: string; remaining: number | null };
  usage: { count24h: number };
  quota: {
    state: string;
    error: { code: string; message: string; detail?: string } | null;
    fetchedAt: number;
    usageStatsEnabled: boolean | null;
    stale: boolean;
    accounts: CpaAccount[];
  } | null;
}

export interface CpaState {
  now: number;
  settings: { refreshMinutes: number; usageWindowMinutes: number; lowPct: number };
  instances: CpaInstance[];
  overall: { level: string; remaining: number | null; flagged?: number };
  ignored: { key: string; baseURL: string; provider: { id: string; name: string } | null }[];
  providers: { id: string; name: string; baseURL: string; verdict: string }[];
  refreshing: boolean;
  probing: boolean;
  lastRefreshedAt: number;
  nextRefreshAt: number;
}
