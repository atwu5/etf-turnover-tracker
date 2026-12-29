/**
 * 监控台本地持久化（纯前端静态部署，无服务端）。
 * mon_v1_* 键：watchlist / settings / alerts / 去重键 / 分钟基准（断线恢复）。
 * 迁移原型 etfLimit / watchV2 / periodV2 / autoV2 前先校验；模拟记录禁止迁移（本版不读旧键）。
 */

import type { AlertRecord, Instrument } from './domain';

const WATCH_KEY = 'mon_v1_watch';
const SETTINGS_KEY = 'mon_v1_settings';
const ALERTS_KEY = 'mon_v1_alerts';
const KEYS_KEY = 'mon_v1_dedup';
const STATE_KEY = 'mon_v1_state';
const SEED_KEY = 'mon_v1_seeded';

export interface MonitorSettings {
  /** 阈值（亿元，展示用；判断用 fen） */
  thresholdYi: number;
  /** 自动刷新秒数 1–60 */
  intervalSec: number;
  auto: boolean;
  sound: boolean;
}

export const DEFAULT_SETTINGS: MonitorSettings = {
  thresholdYi: 2,
  intervalSec: 5,
  auto: true,
  sound: true,
};

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const j = JSON.parse(raw) as T;
    return j ?? null;
  } catch {
    return null;
  }
}

function writeJson(key: string, v: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* 存储满/隐私模式：忽略，页面内存继续 */
  }
}

export function isSeeded(): boolean {
  return localStorage.getItem(SEED_KEY) === 'v1';
}

export function markSeeded(): void {
  try {
    localStorage.setItem(SEED_KEY, 'v1');
  } catch {
    /* ignore */
  }
}

export function loadWatch(): { instruments: Instrument[]; seeded: boolean } {
  const saved = readJson<Instrument[]>(WATCH_KEY);
  if (saved && Array.isArray(saved) && saved.every(validInst)) {
    return { instruments: dedupeWatch(saved), seeded: true };
  }
  return { instruments: [], seeded: false };
}

export function saveWatch(list: Instrument[]): void {
  writeJson(WATCH_KEY, list);
}

export function loadSettings(): MonitorSettings {
  const s = readJson<Partial<MonitorSettings>>(SETTINGS_KEY);
  if (!s) return { ...DEFAULT_SETTINGS };
  const thresholdYi = Number(s.thresholdYi);
  const intervalSec = Number(s.intervalSec);
  return {
    thresholdYi: isFinite(thresholdYi) && thresholdYi >= 0.01 && thresholdYi <= 9999 ? thresholdYi : DEFAULT_SETTINGS.thresholdYi,
    intervalSec: Number.isInteger(intervalSec) && intervalSec >= 1 && intervalSec <= 60 ? intervalSec : DEFAULT_SETTINGS.intervalSec,
    auto: s.auto !== false,
    sound: s.sound !== false,
  };
}

export function saveSettings(s: MonitorSettings): void {
  writeJson(SETTINGS_KEY, s);
}

export function loadAlerts(): AlertRecord[] {
  const a = readJson<AlertRecord[]>(ALERTS_KEY);
  if (!a || !Array.isArray(a)) return [];
  return a.filter((r) => r && typeof r.key === 'string' && typeof r.fen === 'number').slice(0, 300);
}

export function saveAlerts(alerts: AlertRecord[]): void {
  writeJson(ALERTS_KEY, alerts.slice(0, 300));
}

export function loadDedupKeys(): string[] {
  const k = readJson<string[]>(KEYS_KEY);
  return k && Array.isArray(k) ? k.filter((x) => typeof x === 'string') : [];
}

export function saveDedupKeys(keys: string[]): void {
  writeJson(KEYS_KEY, keys.slice(-5000));
}

/** 分钟基准断线恢复：{ [instId]: { date, minute, baselineFen } } */
export interface BaselineState {
  [instId: string]: { date: string; minute: string; baselineFen: number | null; lastCumFen: number | null };
}

export function loadBaselineState(): BaselineState {
  return readJson<BaselineState>(STATE_KEY) ?? {};
}

