import { describe, expect, it } from 'vitest';
import { flowScale, parseMarketFlow } from '../src/monitor/flow';

const day = (date: string, turnoverYi: number, mainNetYi: number | null) => ({ date, turnoverYi, mainNetYi });

describe('parseMarketFlow（大盘资金流 Actions 快照）', () => {
  const valid = {
    generatedAt: '2026-12-17 15:40:02',
    days: [
      day('2026-11-18', 14000, -300),
      day('2026-11-19', 15000, 120.5),
      day('2026-11-20', 13500, null),
      day('2026-11-21', 16000, 500),
      day('2026-11-24', 12800, -80),
    ],
  };

  it('接受完整快照', () => {
    const f = parseMarketFlow(JSON.stringify(valid));
    expect(f).not.toBeNull();
    expect(f!.days).toHaveLength(5);
    expect(f!.days[1].mainNetYi).toBeCloseTo(120.5);
    expect(f!.days[2].mainNetYi).toBeNull();
  });

  it('日期/成交额非法的条目剔除；少于 5 天整体为 null', () => {
    const bad = {
      generatedAt: 'x',
      days: [...valid.days, day('bad-date', 100, 1), day('2026-11-25', -1, 1), day('2026-11-26', NaN, 1)],
    };
    expect(parseMarketFlow(JSON.stringify(bad))!.days).toHaveLength(5);
    expect(parseMarketFlow(JSON.stringify({ generatedAt: 'x', days: valid.days.slice(0, 4) }))).toBeNull();
    expect(parseMarketFlow('not json')).toBeNull();
  });
});

describe('flowScale（图表尺度）', () => {
  it('成交额取最大值；主力净流入取绝对值对称上限', () => {
    const s = flowScale([
      day('2026-12-01', 12000, -800),
      day('2026-12-02', 15000, 300),
      day('2026-12-03', 9000, null),
    ]);
    expect(s.maxTurnover).toBe(15000);
    expect(s.maxFlow).toBe(800);
  });

  it('空/全 null 数据返回 1 兜底，避免除零', () => {
    expect(flowScale([day('2026-12-01', 0, null)])).toEqual({ maxTurnover: 1, maxFlow: 1 });
    expect(flowScale([])).toEqual({ maxTurnover: 1, maxFlow: 1 });
  });
});
