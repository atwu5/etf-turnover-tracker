/**
 * 指数与 ETF 分钟监控台（#/monitor，新窗口打开）。
 *
 * 数据路径（全部免费公开源，无模拟数据）：
 * - 盘中估算：腾讯 qt.gtimg.cn 批量快照的当日累计成交额做差（基准 = 上一分钟末观测值，分钟连续才判断）。
 * - 收盘确认：新浪 1 分钟 K 线最终值，修正估算、补发漏报（分钟结束 90 秒内响铃，之后仅记录）。
 *
 * 已知边界（如实展示，不伪造实时）：
 * - 纯前端静态部署：监控仅在本页打开时运行，关闭页面即停止，无后台通道。
 * - 盘中估算含轮询间隙误差（默认 5 秒），最终以分钟收盘确认值为准。
 * - 法定节假日无法离线判定，以行情源日期是否为今日为准。
 */

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  MonitorEngine, fenToYi, yiToFen, shanghaiClock, phaseOf,
  prevTradingMinute, minuteStartFromTimeStr, wanToFen,
  type AlertRecord, type Instrument, type Phase,
} from './domain';
import { fetchMinuteBars, fetchMonitorSnapshots, type MonitorSnapshot } from './data';
import { fetchBreadth, type Breadth } from './breadth';
import { fetchBreadthHistory, type BreadthHistoryFile } from './breadthHistory';
import { fetchMarketTurnover, type MarketTurnover } from './market';
import { fetchMarketFlow, flowScale, type FlowDay } from './flow';
import { SEARCH_CANDIDATES, SEED_INSTRUMENTS, TOP_INDICES, customInstrument, fetchInstrumentMeta } from './presets';
import { GLOBAL_SNAPSHOT_INDICES, fetchGlobalIndices, type GlobalIndexQuote } from './global';
import { fetchRiskPool, fetchRiskPoolQuotes, type RiskPoolFile, type RiskPoolQuote } from './riskpool';
import {
  DEFAULT_SETTINGS, applyIndexPrefs, dedupeWatch, isSeeded, loadAlerts, loadBaselineState,
  loadDedupKeys, loadIndexPrefs, loadRiskHits, loadRiskSeen, loadSettings, loadWatch, markSeeded,
  saveAlerts, saveBaselineState, saveDedupKeys, saveIndexPrefs, saveRiskHits, saveRiskSeen,
  saveSettings, saveWatch,
  type IndexPrefs, type MonitorSettings, type RiskHitRecord,
} from './store';

const PHASE_LABEL: Record<Phase, string> = {
  pre: '未开盘', am: '交易中', lunch: '午间休市', pm: '交易中', closed: '已收盘',
};

function fmtYi(fen: number | null | undefined, digits = 2): string {
  if (fen === null || fen === undefined) return '—';
  return fenToYi(fen).toFixed(digits);
}

