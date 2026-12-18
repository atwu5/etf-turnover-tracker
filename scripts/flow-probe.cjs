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

const TARGETS = [
  { name: 'sina-znb(对照组)', url: 'https://hq.sinajs.cn/list=znb_NKY,znb_KOSPI', referer: 'https://finance.sina.com.cn/' },
  { name: 'push2his-fflow', url: `https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?${FLOW_QS}`, referer: 'https://data.eastmoney.com/' },
  { name: 'push2his-fflow-mirror21', url: `https://21.push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?${FLOW_QS}`, referer: 'https://data.eastmoney.com/' },
  { name: 'push2his-fflow-http', url: `http://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?${FLOW_QS}`, referer: 'https://data.eastmoney.com/' },
  { name: 'datacenter-web(对照,RPT_MUTUAL)', url: 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_MUTUAL_DEAL_HISTORY&columns=ALL&source=WEB&client=WEB&pageSize=2&pageNumber=1&sortColumns=DATE&sortTypes=-1', referer: 'https://data.eastmoney.com/' },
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
            const looksGood =
              body.includes('"klines"') || body.includes('rc:') || body.includes('result') || body.includes('hq_str_');
            done({ ok: res.statusCode === 200 && looksGood, status: res.statusCode, sample: body.slice(0, 150) });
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
