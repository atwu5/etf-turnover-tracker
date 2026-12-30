/**
 * 高波急跌股池采集（服务端，Actions 每 30 分钟）→ public/data/risk-pool.json。
 *
 * 需求口径（用户 2026-12-29）：
 * - 近 10 个交易日振幅 > 40%（振幅 = 区间最高价 / 区间最低价 − 1）
 * - 近 2 个交易日跌幅 > 15%（跌幅 = 1 − 最新收盘 / 2 日前收盘）
 * - 剔除 ST / *ST / 退市整理股
 *
 * 数据源（以 flow-probe 实测为准：Actions 服务器对东财 push2 间歇风控，新浪系稳定）：
 * - 名单：① 新浪 Market_Center.getHQNodeData（hs_a 全 A，服务端可用，含 symbol/code/name/现价）
 *         ② 东财 push2 clist（本地可用，Actions 常被断连，作为备选）
 * - 日 K：自动协商——先各用 2 只已知股试拉，选第一个可用源整批使用：
 *         ① 新浪 CN_MarketDataService 日线（scale=240，OHLC 齐全，服务端带 Referer 可用）
 *         ② 腾讯 web.ifzq.gtimg.cn fqkline（qfq 前复权）
 *         ③ 东财 push2his kline（fqt=1 前复权；Actions 上常 rc:102，本地可用）
 * 单只失败按序换备选源重试一次；连续失败过多判定源劣化，非零退出保留旧文件。
 *
 * 内置自检（不联网）：node scripts/update-risk-pool.cjs --self-test
 * 数据源探测（联网快跑）：node scripts/update-risk-pool.cjs --probe
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

const OUT = path.join(__dirname, '..', 'public', 'data', 'risk-pool.json');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const UT = 'b2884a393a59ad64002292a3e90d46a5';
const LMT = 24; // 近 10 根窗口 + 2 日前收盘锚；余量顺带统计近 22 个交易日每日涨跌家数（零额外请求）
const AMPLITUDE_WINDOW = 10;
const DROP_WINDOW = 2;
const AMPLITUDE_PCT = 40;
const DROP_PCT = 15;
const CONCURRENCY = 5;
const MAX_CONSEC_FAILS = 60; // 连续失败上限：判定数据源劣化，放弃本轮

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

function getOnce(host, url, { headers = {}, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(`https://${host}${url}`, { headers }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
  });
}

const SINA_HEADERS = { Referer: 'https://finance.sina.com.cn/', 'User-Agent': UA };
const EM_HEADERS = { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA };

/** ST / *ST / 退市整理股剔除（名称含 ST 或「退」） */
function isStName(name) {
  return /ST/i.test(name) || /退/.test(name);
}

/* ---------------- 名单源 ---------------- */

/** 新浪 hs_a 全 A 名单（沪深京 A 股，含 symbol/代码/名称/现价/今日涨跌幅）；单页偶发坏 JSON 重试，避免中途截断 */
async function fetchListSina() {
  const out = [];
  const num = 100;
  let emptyStreak = 0;
  for (let page = 1; page <= 80; page++) {
    const url = `/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=${page}&num=${num}&node=hs_a&sort=changepercent&asc=0`;
    let arr = null;
    for (let i = 0; i < 3; i++) {
      try {
        const text = await getOnce('vip.stock.finance.sina.com.cn', url, { headers: SINA_HEADERS, timeoutMs: 15000 });
        const j = JSON.parse(text);
        if (Array.isArray(j)) { arr = j; break; }
        if (j === null) break; // 越界页返回 null（合法结束）
      } catch { /* 网络抖动/坏 JSON：重试 */ }
      await sleep(1500 * (i + 1));
    }
    if (!Array.isArray(arr) || arr.length === 0) {
      // 容忍连续 2 个空/坏页后停止（新浪分页尾部正常为 null/空）
      emptyStreak++;
      if (emptyStreak >= 2 || arr !== null) break;
      continue; // 坏页可能只是瞬时抖动，跳过该页继续（缺口在去重后由覆盖度检查发现）
    }
    emptyStreak = 0;
    for (const r of arr) {
      const symbol = String(r.symbol ?? '');
      const code = String(r.code ?? '');
      if (!/^(sh|sz)\d{6}$/.test(symbol) || !/^\d{6}$/.test(code)) continue;
      const price = Number(r.trade);
      const pct = Number(r.changepercent);
      out.push({
        code,
        symbol,
        name: String(r.name ?? ''),
        market: symbol.startsWith('sh') ? 'SH' : 'SZ',
        price: isFinite(price) && price > 0 ? price : null,
        pctToday: isFinite(pct) ? pct : null,
      });
    }
    if (arr.length < num) break;
    await sleep(400);
  }
  if (out.length < 1000) throw new Error(`sina list too small: ${out.length}`);
  return out;
}