export default function MonitorPage() {
  const [, force] = useReducer((x: number) => x + 1, 0);

  /* ---------- 初始化（localStorage 同步读取） ---------- */
  const init = useMemo(() => {
    const loaded = loadWatch();
    // 指数仅顶部展示不参与预警：历史名单里的指数一律移除
    let instruments = loaded.instruments.filter((i) => i.kind === 'ETF');
    let seeded = loaded.seeded;
    if (!seeded && !isSeeded()) {
      instruments = SEED_INSTRUMENTS;
      markSeeded();
      saveWatch(instruments);
      seeded = true;
    }
    const engine = new MonitorEngine([...instruments, ...TOP_INDICES]);
    engine.restore(loadDedupKeys(), loadAlerts());
    engine.restoreBaseline(loadBaselineState());
    const settings = loadSettings();
    engine.thresholdFen = yiToFen(settings.thresholdYi);
    engine.expectedIntervalSec = settings.intervalSec;
    return { instruments, engine, settings };
  }, []);

  const engineRef = useRef(init.engine);
  const engine = engineRef.current;

  type SortKey = 'today' | 'yesterday' | 'diff' | 'prev' | 'cur' | 'progress';
  // 调试探针（控制台可用 __monEngine 检查运行时状态）
  (window as unknown as Record<string, unknown>).__monEngine = engine;

  const [watch, setWatchState] = useState<Instrument[]>(init.instruments);
  (window as unknown as Record<string, unknown>).__monWatch = watch;
  const [settings, setSettingsState] = useState<MonitorSettings>(init.settings);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const [connection, setConnection] = useState<'connecting' | 'ok' | 'error'>('connecting');
  const [lastOkAt, setLastOkAt] = useState<Date | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [toast, setToast] = useState<{ title: string; body: string; at: number } | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [onlyOver, setOnlyOver] = useState(false);
  const [query, setQuery] = useState('');
  // 排行排序：点击表头切换升降序；默认今日成交从高到低
  const [sortKey, setSortKey] = useState<SortKey>('today');
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc');
  const [thresholdInput, setThresholdInput] = useState(String(settings.thresholdYi));
  const [thresholdMsg, setThresholdMsg] = useState('');
  const [intervalMsg, setIntervalMsg] = useState('');
  const [notifState, setNotifState] = useState<string>(

    typeof Notification !== 'undefined' && Notification.permission === 'granted' ? '已授权' : '未开启',
  );

  /* ---------- 市场概况行（涨跌家数 + 近1月每日上涨家数 + 大盘成交额较昨日）：60 秒刷新 ---------- */
  const [breadth, setBreadth] = useState<Breadth | null>(null);
  const [turnover, setTurnover] = useState<MarketTurnover | null>(null);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      const [b, t] = await Promise.all([
        fetchBreadth().catch(() => null),
        fetchMarketTurnover(),
      ]);
      if (!alive) return;
      // 拉取失败保留上一次成功值（b/t 为 null 时不覆盖）
      if (b) setBreadth(b);
      if (t) setTurnover(t);
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 60_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  /* ---------- 近 1 月每日涨跌家数（Actions 随股池扫描顺带统计）：5 分钟刷新 ---------- */
  const [breadthHist, setBreadthHist] = useState<BreadthHistoryFile | null>(null);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const f = await fetchBreadthHistory();
        if (alive) setBreadthHist(f);
      } catch { /* 失败保留上一次成功值 */ }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 300_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  /* ---------- 大盘资金流历史（近 1 月成交额+主力净流入，Actions 采集静态 JSON）：10 分钟刷新 ---------- */
  const [flow, setFlow] = useState<{ generatedAt: string; days: FlowDay[] } | null>(null);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const f = await fetchMarketFlow();
        if (alive) setFlow(f);
      } catch { /* 失败保留上一次成功值 */ }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 600_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  /* ---------- 全球指数快照（日经/韩综，Actions 采集静态 JSON）：60 秒刷新 ---------- */
  const [globalFile, setGlobalFile] = useState<{ generatedAt: string; quotes: Record<string, GlobalIndexQuote> } | null>(null);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const f = await fetchGlobalIndices();
        if (alive) setGlobalFile(f);
      } catch { /* 失败保留上一次成功值 */ }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 60_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  /* ---------- 高波急跌股池（Actions 30 分钟扫描快照 + 池内个股腾讯实时价 + 当日监测记录） ---------- */
  const [riskPool, setRiskPool] = useState<RiskPoolFile | null>(null);
  const [riskQuotes, setRiskQuotes] = useState<Record<string, RiskPoolQuote>>({});
  const [riskHits, setRiskHitsState] = useState<RiskHitRecord[]>(() => loadRiskHits());
  const riskSeenRef = useRef<Record<string, string> | null>(null);
  if (riskSeenRef.current === null) riskSeenRef.current = loadRiskSeen();

  // 新快照命中 → 合并进当日监测记录（同一交易日一股只记一条，重复扫描不覆盖不改时点）
  const mergeRiskHits = useCallback((f: RiskPoolFile) => {
    const date = f.dataDate ?? f.generatedAt.slice(0, 10).replace(/-/g, '');
    const c = shanghaiClock(new Date());
    const detectedAt = `${c.date.slice(0, 4)}-${c.date.slice(4, 6)}-${c.date.slice(6, 8)} ${c.hhmm.slice(0, 2)}:${c.hhmm.slice(2, 4)}:${c.hhmmss.slice(4, 6)}`;
    setRiskHitsState((prev) => {
      const byKey = new Map(prev.map((r) => [r.key, r]));
      let added = 0;
      for (const h of f.hits) {
        const key = `${h.code}|${date}`;
        if (byKey.has(key)) continue;
        byKey.set(key, {
          key, code: h.code, name: h.name, market: h.market, date,
          amp10: h.amp10, drop2: h.drop2, detectedAt, source: '30分钟快照',
        });
        added++;
      }
      if (added === 0) return prev;
      return [...byKey.values()].sort((a, b) => (a.detectedAt < b.detectedAt ? 1 : -1)).slice(0, 300);
    });
  }, []);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const f = await fetchRiskPool();
        if (!alive) return;
        setRiskPool(f);
        mergeRiskHits(f);
      } catch { /* 失败保留上一次成功值 */ }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 60_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [mergeRiskHits]);

  useEffect(() => { saveRiskHits(riskHits); }, [riskHits]);

  // 池内个股实时价：腾讯批量快照 15 秒一轮（池子为空时跳过；代码列表变化时重建轮询）
  const riskCodesKey = riskPool?.hits.map((h) => h.code).join(',') ?? '';
  useEffect(() => {
    if (!riskCodesKey) return;
    let alive = true;
    const codes = riskCodesKey.split(',');
    const tick = async () => {
      try {
        const q = await fetchRiskPoolQuotes(codes);
        if (alive && Object.keys(q).length > 0) setRiskQuotes(q);
      } catch { /* 保留旧值 */ }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 15_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [riskCodesKey]);

  /* ---------- 指数显示/排序偏好 ---------- */
  const [indexPrefs, setIndexPrefsState] = useState<IndexPrefs>(() => loadIndexPrefs());
  const [idxMgrOpen, setIdxMgrOpen] = useState(false);
  const setIndexPrefs = useCallback((p: IndexPrefs) => {
    setIndexPrefsState(p);
    saveIndexPrefs(p);
  }, []);

  const dueRef = useRef(0);
  const barsAtRef = useRef(0);
  const fetchingRef = useRef(false);
  const audioRef = useRef<AudioContext | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const notifOnRef = useRef(false);

  const setWatch = useCallback((list: Instrument[]) => {
    const next = dedupeWatch(list);
    setWatchState(next);
    saveWatch(next);
    engineRef.current.setInstruments([...next, ...TOP_INDICES]);
  }, []);

  const updateSettings = useCallback((patch: Partial<MonitorSettings>) => {
    setSettingsState((prev) => {
      const next = { ...prev, ...patch };
      saveSettings(next);
      const eng = engineRef.current;
      eng.thresholdFen = yiToFen(next.thresholdYi);
      eng.expectedIntervalSec = next.intervalSec;
      return next;
    });
  }, []);

  /* ---------- 声音与通知 ---------- */
  const activateAudio = useCallback(() => {
    try {
      if (!audioRef.current) audioRef.current = new AudioContext();
      void audioRef.current.resume();
    } catch { /* 不支持时静默 */ }
  }, []);

  const beep = useCallback(() => {
    const ctx = audioRef.current;
    if (!ctx) return;
    for (const i of [0, 1]) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      const t = ctx.currentTime + i * 0.19;
      o.frequency.value = i ? 988 : 740;
      g.gain.setValueAtTime(0.12, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.45);
      o.connect(g).connect(ctx.destination);
      o.start(t);
      o.stop(t + 0.46);
    }
  }, []);

  const showToast = useCallback((title: string, body: string) => {
    setToast({ title, body, at: Date.now() });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 9000);
  }, []);

  const notifyAlerts = useCallback((fresh: AlertRecord[]) => {
    const list = fresh.filter((a) => a.type !== 'late');
    if (list.length === 0) return;
    const clock = shanghaiClock(new Date());
    const title = `成交额预警 · ${list.length} 个标的超阈值`;
    const body =
      `${clock.date.slice(4, 6)}-${clock.date.slice(6, 8)} 阈值 ${fenToYi(engineRef.current.thresholdFen).toFixed(2)} 亿\n` +
      list.slice(0, 3).map((a) => `${a.name} ${a.code} · ${fmtYi(a.fen)} 亿 · ${a.minute}`).join('\n') +
      (list.length > 3 ? `\n其余 ${list.length - 3} 只见预警记录` : '');
    showToast(title, body);
    if (settingsRef.current.sound) beep();
    if (notifOnRef.current && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        const n = new Notification(title, { body, silent: true, tag: 'mon-alert' });
        n.onclick = () => window.focus();
      } catch { /* 权限或环境不支持，页内提醒继续 */ }
    }
  }, [beep, showToast]);

  /* ---------- 持久化预警 ---------- */
  const persistAlerts = useCallback(() => {
    const eng = engineRef.current;
    saveAlerts(eng.allAlerts);
    saveDedupKeys([...eng.knownKeys]);
  }, []);

  /* ---------- 数据循环 ---------- */
  const refresh = useCallback(async (manual: boolean) => {
    const eng = engineRef.current;
    if (fetchingRef.current) {
      if (manual) showToast('正在刷新', '上一轮请求尚未结束，已合并本次请求（限流保护）。');
      return;
    }
    fetchingRef.current = true;
    try {
      const now = new Date();
      
      const allInst = [...watch, ...TOP_INDICES];
      const tcodes = [...new Set(allInst.map((i) => i.tcode))];
      const snaps = await fetchMonitorSnapshots(tcodes);
      const fresh: AlertRecord[] = [];
      for (const inst of allInst) {
        const s: MonitorSnapshot | undefined = snaps[inst.tcode];
        if (s) fresh.push(...eng.ingestSnapshot(inst.id, s, now));
      }

      // 分钟线：每 60 秒拉一轮（收盘确认 + 图表 + 断档回补），与快照互相独立
      if (now.getTime() - barsAtRef.current >= 60_000) {
        barsAtRef.current = now.getTime();
        const pool = allInst.filter((i) => /^(sh|sz)/.test(i.tcode)); // 港美/全球指数无新浪 A 股分钟线，跳过省请求
        const CONCURRENCY = 5;
        let cursor = 0;
        const workers = Array.from({ length: Math.min(CONCURRENCY, pool.length) }, async () => {
          while (cursor < pool.length) {
            const inst = pool[cursor++];
            try {
              const bars = await fetchMinuteBars(inst.tcode);
              fresh.push(...eng.ingestBars(inst.id, bars, new Date()));
            } catch { /* 单只失败不影响其余，下一轮重试 */ }
          }
        });
        await Promise.all(workers);
      }

      if (fresh.length > 0) {
        notifyAlerts(fresh);
        persistAlerts();
      }
      setConnection('ok');
      setLastOkAt(new Date());
      setErrorMsg('');
    } catch (e) {
      setConnection('error');
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      dueRef.current = Date.now() + settingsRef.current.intervalSec * 1000;
      fetchingRef.current = false;
      force();
    }
  }, [watch, notifyAlerts, persistAlerts, showToast]);

  /* 定时器：快照轮询 + 状态刷新 */
  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = new Date();
      engineRef.current.markStale(now);
      if (settingsRef.current.auto && Date.now() >= dueRef.current) void refresh(false);
      force();
    }, 500);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    void refresh(false);
    // 每 30 秒持久化分钟基准（断线/重启恢复）
    const timer = window.setInterval(() => saveBaselineState(engineRef.current.exportBaseline()), 30_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* 刷新不改变焦点/滚动：不重置任何输入状态 */

  /* ---------- 阈值 ---------- */
  const applyThreshold = (e: React.FormEvent) => {
    e.preventDefault();
    activateAudio();
    const v = Number(thresholdInput);
    if (!isFinite(v) || v < 0.01 || v > 9999 || !/^\d*\.?\d*$/.test(thresholdInput.trim())) {
      setThresholdMsg('请输入 0.01–9999 之间的数值（亿元）');
      return;
    }
    const prev = settings.thresholdYi;
    updateSettings({ thresholdYi: v });
    setThresholdMsg(v < prev ? '阈值已调低，正在重查当前分钟…' : '阈值已保存');
    window.setTimeout(() => setThresholdMsg(''), 3000);
    if (v < prev) {
      const fresh = engineRef.current.recheck(new Date());
      if (fresh.length > 0) {
        notifyAlerts(fresh);
        persistAlerts();
      }
    }
  };

  const applyInterval = (raw: string) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 60) {
      setIntervalMsg('仅允许 1–60 的整数秒');
      updateSettings({ intervalSec: DEFAULT_SETTINGS.intervalSec });
      return;
    }
    setIntervalMsg('');
    updateSettings({ intervalSec: n });
    dueRef.current = Date.now() + n * 1000;
  };

  /* ---------- 添加 / 移除 ---------- */
  const [addQuery, setAddQuery] = useState('');
  const [addMsg, setAddMsg] = useState('');
  const [customCode, setCustomCode] = useState('');
  const [customName, setCustomName] = useState('');
  const [customMetaMsg, setCustomMetaMsg] = useState('');

  // 自定义录入：满 6 位且名称为空时，自动从腾讯 qt 快照反查名称（灵活添加任意 ETF）
  useEffect(() => {
    if (!/^\d{6}$/.test(customCode)) {
      setCustomMetaMsg('');
      return;
    }
    let alive = true;
    setCustomMetaMsg('正在查询代码…');
    fetchInstrumentMeta(customCode)
      .then((meta) => {
        if (!alive) return;
        if (meta) {
          setCustomName((prev) => prev || meta.name);
          setCustomMetaMsg(`已识别：${meta.name}（${meta.market}）`);
        } else {
          setCustomMetaMsg('未能识别该代码，请手输名称');
        }
      })
      .catch(() => { if (alive) setCustomMetaMsg(''); });
    return () => { alive = false; };
  }, [customCode]);

  const candidates = useMemo(() => {
    const q = addQuery.trim().toLowerCase();
    return SEARCH_CANDIDATES.filter(
      (c) => !q || c.code.includes(q) || c.name.toLowerCase().includes(q),
    );
  }, [addQuery]);

  const addInstrument = (inst: Instrument) => {
    if (watch.some((w) => w.id === inst.id)) {
      setAddMsg(`「${inst.name} ${inst.code}」已在监控列表`);
      return;
    }
    setWatch([...watch, inst]);
    setAddMsg('');
    setAddQuery(inst.code);
    showToast('已加入监控', `${inst.name} ${inst.code}（${inst.market}·${inst.kind}）已加入监控列表。`);
  };

  const removeInstrument = (inst: Instrument) => {
    if (!window.confirm(`移除「${inst.name} ${inst.code}」？\n历史预警记录会保留。`)) return;
    setWatch(watch.filter((w) => w.id !== inst.id));
  };

  const addCustom = () => {
    const inst = customInstrument(customCode, customName, 'ETF');
    if (!inst) {
      setAddMsg('请输入 6 位数字代码与名称（代码作为字符串保存，保留前导零）');
      return;
    }
    addInstrument(inst);
    setCustomCode('');
    setCustomName('');
  };

  /* ---------- 通知按钮 ---------- */
  const toggleNotification = async () => {
    activateAudio();
    if (notifOnRef.current) {
      notifOnRef.current = false;
      setNotifState('已关闭（页内提醒继续）');
      return;
    }
    if (typeof Notification === 'undefined') {
      setNotifState('当前环境不支持系统通知，页内提醒继续可用');
      return;
    }
    let perm = Notification.permission;
    if (perm !== 'granted') {
      try {
        perm = await Notification.requestPermission();
      } catch { /* ignore */ }
    }
    if (perm === 'granted') {
      notifOnRef.current = true;
      setNotifState('已开启，可点击顶部「测试提醒」试听');
    } else if (perm === 'denied') {
      setNotifState('授权被拒绝。请在浏览器站点设置中允许通知后重试，页内提醒仍可用');
    } else {
      setNotifState('未获授权，页内提醒仍可用');
    }
  };

  const testAlert = async () => {
    activateAudio();
    const clock = shanghaiClock(new Date());
    const title = '测试预警 · 创业板ETF易方达 159915';
    const body = `${clock.hhmm.slice(0, 2)}:${clock.hhmm.slice(2, 4)} 测试分钟成交 ${fmtYi(engine.thresholdFen + 3.6e9)} 亿，大于 ${fmtYi(engine.thresholdFen)} 亿`;
    showToast('测试预警 · 创业板ETF易方达 159915（不入正式记录）', body + (settings.sound ? '' : '\n声音提醒已关闭'));
    if (settings.sound) beep();
    // 真实浏览器系统通知：在同一次用户手势内请求授权并弹出
    if (typeof Notification === 'undefined') {
      setNotifState('当前环境不支持系统通知，页内提醒继续可用');
      return;
    }
    let perm = Notification.permission;
    if (perm !== 'granted') {
      try {
        perm = await Notification.requestPermission();
      } catch { /* ignore */ }
      if (perm === 'granted') {
        notifOnRef.current = true;
        setNotifState('已开启，可点击顶部「测试提醒」试听');
      } else if (perm === 'denied') {
        setNotifState('授权被拒绝。请在浏览器站点设置中允许通知后重试，页内提醒仍可用');
        showToast('浏览器通知未授权', '请在浏览器地址栏右侧的站点设置中允许「通知」后重试。页内弹窗与声音提醒仍可用。');
        return;
      } else {
        setNotifState('未获授权，页内提醒仍可用');
        return;
      }
    } else if (!notifOnRef.current) {
      notifOnRef.current = true;
      setNotifState('已开启，可点击顶部「测试提醒」试听');
    }
    try {
      const n = new Notification(`【测试】${title}`, { body, tag: 'mon-test', silent: !settings.sound });
      n.onclick = () => window.focus();
    } catch {
      setNotifState('系统通知发送失败（环境限制），页内提醒继续可用');
    }
  };

  const clearAlerts = () => {
    if (!window.confirm('清空预警记录？\n仅隐藏历史，去重凭据保留，同一分钟不会因清空而重复提醒。')) return;
    engine.allAlerts = [];
    saveAlerts([]);
    force();
  };

  /* ---------- 高波急跌池：已读标记 / 清空记录 ---------- */
  const markPoolRead = (code: string, date: string) => {
    riskSeenRef.current = { ...(riskSeenRef.current ?? {}), [code]: date };
    saveRiskSeen(riskSeenRef.current);
    force();
  };
  const markAllPoolRead = () => {
    if (riskDataDate === null) return;
    const seen = { ...(riskSeenRef.current ?? {}) };
    for (const r of riskHits) if (r.date === riskDataDate) seen[r.code] = riskDataDate;
    riskSeenRef.current = seen;
    saveRiskSeen(seen);
    force();
  };
  const clearRiskRecords = () => {
    if (!window.confirm('清空高波急跌监测记录？\n仅隐藏历史；池内仍在的个股会在下一轮快照重新记录一次。')) return;
    setRiskHitsState([]);
    saveRiskHits([]);
    force();
  };

  /* ---------- 派生视图 ---------- */
  const clockNow = shanghaiClock(new Date());
  // 今日累计预警金额：同一天的全部预警记录求和（去重键保证同一分钟只记一条，不会重复计）
  const todayAlertFen = engine.allAlerts.reduce((s, a) => (a.date === clockNow.date ? s + a.fen : s), 0);
  const phase = phaseOf(clockNow);
  const isTradeTime = phase === 'am' || phase === 'pm';
  const { current: curMinute } = engine.minuteContext(clockNow);
  const prevMinute = curMinute ? prevTradingMinute(curMinute) : null;

  // 注意：引擎与 watch 为可变引用，此处不能 useMemo（依赖恒定会导致表格冻结）
  const q = query.trim().toLowerCase();
  const rows = (() => {
    const list = watch.map((inst) => {
      const rt = engine.runtime.get(inst.id);
      const quote = rt?.quote ?? null;
      const quoteToday = quote?.timeStr.slice(0, 8) === clockNow.date;
      const est = quoteToday ? rt?.estFen ?? null : null;
      // 三列新字段：昨日成交 / 今日成交 / 差额（环比 = 今日截至最新 − 昨日同一时刻）
      const todayFen = quoteToday && quote ? wanToFen(quote.amountWan) : null;
      const yDate = engine.prevTradeDate(inst.id);
      const yesterdayFen = yDate ? engine.dayTotalFen(inst.id, yDate) : null;
      const refMinute =
        curMinute ??
        (quoteToday && quote ? refMinuteOfQuote(quote.timeStr) : null);
      const ySliceFen = yDate && refMinute ? engine.cumUntilFen(inst.id, yDate, refMinute) : null;
      const diffFen = todayFen !== null && ySliceFen !== null && ySliceFen > 0 ? todayFen - ySliceFen : null;
      const diffPct = diffFen !== null && ySliceFen ? (diffFen / ySliceFen) * 100 : null;
      const barKeys = rt ? [...rt.bars.keys()].sort() : [];
      const chartBars = barKeys.slice(-15).map((m) => ({ minute: m, fen: rt!.bars.get(m)! }));
      const prevKey = prevMinute && rt?.bars.has(prevMinute) ? prevMinute : barKeys.filter((k) => !curMinute || k < curMinute).at(-1);
      const confirmedPrev = prevKey ? (rt!.bars.get(prevKey) ?? null) : null;
      const hasData = est !== null || chartBars.length > 0;
      let status: string;
      if (rt?.stale && isTradeTime) status = '可能延迟';
      else if (est !== null && est > engine.thresholdFen) status = '已超阈值';
      else if (est !== null) status = '监控中';
      else if (!curMinute && phase === 'lunch') status = '午间休市';
      else if (quoteToday && rt?.baselineFen === null && isTradeTime) status = '数据不完整';
      else if (!quoteToday && quote) status = '今日无数据';
      else if (!quote) status = '无数据';
      else status = curMinute ? '等待分钟结束' : '已收盘';
      return { inst, quote, quoteToday, est, confirmedPrev: confirmedPrev ?? null, chartBars, hasData, status, todayFen, yesterdayFen, diffFen, diffPct };
    });
    const filtered = list.filter((r) => {
      if (onlyOver && !(r.est !== null && r.est > engine.thresholdFen)) return false;
      if (!q) return true;
      return r.inst.code.includes(q) || r.inst.name.toLowerCase().includes(q);
    });
    const valueOf = (r: (typeof list)[number]): number | null => {
      switch (sortKey) {
        case 'yesterday': return r.yesterdayFen;
        case 'today': return r.todayFen;
        case 'diff': return r.diffFen;
        case 'prev': return r.confirmedPrev;
        case 'cur': return r.est;
        case 'progress': return r.est !== null ? r.est / engineRef.current.thresholdFen : null;
      }
    };
    return filtered.sort((a, b) => {
      const av = valueOf(a);
      const bv = valueOf(b);
      // 空值置底，与方向无关；同值按标识稳定排序
      if (av === null && bv === null) return a.inst.id < b.inst.id ? -1 : 1;
      if (av === null) return 1;
      if (bv === null) return -1;
      if (av !== bv) return sortDir === 'desc' ? bv - av : av - bv;
      return a.inst.id < b.inst.id ? -1 : 1;
    });
  })();

  const toggleSort = (k: SortKey) => {
    if (sortKey === k) setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    else {
      setSortKey(k);
      setSortDir('desc');
    }
  };

  const validCount = rows.filter((r) => r.quoteToday).length;
  const overCount = rows.filter((r) => r.est !== null && r.est > engine.thresholdFen).length;
  const maxYi = rows.reduce<number | null>((m, r) => (r.est !== null && (m === null || r.est > m) ? r.est : m), null);
  let best = '';
  for (const rt of engine.runtime.values()) {
    if (rt.quote && rt.quote.timeStr > best) best = rt.quote.timeStr;
  }
  const sourceTime = best ? `${best.slice(4, 6)}-${best.slice(6, 8)} ${best.slice(8, 10)}:${best.slice(10, 12)}:${best.slice(12, 14)}` : '—';

  const countdown = settings.auto ? Math.max(0, Math.ceil((dueRef.current - Date.now()) / 1000)) : 0;
  const dataStatus =
    connection === 'connecting' ? '连接中…'
    : connection === 'error' ? '接口失败'
    : engine.runtime.size > 0 && [...engine.runtime.values()].some((rt) => rt.stale) && isTradeTime ? '可能延迟'
    : '正常';
  const actualInterval = `${settings.intervalSec} 秒（快照）· 60 秒（分钟线）`;

  /* ---------- 顶部指数卡数据（引擎实时 + Actions 快照，统一结构） ---------- */
  const indexCards: IndexCardData[] = [
    ...TOP_INDICES.map((idx) => {
      const rt = engine.runtime.get(idx.id);
      const q = rt?.quote ?? null;
      const closes = rt ? [...rt.closes.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, c]) => c) : [];
      const qt = q ? fmtQuoteTime(q.timeStr) : null;
      const isCn = idx.market === '沪市' || idx.market === '深市';
      return {
        id: idx.id, name: idx.name, badge: idx.market,
        price: q && isFinite(q.price) ? q.price : null,
        prevClose: q?.prevClose ?? 0, pct: q?.pct ?? 0,
        chg: q ? q.price - q.prevClose : 0,
        timeText: qt ? (isCn ? qt.time : `${qt.date.slice(5)} ${qt.time}`.trim()) : null,
        spark: closes.length >= 2 ? closes : null,
        stat: null,
      };
    }),
    ...GLOBAL_SNAPSHOT_INDICES.map((def) => {
      const q = globalFile?.quotes[def.key] ?? null;
      return {
        id: def.id, name: def.name, badge: def.market,
        price: q ? q.price : null,
        prevClose: q?.prevClose ?? 0, pct: q?.pct ?? 0, chg: q?.chg ?? 0,
        timeText: q ? q.time || null : null,
        spark: null,
        stat: q && isFinite(q.open) && q.open > 0 ? { open: q.open, high: q.high, low: q.low } : null,
      };
    }),
  ];
  const visibleIndexCards = applyIndexPrefs(indexCards, indexPrefs);
  const indexGenText = globalFile?.generatedAt ? globalFile.generatedAt.slice(11, 19) : null;
  const hiddenIndexCount = indexPrefs.hidden.length;
  /* ---------- 高波急跌池派生 ---------- */
  const riskHitsByCode = useMemo(() => {
    const m = new Map<string, RiskHitRecord>();
    for (const r of riskHits) if (!m.has(r.code)) m.set(r.code, r);
    return m;
  }, [riskHits]);
  const riskSeen = riskSeenRef.current ?? {};
  const riskDataDate = riskPool?.dataDate ?? null;
  // 未读 = 本轮数据日新记录且未标已读（历史日期的记录不计未读）
  const riskUnreadCount = riskHits.filter(
    (r) => riskDataDate !== null && r.date === riskDataDate && (riskSeen[r.code] ?? '') !== riskDataDate,
  ).length;
  const riskGenText = riskPool ? riskPool.generatedAt.slice(5, 16) : null;

  // 管理列表：可见在前（当前顺序），隐藏的追加在后
  const mgmtIndexCards = [...visibleIndexCards, ...indexCards.filter((c) => indexPrefs.hidden.includes(c.id))];
  const moveIndexCard = (id: string, dir: -1 | 1) => {
    const ids = mgmtIndexCards.map((c) => c.id);
    const i = ids.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    setIndexPrefs({ order: ids, hidden: indexPrefs.hidden });
  };
  const toggleIndexCard = (id: string) => {
    const hidden = indexPrefs.hidden.includes(id)
      ? indexPrefs.hidden.filter((h) => h !== id)
      : [...indexPrefs.hidden, id];
    const order = indexPrefs.order.includes(id) ? indexPrefs.order : [...indexPrefs.order, id];
    setIndexPrefs({ order, hidden });
  };

  return (
    <div className="mx-auto max-w-[1560px] px-3 pb-10 pt-4 sm:px-5">
      {/* 顶栏 */}
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="font-serif text-[24px] font-bold tracking-tight text-ink">
          指数与 ETF 分钟监控
          <span className="text-gold-grad ml-3 align-middle text-[11px] font-semibold uppercase tracking-[0.3em]">Minute Watch</span>
        </h1>
        <span className="rounded-md bg-gold-soft px-2.5 py-1 text-xs font-medium text-gold-ink border border-gold-hair">正式行情</span>
        <span className={`rounded-md px-2.5 py-1 text-xs font-medium border ${isTradeTime ? 'bg-[#fdecea] text-up border-[#f3c8c4]' : 'bg-ivory-card text-ink-muted border-stone-300/70'}`}>
          {PHASE_LABEL[phase]}
        </span>
        <span className="num text-xs text-ink-muted">上海时间 {clockNow.hhmm.slice(0, 2)}:{clockNow.hhmm.slice(2, 4)}:{clockNow.hhmmss.slice(4, 6)}</span>
        <div className="ml-auto flex items-center gap-2">
          <button onClick={testAlert} className="inline-flex h-8 items-center rounded-md border border-stone-300/80 bg-ivory-card px-3 text-[13px] text-ink-soft hover:border-gold hover:text-gold-deep">
            测试提醒
          </button>
        </div>
      </header>
      <div className="hairline-gold mt-3" />

      {/* 顶部指数（单行横向滚动，可拖动/滑动查看更多；显示与顺序在「指数设置」调整） */}
      <section className="mt-4">
        <div className="mb-1.5 flex items-center justify-between">
          <h2 className="font-serif text-[15px] font-bold text-ink">
            全球指数
            <span className="ml-2 text-[11px] font-normal text-ink-muted">恒生科技/纳指为腾讯实时 · 纳指期货/日经/韩综为定时采集快照（收盘后定格）</span>
          </h2>
          <button
            onClick={() => setIdxMgrOpen(true)}
            className="inline-flex h-7 shrink-0 items-center rounded-md border border-stone-300/80 bg-ivory-card px-2.5 text-xs text-ink-soft hover:border-gold hover:text-gold-deep"
            title="调整指数显示/隐藏与排序"
          >
            ⚙ 指数设置{hiddenIndexCount > 0 ? `（已隐藏 ${hiddenIndexCount}）` : ''}
          </button>
        </div>
        <div className="flex snap-x gap-2.5 overflow-x-auto pb-1.5">
          {visibleIndexCards.map((card) => (
            <IndexCardView key={card.id} card={card} genText={indexGenText} />
          ))}
        </div>
      </section>

      {/* 市场概况 + 每日上涨家数 + 大盘成交额 + 大盘资金：四栏同高平齐；两个图表栏等宽（各占剩余一半） */}
      <div className="mt-3 grid items-stretch gap-3 xl:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)]">
        <article className="flex flex-col justify-between rounded-2xl border border-gold-hair/60 bg-ivory-card p-3 shadow-card">
          <div>
            <b className="text-[13px] text-ink">全A涨跌家数</b>
            <span className="ml-1.5 text-[11px] text-ink-muted">沪深京</span>
          </div>
          <div className="mt-1.5 flex items-end gap-5">
            <div>
              <div className="num text-[22px] font-semibold leading-none text-up">{breadth ? breadth.up : '—'}</div>
              <div className="mt-1 text-[11px] text-ink-muted">上涨</div>
            </div>
            <div>
              <div className="num text-[22px] font-semibold leading-none text-down">{breadth ? breadth.down : '—'}</div>
              <div className="mt-1 text-[11px] text-ink-muted">下跌</div>
            </div>
          </div>
          <div className="mt-1 text-[11px] text-ink-muted">
            {breadth ? `平/停牌 ${breadth.flat} 只 · 共 ${breadth.total} 只` : '等待采集…'}
          </div>
        </article>
        <section className="rounded-2xl border border-gold-hair/60 bg-ivory-card p-3 shadow-card">
          <div className="flex items-baseline justify-between gap-2">
            <b className="whitespace-nowrap text-[13px] text-ink">每日上涨家数</b>
            <span className="whitespace-nowrap text-[11px] text-ink-muted">近1月 · 22交易日</span>
          </div>
          {breadthHist ? <BreadthHistChart days={breadthHist.days} /> : (
            <p className="flex h-[44px] items-center justify-center text-xs text-ink-muted">等待首次采集（股池扫描顺带统计）</p>
          )}
        </section>
        <article className="flex flex-col justify-between rounded-2xl border border-gold-hair/60 bg-ivory-card p-3 shadow-card">
          <div>
            <b className="text-[13px] text-ink">大盘成交额</b>
            <span className="ml-1.5 text-[11px] text-ink-muted">沪+深</span>
          </div>
          <div className="num mt-1.5 text-[22px] font-semibold leading-none text-ink">
            {turnover ? (turnover.todayYi >= 10000 ? `${(turnover.todayYi / 10000).toFixed(2)}万亿` : `${turnover.todayYi.toFixed(0)}亿`) : '—'}
          </div>
          <div className="mt-1 text-[12px] font-medium">
            {(() => {
              const prevYi = turnover?.prevYi ?? null;
              if (turnover == null || prevYi == null || prevYi <= 0) return <span className="text-ink-muted">较昨日同期 —</span>;
              const delta = turnover.todayYi - prevYi;
              const pct = (delta / prevYi) * 100;
              const fmt = (v: number) => (Math.abs(v) >= 1000 || Math.abs(v) % 1 === 0 ? Math.abs(v).toFixed(0) : Math.abs(v).toFixed(1));
              const up = delta >= 0;
              return (
                <span className={up ? 'text-up' : 'text-down'}>
                  较昨日同期 {up ? '+' : '−'}{fmt(delta)}亿（{up ? '+' : '−'}{Math.abs(pct).toFixed(1)}%）
                </span>
              );
            })()}
          </div>
          <div className="mt-0.5 text-[11px] text-ink-muted">收盘后为较昨日全天</div>
        </article>
        <section className="rounded-2xl border border-gold-hair/60 bg-ivory-card p-3 shadow-card">
          <div className="flex items-center justify-between">
            <h2 className="font-serif text-[15px] font-bold text-ink">大盘资金 · 近 1 月</h2>
            <span className="num text-[10px] text-ink-muted">
              {flow ? `采集 ${flow.generatedAt.slice(5, 16)} · 成交额 沪+深综指 · 主力 沪+深成指` : '等待采集…'}
            </span>
          </div>
          {flow && flow.days.length >= 2 ? (
            <FlowChart days={flow.days} />
          ) : (
            <p className="py-4 text-center text-xs text-ink-muted">
              等待 Actions 首次采集（交易日盘中约每 10 分钟更新）
            </p>
          )}
        </section>
      </div>

      {/* 刷新控制 */}
      <div className="mt-3 flex flex-wrap items-center gap-2.5 rounded-xl border border-gold-hair/60 bg-ivory-card px-4 py-3 shadow-card">
        <label className="inline-flex items-center gap-1.5 text-[13px] text-ink-soft">
          <input type="checkbox" checked={settings.auto} onChange={(e) => { updateSettings({ auto: e.target.checked }); if (e.target.checked) dueRef.current = 0; }} className="h-3.5 w-3.5 rounded border-stone-300 accent-[#b08d57]" />
          自动刷新
        </label>
        <label className="inline-flex items-center gap-1 text-[13px] text-ink-soft">
          每
          <input
            type="number" min={1} max={60} defaultValue={settings.intervalSec}
            onBlur={(e) => applyInterval(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { applyInterval((e.target as HTMLInputElement).value); (e.target as HTMLInputElement).blur(); } }}
            className="num w-16 rounded-md border border-stone-300/80 bg-ivory-card px-2 py-1 text-[13px] outline-none focus:border-gold"
          />
          秒
        </label>
        <button onClick={() => void refresh(true)} disabled={fetchingRef.current} className="bg-gold-grad inline-flex h-8 items-center rounded-md px-3 text-[13px] font-medium text-white shadow-sm hover:brightness-105 disabled:opacity-60">
          ↻ 立即刷新
        </button>
        <button onClick={() => setAddOpen(true)} className="inline-flex h-8 items-center rounded-md border border-gold bg-gold-soft px-3 text-[13px] font-medium text-gold-deep hover:border-gold-deep">
          ＋ 添加指数 / ETF
        </button>
        {intervalMsg && <span className="text-xs text-up">{intervalMsg}</span>}
        <span className="num ml-auto text-xs text-ink-muted">
          {settings.auto ? `${countdown} 秒后更新` : '已暂停自动刷新（行情展示暂停，本页分钟监控随页面继续）'}
        </span>
      </div>

      {/* 数据状态 */}
      <div className="num mt-2 flex flex-wrap gap-x-5 gap-y-1 px-1 text-xs text-ink-muted">
        <span>行情源时间 <b className="text-ink-soft">{sourceTime}</b></span>
        <span>最近同步成功 <b className="text-ink-soft">{lastOkAt ? shanghaiClock(lastOkAt).hhmmss.replace(/(\d{2})(\d{2})(\d{2})/, '$1:$2:$3') : '—'}</b></span>
        <span>实际生效间隔 <b className="text-ink-soft">{actualInterval}</b></span>
        <span>
          数据状态{' '}
          <b className={connection === 'error' ? 'text-up' : dataStatus === '可能延迟' ? 'text-gold-deep' : 'text-ink-soft'}>{dataStatus}</b>
        </span>
        {errorMsg && <span className="text-up">原因：{errorMsg}</span>}
        {phase === 'lunch' && <span className="text-gold-deep">午间休市：不生成虚假分钟，13:00 起恢复判断</span>}
        {!settings.auto && <span className="text-gold-deep">自动刷新已关闭：本页为纯前端监控，页面打开期间分钟判断仍在运行（无独立后台通道）</span>}
      </div>

      {/* 主区：左侧统计+排行，右侧预警设置/记录上下并排（对齐参考稿布局） */}
      <div className="mt-3 grid gap-3 xl:grid-cols-[minmax(0,1fr)_330px]">
      <section className="overflow-hidden rounded-2xl border border-gold-hair/60 bg-ivory-card shadow-card">
      {/* 全局统计 */}
      <div className="grid grid-cols-2 gap-px border-b border-gold-hair/60 bg-gold-hair/60 md:grid-cols-4">
        {[
          { k: '监控标的', v: `${validCount}/${watch.length}`, u: '只（有效/总数）' },
          { k: '本分钟超阈值', v: String(overCount), u: '只', hot: overCount > 0 },
          { k: '当前阈值', v: fmtYi(engine.thresholdFen), u: '亿' },
          { k: '本分钟最高成交额', v: maxYi === null ? '—' : fmtYi(maxYi), u: maxYi === null ? '' : '亿' },
        ].map((s) => (
          <div key={s.k} className="bg-ivory-card px-4 py-3.5">
            <small className="text-xs text-ink-muted">{s.k}</small>
            <div className="num mt-1 text-[22px] font-semibold leading-none">
              <span className={s.hot ? 'text-up' : 'text-ink'}>{s.v}</span>
              <span className="ml-1.5 text-xs font-normal text-ink-muted">{s.u}</span>
            </div>
          </div>
        ))}
      </div>

      {/* 排行 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gold-hair/60 bg-[#faf7f0]/60 px-4 py-3">
          <h2 className="font-serif text-[16px] font-bold text-ink">成交额排行</h2>
          <div className="flex items-center gap-2">
            <input
              value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索名称或代码"
              className="h-8 w-40 rounded-md border border-stone-300/80 bg-ivory-card px-2 text-[13px] outline-none placeholder:text-stone-400 focus:border-gold"
            />
            <button
              onClick={() => setOnlyOver((v) => !v)}
              className={`h-8 rounded-md border px-3 text-[13px] ${onlyOver ? 'border-gold-deep bg-gold-soft font-medium text-gold-deep' : 'border-stone-300/80 bg-ivory-card text-ink-soft hover:border-gold'}`}
            >
              仅看超阈值
            </button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full whitespace-nowrap text-[13px]">
            <thead>
              <tr className="bg-[#faf7f0] text-right text-xs text-ink-muted">
                <th className="px-4 py-2.5 text-left font-normal">名称 / 代码</th>
                <th className="px-3 py-2.5 font-normal">近 15 交易分钟（亿）</th>
                {([
                  ['yesterday', '昨日成交', 'hidden md:table-cell'],
                  ['today', '今日成交', 'hidden md:table-cell'],
                  ['diff', '差额（环比）', 'hidden md:table-cell'],
                  ['prev', '上分钟', ''],
                  ['cur', '本分钟', ''],
                  ['progress', '阈值进度', ''],
                ] as [SortKey, string, string][]).map(([k, label, extra]) => (
                  <th
                    key={k}
                    onClick={() => toggleSort(k)}
                    className={`cursor-pointer select-none px-3 py-2.5 font-normal hover:text-gold-deep ${extra} ${sortKey === k ? 'text-gold-deep' : ''}`}
                    title="点击切换升/降序"
                  >
                    {sortKey === k ? `${label} ${sortDir === 'desc' ? '↓' : '↑'}` : label}
                  </th>
                ))}
                <th className="px-3 py-2.5 font-normal">状态</th>
                <th className="px-2 py-2.5 font-normal"> </th>
              </tr>
            </thead>
            <tbody className="num">
              {rows.map((r) => {
                const over = r.est !== null && r.est > engine.thresholdFen;
                const c = over ? '#b3403a' : '#b08d57';
                const pct = r.est !== null ? (r.est / engine.thresholdFen) * 100 : 0;
                return (
                  <tr key={r.inst.id} className="border-t border-[#f0e9dc] hover:bg-[#fffcf3]">
                    <td className="px-4 py-2.5 text-left">
                      <b className="font-semibold text-ink">{r.inst.name}</b>
                      <div className="text-xs text-ink-muted">
                        {r.inst.code} · {r.inst.market} · {r.inst.kind}
                        {r.inst.kind === '指数' && <span className="ml-1 text-gold-ink">（成分股合计口径）</span>}
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      <MinuteBars bars={r.chartBars} color={c} />
                    </td>
                    <td className="hidden px-3 py-2.5 text-right text-ink-soft md:table-cell">{fmtYi(r.yesterdayFen)}</td>
                    <td className="hidden px-3 py-2.5 text-right text-ink-soft md:table-cell">{fmtYi(r.todayFen)}</td>
                    <td className={`hidden px-3 py-2.5 text-right md:table-cell ${r.diffFen !== null && r.diffFen > 0 ? 'text-up' : r.diffFen !== null && r.diffFen < 0 ? 'text-down' : 'text-ink-soft'}`}>
                      {r.diffFen !== null ? `${r.diffFen > 0 ? '+' : ''}${fmtYi(r.diffFen)}${r.diffPct !== null ? ` · ${r.diffPct > 0 ? '+' : ''}${r.diffPct.toFixed(1)}%` : ''}` : '—'}
                    </td>
                    <td className="px-3 py-2.5 text-right text-ink-soft">{fmtYi(r.confirmedPrev)}</td>
                    <td className={`px-3 py-2.5 text-right ${over ? 'font-semibold text-up' : 'text-ink'}`}>
                      {r.est !== null ? (
                        <b className="text-[15px]">{fmtYi(r.est)}</b>
                      ) : (
                        <span className="text-xs text-ink-muted">{isTradeTime ? '等待分钟结束' : '—'}</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {r.est !== null ? (
                        <>
                          {+(pct.toFixed(1))}%
                          <div className="ml-auto mt-1 h-[5px] w-24 rounded bg-[#f1ebdf]">
                            <div className="h-full rounded" style={{ background: c, width: `${Math.min(100, pct)}%` }} />
                          </div>
                        </>
                      ) : '—'}
                    </td>
                    <td className={`px-3 py-2.5 text-right ${r.status === '已超阈值' ? 'font-medium text-up' : r.status === '可能延迟' ? 'text-gold-deep' : 'text-ink-muted'}`}>
                      <span className="rounded bg-[#faf4e7] px-2 py-1 text-xs" style={over ? { background: '#ffedeb', color: '#d44333' } : undefined}>{r.status}</span>
                    </td>
                    <td className="px-2 py-2.5 text-right">
                      <button onClick={() => removeInstrument(r.inst)} className="px-1 text-xs text-ink-muted hover:text-up" aria-label={`移除 ${r.inst.name}`}>移除</button>
                    </td>
                  </tr>
                );
              })}
              {rows.length === 0 && (
                <tr><td colSpan={10} className="px-4 py-8 text-center text-ink-muted">
                  {watch.length === 0 ? '监控列表为空，点击「添加指数 / ETF」加入标的' : '暂无匹配标的，可清除搜索或筛选'}
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
        <footer className="border-t border-[#f0e9dc] px-4 py-2.5 text-xs text-ink-muted">
          按单个标的自然分钟累计成交额排序 · 本分钟为盘中估算（快照当日累计做差，含 ≤{settings.intervalSec} 秒轮询间隙误差），分钟结束后以新浪 1 分钟线收盘确认值修正 · 差额环比 = 今日截至最新时刻累计 − 昨日同一时刻累计（非与昨日全天直接相比）
        </footer>
      </section>

      {/* 右侧：预警设置 + 预警记录（上下并排，记录栏自动撑满与左侧排行对齐） */}
      <div className="flex flex-col gap-3">
        <aside className="rounded-2xl border border-gold-hair/60 bg-ivory-card p-4 shadow-card">
          <h2 className="font-serif text-[16px] font-bold text-ink">预警设置</h2>
          <p className="mt-1 text-xs text-ink-muted">单个标的本分钟成交额严格大于阈值时提醒（等于不提醒）</p>
          <form className="mt-2.5 flex items-center gap-2" onSubmit={applyThreshold}>
            <input
              type="number" min={0.01} max={9999} step={0.01} value={thresholdInput}
              onChange={(e) => setThresholdInput(e.target.value)}
              className="num w-full rounded-md border border-stone-300/80 px-3 py-2 text-[18px] font-semibold outline-none focus:border-gold"
              aria-label="阈值（亿元）"
            />
            <span className="whitespace-nowrap text-[13px] text-ink-soft">亿元</span>
            <button className="bg-gold-grad inline-flex h-9 flex-none items-center rounded-md px-3 text-[13px] font-medium text-white">应用</button>
          </form>
          {thresholdMsg && <p className="mt-1 text-xs text-gold-deep">{thresholdMsg}</p>}
          <label className="mt-3 flex items-center justify-between text-[13px] text-ink-soft">
            声音提醒
            <input type="checkbox" checked={settings.sound} onChange={(e) => { activateAudio(); updateSettings({ sound: e.target.checked }); }} className="h-4 w-4 accent-[#b08d57]" />
          </label>
          <button onClick={toggleNotification} className="bg-gold-grad mt-3 w-full rounded-md py-2 text-[13px] font-medium text-white">
            {notifState === '已开启，可点击顶部「测试提醒」试听' ? '关闭浏览器通知' : '开启浏览器通知'}
          </button>
          <small className="mt-1.5 block text-xs leading-relaxed text-ink-muted">
            {notifState}。通知需浏览器授权；声音需先有一次点击交互激活。每标的每分钟最多提醒一次；多只同时触发合并为一条系统通知。本页为纯前端实现：关闭页面后无法接收通知。
          </small>
        </aside>

        <aside className="flex min-h-0 flex-1 flex-col rounded-2xl border border-gold-hair/60 bg-ivory-card p-4 shadow-card">
          <div className="flex items-center justify-between">
            <h2 className="font-serif text-[16px] font-bold text-ink">
              预警记录
              <span className="num ml-2 text-[12px] font-normal text-ink-muted">
                今日累计 <b className="text-gold-deep">{fmtYi(todayAlertFen)} 亿</b>
              </span>
            </h2>
            <button onClick={clearAlerts} className="text-xs text-ink-muted hover:text-up">清空</button>
          </div>
          {/* 固定约 12 条高度（单条约 74px），超出滚动；悬停滚轮 + 可拖动滚动条 */}
          <div className="num alerts-scroll mt-2 min-h-0 overflow-y-auto h-[890px] max-h-[890px]">
            {engine.allAlerts.length === 0 && <p className="py-6 text-center text-sm text-ink-muted">暂无预警。阈值以上首次出现时这里会出现记录。</p>}
            {engine.allAlerts.map((a) => (
              <article key={a.key} className="border-b border-[#f0e9dc] py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <b className="text-[13px] text-ink">{a.name} <span className="num text-ink-muted">{a.code}</span></b>
                  <b className="num text-[13px] text-up">{fmtYi(a.fen)} 亿</b>
                </div>
                <small className="num mt-0.5 block text-xs text-ink-muted">
                  {a.date.slice(4, 6)}-{a.date.slice(6, 8)} {a.minute} 分钟 · 阈值 {fmtYi(a.thresholdFen)} 亿 · {a.detectedAt.slice(11)} 检测
                </small>
                <small className="mt-0.5 block text-xs">
                  <span className={`rounded px-1.5 py-0.5 ${a.type === 'intraday' ? 'bg-[#ffedeb] text-[#d44333]' : a.type === 'confirm' ? 'bg-gold-soft text-gold-ink' : 'bg-stone-100 text-ink-muted'}`}>
                    {a.type === 'intraday' ? '盘中实时' : a.type === 'confirm' ? '分钟收盘确认' : '补报（仅记录）'}
                  </span>
                  <span className="ml-1.5 text-ink-muted">{a.source}</span>
                  {a.correctedNote && <span className="ml-1.5 text-gold-deep">{a.correctedNote}</span>}
                </small>
              </article>
            ))}
          </div>
        </aside>
      </div>
      </div>

      {/* 底部池子：高波急跌股（近10日振幅>40% 且 近2日跌幅>15%，剔 ST/退）*/}
      <PoolSection
        riskPool={riskPool}
        riskGenText={riskGenText}
        riskDataDate={riskDataDate}
        riskQuotes={riskQuotes}
        riskHits={riskHits}
        riskHitsByCode={riskHitsByCode}
        riskSeen={riskSeen}
        riskUnreadCount={riskUnreadCount}
        onMarkRead={markPoolRead}
        onMarkAllRead={markAllPoolRead}
        onClearRecords={clearRiskRecords}
      />

      {/* 边界说明 */}
      <footer className="mt-4 rounded-xl border border-stone-200 bg-ivory-card/70 px-4 py-3 text-xs leading-relaxed text-ink-muted">
        免费数据源与部署边界（如实标注）：行情来自腾讯 qt.gtimg.cn 公开快照与新浪公开分钟 K，均为免费接口，延迟与限流以源为准；法定节假日无法离线判定，以行情源日期为准；顶部指数仅作行情展示不参与预警，ETF 按基金自身成交额监控；本页部署于 GitHub Pages 静态托管，监控仅在本页打开时运行，关闭页面即停止——如需常驻后台监控，请在本机以本地服务方式运行（说明见 README）。底部高波急跌池：全 A 日 K 由 GitHub Actions 每 30 分钟服务端扫描（东财数据，腾讯兑底），池内最新价/今日涨跌为腾讯实时快照，其余指标为收盘后口径（盘中振幅/跌幅以最近收盘日为准）。
      </footer>

      {/* 添加对话框 */}
      {addOpen && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-[#21190455] p-4" onClick={() => setAddOpen(false)}>
          <div className="w-full max-w-md rounded-2xl border border-gold-hair bg-ivory-card p-5 shadow-lift" onClick={(e) => e.stopPropagation()}>
            <h2 className="font-serif text-[16px] font-bold text-ink">添加监控标的</h2>
            <p className="mt-1 text-xs text-ink-muted">按名称或代码搜索预设与常用 ETF；ETF 按基金自身成交额监控。顶部指数仅供行情展示，不开放预警。</p>
            <input
              autoFocus value={addQuery} onChange={(e) => { setAddQuery(e.target.value); setAddMsg(''); }}
              placeholder="搜索名称或代码，如 510300 / 科创"
              className="mt-2.5 w-full rounded-md border border-stone-300/80 px-3 py-2 text-[13px] outline-none focus:border-gold"
            />
            <div className="mt-2 max-h-56 overflow-y-auto rounded-lg border border-[#f0e9dc]">
              {candidates.map((c) => {
                const added = watch.some((w) => w.id === c.id);
                return (
                  <div key={c.id} className="flex items-center justify-between border-b border-[#f0e9dc] px-3 py-2 last:border-0">
                    <div className="text-[13px]">
                      <b className="text-ink">{c.name}</b>
                      <span className="num ml-1.5 text-xs text-ink-muted">{c.code} · {c.market} · {c.kind}</span>
                    </div>
                    <button
                      disabled={added}
                      onClick={() => addInstrument(c)}
                      className={`rounded-md px-2.5 py-1 text-xs ${added ? 'cursor-not-allowed bg-stone-100 text-ink-muted' : 'bg-gold-soft text-gold-deep hover:bg-gold hover:text-white'}`}
                    >
                      {added ? '已在列表' : '添加'}
                    </button>
                  </div>
                );
              })}
              {candidates.length === 0 && <p className="px-3 py-4 text-center text-xs text-ink-muted">无匹配候选，可用下方自定义录入</p>}
            </div>
            <div className="mt-3 grid grid-cols-[auto_1fr_1fr_auto] items-center gap-2">
              <span className="rounded-md border border-stone-300/80 bg-stone-50 px-2 py-1.5 text-[13px] text-ink-soft">ETF</span>
              <input value={customCode} onChange={(e) => setCustomCode(e.target.value)} placeholder="6 位代码" maxLength={6} className="num rounded-md border border-stone-300/80 px-2 py-1.5 text-[13px]" />
              <input value={customName} onChange={(e) => setCustomName(e.target.value)} placeholder="名称" maxLength={18} className="rounded-md border border-stone-300/80 px-2 py-1.5 text-[13px]" />
              <button onClick={addCustom} className="rounded-md border border-gold bg-gold-soft px-3 py-1.5 text-[13px] text-gold-deep">录入</button>
            </div>
            {customMetaMsg && <p className="mt-1.5 text-xs text-gold-deep">{customMetaMsg}</p>}
            {addMsg && <p className="mt-1.5 text-xs text-up">{addMsg}</p>}
            <div className="mt-3 flex justify-end">
              <button onClick={() => setAddOpen(false)} className="rounded-md border border-stone-300/80 px-4 py-1.5 text-[13px] text-ink-soft">关闭</button>
            </div>
          </div>
        </div>
      )}

      {/* 指数设置弹窗 */}
      {idxMgrOpen && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-[#21190455] p-4" onClick={() => setIdxMgrOpen(false)}>
          <div className="w-full max-w-md rounded-2xl border border-gold-hair bg-ivory-card p-5 shadow-lift" onClick={(e) => e.stopPropagation()}>
            <h2 className="font-serif text-[16px] font-bold text-ink">指数卡显示与排序</h2>
            <p className="mt-1 text-xs text-ink-muted">勾选控制显示/隐藏，↑↓ 调整显示顺序；保存在本机浏览器。</p>
            <div className="mt-2.5 max-h-72 overflow-y-auto rounded-lg border border-[#f0e9dc]">
              {mgmtIndexCards.map((c, i) => (
                <div key={c.id} className="flex items-center justify-between border-b border-[#f0e9dc] px-3 py-2 last:border-0">
                  <label className="flex cursor-pointer items-center gap-2 text-[13px]">
                    <input
                      type="checkbox" checked={!indexPrefs.hidden.includes(c.id)}
                      onChange={() => toggleIndexCard(c.id)}
                      className="h-3.5 w-3.5 rounded border-stone-300 accent-[#b08d57]"
                    />
                    <b className="text-ink">{c.name}</b>
                    <span className="text-xs text-ink-muted">{c.badge}</span>
                  </label>
                  <span className="flex items-center gap-1">
                    <button
                      onClick={() => moveIndexCard(c.id, -1)} disabled={i === 0}
                      className="rounded border border-stone-300/80 px-2 py-0.5 text-xs text-ink-soft hover:border-gold hover:text-gold-deep disabled:opacity-30"
                      aria-label={`上移 ${c.name}`}
                    >↑</button>
                    <button
                      onClick={() => moveIndexCard(c.id, 1)} disabled={i === mgmtIndexCards.length - 1}
                      className="rounded border border-stone-300/80 px-2 py-0.5 text-xs text-ink-soft hover:border-gold hover:text-gold-deep disabled:opacity-30"
                      aria-label={`下移 ${c.name}`}
                    >↓</button>
                  </span>
                </div>
              ))}
            </div>
            <div className="mt-3 flex justify-end gap-2">
              <button
                onClick={() => setIndexPrefs({ order: [], hidden: [] })}
                className="rounded-md border border-stone-300/80 px-3 py-1.5 text-[13px] text-ink-soft hover:border-gold"
              >恢复默认</button>
              <button onClick={() => setIdxMgrOpen(false)} className="bg-gold-grad rounded-md px-4 py-1.5 text-[13px] font-medium text-white">完成</button>
            </div>
          </div>
        </div>
      )}

      {/* 页内弹窗 */}
      {toast && (
        <div role="alert" className="fixed right-4 top-16 z-50 max-w-[92%] whitespace-pre-line rounded-xl border-l-4 border-[#ff7663] bg-[#342d21] px-5 py-4 text-[13px] leading-relaxed text-white shadow-lift">
          <b>{toast.title}</b>
          <div className="num mt-1">{toast.body}</div>
        </div>
      )}
    </div>
  );
}

