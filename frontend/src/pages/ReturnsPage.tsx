import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  fetchMaterialReturns,
  fetchReturnReports,
  type MaterialReturn,
  type MaterialReturnStatus,
  type ReturnReportResult,
} from '../features/returns/api/returns.api';
import { fetchEvents } from '../features/events/api/events.api';
import { fetchFoodItemsList, formatINR, type FoodItemRow } from '../features/inventory/api/inventory.api';
import { useAuth } from '../hooks/useAuth';
import { hasAnyFrontendPermission, hasFrontendPermission } from '../constants/permissions';
import { Skeleton } from '../components/ui/Skeleton';
import { PlusIcon } from '../components/ui/icons';

/**
 * MATERIAL RETURNS — Event Creator Return History, Admin Return Management & Return Reports.
 */

const PAGE_SIZE = 20;

const STATUS_BADGE: Record<MaterialReturnStatus, string> = {
  DRAFT: 'border-slate-300 bg-slate-100 text-slate-800',
  SUBMITTED: 'border-slate-300 bg-slate-100 text-slate-800',
  PENDING_ADMIN_REVIEW: 'border-amber-300 bg-amber-100 text-amber-900',
  ACCEPTED: 'border-emerald-300 bg-emerald-100 text-emerald-900',
  PARTIALLY_ACCEPTED: 'border-sky-300 bg-sky-100 text-sky-900',
  REJECTED: 'border-red-300 bg-red-100 text-red-900',
  COMPLETED: 'border-teal-400 bg-teal-100 text-teal-900',
  CANCELLED: 'border-slate-300 bg-slate-100 text-slate-600',
};

const STATUS_LABEL: Record<MaterialReturnStatus, string> = {
  DRAFT: 'Draft',
  SUBMITTED: 'Submitted',
  PENDING_ADMIN_REVIEW: 'Pending Approval',
  ACCEPTED: 'Approved',
  PARTIALLY_ACCEPTED: 'Partially Approved',
  REJECTED: 'Rejected',
  COMPLETED: 'Approved',
  CANCELLED: 'Cancelled',
};

type TabId = 'all' | 'pending' | 'accepted' | 'partially_accepted' | 'rejected' | 'reports';

const BASE_TABS: Array<{ id: TabId; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'pending', label: 'Pending' },
  { id: 'accepted', label: 'Approved' },
  { id: 'partially_accepted', label: 'Partially Approved' },
  { id: 'rejected', label: 'Rejected' },
];

function tabFilters(tab: TabId): { status?: string } {
  switch (tab) {
    case 'pending':
      return { status: 'PENDING_ADMIN_REVIEW' };
    case 'accepted':
      return { status: 'ACCEPTED,COMPLETED' };
    case 'partially_accepted':
      return { status: 'PARTIALLY_ACCEPTED' };
    case 'rejected':
      return { status: 'REJECTED' };
    default:
      return {};
  }
}

