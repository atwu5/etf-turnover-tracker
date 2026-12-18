#!/usr/bin/env node
/**
 * 采集大盘「近 1 月成交额 + 主力净流入」历史 → public/data/market-flow.json。
 * 数据源：东财 push2his（本机网络被限流，Actions 服务器正常）——
 * - 日 K：kline/get（secid 1.000001 沪 + 0.399106 深综指，fields2 f57=成交额 元）
 * - 主力净流入：fflow/daykline/get（secid 1.000001 沪 + 0.399001 深成指，f52=主力净流入 元；
 *   综指无资金流数据，深市用成指口径，与东财大盘资金流页面一致）
 * 拉取失败非零退出且不写文件；仅保留最近 22 个交易日（约 1 个月）。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

const OUT = path.join(__dirname, '..', 'public', 'data', 'market-flow.json');
const UT = 'b2884a393a59ad64002292a3e90d46a5';
const N = 22;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
// 东财多个镜像域名：单域名限流时轮换
const HOSTS = [
  'push2his.eastmoney.com',
  '33.push2his.eastmoney.com',
  '90.push2his.eastmoney.com',
];

function getOnce(host, url) {
  return new Promise((resolve, reject) => {
    const req = https.get(`https://${host}${url}`, { headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': UA } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('timeout')));
  });
}

/** 串行重试：镜像域名轮换 + 退避（Actions IP 对东财间歇性风控，探针实测） */
async function get(url, tries = 3) {
  let lastErr;
  for (let n = 0; n < tries; n++) {
    const host = HOSTS[n % HOSTS.length];
    try {
      return await getOnce(host, url);
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 5000 * (n + 1)));
    }
  }
  throw lastErr;
}

/** 兕底：r.jina.ai 服务端中转（免费无 key，返回 markdown 包裹的 JSON，提取首尾大括号） */
async function getViaJina(url, tries = 2) {
  let lastErr;
  for (let n = 0; n < tries; n++) {
    try {
      const body = await getOnce('r.jina.ai', `https://push2his.eastmoney.com${url}`);
      const s = body.indexOf('{');
      const e = body.lastIndexOf('}');
      if (s < 0 || e <= s) throw new Error('jina: no JSON in body');
      const j = JSON.parse(body.slice(s, e + 1));
      if (!j?.data?.klines) throw new Error('jina: no klines');
      return JSON.stringify(j);
    } catch (e2) {
      lastErr = e2;
      await sleep(5000 * (n + 1));
    }
  }
  throw lastErr;
}

/** 直连优先，失败走 jina 中转兜底 */
async function getAny(url) {
  try {
    return await get(url);
  } catch (e) {
    return await getViaJina(url);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DEBUG_OUT = path.join(__dirname, '..', 'public', 'data', 'market-flow-debug.json');
function writeDebug(trace) {
  try {
    fs.writeFileSync(DEBUG_OUT, JSON.stringify({ trace }) + '\n');
  } catch { /* 调试文件写失败不影响主流程 */ }
}

function klines(body) {
  const j = JSON.parse(body);
  return j?.data?.klines ?? [];
}

async function kline(sid) {
  const t = await getAny(
    `/api/qt/stock/kline/get?secid=${sid}&klt=101&fqt=0&lmt=40&end=20500101` +
    `&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&ut=${UT}`,
  );
  const out = {};
  for (const line of klines(t)) {
    const f = line.split(',');
    const amount = Number(f[6]); // f51 日期 … f57 成交额（元）
    if (/^\d{4}-\d{2}-\d{2}$/.test(f[0]) && isFinite(amount) && amount > 0) out[f[0]] = amount / 1e8;
  }
  return out;
}

async function fflow(sid) {
  const t = await getAny(
    `/api/qt/stock/fflow/daykline/get?lmt=40&klt=101` +
    `&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65&ut=${UT}&secid=${sid}`,
  );
  const out = {};
  for (const line of klines(t)) {
    const f = line.split(',');
    const main = Number(f[1]); // f51 日期，f52 主力净流入（元）
    if (/^\d{4}-\d{2}-\d{2}$/.test(f[0]) && isFinite(main)) out[f[0]] = main / 1e8;
  }
  return out;
}

function shanghaiNow() {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(new Date()).map((x) => [x.type, x.value]));
  const hh = p.hour === '24' ? '00' : p.hour;
  return `${p.year}-${p.month}-${p.day} ${hh}:${p.minute}:${p.second}`;
}

(async () => {
  const trace = [];
  const step = async (name, fn) => {
    try {
      const r = await fn();
      trace.push({ step: name, ok: true, detail: r });
      return r;
    } catch (e) {
      trace.push({ step: name, ok: false, err: String(e.message || e).slice(0, 200) });
      throw e;
    }
  };
  // 串行拉取（并行易触发东财风控）；成交额日 K 必须成功，主力净流入失败降级为 null
  let shAmt, szAmt, shFlow = {}, szFlow = {};
  try {
    shAmt = await step('kline-sh000001', () => kline('1.000001'));
    await sleep(3000);
    szAmt = await step('kline-sz399106', () => kline('0.399106'));
    await sleep(3000);
    try {
      shFlow = await step('fflow-sh000001', () => fflow('1.000001'));
      await sleep(3000);
      szFlow = await step('fflow-sz399001', () => fflow('0.399001'));
    } catch (e) {
      console.error('fflow degraded to null:', e.message);
    }
  } catch (e) {
    writeDebug(trace);
    throw e;
  }
  const dates = [...new Set([...Object.keys(shAmt), ...Object.keys(szAmt)])].sort().slice(-N);
  if (dates.length < 5) { writeDebug(trace); throw new Error(`too few days: ${dates.length}`); }
  const days = dates.map((date) => ({
    date,
    turnoverYi: (shAmt[date] ?? 0) + (szAmt[date] ?? 0),
    mainNetYi:
      shFlow[date] === undefined && szFlow[date] === undefined
        ? null
        : (shFlow[date] ?? 0) + (szFlow[date] ?? 0),
  }));
  const validTurnover = days.filter((d) => d.turnoverYi > 0);
  if (validTurnover.length < 5) { writeDebug(trace); throw new Error('turnover data incomplete'); }
  const out = { generatedAt: shanghaiNow(), days };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out) + '\n');
  writeDebug(trace);
  console.log('written', OUT, `days=${days.length}`, JSON.stringify(days.at(-1)));
})().catch((e) => {
  console.error('collect failed:', e.message);
  process.exit(1);
});