/* ---------- 近 15 分钟柱图（含当前未结束分钟） ---------- */

/** 快照时刻 → 环比参照分钟：午休按上午收盘 11:29，收盘后按全天 14:59，交易中用所在分钟 */
function refMinuteOfQuote(timeStr: string): string | null {
  if (timeStr.length < 12) return null;
  const hhmm = `${timeStr.slice(8, 10)}:${timeStr.slice(10, 12)}`;
  const m = minuteStartFromTimeStr(timeStr);
  if (m) return m;
  if (hhmm >= '11:30' && hhmm <= '12:59') return '11:29';
  if (hhmm > '14:59') return '14:59';
  return null;
}
function MinuteBars({ bars, color }: { bars: { minute: string; fen: number }[]; color: string }) {
  if (bars.length === 0) return <span className="text-xs text-ink-muted">—</span>;
  const max = Math.max(...bars.map((b) => b.fen), 1);
  return (
    <svg width={15 * 8} height={30} className="inline-block">
      {bars.map((b, i) => {
        const h = Math.max(2, (b.fen / max) * 28);
        return (
          <rect key={b.minute} x={i * 8} y={29 - h} width={5} height={h} rx={1.5} fill={color} opacity={i === bars.length - 1 ? 1 : 0.42}>
            <title>{`${b.minute} 分钟 · ${fmtYi(b.fen)} 亿`}</title>
          </rect>
        );
      })}
    </svg>
  );
}