export function ReturnsPage() {
  const { user } = useAuth();
  const hidePricing = user?.role === 'EVENT_CREATOR';
  const canViewAll = hasFrontendPermission(user, 'returns:view_all');
  const canCreateReturn = hasFrontendPermission(user, 'returns:create');
  const canViewReports = hasAnyFrontendPermission(user, ['returns:report', 'returns:view_all']);
  const navigate = useNavigate();

  const [tab, setTab] = useState<TabId>('all');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [eventId, setEventId] = useState('');
  const [foodItemId, setFoodItemId] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [reportStatus, setReportStatus] = useState('');
  const [page, setPage] = useState(1);
  const [returns, setReturns] = useState<MaterialReturn[]>([]);
  const [total, setTotal] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [events, setEvents] = useState<{ id: string; name: string; eventCode: string }[]>([]);
  const [foodItems, setFoodItems] = useState<FoodItemRow[]>([]);
  const [report, setReport] = useState<ReturnReportResult | null>(null);
  const [reportLoading, setReportLoading] = useState(false);

  const tabs = useMemo(
    () => (canViewReports ? [...BASE_TABS, { id: 'reports' as TabId, label: 'Return Reports' }] : BASE_TABS),
    [canViewReports],
  );

  useEffect(() => {
    const handle = window.setTimeout(() => setDebouncedSearch(search.trim()), 400);
    return () => window.clearTimeout(handle);
  }, [search]);

  useEffect(() => {
    fetchEvents({ pageSize: 100 })
      .then((r) => setEvents(r.events.map((e) => ({ id: e.id, name: e.name, eventCode: e.eventCode }))))
      .catch(() => setEvents([]));
    if (canViewReports) {
      fetchFoodItemsList({ pageSize: 100 })
        .then((r) => setFoodItems(r.foodItems))
        .catch(() => setFoodItems([]));
    }
  }, [canViewReports]);

  const filters = useMemo(
    () => ({
      ...tabFilters(tab),
      eventId: eventId || undefined,
      foodItemId: foodItemId || undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      search: debouncedSearch || undefined,
      page,
      pageSize: PAGE_SIZE,
      sort: 'requestedAt',
      order: 'desc' as const,
    }),
    [tab, eventId, foodItemId, dateFrom, dateTo, debouncedSearch, page],
  );

  const load = useCallback(async () => {
    if (tab === 'reports') return;
    setIsLoading(true);
    setError(null);
    try {
      const result = await fetchMaterialReturns(filters);
      setReturns(result.returns);
      setTotal(result.total);
    } catch {
      setError('Unable to load material returns.');
    } finally {
      setIsLoading(false);
    }
  }, [filters, retryTick, tab]);

  const loadReport = useCallback(async () => {
    if (tab !== 'reports' || !canViewReports) return;
    setReportLoading(true);
    setError(null);
    try {
      const data = await fetchReturnReports({
        eventId: eventId || undefined,
        foodItemId: foodItemId || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        status: reportStatus || undefined,
      });
      setReport(data);
    } catch {
      setError('Unable to load return report.');
    } finally {
      setReportLoading(false);
    }
  }, [tab, canViewReports, eventId, foodItemId, dateFrom, dateTo, reportStatus]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void loadReport();
  }, [loadReport]);

  useEffect(() => {
    setPage(1);
  }, [tab, debouncedSearch, eventId, foodItemId, dateFrom, dateTo]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.25em] text-primary">Returns</p>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-ink">
            {canViewAll ? 'Material Return Requests & History' : 'My Return History'}
          </h1>
          <p className="mt-1 text-sm text-secondary">
            {hidePricing
              ? 'Track returned event materials and approval status.'
              : 'Track returned event materials, original issue cost preservation, and approval status.'}
          </p>
        </div>
        {canCreateReturn && (
          <button
            type="button"
            onClick={() => navigate('/events')}
            className="inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground shadow-lift transition hover:bg-primary-dark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
          >
            <PlusIcon className="h-4 w-4" />
            Return Materials (Completed Events)
          </button>
        )}
      </div>

      <p className="rounded-xl bg-background px-4 py-3 text-[11px] leading-relaxed text-muted">
        Submitting a return request holds those quantities in <strong className="text-ink">Pending Approval</strong> without releasing them to stock.
        <strong className="text-ink"> Inventory increases only after an Admin approves</strong>, creating a separate priority return batch preserving the original issue cost.
      </p>

      {/* Tabs */}
      <div role="tablist" aria-label="Return status" className="flex flex-wrap gap-1 rounded-2xl border border-border bg-card p-1.5">
        {tabs.map((item) => {
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(item.id)}
              className={`rounded-xl px-4 py-2 text-xs font-bold uppercase tracking-wider transition ${
                active ? 'bg-primary text-primary-foreground shadow-sm' : 'text-secondary hover:bg-background hover:text-ink'
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      {/* Filters */}
      <div className="grid grid-cols-1 gap-3 rounded-2xl border border-border bg-card p-4 sm:grid-cols-2 lg:grid-cols-6">
        {tab !== 'reports' ? (
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search return code or event…"
            aria-label="Search returns"
            className="rounded-xl border border-border-strong/70 bg-white px-3.5 py-2.5 text-sm outline-none transition placeholder:text-muted focus:border-primary focus:ring-2 focus:ring-primary/25"
          />
        ) : (
          <select value={reportStatus} onChange={(e) => setReportStatus(e.target.value)} aria-label="Status" className="rounded-xl border border-border-strong/70 bg-white px-3.5 py-2.5 text-sm outline-none focus:border-primary">
            <option value="">All statuses</option>
            <option value="PENDING_ADMIN_REVIEW">Pending Approval</option>
            <option value="ACCEPTED,COMPLETED">Approved</option>
            <option value="PARTIALLY_ACCEPTED">Partially Approved</option>
            <option value="REJECTED">Rejected</option>
          </select>
        )}
        <select value={eventId} onChange={(e) => setEventId(e.target.value)} aria-label="Event" className="rounded-xl border border-border-strong/70 bg-white px-3.5 py-2.5 text-sm outline-none focus:border-primary">
          <option value="">All events</option>
          {events.map((ev) => (
            <option key={ev.id} value={ev.id}>{ev.eventCode} — {ev.name}</option>
          ))}
        </select>
        {canViewReports && (
          <select value={foodItemId} onChange={(e) => setFoodItemId(e.target.value)} aria-label="Material" className="rounded-xl border border-border-strong/70 bg-white px-3.5 py-2.5 text-sm outline-none focus:border-primary">
            <option value="">All materials</option>
            {foodItems.map((fi) => (
              <option key={fi.id} value={fi.id}>{fi.name}</option>
            ))}
          </select>
        )}
        <input
          type="date"
          value={dateFrom}
          onChange={(e) => setDateFrom(e.target.value)}
          aria-label="From date"
          className="rounded-xl border border-border-strong/70 bg-white px-3 py-2.5 text-sm outline-none focus:border-primary"
        />
        <input
          type="date"
          value={dateTo}
          onChange={(e) => setDateTo(e.target.value)}
          aria-label="To date"
          className="rounded-xl border border-border-strong/70 bg-white px-3 py-2.5 text-sm outline-none focus:border-primary"
        />
        <button
          type="button"
          onClick={() => {
            setSearch('');
            setEventId('');
            setFoodItemId('');
            setDateFrom('');
            setDateTo('');
            setReportStatus('');
            if (tab !== 'reports') setTab('all');
          }}
          className="rounded-xl border border-border-strong/60 px-4 py-2.5 text-xs font-semibold text-ink transition hover:border-primary hover:text-primary"
        >
          Reset filters
        </button>
      </div>

      {error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/25 bg-danger-soft px-4 py-3 text-sm text-danger">
          <span>{error}</span>
          <button type="button" onClick={() => setRetryTick((t) => t + 1)} className="flex-none rounded-lg border border-danger/40 px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-danger transition hover:bg-red-100">Retry</button>
        </div>
      )}

      {tab === 'reports' ? (
        reportLoading || !report ? (
          <div className="space-y-3">{Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-16 rounded-2xl" />)}</div>
        ) : (
          <div className="space-y-6">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                { label: 'Total Requests', value: String(report.summary.totalRequests) },
                { label: 'Pending Approval', value: String(report.summary.pendingCount) },
                { label: 'Approved / Partial', value: `${report.summary.approvedCount} / ${report.summary.partiallyApprovedCount}` },
                { label: 'Rejected', value: String(report.summary.rejectedCount) },
                { label: 'Approved Return Qty', value: String(report.summary.totalReturnedQuantity) },
                { label: 'Estimated Return Value', value: formatINR(report.summary.totalEstimatedValue) },
                { label: 'Approved Return Value', value: formatINR(report.summary.totalApprovedValue) },
              ].map((card) => (
                <div key={card.label} className="rounded-2xl border border-border bg-card p-4 shadow-sm">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-secondary">{card.label}</p>
                  <p className="mt-1 text-lg font-bold tabular-nums text-ink">{card.value}</p>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
              <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
                <h2 className="border-b border-border bg-background px-4 py-3 text-xs font-bold uppercase tracking-[0.18em] text-secondary">Event-wise Returns</h2>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border text-left text-[10px] font-bold uppercase tracking-wider text-secondary">
                        <th className="px-4 py-2.5">Event</th>
                        <th className="px-4 py-2.5 text-right">Requests</th>
                        <th className="px-4 py-2.5 text-right">Approved Qty</th>
                        <th className="px-4 py-2.5 text-right">Approved Value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.byEvent.map((ev) => (
                        <tr key={ev.eventId} className="border-b border-border/60 last:border-0">
                          <td className="px-4 py-2.5 font-medium text-ink">{ev.eventName} <span className="block font-mono text-[10px] text-muted">{ev.eventCode}</span></td>
                          <td className="px-4 py-2.5 text-right tabular-nums">{ev.requestCount}</td>
                          <td className="px-4 py-2.5 text-right tabular-nums">{ev.returnedQty}</td>
                          <td className="px-4 py-2.5 text-right font-semibold tabular-nums">{formatINR(ev.approvedValue)}</td>
                        </tr>
                      ))}
                      {report.byEvent.length === 0 && <tr><td colSpan={4} className="px-4 py-6 text-center text-secondary">No data.</td></tr>}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
                <h2 className="border-b border-border bg-background px-4 py-3 text-xs font-bold uppercase tracking-[0.18em] text-secondary">Event Creator-wise Returns</h2>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border text-left text-[10px] font-bold uppercase tracking-wider text-secondary">
                        <th className="px-4 py-2.5">Creator</th>
                        <th className="px-4 py-2.5 text-right">Requests</th>
                        <th className="px-4 py-2.5 text-right">Approved Qty</th>
                        <th className="px-4 py-2.5 text-right">Approved Value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.byCreator.map((cr) => (
                        <tr key={cr.requesterId} className="border-b border-border/60 last:border-0">
                          <td className="px-4 py-2.5 font-medium text-ink">{cr.requesterName}</td>
                          <td className="px-4 py-2.5 text-right tabular-nums">{cr.requestCount}</td>
                          <td className="px-4 py-2.5 text-right tabular-nums">{cr.returnedQty}</td>
                          <td className="px-4 py-2.5 text-right font-semibold tabular-nums">{formatINR(cr.approvedValue)}</td>
                        </tr>
                      ))}
                      {report.byCreator.length === 0 && <tr><td colSpan={4} className="px-4 py-6 text-center text-secondary">No data.</td></tr>}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>

            <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
              <h2 className="border-b border-border bg-background px-4 py-3 text-xs font-bold uppercase tracking-[0.18em] text-secondary">Material-wise Returns</h2>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-left text-[10px] font-bold uppercase tracking-wider text-secondary">
                      <th className="px-4 py-2.5">Material</th>
                      <th className="px-4 py-2.5 text-right">Requested Qty</th>
                      <th className="px-4 py-2.5 text-right">Approved Qty</th>
                      <th className="px-4 py-2.5 text-right">Rejected Qty</th>
                      <th className="px-4 py-2.5 text-right">Approved Value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.byMaterial.map((mat) => (
                      <tr key={mat.foodItemId} className="border-b border-border/60 last:border-0">
                        <td className="px-4 py-2.5 font-medium text-ink">{mat.foodItemName}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums">{mat.requestedQty} {mat.unitSymbol}</td>
                        <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-emerald-700">{mat.approvedQty} {mat.unitSymbol}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-danger">{mat.rejectedQty} {mat.unitSymbol}</td>
                        <td className="px-4 py-2.5 text-right font-semibold tabular-nums">{formatINR(mat.approvedValue)}</td>
                      </tr>
                    ))}
                    {report.byMaterial.length === 0 && <tr><td colSpan={5} className="px-4 py-6 text-center text-secondary">No data.</td></tr>}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )
      ) : isLoading ? (
        <div className="space-y-3">{Array.from({ length: 7 }).map((_, i) => <Skeleton key={i} className="h-14 rounded-2xl" />)}</div>
      ) : returns.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-border-strong/70 bg-card p-12 text-center">
          <p className="text-base font-bold text-ink">No material returns found.</p>
          <p className="mx-auto mt-1 max-w-md text-sm text-secondary">
            {tab !== 'all'
              ? 'Nothing matches this status tab yet.'
              : canViewAll
                ? 'Return requests raised by Event Creators or Executors appear here for review.'
                : 'Open a completed event that received materials and choose “Return Materials”.'}
          </p>
          <Link to="/events" className="mt-4 inline-block rounded-xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground transition hover:bg-primary-dark">Go to Events</Link>
        </div>
      ) : (
        <>
          {/* Desktop table */}
          <div className="hidden overflow-x-auto rounded-2xl border border-border bg-card shadow-sm md:block">
            <table className={`w-full ${hidePricing ? 'min-w-[800px]' : 'min-w-[920px]'} text-sm`}>
              <thead>
                <tr className="border-b border-border bg-background text-left text-[10px] font-bold uppercase tracking-[0.18em] text-secondary">
                  <th className="px-4 py-3">Return ID</th>
                  <th className="px-4 py-3">Event</th>
                  <th className="px-4 py-3">Event Creator</th>
                  <th className="px-4 py-3 text-right">Materials</th>
                  <th className="px-4 py-3">Requested Qty</th>
                  {!hidePricing && <th className="px-4 py-3 text-right">Est. Value</th>}
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Request Date</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {returns.map((item) => {
                  const qtySummary = item.items
                    .map((line) => `${line.requestedReturnQuantity} ${line.unitSymbol} ${line.foodItemName}`)
                    .join(', ');
                  const adminNote = item.rejectionReason || item.adminRemarks;
                  return (
                    <tr key={item.id} className="border-b border-border/60 transition last:border-0 hover:bg-background/60">
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs font-semibold text-ink">{item.returnCode}</td>
                      <td className="px-4 py-3">
                        <p className="font-semibold text-ink">{item.event.name}</p>
                        <p className="text-[11px] text-muted">{item.event.eventCode}</p>
                      </td>
                      <td className="px-4 py-3 text-secondary">{item.requester.firstName} {item.requester.lastName}</td>
                      <td className="px-4 py-3 text-right tabular-nums text-secondary">{item.items.length}</td>
                      <td className="max-w-[220px] truncate px-4 py-3 text-xs font-medium text-ink" title={qtySummary}>
                        {qtySummary}
                      </td>
                      {!hidePricing && (
                        <td className="whitespace-nowrap px-4 py-3 text-right font-semibold tabular-nums text-ink">
                          {item.totalEstimatedValue !== undefined && item.totalEstimatedValue !== null
                            ? formatINR(item.totalEstimatedValue)
                            : '—'}
                          {item.totalApprovedValue !== undefined && item.totalApprovedValue !== null && (
                            <span className="block text-[10px] font-medium text-emerald-700">
                              App: {formatINR(item.totalApprovedValue)}
                            </span>
                          )}
                        </td>
                      )}
                      <td className="px-4 py-3">
                        <span className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider ${STATUS_BADGE[item.status]}`}>
                          {STATUS_LABEL[item.status]}
                        </span>
                        {adminNote && (
                          <p className="mt-1 max-w-[180px] truncate text-[10px] text-muted" title={adminNote}>
                            {adminNote}
                          </p>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-xs tabular-nums text-muted">{new Date(item.requestedAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}</td>
                      <td className="whitespace-nowrap px-4 py-3 text-right">
                        <Link
                          to={`/returns/${item.id}`}
                          className="inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-lg border border-border-strong/70 bg-white px-3 py-1.5 text-xs font-semibold text-ink shadow-xs transition hover:border-primary hover:bg-primary-soft/40 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                        >
                          Details
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile cards */}
          <div className="space-y-3 md:hidden">
            {returns.map((item) => (
              <div key={item.id} className="rounded-2xl border border-border bg-card p-4 shadow-sm">
                <div className="flex items-center justify-between gap-3">
                  <p className="font-mono text-xs font-bold text-ink">{item.returnCode}</p>
                  <span className={`inline-flex shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${STATUS_BADGE[item.status]}`}>{STATUS_LABEL[item.status]}</span>
                </div>
                <div className="mt-2.5 flex items-end justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-ink">{item.event.name}</p>
                    <p className="mt-1 text-xs text-muted">
                      {item.items.length} materials
                      {!hidePricing && ` · ${item.totalEstimatedValue !== undefined && item.totalEstimatedValue !== null ? formatINR(item.totalEstimatedValue) : '—'}`}
                      {' · '}
                      {new Date(item.requestedAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}
                    </p>
                  </div>
                  <Link
                    to={`/returns/${item.id}`}
                    className="inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-lg border border-border-strong/70 bg-white px-3 py-1.5 text-xs font-semibold text-ink shadow-xs transition hover:border-primary hover:bg-primary-soft/40 hover:text-primary"
                  >
                    Details
                  </Link>
                </div>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between gap-4">
            <p className="text-xs text-secondary">{(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, total)} of {total}</p>
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1} className="rounded-xl border border-border-strong/60 px-3 py-1.5 text-sm font-medium disabled:opacity-40">← Prev</button>
              <span className="px-2 text-xs font-semibold tabular-nums text-secondary">Page {page} of {totalPages}</span>
              <button type="button" onClick={() => setPage((p) => Math.min(totalPages, p + 1))} disabled={page >= totalPages} className="rounded-xl border border-border-strong/60 px-3 py-1.5 text-sm font-medium disabled:opacity-40">Next →</button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
