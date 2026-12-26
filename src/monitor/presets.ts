/**
 * 监控台预设名单 —— 与《Cursor 接入说明 v3.0》§3.5 的 18 个预设一致，
 * 加 4 个顶部指数与既有监测池 ETF（作搜索候选）。
 * 名称仅作核对线索：正式以行情源返回简称展示。
 */

import type { Instrument } from './domain';

interface PresetRow {
  code: string;
  name: string;
  market: Instrument['market'];
  kind: 'ETF' | '指数';
}

const PRESET_ROWS: PresetRow[] = [
  { code: '159915', name: '创业板ETF易方达', market: '深市', kind: 'ETF' },
  { code: '588000', name: '科创50ETF华夏', market: '沪市', kind: 'ETF' },
  { code: '588060', name: '科创50ETF广发', market: '沪市', kind: 'ETF' },
  { code: '588080', name: '科创50ETF易方达', market: '沪市', kind: 'ETF' },
  { code: '588170', name: '科创半导体ETF华夏', market: '沪市', kind: 'ETF' },
  { code: '588200', name: '科创芯片ETF嘉实', market: '沪市', kind: 'ETF' },
  { code: '588710', name: '科创半导体设备ETF', market: '沪市', kind: 'ETF' },
  { code: '589020', name: '科创半导体设备ETF', market: '沪市', kind: 'ETF' },
  { code: '510300', name: '沪深300ETF华泰柏瑞', market: '沪市', kind: 'ETF' },
  { code: '510330', name: '沪深300ETF华夏', market: '沪市', kind: 'ETF' },
  { code: '159516', name: '半导体设备ETF国泰', market: '深市', kind: 'ETF' },
  { code: '159558', name: '半导体设备ETF易方达', market: '深市', kind: 'ETF' },
  { code: '563360', name: 'A500ETF华泰柏瑞', market: '沪市', kind: 'ETF' },
  { code: '159352', name: 'A500ETF南方', market: '深市', kind: 'ETF' },
  { code: '159338', name: '中证A500ETF国泰', market: '深市', kind: 'ETF' },
  { code: '510500', name: '中证500ETF南方', market: '沪市', kind: 'ETF' },
  { code: '159922', name: '中证500ETF嘉实', market: '深市', kind: 'ETF' },
  { code: '560010', name: '中证1000ETF广发', market: '沪市', kind: 'ETF' },
  { code: '510050', name: '上证50ETF华夏', market: '沪市', kind: 'ETF' },
  // 顶部指数（仅行情展示，不参与预警）
  { code: '000001', name: '上证指数', market: '沪市', kind: '指数' },
  { code: '000680', name: '科创综指', market: '沪市', kind: '指数' },
  { code: '399001', name: '深证成指', market: '深市', kind: '指数' },
  { code: '399006', name: '创业板指', market: '深市', kind: '指数' },
  { code: 'HSTECH', name: '恒生科技', market: '港股', kind: '指数' },
  { code: 'IXIC', name: '纳斯达克', market: '美股', kind: '指数' },
];

/** 首次初始化写入监控名单的标的：18 个预设 ETF */
export const SEED_INSTRUMENTS: Instrument[] = PRESET_ROWS.filter((r) => r.kind === 'ETF').map(
  toInstrument,
);

/** 顶部指数卡（仅行情展示） */
export const TOP_INDICES: Instrument[] = PRESET_ROWS.filter((r) => r.kind === '指数').map(
  toInstrument,
);

/** 添加对话框的搜索候选（预设 ETF + 常用 ETF；指数仅顶部展示不开放监控） */
export const SEARCH_CANDIDATES: Instrument[] = [
  ...PRESET_ROWS.filter((r) => r.kind === 'ETF').map(toInstrument),
  { id: 'SH:ETF:510310', tcode: 'sh510310', code: '510310', name: '沪深300ETF易方达', market: '沪市', kind: 'ETF' },
  { id: 'SZ:ETF:159919', tcode: 'sz159919', code: '159919', name: '沪深300ETF嘉实', market: '深市', kind: 'ETF' },
  { id: 'SH:ETF:512100', tcode: 'sh512100', code: '512100', name: '中证1000ETF南方', market: '沪市', kind: 'ETF' },
  { id: 'SZ:ETF:159845', tcode: 'sz159845', code: '159845', name: '中证1000ETF华夏', market: '深市', kind: 'ETF' },
  { id: 'SH:ETF:510180', tcode: 'sh510180', code: '510180', name: '上证180ETF华安', market: '沪市', kind: 'ETF' },
  { id: 'SH:ETF:512500', tcode: 'sh512500', code: '512500', name: '中证500ETF华夏', market: '沪市', kind: 'ETF' },
  { id: 'SH:ETF:515800', tcode: 'sh515800', code: '515800', name: '中证800ETF汇添富', market: '沪市', kind: 'ETF' },
  { id: 'SZ:ETF:159901', tcode: 'sz159901', code: '159901', name: '深证100ETF易方达', market: '深市', kind: 'ETF' },
];

export function toInstrument(r: PresetRow): Instrument {
  const P: Record<Instrument['market'], { t: string; ex: string }> = {
    沪市: { t: 'sh', ex: 'SH' },
    深市: { t: 'sz', ex: 'SZ' },
    港股: { t: 'hk', ex: 'HK' },
    美股: { t: 'us', ex: 'US' },
    海外: { t: 'glb', ex: 'GLB' },
  };
  const { t: prefix, ex } = P[r.market];
  const kindTag = r.kind === '指数' ? 'IDX' : 'ETF';
  return {
    id: `${ex}:${kindTag}:${r.code}`,
    tcode: `${prefix}${r.code}`,
    code: r.code,
    name: r.name,
    market: r.market,
    kind: r.kind,
  };
}

/** 用户手输的自定义标的（6 位代码 + 市场自动推断：5/6/9 开头沪市，其余深市） */
export function customInstrument(code: string, name: string, kind: 'ETF' | '指数'): Instrument | null {
  if (!/^\d{6}$/.test(code)) return null;
  if (!name.trim()) return null;
  const market = /^[569]/.test(code) ? '沪市' : '深市';
  return toInstrument({ code, name: name.trim(), market, kind });
}

/**
 * 腾讯 qt 快照反查：任意 6 位代码 → 名称 + 市场（GBK 解码；沪 5/6/9 开头优先）。
 * 浏览器可直接 fetch qt.gtimg.cn；失败返回 null，录入退化为手输名称。
 */
export async function fetchInstrumentMeta(code: string): Promise<{ name: string; market: Instrument['market'] } | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const prefixes: Array<'sh' | 'sz'> = /^[569]/.test(code) ? ['sh', 'sz'] : ['sz', 'sh'];
  for (const p of prefixes) {
    try {
      const res = await fetch(`https://qt.gtimg.cn/q=${p}${code}`, { cache: 'no-store' });
      if (!res.ok) continue;
      const text = new TextDecoder('gbk').decode(await res.arrayBuffer());
      const m = text.match(new RegExp(`v_${p}${code}="[^"]*"`));
      if (!m) continue;
      const parts = m[0].split('~');
      const name = parts[1]?.trim();
      if (!name) continue;
      return { name: name.slice(0, 18), market: p === 'sh' ? '沪市' : '深市' };
    } catch {
      /* 网络失败，换前缀或返回 null */
    }
  }
  return null;
}
