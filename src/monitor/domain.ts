/**
 * 分钟监控领域逻辑 —— 纯函数 + 引擎，零 DOM、零网络。
 *
 * 口径约定（与 Cursor 接入说明 v3.0 对齐）：
 * - 上海时区自然分钟，分钟标签统一用「起始时刻」（09:30 = 09:30:00–09:30:59）。
 * - 新浪 1 分钟 K 的 day 是结束时刻标签（09:31 = 09:30 这一分钟），读取时转换为起始标签。
 * - 金额一律用整数「分」参与判断：1 亿元 = 1e10 分。比较用原始精度。
 * - 预警条件：本分钟累计成交额严格大于阈值（等于不报）。
 * - 去重键：instrument.id + trading_date + minute_start，阈值与数据源不进入键。
 * - 盘中估算路径：当日累计做差，基准 = 上一分钟末观测值（要求分钟连续，否则标记无基准不判断）。
 *   收盘确认路径：新浪 1 分钟线最终值修正估算并补发漏报。
 */

export const YI_FEN = 1e10;
export const CONFIRM_GRACE_SEC = 90;

export type Kind = 'ETF' | '指数';

export interface Instrument {
  id: string;        // 规范标识 SZ:ETF:159915
  tcode: string;     // sz159915
  code: string;
  name: string;
  market: '沪市' | '深市' | '港股' | '美股' | '海外';
  kind: Kind;
}

export interface SnapshotInput {
  amountWan: number;   // 当日累计成交额（万元，腾讯字段 37）
  timeStr: string;     // yyyyMMddHHmmss
  price: number;
  prevClose: number;
  pct: number;
}

export interface BarInput {
  date: string;        // yyyyMMdd
  minute: string;      // 起始标签 HH:mm
  fen: number;
  close: number;
}

export interface AlertRecord {
  key: string;         // id|date|minute
  instId: string;
  name: string;
  code: string;
  date: string;
  minute: string;
  fen: number;
  thresholdFen: number;
  type: 'intraday' | 'confirm' | 'late';
  detectedAt: string;  // yyyy-MM-dd HH:mm:ss（上海）
  source: string;
  correctedFen?: number;
  correctedNote?: string;
}

/* ---------------- 换算 ---------------- */

export function wanToFen(wan: number): number {
  return Math.round(wan * 1e6);
}
export function yuanToFen(yuan: number): number {
  return Math.round(yuan * 100);
}
export function fenToYi(fen: number): number {
  return fen / YI_FEN;
}
export function yiToFen(yi: number): number {
  return Math.round(yi * YI_FEN);
}

/* ---------------- 上海时区 / 交易时段 ---------------- */

export interface Clock { date: string; hhmm: string; hhmmss: string }

export function shanghaiClock(now: Date): Clock {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return {
    date: `${parts.year}${parts.month}${parts.day}`,
    hhmm: `${hour}${parts.minute}`,
    hhmmss: `${hour}${parts.minute}${parts.second}`,
  };
}

export function clockSec(clock: Clock): number {
  return (
    Number(clock.hhmm.slice(0, 2)) * 3600 +
    Number(clock.hhmm.slice(2, 4)) * 60 +
    Number(clock.hhmmss.slice(4, 6))
  );
}

export type Phase = 'pre' | 'am' | 'lunch' | 'pm' | 'closed';

export function phaseOf(clock: Clock): Phase {
  const wd = new Date(
    Number(clock.date.slice(0, 4)),
    Number(clock.date.slice(4, 6)) - 1,
    Number(clock.date.slice(6, 8)),
  ).getDay();
  if (wd === 0 || wd === 6) return 'closed';
  if (clock.hhmm >= '0930' && clock.hhmm <= '1129') return 'am';
  if (clock.hhmm >= '1130' && clock.hhmm <= '1259') return 'lunch';
  if (clock.hhmm >= '1300' && clock.hhmm <= '1459') return 'pm';
  return clock.hhmm < '0930' ? 'pre' : 'closed';
}