export function saveBaselineState(state: BaselineState): void {
  writeJson(STATE_KEY, state);
}

/* ---------- 高波急跌股池（监测记录 + 已读标记） ---------- */

const RISKHIT_KEY = 'mon_v1_riskHits';
const RISKSEEN_KEY = 'mon_v1_riskSeen';

export interface RiskHitRecord {
  /** 去重/排序键：code|date（date 为触发时采集文件的 dataDate） */
  key: string;
  code: string;
  name: string;
  market: 'SH' | 'SZ';
  date: string;        // 触发时股池数据的交易日 yyyyMMdd
  amp10: number;       // 近10日振幅 %
  drop2: number;       // 近2日跌幅 %
  /** 检测时间（上海 yyyy-MM-dd HH:mm:ss） */
  detectedAt: string;
  /** 采集口径：cron（每30分钟收盘/盘中快照） */
  source: string;
}

export function loadRiskHits(): RiskHitRecord[] {
  const r = readJson<RiskHitRecord[]>(RISKHIT_KEY);
  if (!r || !Array.isArray(r)) return [];
  return r
    .filter((x) => x && typeof x.key === 'string' && /^\d{6}$/.test(String(x.code)))
    .sort((a, b) => (a.detectedAt < b.detectedAt ? 1 : -1))
    .slice(0, 300);
}

export function saveRiskHits(records: RiskHitRecord[]): void {
  writeJson(RISKHIT_KEY, records.slice(0, 300));
}

/** 已读标记：Record<code, date>，股池里该股消失（或日期变更）后不再保留 */
export function loadRiskSeen(): Record<string, string> {
  const s = readJson<Record<string, string>>(RISKSEEN_KEY);
  return s && typeof s === 'object' ? s : {};
}

export function saveRiskSeen(seen: Record<string, string>): void {
  // 只保留最近 500 只，防无限增长
  const entries = Object.entries(seen).slice(-500);
  writeJson(RISKSEEN_KEY, Object.fromEntries(entries));
}

/* ---------- 顶部指数显示/排序偏好 ---------- */

const INDEXPREFS_KEY = 'mon_v1_indexprefs';

export interface IndexPrefs {
  /** 显示顺序（按 id；缺失的 id 追加在末尾） */
  order: string[];
  /** 隐藏的 id */
  hidden: string[];
}

export function loadIndexPrefs(): IndexPrefs {
  const p = readJson<Partial<IndexPrefs>>(INDEXPREFS_KEY);
  return {
    order: p?.order && Array.isArray(p.order) ? p.order.filter((x) => typeof x === 'string') : [],
    hidden: p?.hidden && Array.isArray(p.hidden) ? p.hidden.filter((x) => typeof x === 'string') : [],
  };
}

export function saveIndexPrefs(p: IndexPrefs): void {
  writeJson(INDEXPREFS_KEY, p);
}

/** 应用顺序与隐藏规则（纯函数，供 UI 与测试共用） */
export function applyIndexPrefs<T extends { id: string }>(list: readonly T[], prefs: IndexPrefs): T[] {
  const byId = new Map(list.map((x) => [x.id, x]));
  const out: T[] = [];
  const seen = new Set<string>();
  for (const id of prefs.order) {
    const x = byId.get(id);
    if (x && !seen.has(id)) {
      out.push(x);
      seen.add(id);
    }
  }
  for (const x of list) if (!seen.has(x.id)) out.push(x);
  const hidden = new Set(prefs.hidden);
  return out.filter((x) => !hidden.has(x.id));
}

function validInst(x: Instrument): boolean {
  return (
    x && typeof x.id === 'string' && typeof x.tcode === 'string' &&
    /^\d{6}$/.test(x.code) && !!x.name && (x.kind === 'ETF' || x.kind === '指数')
  );
}

export function dedupeWatch(list: Instrument[]): Instrument[] {
  const seen = new Set<string>();
  const out: Instrument[] = [];
  for (const x of list) {
    if (seen.has(x.id)) continue;
    seen.add(x.id);
    out.push(x);
  }
  return out;
}
