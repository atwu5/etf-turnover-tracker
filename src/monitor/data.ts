/**
 * 监控台数据层 —— 免费公开源，浏览器直连。
 * 快照：腾讯 qt.gtimg.cn（GBK script 注入，批量，1 请求覆盖全部标的）。
 * 分钟线：新浪 quotes.sina.cn JSONP（逐标的，每分钟一次，收盘确认 + 图表）。
 */

import { fetchQuotes, type Quote } from '../data/tencent';
import { fetchSinaJsonp } from '../data/jsonp';
import { barEndToStart, wanToFen, yuanToFen, type BarInput, type SnapshotInput } from './domain';

export interface MonitorSnapshot extends SnapshotInput {
  tcode: string;
  name: string;
}

/** 批量拉取快照（一次请求） */
export async function fetchMonitorSnapshots(
  tcodes: string[],
  timeoutMs = 12000,
): Promise<Record<string, MonitorSnapshot>> {
  const quotes: Record<string, Quote> = await fetchQuotes(tcodes, timeoutMs);
  const out: Record<string, MonitorSnapshot> = {};
  for (const [tcode, q] of Object.entries(quotes)) {
    out[tcode] = {
      tcode,
      name: q.name,
      amountWan: q.amountWan,
      timeStr: q.timeStr,
      price: q.price,
      prevClose: q.prevClose,
      pct: q.pct,
    };
  }
  return out;
}

interface RawMinuteBar {
  day: string;
  close: string;
  volume: string;
  amount?: string;
}

/**
 * 拉取一只标的的 1 分钟线（最近 datalen 根，结束标签 → 起始标签）。
 * amount 单位为元。返回按起始标签去重的今日+上一交易日序列。
 */
export async function fetchMinuteBars(
  tcode: string,
  // 560 根 ≈ 覆盖今日全部 + 昨日全天（每日 240 分钟），供昨日成交/环比列
  datalen = 560,
  timeoutMs = 15000,
): Promise<BarInput[]> {
  const raw = await fetchSinaJsonp<RawMinuteBar[]>(
    'CN_MarketDataService.getKLineData',
    `symbol=${tcode}&scale=1&ma=no&datalen=${datalen}`,
    timeoutMs,
  );
  if (!Array.isArray(raw)) return [];
  const out: BarInput[] = [];
  for (const b of raw) {
    const date = b.day.slice(0, 10).replace(/-/g, '');
    const endHhmm = b.day.length > 10 ? b.day.slice(11, 16) : '';
    const minute = barEndToStart(endHhmm);
    if (!/^\d{8}$/.test(date) || !minute) continue;
    const yuan = b.amount != null ? Number(b.amount) : NaN;
    if (!isFinite(yuan) || yuan <= 0) continue;
    out.push({ date, minute, fen: yuanToFen(yuan), close: Number(b.close) });
  }
  return out;
}

/** 快照金额（万元）→ 分，供引擎直接使用 */
export function snapshotFen(s: MonitorSnapshot): number {
  return wanToFen(s.amountWan);
}