/** 腾讯快照时间 → 日期 + HH:mm:ss；兼容 yyyyMMddHHmmss 与 yyyy[-/]MM[-/]dd HH:mm:ss */
function fmtQuoteTime(t: string): { date: string; time: string } | null {
  const m = t.match(/^(\d{4})[-/](\d{2})[-/](\d{2})(?: (\d{2}:\d{2}:\d{2}))?$/);
  if (m) return { date: `${m[1]}-${m[2]}-${m[3]}`, time: m[4] ?? '' };
  if (/^\d{14}$/.test(t)) {
    return {
      date: `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`,
      time: `${t.slice(8, 10)}:${t.slice(10, 12)}:${t.slice(12, 14)}`,
    };
  }
  return null;
}

/* ---------- 顶部指数卡 ---------- */

export interface IndexCardData {
  id: string;
  name: string;
  badge: string; // 市场（沪市/深市/港股/美股/日本/韩国）
  price: number | null;
  prevClose: number;
  pct: number;
  chg: number;
  timeText: string | null;
  spark: number[] | null;
  stat: { open: number; high: number; low: number } | null;
}

function IndexCardView({ card, genText }: { card: IndexCardData; genText: string | null }) {
  const has = card.price !== null && isFinite(card.price) && card.prevClose > 0;
  const up = has ? (card.price as number) >= card.prevClose : true;
  const color = !has ? 'text-ink-muted' : up ? 'text-up' : 'text-down';
  const line = card.spark ? miniLine(card.spark) : null;
  const f2 = (v: number) => (isFinite(v) ? v.toFixed(2) : '—');
  return (
    <article className="relative h-[118px] w-[178px] shrink-0 snap-start overflow-hidden rounded-2xl border border-gold-hair/60 bg-ivory-card p-3 shadow-card">
      {/* 第一行：名称 + 行情时间 */}
      <div className="flex items-baseline justify-between gap-1">
        <b className="whitespace-nowrap text-[13.5px] text-ink">{card.name}</b>
        <span className="num whitespace-nowrap text-[9.5px] text-ink-muted">
          {!has ? (genText ? `采集 ${genText}` : '等待…') : card.timeText ? card.timeText : ''}
        </span>
      </div>
      {/* 第二行：价格 */}
      <div className={`num mt-1.5 whitespace-nowrap text-[20px] font-semibold leading-none ${color}`}>
        {has ? (card.price as number).toFixed(2) : '—'}
      </div>
      {/* 第三行：涨跌额 · 涨跌幅 */}
      <div className={`num mt-1 whitespace-nowrap text-[11.5px] leading-none ${color}`}>
        {has ? `${up ? '+' : ''}${f2(card.chg)} · ${up ? '+' : ''}${card.pct.toFixed(2)}%` : '—'}
      </div>
      {/* 第四行：分时走势全宽置底；无分钟线的快照指数用 开/高/低 */}
      {line ? (
        <svg viewBox="0 0 120 40" className="absolute bottom-2 left-3 h-[32px] w-[calc(100%-24px)]" preserveAspectRatio="none">
          <polyline points={line} fill="none" stroke={up ? '#b3403a' : '#1f7a58'} strokeWidth="2" />
        </svg>
      ) : card.stat ? (
        <div className="num absolute bottom-2 left-3 right-3 flex justify-between text-[9.5px] leading-none text-ink-muted">
          <span>开 {f2(card.stat.open)}</span>
          <span>高 {f2(card.stat.high)}</span>
          <span>低 {f2(card.stat.low)}</span>
        </div>
      ) : null}
    </article>
  );
}

