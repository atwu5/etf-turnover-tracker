/**
 * 分钟监控引擎验收测试 —— 对齐《Cursor 接入说明 v3.0》§8 验收清单的关键边界。
 * 全部使用构造的整数分金额，不依赖网络。
 */

import { describe, expect, it } from 'vitest';
import {
  MonitorEngine, YI_FEN, barEndToStart, currentMinuteStart, dedupKey, minuteStartFromTimeStr,
  nextTradingMinute, phaseOf, prevTradingMinute, shanghaiClock, wanToFen, yiToFen,
  type Instrument, type SnapshotInput,
} from '../src/monitor/domain';

const ETF: Instrument = {
  id: 'SZ:ETF:159915', tcode: 'sz159915', code: '159915',
  name: '创业板ETF易方达', market: '深市', kind: 'ETF',
};

const T = (iso: string) => new Date(iso); // 带上海偏移的构造时间
const DAY = '2026-12-16';

function snap(timeHM: string, cumYuan: number): SnapshotInput {
  const t = timeHM.replace(':', '');
  return { amountWan: cumYuan / 1e4, timeStr: `20261216${t}00`, price: 2.33, prevClose: 2.32, pct: 0.43 };
}

function newEngine(): MonitorEngine {
  const e = new MonitorEngine([ETF]);
  e.thresholdFen = yiToFen(2);
  return e;
}

describe('换算与比较精度', () => {
  it('万元→分与亿→分保持整数精度', () => {
    expect(wanToFen(2e4)).toBe(2 * YI_FEN);
    expect(yiToFen(2)).toBe(2 * YI_FEN);
    expect(wanToFen(19999.9999)).toBe(19999999900);
    expect(wanToFen(20000.0001)).toBe(20000000100);
  });
});

describe('验收：阈值边界 199,999,999 / 200,000,000 / 200,000,001 元', () => {
  it('前两次不报，第三次只报一次', () => {
    const e = newEngine();
    // 上一分钟末基准 50 亿
    expect(e.ingestSnapshot(ETF.id, snap('10:23:58', 5e9), T(`${DAY}T10:23:58+08:00`))).toHaveLength(0);
    expect(e.ingestSnapshot(ETF.id, snap('10:24:10', 5e9 + 199999999), T(`${DAY}T10:24:10+08:00`))).toHaveLength(0);
    expect(e.ingestSnapshot(ETF.id, snap('10:24:30', 5e9 + 200000000), T(`${DAY}T10:24:30+08:00`))).toHaveLength(0); // 恰好等于不报
    const hits = e.ingestSnapshot(ETF.id, snap('10:24:50', 5e9 + 200000001), T(`${DAY}T10:24:50+08:00`));
    expect(hits).toHaveLength(1);
    expect(hits[0].minute).toBe('10:24');
    expect(hits[0].type).toBe('intraday');
    // 同一分钟继续增长不重复
    expect(e.ingestSnapshot(ETF.id, snap('10:24:55', 5e9 + 3e8), T(`${DAY}T10:24:55+08:00`))).toHaveLength(0);
  });
});

describe('验收：缺分钟基准不得把日累计增量当分钟额', () => {
  it('首份快照直接 100 亿 → 101 亿也不报', () => {
    const e = newEngine();
    expect(e.ingestSnapshot(ETF.id, snap('10:24:30', 1e10), T(`${DAY}T10:24:30+08:00`))).toHaveLength(0);
    expect(e.ingestSnapshot(ETF.id, snap('10:24:50', 1.01e10), T(`${DAY}T10:24:50+08:00`))).toHaveLength(0);
  });
});

