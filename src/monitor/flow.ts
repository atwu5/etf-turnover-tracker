/**
 * 大盘资金流（近 1 月成交额 + 主力净流入）——浏览器端无稳定免费源
 * （东财 push2his 本网络被限流），由 GitHub Actions 服务端采集写
 * public/data/market-flow.json，页面每 10 分钟拉取。
 * 口径：成交额 = 沪(000001)+深综指(399106) 日 K 合计；主力净流入 = 沪(000001)+深成指(399001)
 * 东财主力口径合计（综指无资金流数据，与东财大盘资金流页一致）。
 */

export interface FlowDay {
  /** yyyy-MM-dd */
  date: string;
  turnoverYi: number;
  mainNetYi: number | null;
}

export interface MarketFlowFile {
  generatedAt: string;
  days: FlowDay[];
}

function num(v: unknown): number {
  const n = Number(v);
  return isFinite(n) ? n : NaN;
}

/** 校验并规整采集文件；结构无效/过少返回 null（页面保留上次成功值） */
export function parseMarketFlow(raw: string): MarketFlowFile | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  const o = j as { generatedAt?: unknown; days?: unknown };
  if (!Array.isArray(o.days)) return null;
  const days: FlowDay[] = [];
  for (const d of o.days) {
    if (!d || typeof d !== 'object') continue;
    const date = String((d as FlowDay).date ?? '');
    const turnoverYi = num((d as FlowDay).turnoverYi);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isFinite(turnoverYi) || turnoverYi <= 0) continue;
    const rawMain = (d as FlowDay).mainNetYi;
    const mainNetYi = rawMain === null || rawMain === undefined ? NaN : num(rawMain);
    days.push({ date, turnoverYi, mainNetYi: isFinite(mainNetYi) ? mainNetYi : null });
  }
  if (days.length < 5) return null;
  return { generatedAt: String(o.generatedAt ?? ''), days };
}

/** 拉取大盘资金流历史（静态文件 + 时间戳防缓存；失败抛错由调用方保留旧值） */
export async function fetchMarketFlow(timeoutMs = 12000): Promise<MarketFlowFile> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`data/market-flow.json?t=${Date.now()}`, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const parsed = parseMarketFlow(await res.text());
    if (!parsed) throw new Error('快照结构无效');
    return parsed;
  } finally {
    window.clearTimeout(timer);
  }
}

/** 图表尺度（纯函数）：成交额上限与主力净流入的对称上限 */
export function flowScale(days: FlowDay[]): { maxTurnover: number; maxFlow: number } {
  let maxTurnover = 0;
  let maxFlow = 0;
  for (const d of days) {
    if (d.turnoverYi > maxTurnover) maxTurnover = d.turnoverYi;
    if (d.mainNetYi !== null && Math.abs(d.mainNetYi) > maxFlow) maxFlow = Math.abs(d.mainNetYi);
  }
  return { maxTurnover: maxTurnover || 1, maxFlow: maxFlow || 1 };
}