/** 当前正在进行的交易分钟起始标签（HH:mm，与分钟线标签同格式）；非交易时段 null */
export function currentMinuteStart(clock: Clock): string | null {
  const m = (lo: string, hi: string): string | null =>
    clock.hhmm >= lo && clock.hhmm <= hi ? `${clock.hhmm.slice(0, 2)}:${clock.hhmm.slice(2, 4)}` : null;
  return m('0930', '1129') ?? m('1300', '1459');
}

/** 新浪分钟 K 结束标签 → 起始标签；无法映射返回 null */
export function barEndToStart(endHhmm: string): string | null {
  if (endHhmm === '11:30') return '11:29';
  if (endHhmm === '15:00') return '14:59';
  if (endHhmm > '09:31' && endHhmm <= '11:30') return shiftMinute(endHhmm, -1);
  if (endHhmm > '13:01' && endHhmm <= '15:00') return shiftMinute(endHhmm, -1);
  if (endHhmm === '09:31') return '09:30';
  if (endHhmm === '13:01') return '13:00';
  return null;
}

export function shiftMinute(hhmm: string, delta: number): string {
  const [h, m] = hhmm.split(':').map(Number);
  const t = h * 60 + m + delta;
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

/** 分钟结束的当天秒数 */
export function minuteEndSecOf(startHhmm: string): number {
  const [h, m] = startHhmm.split(':').map(Number);
  return h * 3600 + m * 60 + 60;
}

/** 下一交易分钟起始标签；14:59 之后（收盘）返回 null；11:29 的下一分钟是 13:00 */
export function nextTradingMinute(startHhmm: string): string | null {
  if (startHhmm === '11:29') return '13:00';
  if (startHhmm === '14:59') return null;
  return shiftMinute(startHhmm, 1);
}

/** 上一交易分钟起始标签；09:30 的上一分钟不存在返回 null；13:00 的上一分钟是 11:29 */
export function prevTradingMinute(startHhmm: string): string | null {
  if (startHhmm === '09:30') return null;
  if (startHhmm === '13:00') return '11:29';
  return shiftMinute(startHhmm, -1);
}

/** 快照行情时间 → 分钟起始标签；非交易时间/解析失败 null */
export function minuteStartFromTimeStr(timeStr: string): string | null {
  if (timeStr.length < 12) return null;
  const hhmm = `${timeStr.slice(8, 10)}:${timeStr.slice(10, 12)}`;
  if (hhmm >= '09:30' && hhmm <= '11:29') return hhmm;
  if (hhmm >= '13:00' && hhmm <= '14:59') return hhmm;
  return null;
}

export function dedupKey(instId: string, date: string, minute: string): string {
  return `${instId}|${date}|${minute}`;
}

export function nowShanghaiStr(now: Date): string {
  const c = shanghaiClock(now);
  return `${c.date.slice(0, 4)}-${c.date.slice(4, 6)}-${c.date.slice(6, 8)} ${c.hhmm.slice(0, 2)}:${c.hhmm.slice(2, 4)}:${c.hhmmss.slice(4, 6)}`;
}

/* ---------------- 引擎 ---------------- */

export interface Runtime {
  inst: Instrument;
  quote: SnapshotInput | null;
  date: string | null;
  minute: string | null;         // 当前分钟起始标签
  baselineFen: number | null;    // 当前分钟基准（上一分钟末观测的当日累计，分）
  estFen: number | null;         // 盘中估算（分）
  bars: Map<string, number>;     // 已确认分钟成交额（分），键=起始标签（今日）
  closes: Map<string, number>;   // 分钟收盘价（分时线）
  history: Map<string, Map<string, number>>; // 跨日分钟成交额：date → minute → 分（resetDay 不清除，供昨日环比）
  alerted: Set<string>;          // 已发预警的分钟
  intradayRecs: Map<string, AlertRecord>; // 盘中触发的记录（供修正）
  pendingConfirm: Map<string, number>;    // 待收盘确认分钟 → 结束秒数
  lastCumFen: number | null;     // 最近一次观测的当日累计（分）
  lastMinute: string | null;     // 最近一次观测所属分钟
  lastQuoteAt: number;
  stale: boolean;                // 超过 2×预期周期无可信更新
}

export class MonitorEngine {
  runtime = new Map<string, Runtime>();
  allAlerts: AlertRecord[] = [];
  knownKeys = new Set<string>();
  thresholdFen = 2 * YI_FEN;
  /** 预期采集周期（秒），用于延迟判断 */
  expectedIntervalSec = 5;

  constructor(instruments: Instrument[]) {
    this.setInstruments(instruments);
  }

  setInstruments(instruments: Instrument[]): void {
    for (const inst of instruments) {
      if (!this.runtime.has(inst.id)) {
        this.runtime.set(inst.id, {
          inst, quote: null, date: null, minute: null,
          baselineFen: null, estFen: null,
          bars: new Map(), closes: new Map(), history: new Map(),
          alerted: new Set(), intradayRecs: new Map(), pendingConfirm: new Map(),
          lastCumFen: null, lastMinute: null, lastQuoteAt: 0, stale: false,
        });
      } else {
        this.runtime.get(inst.id)!.inst = inst;
      }
    }
    const ids = new Set(instruments.map((i) => i.id));
    for (const id of [...this.runtime.keys()]) if (!ids.has(id)) this.runtime.delete(id);
  }

  private resetDay(rt: Runtime, date: string): void {
    rt.date = date;
    rt.minute = null;
    rt.baselineFen = null;
    rt.estFen = null;
    rt.bars.clear();
    rt.closes.clear();
    rt.alerted.clear();
    rt.intradayRecs.clear();
    rt.pendingConfirm.clear();
    rt.lastCumFen = null;
    rt.lastMinute = null;
  }

  /** 恢复持久化的去重键与历史记录（重启不重复提醒、不丢历史） */
  restore(keys: string[], alerts: AlertRecord[]): void {
    this.knownKeys = new Set(keys);
    this.allAlerts = [...alerts].sort((a, b) => (a.detectedAt < b.detectedAt ? 1 : -1));
  }

  private makeAlert(rt: Runtime, date: string, minute: string, fen: number, type: AlertRecord['type'], now: Date): AlertRecord {
    return {
      key: dedupKey(rt.inst.id, date, minute),
      instId: rt.inst.id, name: rt.inst.name, code: rt.inst.code,
      date, minute, fen,
      thresholdFen: this.thresholdFen,
      type,
      detectedAt: nowShanghaiStr(now),
      source:
        type === 'intraday'
          ? '腾讯快照当日累计做差（盘中估算）'
          : type === 'confirm'
            ? '新浪 1 分钟线（分钟收盘确认）'
            : '新浪 1 分钟线（补报，仅记录）',
    };
  }

  private pushAlert(rt: Runtime, date: string, minute: string, fen: number, type: AlertRecord['type'], now: Date): AlertRecord | null {
    // 指数仅作顶部行情展示，永不触发预警
    if (rt.inst.kind === '指数') return null;
    const key = dedupKey(rt.inst.id, date, minute);
    if (rt.alerted.has(minute) || this.knownKeys.has(key)) return null;
    rt.alerted.add(minute);
    this.knownKeys.add(key);
    const rec = this.makeAlert(rt, date, minute, fen, type, now);
    this.allAlerts = [rec, ...this.allAlerts].slice(0, 300);
    if (type === 'intraday') rt.intradayRecs.set(minute, rec);
    return rec;
  }

  /** 快照喂入（实时路径）。返回新产生的可通知预警。 */
  ingestSnapshot(instId: string, snap: SnapshotInput, now: Date): AlertRecord[] {
    const rt = this.runtime.get(instId);
    if (!rt) return [];
    rt.quote = snap;
    rt.lastQuoteAt = now.getTime();
    const date = snap.timeStr.slice(0, 8);
    if (!/^\d{8}$/.test(date)) return [];
    // 非今日快照（周末/节假日残留或源时间异常）不得参与实时判断
    if (date !== shanghaiClock(now).date) return [];
    if (rt.date !== date) this.resetDay(rt, date);
    if (snap.amountWan <= 0) return [];
    const cumFen = wanToFen(snap.amountWan);
    const minute = minuteStartFromTimeStr(snap.timeStr);
    const prevMinute = rt.lastMinute;
    const prevCum = rt.lastCumFen;
    // 单调守卫：当日累计只增不减；快照乱序/陈旧缓存返回更小值时保留较大基准，
    // 避免基准偏低导致下一分钟盘中估算虚高（实盘 12-16 14:33-14:35 曾出现）
    if (prevCum === null || cumFen >= prevCum) {
      rt.lastCumFen = cumFen;
    }
    rt.lastMinute = minute;
    if (!minute) return [];

    if (rt.minute !== minute) {
      // 分钟切换（或盘中首次进入该分钟）
      if (prevMinute && prevMinute !== minute) {
        rt.pendingConfirm.set(prevMinute, minuteEndSecOf(prevMinute));
        // 断档的中间分钟也挂起待确认（由分钟线回补，不按零处理）
        let cur = nextTradingMinute(prevMinute);
        while (cur && cur !== minute) {
          rt.pendingConfirm.set(cur, minuteEndSecOf(cur));
          cur = nextTradingMinute(cur);
        }
      }
      rt.minute = minute;
      // 基准 = 上一分钟末观测值；仅当分钟连续时有效，否则标记无基准
      const consecutive = prevMinute !== null && nextTradingMinute(prevMinute) === minute && prevCum !== null;
      rt.baselineFen = consecutive ? prevCum : null;
      rt.estFen = rt.baselineFen === null ? null : Math.max(0, cumFen - rt.baselineFen);
    } else if (rt.baselineFen !== null) {
      rt.estFen = Math.max(0, cumFen - rt.baselineFen);
    }

    if (rt.estFen !== null && rt.estFen > this.thresholdFen) {
      const rec = this.pushAlert(rt, date, minute, rt.estFen, 'intraday', now);
      return rec ? [rec] : [];
    }
    return [];
  }

  /** 分钟线喂入（收盘确认路径）。返回新产生的预警；late 仅记录不通知。 */
  ingestBars(instId: string, bars: BarInput[], now: Date): AlertRecord[] {
    const rt = this.runtime.get(instId);
    if (!rt) return [];
    const sec = clockSec(shanghaiClock(now));
    const fresh: AlertRecord[] = [];
    // 只处理最近一个交易日的分钟线；首次建档取最后一根的日期，历史回填仅入图表
    const lastDate = bars.length ? bars[bars.length - 1].date : null;
    if (!lastDate) return [];
    if (!rt.date) this.resetDay(rt, lastDate);
    for (const b of bars) {
      if (!/^\d{8}$/.test(b.date) || b.fen <= 0) continue;
      // 跨日历史（昨日环比用）：任意日期都写入，各日独立保存，取较大值
      let hday = rt.history.get(b.date);
      if (!hday) {
        hday = new Map();
        rt.history.set(b.date, hday);
      }
      const prevH = hday.get(b.minute);
      if (prevH === undefined || b.fen > prevH) hday.set(b.minute, b.fen);
      if (b.date !== rt.date) continue;

      const isCurrent = rt.minute === b.minute;
      // 未结束的当前分钟允许覆盖增长；历史分钟旧值不得覆盖较新确认值
      const prevConfirmed = rt.bars.get(b.minute);
      if (!isCurrent && prevConfirmed !== undefined && b.fen < prevConfirmed) continue;
      rt.bars.set(b.minute, Math.max(prevConfirmed ?? 0, b.fen));
      rt.closes.set(b.minute, b.close);

      // 预警视界：只有监控期间出现的缺口（待确认）与当前分钟才允许触发；
      // 首次加载的整段历史分钟仅入图表，绝不推送
      const inHorizon = rt.pendingConfirm.has(b.minute) || isCurrent;
      if (inHorizon) rt.pendingConfirm.delete(b.minute);

      // 收盘确认/修正盘中触发记录
      const intraday = rt.intradayRecs.get(b.minute);
      if (intraday) {
        const confirmed = rt.bars.get(b.minute)!;
        if (confirmed < intraday.fen * 0.95 || (confirmed <= this.thresholdFen && intraday.fen > this.thresholdFen)) {
          intraday.correctedFen = confirmed;
          intraday.correctedNote = `源修正：收盘确认 ${fenToYi(confirmed).toFixed(2)} 亿${confirmed <= this.thresholdFen ? '（未达阈值，原始记录保留）' : '（原记录保留，按确认值修正）'}`;
        }
      }

      // 只有严格超过阈值才可能预警（等于不报）
      if (inHorizon && rt.bars.get(b.minute)! > this.thresholdFen) {
        const due = minuteEndSecOf(b.minute);
        const late = sec > due + CONFIRM_GRACE_SEC;
        const rec = this.pushAlert(rt, b.date, b.minute, rt.bars.get(b.minute)!, late ? 'late' : 'confirm', now);
        if (rec) fresh.push(rec);
      }
    }
    return fresh;
  }

  /** 周期性陈旧标记：超过 2×预期周期无可信快照更新 */
  markStale(now: Date): void {
    const limit = this.expectedIntervalSec * 2 * 1000;
    for (const rt of this.runtime.values()) {
      rt.stale = rt.lastQuoteAt > 0 && now.getTime() - rt.lastQuoteAt > limit;
    }
  }

  /** 某交易日全天分钟合计（分）；无数据 null */
  dayTotalFen(instId: string, date: string): number | null {
    const h = this.runtime.get(instId)?.history.get(date);
    if (!h || h.size === 0) return null;
    let s = 0;
    h.forEach((v) => (s += v));
    return s;
  }

  /** 某交易日截至某分钟（起始标签，含）的累计（分） */
  cumUntilFen(instId: string, date: string, hhmm: string): number | null {
    const h = this.runtime.get(instId)?.history.get(date);
    if (!h || h.size === 0) return null;
    let s = 0;
    h.forEach((v, k) => {
      if (k <= hhmm) s += v;
    });
    return s;
  }

  /** 最近一个已完结的交易日（today 之前的最大日期）；无 null */
  prevTradeDate(instId: string): string | null {
    const rt = this.runtime.get(instId);
    if (!rt || rt.history.size === 0) return null;
    const dates = [...rt.history.keys()].sort();
    const older = rt.date ? dates.filter((d) => d < rt.date!) : dates.slice(0, -1);
    return older.at(-1) ?? null;
  }

  /** 阈值调低后立即重查当前有效分钟（已报分钟不重复） */
  recheck(now: Date): AlertRecord[] {
    const out: AlertRecord[] = [];
    for (const rt of this.runtime.values()) {
      if (rt.estFen !== null && rt.estFen > this.thresholdFen && rt.minute && rt.date) {
        const rec = this.pushAlert(rt, rt.date, rt.minute, rt.estFen, 'intraday', now);
        if (rec) out.push(rec);
      }
    }
    return out;
  }

  /** 重启恢复：恢复分钟基准，避免重启后当前分钟「数据不完整」 */
  restoreBaseline(state: Record<string, { date: string; minute: string; baselineFen: number | null; lastCumFen: number | null }>): void {
    for (const [id, s] of Object.entries(state)) {
      const rt = this.runtime.get(id);
      if (!rt || !/^\d{8}$/.test(s.date) || !s.minute) continue;
      rt.date = s.date;
      rt.minute = s.minute;
      rt.baselineFen = s.baselineFen;
      rt.lastCumFen = s.lastCumFen;
      rt.lastMinute = s.minute;
    }
  }

  /** 导出当前分钟基准（持久化用） */
  exportBaseline(): Record<string, { date: string; minute: string; baselineFen: number | null; lastCumFen: number | null }> {
    const out: Record<string, { date: string; minute: string; baselineFen: number | null; lastCumFen: number | null }> = {};
    for (const [id, rt] of this.runtime.entries()) {
      if (rt.date && rt.minute) {
        out[id] = { date: rt.date, minute: rt.minute, baselineFen: rt.baselineFen, lastCumFen: rt.lastCumFen };
      }
    }
    return out;
  }

  /** 当前分钟与上一有效交易分钟 */
  minuteContext(clock: Clock): { current: string | null; prev: string | null } {
    const current = currentMinuteStart(clock);
    return { current, prev: current ? prevTradingMinute(current) : null };
  }
}