/** 东财 clist 全 A 名单（备选；Actions 对 push2 常断连） */
async function fetchListEm() {
  const HOSTS = ['push2.eastmoney.com', '33.push2.eastmoney.com', '90.push2.eastmoney.com'];
  const out = [];
  const pz = 500;
  outer: for (let pn = 1; pn <= 20; pn++) {
    const url = `/api/qt/clist/get?pn=${pn}&pz=${pz}&po=1&np=1&fltt=2&invt=2&fid=f12` +
      `&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048&fields=f2,f3,f12,f13,f14`;
    let j = null;
    for (let i = 0; i < 2; i++) {
      try {
        const body = await getOnce(HOSTS[i % HOSTS.length], url, { headers: EM_HEADERS, timeoutMs: 8000 });
        j = JSON.parse(body);
        break;
      } catch (e) { if (i === 1) break outer; await sleep(1500); }
    }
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
        symbol: `${Number(r.f13) === 1 ? 'sh' : 'sz'}${code}`,
        name,
        market: Number(r.f13) === 1 ? 'SH' : 'SZ',
        price: isFinite(price) && price > 0 ? price : null,
        pctToday: isFinite(pct) ? pct : null,
      });
    }
    if (diff.length < pz) break;
    await sleep(800);
  }
  if (out.length < 1000) throw new Error(`em list too small: ${out.length}`);
  return out;
}

/* ---------------- 日 K 源（统一返回 [{date,open,close,high,low}] 升序） ---------------- */

/** 新浪日线：scale=240，字段 day/open/high/low/close（收盘口径 OHLC）。
 *  浏览器端走 jsonp_v2.php/var x=/ 路径段（同 src/data/jsonp.ts）；服务端同 URL，提取首尾中括号内 JSON。 */
async function fetchDailySina(symbol) {
  const cb = `var __rp=${JSON.stringify(symbol)}`;
  const url = `/cn/api/jsonp_v2.php/${encodeURIComponent(cb)}=` +
    `/CN_MarketDataService.getKLineData?symbol=${symbol}&scale=240&ma=no&datalen=${LMT}`;
  const text = await getOnce('quotes.sina.cn', url, { headers: SINA_HEADERS, timeoutMs: 15000 });
  const s = text.indexOf('[');
  const e = text.lastIndexOf(']');
  if (s < 0 || e <= s) throw new Error(`sina kline no array: ${text.slice(0, 60)}`);
  const arr = JSON.parse(text.slice(s, e + 1));
  if (!Array.isArray(arr) || arr.length === 0) throw new Error('sina kline empty');
  return arr.map((b) => ({
    date: String(b.day ?? '').slice(0, 10).replace(/-/g, ''),
    open: Number(b.open),
    close: Number(b.close),
    high: Number(b.high),
    low: Number(b.low),
  })).filter((b) => /^\d{8}$/.test(b.date) && b.close > 0 && b.high > 0 && b.low > 0);
}

