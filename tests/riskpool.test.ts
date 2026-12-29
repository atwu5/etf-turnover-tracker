import { describe, expect, it } from 'vitest';
import { parseRiskPool } from '../src/monitor/riskpool';

describe('parseRiskPool（高波急跌股池 Actions 快照）', () => {
  const valid = {
    generatedAt: '2026-12-29 14:30:02',
    criteria: {
      amplitudeWindow: 10, amplitudePct: 40, dropWindow: 2, dropPct: 15,
      desc: '近10交易日振幅>40% 且 近2交易日跌幅>15%，剔除ST/退市股',
    },
    scanned: { total: 5432, stRemoved: 180, evaluated: 5250, failed: 2 },
    dataDate: '20261229',
    hits: [
      { code: '300001', name: '示例股', market: 'SZ', amp10: 55.3, drop2: 18.2, price: 12.3, pctToday: -9.98 },
      { code: '600000', name: '另一只', market: 'SH', amp10: 42.0, drop2: 15.5 },
      { code: 'bad', name: '坏数据', market: 'SZ', amp10: 50, drop2: 20 },
      { code: '000003', name: '缺指标', market: 'SZ' },
    ],
  };

  it('接受完整快照，非法条目（非6位代码/缺指标）剔除', () => {
    const f = parseRiskPool(JSON.stringify(valid));
    expect(f).not.toBeNull();
    expect(f!.hits).toHaveLength(2);
    expect(f!.hits[0].code).toBe('300001');
    expect(f!.hits[0].amp10).toBeCloseTo(55.3);
    expect(f!.hits[1].market).toBe('SH');
    expect(f!.scanned.evaluated).toBe(5250);
    expect(f!.dataDate).toBe('20261229');
  });

  it('hits 非数组或 JSON 损坏 → null（页面保留上次成功值）', () => {
    expect(parseRiskPool('{"generatedAt":"x"}')).toBeNull();
    expect(parseRiskPool('not json')).toBeNull();
  });

  it('空 hits 合法（当日无命中）', () => {
    const f = parseRiskPool(JSON.stringify({ ...valid, hits: [] }));
    expect(f?.hits).toEqual([]);
  });
});
