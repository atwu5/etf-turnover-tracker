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
  const buf = await fetchText(`https://hq.sinajs.cn/list=${INDICES.map((i) => i.key).join(',')}`);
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
  const out = { generatedAt: shanghaiNow(), quotes };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out) + '\n');
  console.log('written', OUT, JSON.stringify(out).slice(0, 200));
})().catch((e) => {
  console.error('collect failed:', e.message);
  process.exit(1);
});
