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
  settings: { refreshMinutes: number; lowCny: number; lowUsd: number; lowDays: number; disabledProviders: string[] };
  instances: InstanceState[];
  candidates: Candidate[];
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
