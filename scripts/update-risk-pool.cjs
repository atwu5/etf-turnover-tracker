/**
 * 高波急跌股池采集（服务端，Actions 每 30 分钟）→ public/data/risk-pool.json。
 *
 * 需求口径（用户 2026-12-29）：
 * - 近 10 个交易日振幅 > 40%（振幅 = 区间最高价 / 区间最低价 − 1，前复权收盘价口径）
 * - 近 2 个交易日跌幅 > 15%（跌幅 = 1 − 最新收盘 / 2 日前收盘）
 * - 剔除 ST / *ST / 退市整理股
 *
 * 数据源（Actions 服务器可直连，本仓库 update-market-flow 已有成功先例）：
 * - 名单：东财 push2 clist 全 A 快照（沪深主板/创业板/科创板/北交所）
 * - 日 K：东财 push2his kline/get（前复权 fqt=1）
 * 兜底：腾讯 web.ifzq.gtimg.cn 日 K（qfq）。
 * 单只失败跳过并计数；名单失败或全军覆没时非零退出（保留上一次成功文件）。
 *
 * 内置自检：node scripts/update-risk-pool.cjs --self-test
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

const OUT = path.join(__dirname, '..', 'public', 'data', 'risk-pool.json');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const UT = 'b2884a393a59ad64002292a3e90d46a5';
const FQT = 1; // 前复权：除权除息日附近不复权价会把正常除权误判成暴跌
const LMT = 12; // 需要近 10 根 + 2 日前收盘，多拉防停牌断档
const AMPLITUDE_WINDOW = 10;
const DROP_WINDOW = 2;
const AMPLITUDE_PCT = 40;
const DROP_PCT = 15;

function shanghaiNow() {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(new Date()).map((x) => [x.type, x.value]));
  const hh = p.hour === '24' ? '00' : p.hour;
  return `${p.year}-${p.month}-${p.day} ${hh}:${p.minute}:${p.second}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getOnce(host, url, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const req = https.get(`https://${host}${url}`, {
      headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA },
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
  });
}

/** 东财镜像轮换 + 退避重试（Actions IP 对东财间歇性风控，同 update-market-flow 实践） */
const EM_HOSTS = ['push2.eastmoney.com', '33.push2.eastmoney.com', '90.push2.eastmoney.com'];
const EM_HIS_HOSTS = ['push2his.eastmoney.com', '33.push2his.eastmoney.com', '90.push2his.eastmoney.com'];
async function emGet(hosts, urlPath, tries = 3) {
  let lastErr;
  for (let n = 0; n < tries; n++) {
    try {
      return await getOnce(hosts[n % hosts.length], urlPath);
    } catch (e) {
      lastErr = e;
      await sleep(2000 * (n + 1));
    }
  }
  throw lastErr;
}

/** ST / *ST / 退市整理股剔除（名称含 ST 或「退」） */
function isStName(name) {
  return /ST/i.test(name) || /退/.test(name);
}

/** 全 A 名单（含最新价/今日涨跌幅，仅展示辅助） */
async function fetchAllAStocks() {
  const out = [];
  const pz = 500;
  for (let pn = 1; pn <= 20; pn++) {
    const url = `/api/qt/clist/get?pn=${pn}&pz=${pz}&po=1&np=1&fltt=2&invt=2&fid=f12` +
      `&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048` +
      `&fields=f2,f3,f12,f13,f14`;
    const j = JSON.parse(await emGet(EM_HOSTS, url));
    const diff = j?.data?.diff;
    if (!Array.isArray(diff) || diff.length === 0) break;
    for (const r of diff) {
      const code = String(r.f12 ?? '');
      const name = String(r.f14 ?? '');
      if (!/^\d{6}$/.test(code)) continue;
      const price = Number(r.f2);
      const pct = Number(r.f3);
      out.push({
        code,
        name,
        market: Number(r.f13) === 1 ? 'SH' : 'SZ',
        price: isFinite(price) && price > 0 ? price : null,
        pctToday: isFinite(pct) ? pct : null,
      });
    }
    if (diff.length < pz) break;
    await sleep(1200);
  }
  if (out.length < 1000) throw new Error(`all-A list too small: ${out.length}`);
  return out;
}

function secidOf(code, market) {
  return `${market === 'SH' ? 1 : 0}.${code}`;
}

/** 东财日 K（前复权）：[{date, open, close, high, low}] 时间升序 */
async function fetchEmDaily(code, market) {
  const url = `/api/qt/stock/kline/get?secid=${secidOf(code, market)}&klt=101&fqt=${FQT}` +
    `&end=20500101&lmt=${LMT}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55&ut=${UT}`;
  const j = JSON.parse(await emGet(EM_HIS_HOSTS, url));
  const klines = j?.data?.klines;
  if (!Array.isArray(klines) || klines.length === 0) throw new Error('empty klines');
  return klines.map((line) => {
    const f = String(line).split(',');
    return {
      date: f[0].replace(/-/g, ''),
      open: Number(f[1]),
      close: Number(f[2]),
      high: Number(f[3]),
      low: Number(f[4]),
    };
  }).filter((b) => b.close > 0 && b.high > 0 && b.low > 0);
}