describe('验收：跨分钟补报（10:24:58 突破，10:25:03 才轮询）', () => {
  it('上一分钟补报一次，当前分钟独立', () => {
    const e = newEngine();
    e.ingestSnapshot(ETF.id, snap('10:23:58', 5e9), T(`${DAY}T10:23:58+08:00`));
    e.ingestSnapshot(ETF.id, snap('10:24:55', 5e9 + 1.96e8), T(`${DAY}T10:24:55+08:00`)); // 1.96 亿未达
    const next = e.ingestSnapshot(ETF.id, snap('10:25:03', 5e9 + 2.2e8), T(`${DAY}T10:25:03+08:00`));
    expect(next).toHaveLength(0); // 10:25 当前仅 0.24 亿
    expect(e.runtime.get(ETF.id)!.estFen).toBe(0.24e8 * 100);
    // 分钟线确认 10:24 最终 2.12 亿 → 收盘确认补报一次
    const hits = e.ingestBars(ETF.id, [{ date: '20261216', minute: '10:24', fen: 2.12e8 * 100, close: 2.33 }], T(`${DAY}T10:25:20+08:00`));
    expect(hits).toHaveLength(1);
    expect(hits[0].minute).toBe('10:24');
    expect(hits[0].type).toBe('confirm');
    expect(hits[0].fen).toBe(2.12e8 * 100);
    // 同一根重复喂入不重复
    const again = e.ingestBars(ETF.id, [{ date: '20261216', minute: '10:24', fen: 2.12e8 * 100, close: 2.33 }], T(`${DAY}T10:25:30+08:00`));
    expect(again).toHaveLength(0);
    // 10:25 独立判断：再喂分钟线 10:25 最终 0.3 亿不报
    const noHit = e.ingestBars(ETF.id, [{ date: '20261216', minute: '10:25', fen: 0.3e8 * 100, close: 2.34 }], T(`${DAY}T10:26:00+08:00`));
    expect(noHit).toHaveLength(0);
  });
  it('超过 90 秒的迟到数据仅记录（late），不响铃', () => {
    const e = newEngine();
    e.ingestSnapshot(ETF.id, snap('10:23:58', 5e9), T(`${DAY}T10:23:58+08:00`));
    e.ingestSnapshot(ETF.id, snap('10:25:03', 5e9 + 2.2e8), T(`${DAY}T10:25:03+08:00`));
    const hits = e.ingestBars(ETF.id, [{ date: '20261216', minute: '10:24', fen: 3e8 * 100, close: 2.33 }], T(`${DAY}T10:27:00+08:00`));
    expect(hits).toHaveLength(1);
    expect(hits[0].type).toBe('late');
  });
});

describe('验收：重启/重复快照不重复通知', () => {
  it('恢复去重键后同分钟不重报', () => {
    const e = newEngine();
    e.ingestSnapshot(ETF.id, snap('10:23:58', 5e9), T(`${DAY}T10:23:58+08:00`));
    const hits = e.ingestSnapshot(ETF.id, snap('10:24:30', 5e9 + 2.5e8), T(`${DAY}T10:24:30+08:00`));
    expect(hits).toHaveLength(1);
    const key = dedupKey(ETF.id, '20261216', '10:24');
    const e2 = newEngine();
    e2.restore([key], []);
    const again = e2.ingestSnapshot(ETF.id, snap('10:24:40', 5e9 + 2.6e8), T(`${DAY}T10:24:40+08:00`));
    expect(again).toHaveLength(0);
  });
});

describe('验收：下一分钟再次超过阈值独立触发', () => {
  it('10:24 与 10:25 各报一次', () => {
    const e = newEngine();
    e.ingestSnapshot(ETF.id, snap('10:23:58', 5e9), T(`${DAY}T10:23:58+08:00`));
    expect(e.ingestSnapshot(ETF.id, snap('10:24:30', 5e9 + 2.5e8), T(`${DAY}T10:24:30+08:00`))).toHaveLength(1);
    expect(e.ingestSnapshot(ETF.id, snap('10:25:30', 5e9 + 2.5e8 + 2.5e8), T(`${DAY}T10:25:30+08:00`))).toHaveLength(1);
    expect(e.allAlerts.map((a) => a.minute)).toEqual(['10:25', '10:24']);
  });
});

