/**
 * 大盘成交额（沪 sh000001 + 深综指 sz399106）—— 与首页 useTracker.marketText 同口径：
 * 今日累计取腾讯快照当日成交额合计；昨日同期取新浪 5 分钟 K 按当前时刻截断累计。
 * 收盘后自然退化为「较昨日全天」。
 */

import { fetchQuotes } from '../data/tencent';
import { fetchSinaKline, type Bar } from '../data/sina';
import { marketTurnoverText } from '../domain/metrics';

export interface MarketTurnover {
  /** 今日累计（亿） */
  todayYi: number;
  /** 昨日同期累计（亿）；拿不到为 null */
  prevYi: number | null;
  /** 与 metrics.marketTurnoverText 同格式的完整文案 */
  text: string;
}

/** 上海时区当前 HH:MM（按分钟截断昨日 K 线累计，与 useTracker 同口径） */
export function shanghaiHHMM(d = new Date()): string {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return fmt.format(d);
}

/** 上海时区当前 yyyyMMdd（用于筛出上一交易日） */
export function shanghaiToday(d = new Date()): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  return fmt.format(d).replace(/-/g, '');
}

const INDEX_TC = ['sh000001', 'sz399106'] as const;

/** 纯函数：按当前时刻截断的 5 分钟 K 累计（亿元） */
export function cumUntilYi(bars: Bar[], hhmm: string): number {
  return bars
    .filter((b) => b.hm <= hhmm)
    .reduce((s, b) => s + (b.amount ?? b.volume * b.close), 0) / 1e8;
}

export async function fetchMarketTurnover(): Promise<MarketTurnover | null> {
  try {
    const quotes = await fetchQuotes([...INDEX_TC]);
    const sh = quotes.sh000001;
    const sz = quotes.sz399106;
    const todayYi = sh && sz && sh.amountWan > 0 && sz.amountWan > 0
      ? (sh.amountWan + sz.amountWan) / 1e4
      : null;
    if (todayYi == null) return null;

    let prevYi: number | null = null;
    const [shBars, szBars] = await Promise.all(INDEX_TC.map((tc) => fetchSinaKline(tc, 5, 130)));
    const td = shanghaiToday();
    const prevDate = [...new Set(shBars.map((b) => b.date))].filter((d) => d < td).sort().at(-1);
    if (prevDate) {
      const hhmm = shanghaiHHMM();
      prevYi = cumUntilYi(shBars.filter((b) => b.date === prevDate), hhmm)
        + cumUntilYi(szBars.filter((b) => b.date === prevDate), hhmm);
    }
    return { todayYi, prevYi, text: marketTurnoverText(todayYi, prevYi) ?? '' };
  } catch {
    return null;
  }
}
