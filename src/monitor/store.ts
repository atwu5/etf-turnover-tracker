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
