import type { SortKey, ScopeKey, SortDir } from '../domain/sort';
import { SORT_LABELS } from '../domain/sort';

export function FilterBar({
  sort, setSort, sortDir, scope, setScope, query, setQuery, auto, setAuto, onRefresh, refreshing, phase,
}: {
  sort: SortKey;
  setSort: (v: SortKey) => void;
  sortDir: SortDir;
  scope: ScopeKey;
  setScope: (v: ScopeKey) => void;
  query: string;
  setQuery: (v: string) => void;
  auto: boolean;
  setAuto: (v: boolean) => void;
  onRefresh: () => void;
  refreshing: boolean;
  phase: string;
}) {
  const live = phase === 'am' || phase === 'pm';
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        value={sort}
        onChange={(e) => setSort(e.target.value as SortKey)}
        className="h-8 rounded-md border border-stone-300/80 bg-ivory-card px-2 text-[13px] text-ink-soft outline-none focus:border-gold"
        aria-label="排序"
      >
        {(Object.keys(SORT_LABELS) as SortKey[]).map((k) => (
          <option key={k} value={k}>{SORT_LABELS[k]}{sort === k && sortDir === 'asc' ? '（升序）' : ''}</option>
        ))}
      </select>
      <select
        value={scope}
        onChange={(e) => setScope(e.target.value as ScopeKey)}
        className="h-8 rounded-md border border-stone-300/80 bg-ivory-card px-2 text-[13px] text-ink-soft outline-none focus:border-gold"
        aria-label="范围"
      >
        <option value="all">全部</option>
        <option value="core">仅重点监测</option>
        <option value="watch">仅扩展观察</option>
      </select>
      <input
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="搜代码 / 名称 / 指数"
        className="h-8 w-44 rounded-md border border-stone-300/80 bg-ivory-card px-2 text-[13px] text-ink-soft outline-none placeholder:text-stone-400 focus:border-gold"
      />
      <button
        onClick={onRefresh}
        disabled={refreshing}
        className="bg-gold-grad inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-[13px] font-medium text-white shadow-sm transition hover:brightness-105 disabled:opacity-60"
      >
        {refreshing ? (
          <svg className="h-3.5 w-3.5 animate-spin" viewBox="0 0 24 24" fill="none">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 0 1 8-8v4a4 4 0 0 0-4 4H4z" />
          </svg>
        ) : (
          <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
        立即刷新
      </button>
      <label className="inline-flex cursor-pointer select-none items-center gap-1.5 text-[13px] text-ink-soft">
        <input
          type="checkbox"
          checked={auto}
          onChange={(e) => setAuto(e.target.checked)}
          className="h-3.5 w-3.5 rounded border-stone-300 accent-[#b08d57]"
        />
        自动刷新{auto && live && <span className="text-xs text-ink-muted">（每 20 秒）</span>}
      </label>
      <button
        onClick={() => window.open(location.href.split('#')[0] + '#/monitor', '_blank')}
        className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-md border border-gold bg-gold-soft px-3 text-[13px] font-medium text-gold-deep transition hover:border-gold-deep"
        title="打开分钟成交额监控台（新窗口）"
      >
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M3 12h4l2-6 4 12 2-6h6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        监控台
      </button>
    </div>
  );
}
