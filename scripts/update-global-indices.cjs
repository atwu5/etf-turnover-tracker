#!/usr/bin/env node
/**
 * 采集新浪全球指数快照（日经225 / 韩国综合）→ public/data/global-indices.json。
 * 服务端请求必须带 sina Referer（浏览器端无 Referer/非新浪 Referer 均 403）。
 * 拉取失败时非零退出且不写文件，避免旧值被空数据覆盖；数据无变化时不提交（workflow 判断 diff）。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const OUT = path.join(__dirname, '..', 'public', 'data', 'global-indices.json');
const INDICES = [
  { key: 'znb_NKY', name: '日经225' },
  { key: 'znb_KOSPI', name: '韩国综合' },
];
// 外盘期货（新浪 hf_）：纳指期货几乎 24 小时交易，A股盘中可看美股盘前/盘中方向。
// hf_ 格式：0最新价 4最高 5最低 6时间 7昨收 8开盘 12日期 13名称
const FUTURES = [{ key: 'hf_NQ', name: '纳指期货' }];

// 新浪路线：一次拉全部（指数 znb_ + 期货 hf_）；期货失败不阻塞指数（可选数据）
async function collectSina() {
  const all = [...INDICES, ...FUTURES];
  const buf = await fetchText(`https://hq.sinajs.cn/list=${all.map((i) => i.key).join(',')}`);
  const text = new TextDecoder('gbk').decode(buf);
  const quotes = {};
  for (const { key, name } of INDICES) {
    const m = text.match(new RegExp(`hq_str_${key}="([^"]*)"`));
    if (!m) throw new Error(`missing ${key}`);
    const f = m[1].split(',');
    // 新浪 znb 格式：0名称 1价 2涨跌 3涨跌% 4.. 7时间 8开 9昨收 10高 11低
    const price = Number(f[1]);
    const prevClose = Number(f[9]);
    if (!isFinite(price) || price <= 0 || !isFinite(prevClose) || prevClose <= 0) {
      throw new Error(`bad data for ${key}: ${m[1].slice(0, 80)}`);
    }
    quotes[key] = {
      key,
      name,
      price,
      chg: Number(f[2]) || 0,
      pct: Number(f[3]) || 0,
      prevClose,
      open: Number(f[8]) || NaN,
      high: Number(f[10]) || NaN,
      low: Number(f[11]) || NaN,
      time: /^\d{2}:\d{2}:\d{2}$/.test(f[7] || '') ? f[7] : '',
    };
  }
  // 期货：单只失败仅告警，不写该 key（页面显示 —）
  for (const { key, name } of FUTURES) {
    try {
      const m = text.match(new RegExp(`hq_str_${key}="([^"]*)"`));
      if (!m) throw new Error(`missing ${key}`);
      const f = m[1].split(',');
      const price = Number(f[0]);
      const prevClose = Number(f[7]);
      if (!isFinite(price) || price <= 0 || !isFinite(prevClose) || prevClose <= 0) {
        throw new Error(`bad data: ${m[1].slice(0, 80)}`);
      }
      quotes[key] = {
        key,
        name,
        price,
        chg: price - prevClose,
        pct: ((price - prevClose) / prevClose) * 100,
        prevClose,
        open: Number(f[8]) || NaN,
        high: Number(f[4]) || NaN,
        low: Number(f[5]) || NaN,
        time: /^\d{2}:\d{2}:\d{2}$/.test(f[6] || '') ? f[6] : '',
      };
    } catch (e) {
      console.error(`[warn] futures ${key} skipped: ${e.message}`);
    }
  }
  return quotes;
}

// Yahoo chart 兜底：逐个指数拉取；regularMarketTime 超过 3 天视为陈旧拒绝
const YAHOO_KEY = { znb_NKY: '%5EN225', znb_KOSPI: '%5EKS11' };

async function collectYahoo() {
  const quotes = {};
  for (const { key, name } of INDICES) {
    const raw = await fetchText(`https://query1.finance.yahoo.com/v8/finance/chart/${YAHOO_KEY[key]}?interval=1d&range=1d`, {
      Referer: 'https://finance.yahoo.com/',
      Accept: 'application/json',
    });
    const j = JSON.parse(raw.toString('utf8'));
    const meta = j?.chart?.result?.[0]?.meta;
    if (!meta) throw new Error(`yahoo ${key}: no meta`);
    const marketTime = Number(meta.regularMarketTime) * 1000;
    const price = Number(meta.regularMarketPrice);
    const prevClose = Number(meta.chartPreviousClose);
    if (!isFinite(price) || price <= 0 || !isFinite(prevClose) || prevClose <= 0) {
      throw new Error(`yahoo ${key}: bad price/prevClose`);
    }
    if (!marketTime || Date.now() - marketTime > 3 * 86400_000) {
      throw new Error(`yahoo ${key}: stale marketTime ${new Date(marketTime).toISOString()}`);
    }
    const timeStr = new Intl.DateTimeFormat('en-GB', {
      timeZone: meta.exchangeTimezoneName || 'UTC',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).format(new Date(marketTime));
    const open = Number(meta.regularMarketOpen ?? meta.indicators?.quote?.[0]?.open?.[0]);
    quotes[key] = {
      key,
      name,
      price,
      chg: price - prevClose,
      pct: ((price - prevClose) / prevClose) * 100,
      prevClose,
      open: isFinite(open) ? open : NaN,
      high: Number(meta.regularMarketDayHigh) || NaN,
      low: Number(meta.regularMarketDayLow) || NaN,
      time: timeStr === '24:00:00' ? '00:00:00' : timeStr,
    };
  }
  return quotes;
}

function shanghaiNow() {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
  const hh = p.hour === '24' ? '00' : p.hour;
  return `${p.year}-${p.month}-${p.day} ${hh}:${p.minute}:${p.second}`;
}

function fetchText(url, headers = {}, tries = 3) {
  return new Promise((resolve, reject) => {
    const attempt = (n) => {
      const req = require('node:https').get(url, { headers: { Referer: 'https://finance.sina.com.cn/', 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', ...headers } }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          if (n < tries) return setTimeout(() => attempt(n + 1), 4000 * n);
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      });
      req.on('error', (e) => {
        if (n < tries) return setTimeout(() => attempt(n + 1), 4000 * n);
        reject(e);
      });
      req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    };
    attempt(1);
  });
}

(async () => {
  let quotes;
  try {
    quotes = await collectSina();
  } catch (e) {
    // 新浪对机房 IP/无 UA 可能拒绝：退回 Yahoo chart API（含新鲜度校验，拒绝超过 3 天的陈旧响应）
    console.error('sina failed:', e.message, '→ fallback to yahoo');
    quotes = await collectYahoo();
  }
  const out = { generatedAt: shanghaiNow(), quotes };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out) + '\n');
  console.log('written', OUT, JSON.stringify(out).slice(0, 200));
})().catch((e) => {
  console.error('collect failed:', e.message);
  process.exit(1);
});