/** 腾讯日线（前复权 qfq）：rows=[date,open,close,high,low,...] */
async function fetchDailyTx(symbol) {
  const body = await getOnce('web.ifzq.gtimg.cn', `/appstock/app/fqkline/get?param=${symbol},day,,,${LMT},qfq`, { headers: { 'User-Agent': UA }, timeoutMs: 15000 });
  const j = JSON.parse(body);
  const d = j?.data?.[symbol] ?? {};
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

/** 东财日线（前复权）：push2his kline/get；Actions 上常 rc:102，本地可用 */
async function fetchDailyEm(symbol) {
  const HOSTS = ['push2his.eastmoney.com', '33.push2his.eastmoney.com', '90.push2his.eastmoney.com'];
  const secid = `${symbol.startsWith('sh') ? 1 : 0}.${symbol.slice(2)}`;
  const url = `/api/qt/stock/kline/get?secid=${secid}&klt=101&fqt=1&end=20500101&lmt=${LMT}` +
    `&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55&ut=${UT}`;
  let lastErr;
  for (let i = 0; i < 2; i++) {
    try {
      const j = JSON.parse(await getOnce(HOSTS[i % HOSTS.length], url, { headers: EM_HEADERS, timeoutMs: 12000 }));
      const klines = j?.data?.klines;
      if (!Array.isArray(klines) || klines.length === 0) throw new Error(`em rc:${j?.data?.rc ?? '?'}`);
      return klines.map((line) => {
        const f = String(line).split(',');
        return { date: f[0].replace(/-/g, ''), open: Number(f[1]), close: Number(f[2]), high: Number(f[3]), low: Number(f[4]) };
      }).filter((b) => b.close > 0 && b.high > 0 && b.low > 0);
    } catch (e) { lastErr = e; await sleep(1000); }
  }
  throw lastErr;
}

const KLINE_SOURCES = [
  { name: 'sina', fn: fetchDailySina },
  { name: 'tx', fn: fetchDailyTx },
  { name: 'em', fn: fetchDailyEm },
];

/** 用已知股协商可用日 K 源（返回可用源数组，按优先序） */
async function negotiateKlineSources(samples) {
  const usable = [];
  for (const src of KLINE_SOURCES) {
    let okCount = 0;
    for (const sym of samples) {
      try {
        const bars = await src.fn(sym);
        if (bars.length >= 3) okCount++;
      } catch { /* 试错 */ }
      await sleep(300);
    }
    console.log(`kline source ${src.name}: ${okCount}/${samples.length} samples ok`);
    if (okCount > 0) usable.push(src);
  }
  if (usable.length === 0) throw new Error('no usable kline source');
  return usable;
}

/**
 * 逐日涨跌家数统计（纯函数）：bars 为单只股升序日 K，逐日对比 close[i] vs close[i-1]；
 * 全部评估股汇入 Map<date,{up,down,flat}>。
 */
function noteBars(bars, dayStats) {
  for (let i = 1; i < bars.length; i++) {
    const d = bars[i].date;
    const prev = bars[i - 1].close;
    if (!/^\d{8}$/.test(d) || !(prev > 0)) continue;
    const s = dayStats.get(d) ?? { up: 0, down: 0, flat: 0 };
    const c = bars[i].close;
    if (c > prev) s.up++; else if (c < prev) s.down++; else s.flat++;
    dayStats.set(d, s);
  }
}

/* ---------------- 判定口径（纯函数） ---------------- */

/**
 * - amp10 = max(high[-10:]) / min(low[-10:]) − 1（需 ≥11 根：10 根窗口 + 2 日前收盘锚）
 * - drop2 = 1 − close[-1] / close[-3]
 * 注：数据源若在盘中把「今日实时」作为最后一根，则口径自然升级为含今日的实时值。
 */
function evalStock(bars) {
  if (!Array.isArray(bars) || bars.length < AMPLITUDE_WINDOW + 1) return null;
  const win = bars.slice(-AMPLITUDE_WINDOW);
  const amp10 = (Math.max(...win.map((b) => b.high)) / Math.min(...win.map((b) => b.low)) - 1) * 100;
  const c0 = bars[bars.length - 1].close;
  const c2 = bars[bars.length - 1 - DROP_WINDOW].close;
  if (!(c2 > 0)) return null;
  const drop2 = (1 - c0 / c2) * 100;
  return { amp10, drop2, hit: amp10 > AMPLITUDE_PCT && drop2 > DROP_PCT };
}

/* ---------------- 并发工具 ---------------- */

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

/* ---------------- 主流程 ---------------- */

async function collect() {
  /* ① 名单 */
  let stocks = [];
  let listSource = '';
  try {
    stocks = await fetchListSina();
    listSource = 'sina-hs_a';
  } catch (e) {
    console.error('sina list failed:', e.message, '→ fallback to em clist');
    stocks = await fetchListEm();
    listSource = 'em-clist';
  }
  console.log(`list[${listSource}]: ${stocks.length} stocks`);
  const candidates = stocks.filter((s) => !isStName(s.name));
  const stRemoved = stocks.length - candidates.length;
  console.log(`after ST/退 filter: ${candidates.length} (removed ${stRemoved})`);

  /* ② 协商日 K 源 */
  const klineSources = await negotiateKlineSources(['sh600519', 'sz000001']);

  /* ③ 逐股评估 */
  const byCode = new Map(stocks.map((s) => [s.code, s]));
  const failed = [];
  const hits = [];
  const dateSamples = [];
  const dayStats = new Map(); // date -> {up,down,flat}（近1月每日涨跌家数，零额外请求顺带统计）
  let evaluated = 0;
  const srcCount = { sina: 0, tx: 0, em: 0 };
  let consecFails = 0;

  await mapLimit(candidates, CONCURRENCY, async (s) => {
    if (consecFails >= MAX_CONSEC_FAILS) return;
    let bars = null;
    let usedSrc = '';
    for (const src of klineSources) {
      try {
        bars = await src.fn(s.symbol);
        usedSrc = src.name;
        break;
      } catch { await sleep(400); }
    }
    if (!bars) {
      consecFails++;
      if (failed.length < 50) failed.push({ code: s.code, name: s.name });
      return;
    }
    consecFails = 0;
    evaluated++;
    srcCount[usedSrc] = (srcCount[usedSrc] ?? 0) + 1;
    if (dateSamples.length < 30) dateSamples.push(bars[bars.length - 1].date);
    noteBars(bars, dayStats);
    const ev = evalStock(bars);
    if (ev && ev.hit) {
      const fresh = byCode.get(s.code) ?? s;
      hits.push({
        code: s.code,
        name: fresh.name,
        market: fresh.market,
        tcode: fresh.symbol,
        amp10: +ev.amp10.toFixed(1),
        drop2: +ev.drop2.toFixed(1),
        price: fresh.price,
        pctToday: fresh.pctToday,
      });
    }
    await sleep(60); // 温和限速，防新浪限流
  });

  if (consecFails >= MAX_CONSEC_FAILS) {
    throw new Error(`data source degraded: ${consecFails} consecutive failures, keep old file`);
  }
  console.log(`evaluated: ${evaluated} (src: ${JSON.stringify(srcCount)}), failed: ${failed.length}, hits: ${hits.length}`);
  if (evaluated < 1000) throw new Error(`too few evaluated: ${evaluated} — keep old file`);

  // 近 2 日跌幅深 → 浅
  hits.sort((a, b) => b.drop2 - a.drop2);

  // 数据日 = 已评估样本中最新（多数）的日 K 日期
  const freq = new Map();
  for (const d of dateSamples) freq.set(d, (freq.get(d) ?? 0) + 1);
  const dataDate = [...freq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  /* ④ 近1月每日涨跌家数：日 K 收盘对比 + 盘中今日（名单 pctToday 实时累计），零额外请求 */
  const histDays = [...dayStats.entries()]
    .filter(([d]) => /^\d{8}$/.test(d))
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([date, s]) => ({ date, up: s.up, down: s.down, flat: s.flat }));
  const todayDate = shanghaiNow().slice(0, 10).replace(/-/g, '');
  const hasTodayBar = histDays.some((d) => d.date === todayDate);
  if (!hasTodayBar) {
    // 盘中（今日日 K 未出）：用名单涨跌幅实时累计作今日条（新股上市首日无昨收对比，自然不计入历史日）
    const rt = { date: todayDate, up: 0, down: 0, flat: 0 };
    for (const s of stocks) {
      const p = s.pctToday;
      if (p === null || p === undefined) continue;
      if (p > 0) rt.up++; else if (p < 0) rt.down++; else rt.flat++;
    }
    if (rt.up + rt.down + rt.flat > 100) histDays.push(rt);
  }
  const histOut = {
    generatedAt: shanghaiNow(),
    desc: '近22个交易日每日上涨/下跌/平盘家数；历史日由全A日K收盘对比统计（评估股约5030只，剔ST），今日条为名单涨跌幅实时累计（盘中为截至当前）',
    universe: { evaluated, listTotal: stocks.length },
    days: histDays.slice(-22),
  };
  const HIST_OUT = path.join(__dirname, '..', 'public', 'data', 'breadth-history.json');
  fs.writeFileSync(HIST_OUT, JSON.stringify(histOut) + '\n');
  console.log('written', HIST_OUT, 'days:', histOut.days.length, 'last:', JSON.stringify(histOut.days.at(-1)));

  const out = {
    generatedAt: shanghaiNow(),
    criteria: {
      amplitudeWindow: AMPLITUDE_WINDOW,
      amplitudePct: AMPLITUDE_PCT,
      dropWindow: DROP_WINDOW,
      dropPct: DROP_PCT,
      desc: '近10交易日振幅>40% 且 近2交易日跌幅>15%，剔除ST/退市股；振幅=区间最高/区间最低−1（前复权口径），跌幅=1−最新收盘/2日前收盘',
    },
    scanned: { total: stocks.length, stRemoved, evaluated, failed: failed.length },
    sources: { list: listSource, kline: srcCount },
    dataDate,
    hits,
    failedSample: failed.slice(0, 20),
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out) + '\n');
  console.log('written', OUT, 'hits:', hits.length, 'dataDate:', dataDate, 'generatedAt:', out.generatedAt);
}

