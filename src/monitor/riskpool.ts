/**
 * 高波急跌股池 —— 浏览器端无免费全市场日 K 直连源（5000+ 只逐只拉取不可行），
 * 改由 GitHub Actions 每 30 分钟服务端采集（东财全 A 日 K，腾讯兜底），
 * 写入 public/data/risk-pool.json 提交仓库，页面带时间戳拉取静态文件展示。
 *
 * 与 global-indices / market-flow 同一套「Actions 采集静态 JSON」模式。
 */

export interface RiskPoolHit {
  code: string;
  name: string;
  market: 'SH' | 'SZ';
  /** 近 10 交易日振幅 %（区间最高/区间最低 − 1，前复权） */
  amp10: number;
  /** 近 2 交易日跌幅 %（1 − 最新收盘/2日前收盘） */
  drop2: number;
  price?: number | null;
  pctToday?: number | null;
  high?: number | null;
  low?: number | null;
}

export interface RiskPoolFile {
  /** 采集时间（上海）yyyy-MM-dd HH:mm:ss */
  generatedAt: string;
  startedAt?: string;
  criteria: {
    amplitudeWindow: number;
    amplitudePct: number;
    dropWindow: number;
    dropPct: number;
    desc: string;
  };
  scanned: { total: number; stRemoved: number; evaluated: number; failed: number };
  /** 日 K 最新交易日（yyyyMMdd；盘中时为上一交易日，收盘后为当日） */
  dataDate: string | null;
  hits: RiskPoolHit[];
  failedSample?: { code: string; name: string; err: string }[];
}

function num(v: unknown): number {
  const n = Number(v);
  return isFinite(n) ? n : NaN;
}

/** 校验并规整采集文件；结构不完整返回 null（页面保留上次成功值） */
export function parseRiskPool(raw: string): RiskPoolFile | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  const o = j as Partial<RiskPoolFile> & Record<string, unknown>;
  if (!Array.isArray(o.hits)) return null;
  const c = (o.criteria ?? {}) as RiskPoolFile['criteria'];
  const hits: RiskPoolHit[] = [];
  for (const h of o.hits) {
    const code = String((h as RiskPoolHit)?.code ?? '');
    const amp10 = num((h as RiskPoolHit)?.amp10);
    const drop2 = num((h as RiskPoolHit)?.drop2);
    if (!/^\d{6}$/.test(code) || !isFinite(amp10) || !isFinite(drop2)) continue;
    hits.push({
      code,
      name: String((h as RiskPoolHit)?.name ?? code),
      market: (h as RiskPoolHit).market === 'SH' ? 'SH' : 'SZ',
      amp10,
      drop2,
      price: num((h as RiskPoolHit)?.price),
      pctToday: num((h as RiskPoolHit)?.pctToday),
      high: num((h as RiskPoolHit)?.high),
      low: num((h as RiskPoolHit)?.low),
    });
  }
  return {
    generatedAt: String(o.generatedAt ?? ''),
    startedAt: typeof o.startedAt === 'string' ? o.startedAt : undefined,
    criteria: {
      amplitudeWindow: num(c.amplitudeWindow) || 10,
      amplitudePct: num(c.amplitudePct) || 40,
      dropWindow: num(c.dropWindow) || 2,
      dropPct: num(c.dropPct) || 15,
      desc: String(c.desc ?? ''),
    },
    scanned: {
      total: num((o.scanned as RiskPoolFile['scanned'])?.total) || 0,
      stRemoved: num((o.scanned as RiskPoolFile['scanned'])?.stRemoved) || 0,
      evaluated: num((o.scanned as RiskPoolFile['scanned'])?.evaluated) || 0,
      failed: num((o.scanned as RiskPoolFile['scanned'])?.failed) || 0,
    },
    dataDate: typeof o.dataDate === 'string' ? o.dataDate : null,
    hits,
  };
}

/** 拉取高波急跌股池（静态文件 + 时间戳防缓存；失败抛错由调用方保留旧值） */
export async function fetchRiskPool(timeoutMs = 10000): Promise<RiskPoolFile> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`data/risk-pool.json?t=${Date.now()}`, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const parsed = parseRiskPool(text);
    if (!parsed) throw new Error('股池文件结构无效');
    return parsed;
  } finally {
    window.clearTimeout(timer);
  }
}

/* ---------- 池内个股实时价（腾讯批量快照，5 秒级刷新） ---------- */

export interface RiskPoolQuote {
  code: string;
  name: string;
  price: number;
  pct: number;
  /** 行情时间 yyyyMMddHHmmss */
  timeStr: string;
}

/**
 * 池内个股实时快照：复用监控台腾讯 script 注入通道（v_<tcode>）。
 * 拉不到的字段展示 —，不阻塞池子展示。
 */
export async function fetchRiskPoolQuotes(codes: string[], timeoutMs = 12000): Promise<Record<string, RiskPoolQuote>> {
  if (codes.length === 0) return {};
  const { loadScript } = await import('../data/jsonp');
  const tcodes = codes.map((c) => (isSh(c) ? `sh${c}` : `sz${c}`));
  const r = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  await loadScript(`https://qt.gtimg.cn/q=${tcodes.join(',')}&r=${r}`, { charset: 'GBK', timeoutMs });
  const w = window as unknown as Record<string, unknown>;
  const out: Record<string, RiskPoolQuote> = {};
  for (const tc of tcodes) {
    const v = w[`v_${tc}`];
    if (typeof v !== 'string') continue;
    const f = v.split('~');
    if (f.length < 40) continue;
    const price = Number(f[3]);
    if (!isFinite(price) || price <= 0) continue;
    out[tc.slice(2)] = {
      code: tc.slice(2),
      name: f[1],
      price,
      pct: Number(f[32]) || 0,
      timeStr: f[30] || '',
    };
  }
  return out;
}

export function isSh(code: string): boolean {
  // 沪市：60（主板）、68（科创板）、9（B股）；北交所/深市归 sz 通道（北交所用 sz 前缀在腾讯不可用，仅东财日K已覆盖，快照拉不到就展示 —）
  return /^(60|68|9)\d{4}$/.test(code);
}