/** 腾讯日 K 兜底（前复权 qfq）：row=[date,open,close,high,low,volume,...] */
async function fetchTxDaily(code, market) {
  const tcode = `${market === 'SH' ? 'sh' : 'sz'}${code}`;
  const body = await getOnce('web.ifzq.gtimg.cn', `/appstock/app/fqkline/get?param=${tcode},day,,,${LMT},qfq`);
  const j = JSON.parse(body);
  const d = j?.data?.[tcode] ?? {};
  const rows = d.qfqday ?? d.day;
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('tx empty');
  return rows.map((row) => ({
    date: String(row[0]).replace(/-/g, ''),
    open: Number(row[1]),
    close: Number(row[2]),
    high: Number(row[3]),
    low: Number(row[4]),
  })).filter((b) => b.close > 0 && b.high > 0 && b.low > 0);
}

async function fetchDaily(code, market) {
  try {
    return { bars: await fetchEmDaily(code, market), source: 'em' };
  } catch {
    return { bars: await fetchTxDaily(code, market), source: 'tx' };
  }
}

/**
 * 池子条件（纯函数，前后端与测试共用同一份口径说明）：
 * - amp10 = max(high[-10:]) / min(low[-10:]) − 1，需恰好/至少 10 根
 * - drop2 = 1 − close[-1] / close[-3]（2 个交易日前收盘）
 * - 命中：amp10 > 40% 且 drop2 > 15%
 */
function evalStock(bars) {
  if (!Array.isArray(bars) || bars.length < AMPLITUDE_WINDOW + 1) return null;
  const win = bars.slice(-AMPLITUDE_WINDOW);
  const highs = win.map((b) => b.high);
  const lows = win.map((b) => b.low);
  const amp10 = (Math.max(...highs) / Math.min(...lows) - 1) * 100;
  const c0 = bars[bars.length - 1].close;
  const c2 = bars[bars.length - 1 - DROP_WINDOW].close;
  if (!(c2 > 0)) return null;
  const drop2 = (1 - c0 / c2) * 100;
  return { amp10, drop2, hit: amp10 > AMPLITUDE_PCT && drop2 > DROP_PCT };
}

/** 近端行情快照（池内个股展示用；拉不到不阻塞） */
async function fetchRecentQuote(code, market) {
  try {
    const url = `/api/qt/stock/get?secid=${secidOf(code, market)}&invt=2&fltt=2&fields=f43,f44,f45,f46,f60,f86,f169,f170`;
    const j = JSON.parse(await emGet(EM_HOSTS, url));
    const d = j?.data;
    if (!d) return null;
    const price = Number(d.f43);
    const ts = Number(d.f86);
    return {
      price: isFinite(price) && price > 0 ? price : null,
      pctToday: Number.isFinite(Number(d.f170)) ? Number(d.f170) : null,
      high: Number(d.f44) || null,
      low: Number(d.f45) || null,
      ts: isFinite(ts) && ts > 0 ? ts : null,
    };
  } catch {
    return null;
  }
}