/* ---------- 大盘资金流图（上：近 1 月日成交额；下：主力净流入，悬停看当日明细） ---------- */

function FlowChart({ days }: { days: FlowDay[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const recent = days.slice(-22);
  const { maxTurnover } = flowScale(recent);
  const n = recent.length;
  const W = 1000;
  const gap = n > 12 ? 6 : 10;
  const bw = (W - (n + 1) * gap) / n;
  const fmtYi = (v: number) => v.toFixed(0);
  // 成交总额用万亿口径（≥1万亿 → 1.22万亿 / 3.2万亿；不足 1 万亿 → 7300亿）
  const fmtWan = (v: number) =>
    v >= 10000 ? `${parseFloat((v / 10000).toFixed(2))}万亿` : `${parseFloat(v.toFixed(0))}亿`;
  const hovered = hover !== null ? recent[hover] : null;
  // 悬停点的横向位置（百分比，供 tooltip 定位）
  const tipLeft = hover !== null ? ((gap + hover * (bw + gap)) + bw / 2) / W * 100 : 0;
  return (
    <div className="relative mt-1.5" onMouseLeave={() => setHover(null)}>
      {/* 上：成交额（柱状图，金色）——高度减半 */}
      <div className="flex items-center gap-2">
        <small className="w-[86px] shrink-0 text-[11px] text-ink-muted">成交总额（亿）</small>
        <svg viewBox={`0 0 ${W} 60`} className="h-[26px] w-full" preserveAspectRatio="none">
          {recent.map((d, i) => {
            const h = Math.max(2, (d.turnoverYi / maxTurnover) * 58);
            const x = gap + i * (bw + gap);
            return (
              <rect
                key={d.date} x={x} y={60 - h} width={bw} height={h} rx={2}
                fill="#b08d57" opacity={hover === null || hover === i ? 1 : 0.35}
                onMouseEnter={() => setHover(i)}
              >
                <title>{`${d.date} 成交 ${fmtWan(d.turnoverYi)}`}</title>
              </rect>
            );
          })}
        </svg>
      </div>
      {/* 下：主力净流入（逐日数字，红+/绿-，亿口径；百分比定位与上方柱图对齐）——高度减半 */}
      <div className="mt-0.5 flex items-center gap-2">
        <small className="w-[86px] shrink-0 text-[11px] text-ink-muted">主力净流入（亿）</small>
        <div className="relative h-[16px] w-full">
          {recent.map((d, i) => {
            const x = gap + i * (bw + gap);
            const v = d.mainNetYi;
            return (
              <div
                key={d.date}
                className="absolute inset-y-0 flex cursor-default items-center justify-center overflow-visible transition-opacity"
                style={{ left: `${(x / W) * 100}%`, width: `${(bw / W) * 100}%`, opacity: hover === null || hover === i ? 1 : 0.35 }}
                onMouseEnter={() => setHover(i)}
                title={v === null ? `${d.date} 主力净流入 —` : `${d.date} 主力净流入 ${v >= 0 ? '+' : ''}${fmtYi(v)} 亿`}
              >
                {v === null ? (
                  <span className="num text-[8px] leading-none text-ink-muted">—</span>
                ) : (
                  <span className={`num whitespace-nowrap text-[8px] font-medium leading-none tracking-tight ${v >= 0 ? 'text-up' : 'text-down'}`}>
                    {v >= 0 ? '+' : '−'}{Math.abs(v) >= 100 ? Math.round(Math.abs(v)) : parseFloat(Math.abs(v).toFixed(1))}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
      {/* 悬停明细（不占位，悬停时以浮层显示，避免底部留白） */}
      {hovered && (
        <div
          className="pointer-events-none absolute -top-1 z-10 -translate-x-1/2 whitespace-nowrap rounded-lg border border-gold-hair bg-[#342d21] px-2.5 py-1.5 text-[11px] leading-tight text-white shadow-lift"
          style={{ left: `${Math.min(92, Math.max(8, tipLeft))}%` }}
        >
          <b>{hovered.date}</b><br />
          成交 {fmtWan(hovered.turnoverYi)}<br />
          主力净流入 {hovered.mainNetYi === null ? '—' : `${hovered.mainNetYi >= 0 ? '+' : ''}${fmtYi(hovered.mainNetYi)} 亿`}
        </div>
      )}
    </div>
  );
}

/** 近1月每日上涨家数柱状图（红=上涨家数为主，悬停看当日明细；与 FlowChart 同风格） */
function BreadthHistChart({ days }: { days: { date: string; up: number; down: number; flat: number }[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const recent = days.slice(-22);
  if (recent.length === 0) return null;
  const max = Math.max(...recent.map((d) => Math.max(d.up, d.down)), 1);
  const n = recent.length;
  const W = 1000;
  const gap = n > 12 ? 5 : 8;
  const bw = (W - (n + 1) * gap) / n;
  const H = 44;
  const hovered = hover !== null ? recent[hover] : null;
  const fmtDate = (d: string) => `${d.slice(4, 6)}-${d.slice(6, 8)}`;
  // 多数日上涨（up>down）画红柱，多数日下跌画绿柱，一眼看多空分布
  return (
    <div className="relative mt-1.5" onMouseLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-[44px] w-full" preserveAspectRatio="none">
        {/* 半高参考线：涨跌各半的分界 */}
        <line x1={0} x2={W} y1={H / 2} y2={H / 2} stroke="#e8dfc9" strokeWidth="1" strokeDasharray="4 4" />
        {recent.map((d, i) => {
          const x = gap + i * (bw + gap);
          const majorityUp = d.up >= d.down;
          const value = d.up;
          const h = Math.max(2, (value / max) * (H - 4));
          return (
            <rect
              key={d.date} x={x} y={H - h} width={bw} height={h} rx={2}
              fill={majorityUp ? '#b3403a' : '#1f7a58'}
              opacity={hover === null || hover === i ? 1 : 0.35}
              onMouseEnter={() => setHover(i)}
            >
              <title>{`${fmtDate(d.date)} 上涨 ${d.up} · 下跌 ${d.down} · 平 ${d.flat}`}</title>
            </rect>
          );
        })}
      </svg>
      <div className="num mt-0.5 flex justify-between text-[9px] leading-none text-ink-muted">
        <span>{fmtDate(recent[0].date)}</span>
        <span className={hovered ? 'text-gold-deep' : ''}>
          {hovered ? `${fmtDate(hovered.date)} 涨 ${hovered.up} / 跌 ${hovered.down}` : '柱高=当日上涨家数 · 悬停看明细'}
        </span>
        <span>{fmtDate(recent[recent.length - 1].date)}</span>
      </div>
    </div>
  );
}

/** 指数分时迷你线（真实分钟收盘价序列，缺口不补点） */
function miniLine(values: number[]): string | null {
  if (values.length < 2) return null;
  const lo = Math.min(...values);
  const range = Math.max(...values) - lo || 1;
  return values.map((v, i) => `${(i / (values.length - 1)) * 118 + 1},${38 - 34 * ((v - lo) / range)}`).join(' ');
}

/* ---------- 高波急跌池（底部） ---------- */

interface PoolSectionProps {
  riskPool: RiskPoolFile | null;
  riskGenText: string | null;
  riskDataDate: string | null;
  riskQuotes: Record<string, RiskPoolQuote>;
  riskHits: RiskHitRecord[];
  riskHitsByCode: Map<string, RiskHitRecord>;
  riskSeen: Record<string, string>;
  riskUnreadCount: number;
  onMarkRead: (code: string, date: string) => void;
  onMarkAllRead: () => void;
  onClearRecords: () => void;
}

function PoolSection(p: PoolSectionProps) {
  const { riskPool } = p;
  const hits = riskPool?.hits ?? [];
  const c = riskPool?.criteria;
  const fmtDate = (d: string | null) => (d && d.length === 8 ? `${d.slice(4, 6)}-${d.slice(6, 8)}` : '—');
  return (
    <section className="mt-3 overflow-hidden rounded-2xl border border-gold-hair/60 bg-ivory-card shadow-card">
      {/* 池头：标题 + 口径 + 采集状态 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-gold-hair/60 bg-[#faf7f0]/60 px-4 py-3">
        <h2 className="font-serif text-[16px] font-bold text-ink">
          高波急跌池
          <span className="ml-2 text-[11px] font-normal text-ink-muted">Risk Pool</span>
        </h2>
        <span className="rounded-md bg-[#ffedeb] px-2 py-0.5 text-[11px] font-medium text-[#d44333] border border-[#f3c8c4]">
          近{c?.amplitudeWindow ?? 10}日振幅&gt;{c?.amplitudePct ?? 40}% 且 近{c?.dropWindow ?? 2}日跌幅&gt;{c?.dropPct ?? 15}% · 剔 ST/退
        </span>
        <span className="num text-[11px] text-ink-muted">
          {riskPool
            ? `全A扫描 ${riskPool.scanned.evaluated}/${riskPool.scanned.total} 只（剔ST ${riskPool.scanned.stRemoved}） · 数据日 ${fmtDate(riskPool.dataDate)} · 采集 ${p.riskGenText ?? '—'}`
            : '等待 Actions 首次采集（交易日 09:15–15:00 每 30 分钟）'}
        </span>
        <span className="ml-auto inline-flex items-center gap-2.5">
          <span className="num text-[11px] text-ink-muted">池内 <b className="text-gold-deep">{hits.length}</b> 只 · 今日记录 <b className="text-gold-deep">{p.riskHits.filter((r) => riskPool && r.date === (riskPool.dataDate ?? '')).length}</b> 条</span>
          {p.riskUnreadCount > 0 && (
            <button
              onClick={p.onMarkAllRead}
              className="rounded-md border border-gold bg-gold-soft px-2.5 py-1 text-xs font-medium text-gold-deep hover:border-gold-deep"
            >
              全部标为已读（{p.riskUnreadCount}）
            </button>
          )}
        </span>
      </div>

      {riskPool === null ? (
        <p className="py-8 text-center text-sm text-ink-muted">
          等待首次采集完成。全 A 约 5400 只需逐只取日 K 计算，单轮约 5–15 分钟；完成后本池自动出现。
        </p>
      ) : hits.length === 0 ? (
        <p className="py-8 text-center text-sm text-ink-muted">
          当前无个股同时满足「近10日振幅&gt;40% 且 近2日跌幅&gt;15%」（数据日 {fmtDate(riskPool.dataDate)}，已扫 {riskPool.scanned.evaluated} 只）。
        </p>
      ) : (
        <div className="grid gap-0 lg:grid-cols-[minmax(0,1fr)_330px]">
          {/* 左：池内个股表 —— 高度基准：12 行内容 + 吸附表头（行高不足时撑到 12 行，超出悬停滚动）。
              记录栏用同款 max-h 跟随，两栏平齐不依赖固定像素 */}
          <div className="alerts-scroll h-[819px] overflow-hidden hover:overflow-auto lg:border-r border-gold-hair/40">
            <table className="w-full whitespace-nowrap text-[13px]">
              <thead className="sticky top-0 z-10 bg-[#faf7f0] shadow-[inset_0_-1px_0_#f0e9dc]">
                <tr className="text-right text-xs text-ink-muted">
                  <th className="px-4 py-2.5 text-left font-normal">股票</th>
                  <th className="px-3 py-2.5 font-normal">最新价</th>
                  <th className="px-3 py-2.5 font-normal">今日涨跌</th>
                  <th className="px-3 py-2.5 font-normal">近10日振幅</th>
                  <th className="px-3 py-2.5 font-normal">近2日跌幅</th>
                  <th className="px-3 py-2.5 font-normal">首见时间</th>
                  <th className="px-3 py-2.5 font-normal"> </th>
                </tr>
              </thead>
              <tbody className="num">
                {hits.map((h) => {
                  const q = p.riskQuotes[h.code] ?? null;
                  const rec = p.riskHitsByCode.get(h.code);
                  const unread = rec && p.riskDataDate !== null && rec.date === p.riskDataDate && (p.riskSeen[h.code] ?? '') !== p.riskDataDate;
                  return (
                    <tr key={h.code} className={`border-t border-[#f0e9dc] ${unread ? 'bg-[#fff8f0]' : 'hover:bg-[#fffcf3]'}`}>
                      <td className="px-4 py-2.5 text-left">
                        <b className="font-semibold text-ink">
                          {unread && <span className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-[#d44333] align-middle" aria-label="新" />}
                          {h.name}
                        </b>
                        <div className="text-xs text-ink-muted">{h.code} · {h.market === 'SH' ? '沪' : '深'}</div>
                      </td>
                      <td className="px-3 py-2.5 text-right text-ink">{q ? q.price.toFixed(2) : <span className="text-ink-muted">—</span>}</td>
                      <td className={`px-3 py-2.5 text-right ${q ? (q.pct > 0 ? 'text-up' : q.pct < 0 ? 'text-down' : 'text-ink-muted') : 'text-ink-muted'}`}>
                        {q ? `${q.pct > 0 ? '+' : ''}${q.pct.toFixed(2)}%` : '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right font-medium text-gold-deep">+{h.amp10.toFixed(1)}%</td>
                      <td className="px-3 py-2.5 text-right font-semibold text-down">−{h.drop2.toFixed(1)}%</td>
                      <td className="px-3 py-2.5 text-right text-xs text-ink-muted">
                        {rec ? rec.detectedAt.slice(5, 16) : '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        {unread && rec && (
                          <button
                            onClick={() => p.onMarkRead(h.code, rec.date)}
                            className="rounded border border-stone-300/80 px-1.5 py-0.5 text-xs text-ink-soft hover:border-gold hover:text-gold-deep"
                          >
                            标已读
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* 右：当日监测记录 —— 高度跟随左列表格（同基准），内容不足即止，超出悬停滚动 */}
          <div className="flex h-[819px] min-h-0 flex-col bg-[#fcfaf5]">
            <div className="flex items-center justify-between border-b border-gold-hair/40 px-4 py-2.5">
              <b className="text-[13px] text-ink">监测记录</b>
              <span className="flex items-center gap-2">
                <span className="text-[11px] text-ink-muted">当日一股一条 · 悬停滚动</span>
                <button onClick={p.onClearRecords} className="text-xs text-ink-muted hover:text-up">清空</button>
              </span>
            </div>
            <div className="alerts-scroll min-h-0 flex-1 overflow-hidden px-4 hover:overflow-y-auto">
              {(() => {
                const date = p.riskDataDate;
                const todays = date !== null ? p.riskHits.filter((r) => r.date === date) : [];
                if (todays.length === 0) {
                  return <p className="py-6 text-center text-xs text-ink-muted">今日暂无记录；池内个股首次被扫出时这里会记一条。</p>;
                }
                return todays.map((r) => (
                  <article key={r.key} className="border-b border-[#f0e9dc] py-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <b className="text-[13px] text-ink">{r.name} <span className="num text-ink-muted">{r.code}</span></b>
                      <b className="num text-[13px] text-down">−{r.drop2.toFixed(1)}%</b>
                    </div>
                    <small className="num mt-0.5 block text-xs text-ink-muted">
                      {r.date.slice(4, 6)}-{r.date.slice(6, 8)} · 振幅 +{r.amp10.toFixed(1)}% · {r.detectedAt.slice(11)} 首见
                    </small>
                    <small className="mt-0.5 block text-xs">
                      <span className="rounded bg-gold-soft px-1.5 py-0.5 text-gold-ink">30分钟快照</span>
                      <span className="ml-1.5 text-ink-muted">{r.source}</span>
                    </small>
                  </article>
                ));
              })()}
            </div>
          </div>
        </div>
      )}
      <footer className="border-t border-[#f0e9dc] px-4 py-2.5 text-xs text-ink-muted">
        口径：振幅 = 近10个交易日区间最高价/区间最低价 − 1；跌幅 = 1 − 最新收盘/2个交易日前收盘（均前复权，剔除ST/*ST/退市整理股）。盘中扫描时「最新收盘」为上一交易日，当日新跌不会在盘中提前入选，收盘后下一轮快照覆盖。池表与监测记录同高（约12行），鼠标移入列表区域即可上下滚动。
      </footer>
    </section>
  );
}