describe('验收：11:30 / 13:00 / 15:00 边界不串桶', () => {
  it('分钟标签映射', () => {
    expect(barEndToStart('09:31')).toBe('09:30');
    expect(barEndToStart('11:30')).toBe('11:29');
    expect(barEndToStart('13:01')).toBe('13:00');
    expect(barEndToStart('15:00')).toBe('14:59');
    expect(barEndToStart('09:30')).toBeNull();
    expect(barEndToStart('13:00')).toBeNull();
    expect(minuteStartFromTimeStr('20261216113000')).toBeNull();
    expect(minuteStartFromTimeStr('20261216130000')).toBe('13:00');
    expect(nextTradingMinute('11:29')).toBe('13:00');
    expect(nextTradingMinute('14:59')).toBeNull();
    expect(prevTradingMinute('13:00')).toBe('11:29');
    expect(prevTradingMinute('09:30')).toBeNull();
    expect(currentMinuteStart({ date: '20261216', hhmm: '1130', hhmmss: '113000' })).toBeNull();
    expect(currentMinuteStart({ date: '20261216', hhmm: '1459', hhmmss: '145900' })).toBe('14:59');
  });
  it('午休快照不产生估算与预警', () => {
    const e = newEngine();
    e.ingestSnapshot(ETF.id, snap('11:28:58', 5e9), T(`${DAY}T11:28:58+08:00`));
    const lunch = e.ingestSnapshot(ETF.id, snap('13:00:05', 5.5e9), T(`${DAY}T13:00:05+08:00`));
    expect(lunch).toHaveLength(0); // 13:00 首样本无连续基准（11:28≠12:59），只建档
    expect(e.runtime.get(ETF.id)!.minute).toBe('13:00');
    expect(e.runtime.get(ETF.id)!.baselineFen).toBeNull();
  });
  it('断档恢复（重连后分钟跳跃）不把缺口增量算入当前分钟', () => {
    const e = newEngine();
    e.ingestSnapshot(ETF.id, snap('10:24:55', 5e9), T(`${DAY}T10:24:55+08:00`));
    const back = e.ingestSnapshot(ETF.id, snap('10:29:05', 5.8e9), T(`${DAY}T10:29:05+08:00`));
    expect(back).toHaveLength(0);
    expect(e.runtime.get(ETF.id)!.baselineFen).toBeNull();
    // 缺失分钟进入待确认，由分钟线回补
    expect(e.runtime.get(ETF.id)!.pendingConfirm.has('10:25')).toBe(true);
    expect(e.runtime.get(ETF.id)!.pendingConfirm.has('10:28')).toBe(true);
    // 缺口分钟线回补：严格超阈值且超时限 → 仅记录（late）
    const hits = e.ingestBars(ETF.id, [{ date: '20261216', minute: '10:25', fen: 3e8 * 100, close: 2.33 }], T(`${DAY}T10:29:20+08:00`));
    expect(hits).toHaveLength(1);
    expect(hits[0].minute).toBe('10:25');
    expect(hits[0].type).toBe('late');
    // 缺口回补后不再重复
    expect(e.ingestBars(ETF.id, [{ date: '20261216', minute: '10:25', fen: 3e8 * 100, close: 2.33 }], T(`${DAY}T10:29:25+08:00`))).toHaveLength(0);
  });

  it('首次加载整段历史分钟线只入图表，不触发任何预警', () => {
    const e = newEngine();
    const bars = ['10:20', '10:21', '10:22', '10:23', '10:24'].map((minute) => ({
      date: '20261216', minute, fen: 5e8 * 100, close: 2.33, // 每分钟都远超阈值
    }));
    const hits = e.ingestBars(ETF.id, bars, T(`${DAY}T10:30:00+08:00`));
    expect(hits).toHaveLength(0);
    expect(e.allAlerts).toHaveLength(0);
    // 图表数据已入库
    expect(e.runtime.get(ETF.id)!.bars.size).toBe(5);
  });

  it('历史日期的分钟线不污染今日数据，但进入跨日历史供环比', () => {
    const e = newEngine();
    e.ingestSnapshot(ETF.id, snap('10:24:30', 5e9), T(`${DAY}T10:24:30+08:00`));
    const mixed = [
      { date: '20261215', minute: '14:59', fen: 5e8 * 100, close: 2.30 },
      { date: '20261216', minute: '10:24', fen: 1e8 * 100, close: 2.33 },
    ];
    expect(e.ingestBars(ETF.id, mixed, T(`${DAY}T10:25:00+08:00`))).toHaveLength(0);
    const rt = e.runtime.get(ETF.id)!;
    expect(rt.bars.has('14:59')).toBe(false);
    expect(rt.bars.get('10:24')).toBe(1e8 * 100);
    // 昨日数据进 history，可算昨日成交与环比切片
    expect(e.prevTradeDate(ETF.id)).toBe('20261215');
    expect(e.dayTotalFen(ETF.id, '20261215')).toBe(5e8 * 100);
    expect(e.cumUntilFen(ETF.id, '20261215', '14:59')).toBe(5e8 * 100);
    expect(e.cumUntilFen(ETF.id, '20261215', '09:30')).toBe(0);
  });
});

