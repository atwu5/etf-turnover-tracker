/**
 * 近 1 月每日涨跌家数（22 个交易日）—— 由股池扫描顺带统计（零额外请求）：
 * 历史日 = 全 A 日 K 逐日收盘对比（约 5030 只已评估股，剔 ST）；
 * 今日条 = 名单涨跌幅实时累计（盘中为截至当前，收盘后与历史口径一致）。
 * Actions 每 30 分钟随 risk-pool.json 一同写入 breadth-history.json。
 */

export interface BreadthDay {
  /** yyyyMMdd */
  date: string;
  up: number;
  down: number;
  flat: number;
}

export interface BreadthHistoryFile {
  generatedAt: string;
  desc: string;
  universe: { evaluated: number; listTotal: number };
  days: BreadthDay[];
}

function num(v: unknown): number {
  const n = Number(v);
  return isFinite(n) ? n : NaN;
}

/** 校验并规整；结构不完整返回 null（页面保留上次成功值） */
export function parseBreadthHistory(raw: string): BreadthHistoryFile | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  const o = j as Partial<BreadthHistoryFile> & Record<string, unknown>;
  if (!Array.isArray(o.days)) return null;
  const days: BreadthDay[] = [];
  for (const d of o.days) {
    const date = String((d as BreadthDay)?.date ?? '');
    if (!/^\d{8}$/.test(date)) continue;
    const up = num((d as BreadthDay).up);
    const down = num((d as BreadthDay).down);
    if (!isFinite(up) || !isFinite(down)) continue;
    days.push({ date, up, down, flat: num((d as BreadthDay).flat) || 0 });
  }
  if (days.length === 0) return null;
  return {
    generatedAt: String(o.generatedAt ?? ''),
    desc: String(o.desc ?? ''),
    universe: {
      evaluated: num((o.universe as BreadthHistoryFile['universe'])?.evaluated) || 0,
      listTotal: num((o.universe as BreadthHistoryFile['universe'])?.listTotal) || 0,
    },
    days,
  };
}

export async function fetchBreadthHistory(timeoutMs = 10000): Promise<BreadthHistoryFile> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`data/breadth-history.json?t=${Date.now()}`, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const parsed = parseBreadthHistory(text);
    if (!parsed) throw new Error('涨跌家数文件结构无效');
    return parsed;
  } finally {
    window.clearTimeout(timer);
  }
}
