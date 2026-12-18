#!/usr/bin/env node
/**
 * 资金流数据源探针：在运行环境（Actions runner / 本机）逐一试连候选源，
 * 结果写入 public/data/flow-probe.json 并提交，用于决定大盘主力净流入的采集路线。
 * 内容不含时间戳（可复现结果不变则不产生新 commit）。永远退出 0。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const OUT = path.join(__dirname, '..', 'public', 'data', 'flow-probe.json');

const FLOW_QS =
  'lmt=5&klt=101&secid=1.000001&secid2=0.399001&fields1=f1,f2,f3,f7&fields2=f51,f52&ut=b2884a393a59ad64002292a3e90d46a5';

// 复刻 update-market-flow.cjs 的 4 个确切请求，定位哪一步失败
const KLINE_QS = (sid) =>
  `/api/qt/stock/kline/get?secid=${sid}&klt=101&fqt=0&lmt=0&end=20500101&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&ut=b2884a393a59ad64002292a3e90d46a5`;
const FFLOW_QS = (sid) =>
  `/api/qt/stock/fflow/daykline/get?lmt=0&klt=101&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65&ut=b2884a393a59ad64002292a3e90d46a5&secid=${sid}`;

const TARGETS = [
  { name: 'sina-znb(对照组)', url: 'https://hq.sinajs.cn/list=znb_NKY,znb_KOSPI', referer: 'https://finance.sina.com.cn/' },
  { name: 'push2his-fflow', url: `https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?${FLOW_QS}`, referer: 'https://data.eastmoney.com/' },
  { name: 'push2his-fflow-mirror21', url: `https://21.push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?${FLOW_QS}`, referer: 'https://data.eastmoney.com/' },
  { name: 'push2his-fflow-http', url: `http://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?${FLOW_QS}`, referer: 'https://data.eastmoney.com/' },
  { name: 'datacenter-web(对照,RPT_MUTUAL)', url: 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_MUTUAL_DEAL_HISTORY&columns=ALL&source=WEB&client=WEB&pageSize=2&pageNumber=1&sortColumns=DATE&sortTypes=-1', referer: 'https://data.eastmoney.com/' },
  { name: '脚本-kline-sh000001', url: `https://push2his.eastmoney.com${KLINE_QS('1.000001')}`, referer: 'https://quote.eastmoney.com/' },
  { name: '脚本-kline-sz399106', url: `https://push2his.eastmoney.com${KLINE_QS('0.399106')}`, referer: 'https://quote.eastmoney.com/' },
  { name: '脚本-fflow-sh000001', url: `https://push2his.eastmoney.com${FFLOW_QS('1.000001')}`, referer: 'https://quote.eastmoney.com/' },
  { name: '脚本-fflow-sz399001', url: `https://push2his.eastmoney.com${FFLOW_QS('0.399001')}`, referer: 'https://quote.eastmoney.com/' },
  { name: 'jina中转-fflow', url: `https://r.jina.ai/https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?${FLOW_QS}`, referer: '' },
  { name: 'corsproxy中转-fflow', url: `https://corsproxy.io/?url=${encodeURIComponent(`https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?${FLOW_QS}`)}`, referer: '' },
];

function probe(target) {
  return new Promise((resolve) => {
    const started = Date.now();
    const done = (r) => resolve({ name: target.name, ms: Date.now() - started, ...r });
    try {
      const req = require('node:https').get(
        target.url,
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
            ...(target.referer ? { Referer: target.referer } : {}),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => { if (chunks.reduce((s, x) => s + x.length, 0) < 20000) chunks.push(c); });
          res.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            let extra = '';
            try {
              const j = JSON.parse(body);
              if (j?.data?.klines) extra = `klines=${j.data.klines.length} last=${String(j.data.klines.at(-1)).slice(0, 60)}`;
            } catch { /* 非 JSON */ }
            const looksGood =
              body.includes('"klines"') || body.includes('rc:') || body.includes('result') || body.includes('hq_str_');
            done({ ok: res.statusCode === 200 && looksGood, status: res.statusCode, sample: (extra || body).slice(0, 150) });
          });
        },
      );
      req.on('error', (e) => done({ ok: false, err: String(e.message || e).slice(0, 100) }));
      req.setTimeout(10000, () => req.destroy(new Error('timeout')));
    } catch (e) {
      done({ ok: false, err: String(e.message || e).slice(0, 100) });
    }
  });
}

(async () => {
  const results = [];
  for (const t of TARGETS) results.push(await probe(t));
  const out = { results };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out) + '\n');
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name} (${r.ms}ms) ${r.sample || r.err || ''}`);
  process.exit(0);
})();