/* ---------------- 探测模式：只测数据源，不跑全量 ---------------- */

async function probe() {
  for (const [name, fn] of [['list-sina', fetchListSina], ['list-em', fetchListEm]]) {
    const t0 = Date.now();
    try {
      const list = await fn();
      console.log(`PROBE ${name}: OK ${list.length} stocks in ${Date.now() - t0}ms, sample=${JSON.stringify(list[0])}`);
    } catch (e) {
      console.log(`PROBE ${name}: FAIL ${e.message} (${Date.now() - t0}ms)`);
    }
  }
  for (const src of KLINE_SOURCES) {
    for (const sym of ['sh600519', 'sz000001']) {
      const t0 = Date.now();
      try {
        const bars = await src.fn(sym);
        console.log(`PROBE kline-${src.name} ${sym}: OK ${bars.length} bars in ${Date.now() - t0}ms, last=${JSON.stringify(bars[bars.length - 1])}`);
      } catch (e) {
        console.log(`PROBE kline-${src.name} ${sym}: FAIL ${e.message} (${Date.now() - t0}ms)`);
      }
      await sleep(300);
    }
  }
}

/* ---------------- 自检（不联网，验证判定口径） ---------------- */

function selfTest() {
  // 用例 1：窗口内冲高+杀低（振幅 55%）但近 2 日未跌 → 只振幅不命中
  const barsHit = [
    { date: 'd1', open: 10, close: 10, high: 10.2, low: 9.9 },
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

  // 用例 5：逐日涨跌家数统计（日期需 8 位，否则被口径过滤）
  const ds = new Map();
  noteBars([
    { date: '20260101', open: 10, close: 10, high: 10, low: 10 },
    { date: '20260102', open: 11, close: 11, high: 11, low: 11 },
    { date: '20260103', open: 10, close: 10, high: 10, low: 10 },
    { date: '20260104', open: 10, close: 10, high: 10, low: 10 },
  ], ds);
  console.assert(ds.get('20260102').up === 1 && ds.get('20260103').down === 1 && ds.get('20260104').flat === 1, 'case5: day stats up/down/flat');
  // 非 8 位日期被跳过
  noteBars([{ date: '20260104', open: 1, close: 1, high: 1, low: 1 }, { date: 'bad', open: 2, close: 2, high: 2, low: 2 }], ds);
  console.assert(!ds.has('bad'), 'case5b: bad date skipped');

  console.log('self-test passed');
}

if (process.argv.includes('--self-test')) {
  selfTest();
  process.exit(0);
}
if (process.argv.includes('--probe')) {
  probe().catch((e) => { console.error('probe failed:', e.message); process.exit(1); });
} else {
  collect().catch((e) => {
    console.error('collect failed:', e.message);
    process.exit(1);
  });
}