/** 并发受限映射（对东财保持低并发，防风控） */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function collect() {
  const startedAt = new Date().toISOString();
  const all = await fetchAllAStocks();
  console.log(`all-A stocks: ${all.length}`);
  const candidates = all.filter((s) => !isStName(s.name));
  const stCount = all.length - candidates.length;
  console.log(`after ST/退 filter: ${candidates.length} (removed ${stCount})`);

  const failed = [];
  const hits = [];
  let evaluated = 0;
  let emOk = 0;
  let txOk = 0;
  const barsCache = new Map();

  // 第一遍：拉日 K 并判定
  const results = await mapLimit(candidates, 4, async (s) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const { bars, source } = await fetchDaily(s.code, s.market);
        return { s, bars, source };
      } catch (e) {
        if (attempt === 2) return { s, bars: null, err: String(e.message || e).slice(0, 80) };
        await sleep(1500 * (attempt + 1));
      }
    }
    return null;
  });

  for (const r of results) {
    if (!r || !r.bars) {
      if (r) failed.push({ code: r.s.code, name: r.s.name, err: r.err });
      continue;
    }
    evaluated++;
    if (r.source === 'em') emOk++; else txOk++;
    barsCache.set(r.s.code, r.bars);
    const ev = evalStock(r.bars);
    if (ev && ev.hit) {
      hits.push({
        code: r.s.code,
        name: r.s.name,
        market: r.s.market,
        amp10: +ev.amp10.toFixed(1),
        drop2: +ev.drop2.toFixed(1),
      });
    }
  }

  console.log(`evaluated: ${evaluated} (em ${emOk} / tx ${txOk}), failed: ${failed.length}, hits: ${hits.length}`);
  if (evaluated === 0) throw new Error('no stock evaluated successfully');
  if (evaluated < 1000) throw new Error(`too few evaluated: ${evaluated} — data source likely degraded, keep old file`);

  // 第二遍：仅对命中股补拉当日实时快照（低并发）
  await mapLimit(hits, 3, async (h) => {
    const q = await fetchRecentQuote(h.code, h.market);
    if (q) {
      h.price = q.price;
      h.pctToday = q.pctToday;
      h.high = q.high;
      h.low = q.low;
    }
    await sleep(300);
  });

  // 命中股按「近2日跌幅」深→浅排序
  hits.sort((a, b) => b.drop2 - a.drop2);

  const lastDates = [];
  for (const h of hits) {
    const bars = barsCache.get(h.code);
    if (bars && lastDates.length < 1) lastDates.push(bars[bars.length - 1].date);
  }

  const out = {
    generatedAt: shanghaiNow(),
    startedAt,
    criteria: {
      amplitudeWindow: AMPLITUDE_WINDOW,
      amplitudePct: AMPLITUDE_PCT,
      dropWindow: DROP_WINDOW,
      dropPct: DROP_PCT,
      desc: '近10交易日振幅>40% 且 近2交易日跌幅>15%，剔除ST/退市股；振幅=区间最高/区间最低−1（前复权收盘价口径），跌幅=1−最新收盘/2日前收盘',
    },
    scanned: { total: all.length, stRemoved: stCount, evaluated, failed: failed.length },
    dataDate: lastDates[0] ?? null,
    hits,
    failedSample: failed.slice(0, 20),
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out) + '\n');
  console.log('written', OUT, 'hits:', hits.length, 'dataDate:', out.dataDate, 'generatedAt:', out.generatedAt);
}

/* ---------------- 自检（不联网，验证判定口径） ---------------- */

function selfTest() {
  // 用例 1：窗口内冲高+杀低（振幅 55%）但近 2 日未跌 → 只振幅不命中
  const barsHit = [
    { date: 'd2', open: 10.5, close: 10.5, high: 10.7, low: 10.2 },
    { date: 'd3', open: 11, close: 11, high: 11.2, low: 10.7 },
    { date: 'd4', open: 11.5, close: 11.5, high: 11.7, low: 11.2 },
    { date: 'd5', open: 12, close: 12, high: 12.2, low: 11.7 },
    { date: 'd6', open: 12.5, close: 12.5, high: 12.7, low: 12.2 },
    { date: 'd7', open: 13, close: 13, high: 13.2, low: 12.7 },
    { date: 'd8', open: 13.5, close: 13.5, high: 15.5, low: 13.2 }, // 冲高 15.5
    { date: 'd9', open: 14, close: 14, high: 14.2, low: 13.7 },
    { date: 'd10', open: 14.5, close: 14.5, high: 14.7, low: 10.0 }, // 杀低 10.0
    { date: 'd11', open: 14.5, close: 14.5, high: 14.7, low: 14.2 },
    { date: 'd12', open: 14.5, close: 14.5, high: 14.7, low: 14.2 },
  ];
  // 窗口最后10根 d3..d12: high=15.5, low=10.0 → amp=55%；c0=14.5, c2(d10)=14.5 → drop=0 → 不命中（只有振幅）
  const evOnlyAmp = evalStock(barsHit);
  console.assert(evOnlyAmp && evOnlyAmp.amp10 > 40 && !evOnlyAmp.hit, 'case1: amp>40 but no 2d drop → not hit');

  const barsHit2 = barsHit.slice(0, 11).concat([
    { date: 'd12', open: 12.0, close: 12.0, high: 12.2, low: 11.8 }, // c0=12.0, c2=d10 close=14.5 → drop=17.2%
  ]);
  const evHit = evalStock(barsHit2);
  console.assert(evHit && evHit.hit && evHit.amp10 > 40 && evHit.drop2 > 15, 'case2: amp>40 & drop>15 → hit');
  console.assert(Math.abs(evHit.drop2 - (1 - 12 / 14.5) * 100) < 0.1, 'case2: drop2 math');

  // 用例 3：数据不足 11 根 → null
  console.assert(evalStock(barsHit2.slice(0, 10)) === null, 'case3: insufficient bars → null');

  // 用例 4：ST 过滤
  console.assert(isStName('ST易联众') && isStName('*ST中润') && isStName('退市博天') && !isStName('贵州茅台'), 'case4: ST filter');

  console.log('self-test passed');
}

if (process.argv.includes('--self-test')) {
  selfTest();
  process.exit(0);
}

collect().catch((e) => {
  console.error('collect failed:', e.message);
  process.exit(1);
});
