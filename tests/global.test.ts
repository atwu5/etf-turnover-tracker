import { describe, expect, it } from 'vitest';
import { GLOBAL_SNAPSHOT_INDICES, parseGlobalFile } from '../src/monitor/global';
import { applyIndexPrefs, loadIndexPrefs, type IndexPrefs } from '../src/monitor/store';

describe('parseGlobalFile（日经/韩综 Actions 快照）', () => {
  const valid = {
    generatedAt: '2026-12-17 14:30:02',
    quotes: {
      znb_NKY: { key: 'znb_NKY', name: '日经225', price: 59765.74, chg: 1732.63, pct: 2.99, prevClose: 58033.11, open: 58525.82, high: 59765.96, low: 58485.15, time: '14:30:01' },
      znb_KOSPI: { key: 'znb_KOSPI', name: '韩国综合', price: 5153.66, chg: 113.97, pct: 2.26, prevClose: 5039.69, open: 5192.3, high: 5192.3, low: 5103.24, time: '14:33:00' },
    },
  };

  it('接受完整快照并保留全部字段', () => {
    const f = parseGlobalFile(JSON.stringify(valid));
    expect(f).not.toBeNull();
    expect(f!.quotes.znb_NKY.price).toBeCloseTo(59765.74);
    expect(f!.quotes.znb_KOSPI.prevClose).toBeCloseTo(5039.69);
  });

  it('价格/昨收非法的条目剔除；全空则整体为 null（页面保留旧值）', () => {
    const one = parseGlobalFile(JSON.stringify({
      generatedAt: 'x',
      quotes: { znb_NKY: { ...valid.quotes.znb_NKY }, bad: { key: 'bad', name: 'x', price: -1, prevClose: 0 } },
    }));
    expect(one?.quotes.znb_NKY).toBeTruthy();
    expect(one?.quotes.bad).toBeUndefined();
    expect(parseGlobalFile('{"generatedAt":"x","quotes":{"bad":{"price":0,"prevClose":0}}}')).toBeNull();
    expect(parseGlobalFile('not json')).toBeNull();
  });

  it('预设清单包含日经、韩国综合与纳指期货', () => {
    expect(GLOBAL_SNAPSHOT_INDICES.map((d) => d.key).sort()).toEqual(['hf_NQ', 'znb_KOSPI', 'znb_NKY']);
  });
});

describe('applyIndexPrefs（指数显示/排序）', () => {
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  it('空偏好保持默认顺序', () => {
    expect(applyIndexPrefs(list, loadIndexPrefs()).map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });

  it('order 重排；未出现的 id 追加在末尾', () => {
    const prefs: IndexPrefs = { order: ['c', 'a'], hidden: [] };
    expect(applyIndexPrefs(list, prefs).map((x) => x.id)).toEqual(['c', 'a', 'b']);
  });

  it('hidden 过滤；order 里的顺序仍保留', () => {
    const prefs: IndexPrefs = { order: ['c', 'b', 'a'], hidden: ['b'] };
    expect(applyIndexPrefs(list, prefs).map((x) => x.id)).toEqual(['c', 'a']);
  });

  it('order 中的未知 id 不产生幽灵卡片', () => {
    const prefs: IndexPrefs = { order: ['zz', 'a', 'b'], hidden: [] };
    expect(applyIndexPrefs(list, prefs).map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });
});
