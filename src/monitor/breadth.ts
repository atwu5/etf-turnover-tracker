/**
 * 全A（沪深京）涨跌家数 —— 新浪 hs_a 免费接口，浏览器直连。
 *
 * 注意：getHQNodeStockCount 端点不带 CORS 头（浏览器 fetch 必挂），
 * getHQNodeData 端点带 access-control-allow-origin: *，因此 total 改由
 * 「num=100 二分找最后一个非空页」推算（total = (lastPage-1)×100 + 该页行数）。
 *
 * 原理：按涨跌幅降序（涨 → 平 → 跌）单调序列，二分找两个边界：
 *   up        = 第一个 changepercent ≤ 0 的 rank（即严格上涨家数）
 *   downStart = 第一个 changepercent < 0 的 rank（其间为平/停牌）
 * 探针用 num=100（分页约束：offset=(page-1)×100 < total）。
 * 每次刷新约 30 个请求（lastPage 二分 ~7 + 边界二分 ~13×2，同页带缓存不重复拉）。
 * 新浪偶发空响应/502（间歇抖动窗口可持续十几秒）：重试退避，仍失败整体放弃，
 * 由调用方保留上一次成功值 —— 绝不把失败误判成「全涨/全跌」。
 */

const BASE = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData';
const PROBE_NUM = 100;
const MAX_PAGE = 80; // hs_a ≈ 5500+ 只 → lastPage ≈ 56；80 页可容纳 8000 只

export interface Breadth {
  up: number;
  down: number;
  flat: number;
  total: number;
  /** 采集完成时刻（上海时区 HH:MM:SS） */
  ts: string;
}

/**
 * 纯函数（供单元测试）：在降序单调（涨→平→跌）序列上二分求涨/平/跌边界。
 * at(rank) 返回该 rank 的涨跌幅；返回 null（探针失败）时整体返回 null。
 */
export function bisectBreadth(
  total: number,
  at: (rank: number) => number | null,
): { up: number; flat: number; down: number } | null {
  if (total <= 0) return null;
  const firstRankWhere = (pred: (p: number) => boolean): number | null => {
    const last = at(total - 1);
    if (last === null) return null;
    if (!pred(last)) return total;
    let lo = 0;
    let hi = total - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const p = at(mid);
      if (p === null) return null;
      if (pred(p)) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  const up = firstRankWhere((p) => p <= 0);
  if (up === null) return null;
  const downStart = firstRankWhere((p) => p < 0);
  if (downStart === null) return null;
  return {
    up,
    flat: Math.max(0, downStart - up),
    down: Math.max(0, total - downStart),
  };
}

interface HqRow { changepercent: number }

export async function fetchBreadth(): Promise<Breadth | null> {
  const pageCache = new Map<number, HqRow[]>();
  const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
  /** 单次行情页请求：空响应/502 重试退避，仍失败返回 null（失败结果不进缓存） */
  const fetchPage = async (page: number): Promise<HqRow[] | null> => {
    for (let i = 0; i < 4; i++) {
      try {
        const r = await fetch(
          `${BASE}?page=${page}&num=${PROBE_NUM}&node=hs_a&sort=changepercent&asc=0`,
        );
        const j = (await r.json()) as unknown;
        if (Array.isArray(j) && j.length > 0) return j as HqRow[];
        if (Array.isArray(j)) return j; // 空数组 = 该页无数据（合法响应）
      } catch { /* 502 或网络抖动，退避重试 */ }
      await sleep(2000 * (i + 1));
    }
    return null;
  };
  const rowsAt = async (page: number): Promise<HqRow[] | null> => {
    const cached = pageCache.get(page);
    if (cached) return cached;
    const rows = await fetchPage(page);
    if (rows === null) return null;
    pageCache.set(page, rows);
    return rows;
  };

  /* ① 二分找最后一个非空页，推算 total */
  const first = await rowsAt(1);
  if (!first || first.length === 0) return null;
  let lo = 1;
  let hi = MAX_PAGE;
  let lastPage = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = await rowsAt(mid);
    if (r === null) return null; // 探针失败：整体放弃
    if (r.length > 0) { lastPage = mid; lo = mid + 1; } else { hi = mid - 1; }
  }
  const lastRows = await rowsAt(lastPage);
  if (!lastRows) return null;
  const total = (lastPage - 1) * PROBE_NUM + lastRows.length;
  if (total <= 0) return null;

  /* ② 在降序单调序列上二分求涨/平/跌边界 */
  const pctAt = async (rank: number): Promise<number | null> => {
    if (rank < 0 || rank >= total) return null;
    const rows = await rowsAt(Math.floor(rank / PROBE_NUM) + 1);
    if (rows === null) return null;
    const row = rows[rank % PROBE_NUM];
    return row ? Number(row.changepercent) : null;
  };
  /** 降序单调序列中第一个满足 pred 的 rank；末位都不满足返回 total */
  const firstRankWhere = async (pred: (p: number) => boolean): Promise<number | null> => {
    const last = await pctAt(total - 1);
    if (last === null) return null;
    if (!pred(last)) return total;
    let l = 0;
    let h = total - 1;
    while (l < h) {
      const mid = (l + h) >> 1;
      const p = await pctAt(mid);
      if (p === null) return null;
      if (pred(p)) h = mid;
      else l = mid + 1;
    }
    return l;
  };

  const up = await firstRankWhere((p) => p <= 0);
  if (up === null) return null;
  const downStart = await firstRankWhere((p) => p < 0);
  if (downStart === null) return null;
  return {
    up,
    flat: Math.max(0, downStart - up),
    down: Math.max(0, total - downStart),
    total,
    ts: new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).format(new Date()),
  };
}
