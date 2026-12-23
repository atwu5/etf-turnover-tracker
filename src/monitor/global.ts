/**
 * 全球指数快照（日经 225 / 韩国综合）—— 浏览器端无免费实时直连源：
 * - 新浪 hq.sinajs.cn 对非新浪 Referer 返回 Forbidden（浏览器脚本注入必挂）；
 * - 腾讯 qt.gtimg.cn 无日本/韩国指数代码；东财 push2 本网络不可达。
 * 改由 GitHub Actions 定时（交易日 08:50–15:00 北京，每 10 分钟）服务端采集
 * 新浪全球指数（带 Referer 可用），写入 public/data/global-indices.json 提交仓库，
 * 页面每 60 秒带时间戳拉取静态文件展示。日经/韩综收盘后（约 14:30 上海时间）数据自然定格。
 */

export interface GlobalIndexDef {
  id: string;
  key: string; // 新浪代码
  name: string;
  market: string;
}

export const GLOBAL_SNAPSHOT_INDICES: GlobalIndexDef[] = [
  { id: 'GLB:IDX:znb_NKY', key: 'znb_NKY', name: '日经225', market: '日本' },
  { id: 'GLB:IDX:znb_KOSPI', key: 'znb_KOSPI', name: '韩国综合', market: '韩国' },
  { id: 'GLB:FUT:hf_NQ', key: 'hf_NQ', name: '纳指期货', market: '美股期货' },
];

export interface GlobalIndexQuote {
  key: string;
  name: string;
  price: number;
  chg: number;
  pct: number;
  prevClose: number;
  open: number;
  high: number;
  low: number;
  /** 行情时间 HH:mm:ss（新浪返回的当地收盘时间口径） */
  time: string;
}

export interface GlobalIndexFile {
  /** 采集时间（上海）yyyy-MM-dd HH:mm:ss */
  generatedAt: string;
  quotes: Record<string, GlobalIndexQuote>;
}

function num(v: unknown): number {
  const n = Number(v);
  return isFinite(n) ? n : NaN;
}

/** 校验并规整采集文件；结构不完整返回 null（页面保留上次成功值） */
export function parseGlobalFile(raw: string): GlobalIndexFile | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  const o = j as Partial<GlobalIndexFile> & Record<string, unknown>;
  if (!o.quotes || typeof o.quotes !== 'object') return null;
  const quotes: Record<string, GlobalIndexQuote> = {};
  for (const [key, q] of Object.entries(o.quotes)) {
    const price = num((q as GlobalIndexQuote).price);
    const prevClose = num((q as GlobalIndexQuote).prevClose);
    if (!isFinite(price) || price <= 0 || !isFinite(prevClose) || prevClose <= 0) continue;
    quotes[key] = {
      key,
      name: String((q as GlobalIndexQuote).name ?? key),
      price,
      chg: num((q as GlobalIndexQuote).chg),
      pct: num((q as GlobalIndexQuote).pct),
      prevClose,
      open: num((q as GlobalIndexQuote).open),
      high: num((q as GlobalIndexQuote).high),
      low: num((q as GlobalIndexQuote).low),
      time: String((q as GlobalIndexQuote).time ?? ''),
    };
  }
  if (Object.keys(quotes).length === 0) return null;
  return { generatedAt: String(o.generatedAt ?? ''), quotes };
}

/** 拉取全球指数快照（静态文件 + 时间戳防缓存；失败抛错由调用方保留旧值） */
export async function fetchGlobalIndices(timeoutMs = 10000): Promise<GlobalIndexFile> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`data/global-indices.json?t=${Date.now()}`, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const parsed = parseGlobalFile(text);
    if (!parsed) throw new Error('快照结构无效');
    return parsed;
  } finally {
    window.clearTimeout(timer);
  }
}