describe('验收：调低阈值立即重查，调高不撤回', () => {
  it('recheck 触发且不重复', () => {
    const e = newEngine();
    e.ingestSnapshot(ETF.id, snap('10:23:58', 5e9), T(`${DAY}T10:23:58+08:00`));
    e.ingestSnapshot(ETF.id, snap('10:24:30', 5e9 + 1.5e8), T(`${DAY}T10:24:30+08:00`));
    e.thresholdFen = yiToFen(1); // 调低
    const hits = e.recheck(T(`${DAY}T10:24:35+08:00`));
    expect(hits).toHaveLength(1);
    expect(e.recheck(T(`${DAY}T10:24:36+08:00`))).toHaveLength(0);
    e.thresholdFen = yiToFen(5); // 调高不撤回
    expect(e.allAlerts).toHaveLength(1);
    expect(e.allAlerts[0].thresholdFen).toBe(1 * YI_FEN);
  });
});

describe('验收：非今日快照与乱序数据', () => {
  it('陈旧快照（当日累计倒退）不拉低基准，估算不虚高', () => {
    const e = newEngine();
    e.ingestSnapshot(ETF.id, snap('10:23:58', 5e9), T(`${DAY}T10:23:58+08:00`));
    // 分钟切换后首个快照返回陈旧缓存值（偏小 2 亿）
    const stale = e.ingestSnapshot(ETF.id, snap('10:24:10', 4.8e9), T(`${DAY}T10:24:10+08:00`));
    expect(stale).toHaveLength(0);
    // 下一样本回归真实值：估算只计真实增量，不把基准缺口算进去
    const hits = e.ingestSnapshot(ETF.id, snap('10:24:30', 5e9 + 3e8), T(`${DAY}T10:24:30+08:00`));
    expect(hits).toHaveLength(1);
    expect(hits[0].fen).toBe(3e8 * 100); // 恰为真实增量，而非 5 亿
  });

  it('昨日快照不参与今日判断', () => {
    const e = newEngine();
    const old = { ...snap('10:24:30', 5e9 + 3e8), timeStr: '2026121510243000' };
    expect(e.ingestSnapshot(ETF.id, old, T(`${DAY}T10:24:30+08:00`))).toHaveLength(0);
  });
  it('历史分钟旧值不覆盖较新确认值', () => {
    const e = newEngine();
    e.ingestBars(ETF.id, [{ date: '20261216', minute: '10:24', fen: 2.2e8 * 100, close: 2.33 }], T(`${DAY}T10:25:00+08:00`));
    e.ingestBars(ETF.id, [{ date: '20261216', minute: '10:24', fen: 2.1e8 * 100, close: 2.33 }], T(`${DAY}T10:26:00+08:00`));
    expect(e.runtime.get(ETF.id)!.bars.get('10:24')).toBe(2.2e8 * 100);
  });
  it('周六不判交易中', () => {
    expect(phaseOf({ date: '20261219', hhmm: '1000', hhmmss: '100000' })).toBe('closed');
    expect(phaseOf({ date: '20261216', hhmm: '1200', hhmmss: '120000' })).toBe('lunch');
  });
});

describe('上海时钟', () => {
  it('跨时区构造时间换算正确', () => {
    expect(shanghaiClock(T('2026-12-16T23:30:00+08:00')).hhmm).toBe('2330');
    expect(shanghaiClock(T('2026-12-16T15:59:59+08:00')).hhmmss).toBe('155959');
  });
});
