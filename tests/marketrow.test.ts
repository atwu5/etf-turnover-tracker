/**
 * 市场概况行（涨跌家数二分边界 + 大盘成交额同口径截断）纯函数测试。
 * 全部使用构造数据，不依赖网络。
 */

import { describe, expect, it } from 'vitest';
import { bisectBreadth } from '../src/monitor/breadth';
import { cumUntilYi, shanghaiHHMM, shanghaiToday } from '../src/monitor/market';
import type { Bar } from '../src/data/sina';

/** 构造降序涨跌幅序列：up 个正数、flat 个 0、down 个负数 */
function mkSeries(up: number, flat: number, down: number): number[] {
  const arr: number[] = [];
  for (let i = 0; i < up; i++) arr.push((up - i) * 0.01);
  for (let i = 0; i < flat; i++) arr.push(0);
  for (let i = 0; i < down; i++) arr.push(-((i + 1) * 0.01));
  return arr;
}

describe('bisectBreadth 涨跌家数二分边界', () => {
  it('常规三段序列', () => {
    const s = mkSeries(2600, 200, 2781);
    const r = bisectBreadth(s.length, (i) => s[i] ?? null);
    expect(r).toEqual({ up: 2600, flat: 200, down: 2781 });
  });

  it('全涨 / 全跌 / 全平', () => {
    const allUp = mkSeries(100, 0, 0);
    expect(bisectBreadth(100, (i) => allUp[i])).toEqual({ up: 100, flat: 0, down: 0 });
    const allDown = mkSeries(0, 0, 100);
    expect(bisectBreadth(100, (i) => allDown[i])).toEqual({ up: 0, flat: 0, down: 100 });
    const allFlat = mkSeries(0, 100, 0);
    expect(bisectBreadth(100, (i) => allFlat[i])).toEqual({ up: 0, flat: 100, down: 0 });
  });

  it('探针失败返回 null，绝不误判为全涨/全跌', () => {
    const s = mkSeries(10, 5, 10);
    // 中途某 rank 返回 null
    expect(bisectBreadth(s.length, (i) => (i === 12 ? null : s[i] ?? null))).toBeNull();
    // 末位探针失败
    expect(bisectBreadth(s.length, (i) => (i === s.length - 1 ? null : s[i] ?? null))).toBeNull();
    // total = 0
    expect(bisectBreadth(0, () => 0)).toBeNull();
  });

  it('单只股票', () => {
    expect(bisectBreadth(1, () => 3.2)).toEqual({ up: 1, flat: 0, down: 0 });
    expect(bisectBreadth(1, () => 0)).toEqual({ up: 0, flat: 1, down: 0 });
    expect(bisectBreadth(1, () => -1.5)).toEqual({ up: 0, flat: 0, down: 1 });
  });
});

function mkBars(entries: [hm: string, yi: number][], date = '20261216'): Bar[] {
  return entries.map(([hm, yi]) => ({
    date, hm, close: 10, volume: 0, amount: yi * 1e8,
  }));
}

describe('cumUntilYi 昨日同期截断累计', () => {
  it('按时刻截断', () => {
    const bars = mkBars([['10:00', 100], ['10:05', 50], ['14:59', 30]]);
    expect(cumUntilYi(bars, '10:02')).toBeCloseTo(100);
    expect(cumUntilYi(bars, '10:05')).toBeCloseTo(150);
    expect(cumUntilYi(bars, '15:00')).toBeCloseTo(180);
    expect(cumUntilYi(bars, '09:30')).toBeCloseTo(0);
  });

  it('amount 缺失回退 volume×close', () => {
    const bars: Bar[] = [{ date: '20261216', hm: '10:00', close: 20, volume: 1e8 }];
    expect(cumUntilYi(bars, '10:00')).toBeCloseTo(20);
  });
});

describe('上海时区', () => {
  it('HH:MM 格式', () => {
    expect(shanghaiHHMM(new Date('2026-12-17T06:30:00Z'))).toBe('14:30');
  });
  it('yyyyMMdd 格式', () => {
    expect(shanghaiToday(new Date('2026-12-17T06:30:00Z'))).toBe('20261217');
    // 北京 0:30 时仍是前一天
    expect(shanghaiToday(new Date('2026-12-16T16:30:00Z'))).toBe('20261217');
  });
});
