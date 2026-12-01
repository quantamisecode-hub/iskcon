import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../../hooks/useAuth';
import { hasFrontendPermission } from '../../../constants/permissions';
import { EventStatusBadge } from '../../events/components/EventStatusBadge';
import { fetchNotifications } from '../../notifications/api/notifications.api';
import type { EventCreatorDashboardSummary } from '../api/dashboard.api';
import { formatShortDate } from '../utils';
import { DashboardWidget, WidgetEmpty } from './DashboardWidget';
import { EventList } from './EventList';
import { StatCard } from './StatCard';
import { BellIcon, CalendarIcon, ClipboardIcon } from './icons';

const STATUS_ROWS: Array<{
  key: keyof EventCreatorDashboardSummary['statusBreakdown'];
  label: string;
  barClass: string;
  pillClass: string;
}> = [
  { key: 'DRAFT', label: 'Draft', barClass: 'bg-slate-400', pillClass: 'bg-slate-100 text-slate-700' },
  { key: 'PLANNING', label: 'Planning', barClass: 'bg-amber-500', pillClass: 'bg-amber-100 text-amber-800' },
  { key: 'READY', label: 'Ready', barClass: 'bg-sky-500', pillClass: 'bg-sky-100 text-sky-800' },
  { key: 'COMPLETED', label: 'Completed', barClass: 'bg-emerald-500', pillClass: 'bg-emerald-100 text-emerald-800' },
  { key: 'CANCELLED', label: 'Cancelled', barClass: 'bg-rose-400', pillClass: 'bg-rose-100 text-rose-800' },
];

const RETURN_STATUS_STYLES: Record<string, string> = {
  PENDING_ADMIN_REVIEW: 'border-amber-300 bg-amber-100 text-amber-900',
  ACCEPTED: 'border-emerald-300 bg-emerald-100 text-emerald-900',
  PARTIALLY_ACCEPTED: 'border-sky-300 bg-sky-100 text-sky-900',
  REJECTED: 'border-rose-300 bg-rose-100 text-rose-900',
};

const REQUEST_STATUS_STYLES: Record<string, string> = {
  PENDING_APPROVAL: 'border-amber-300 bg-amber-100 text-amber-900',
  APPROVED: 'border-sky-300 bg-sky-100 text-sky-900',
  PARTIALLY_ISSUED: 'border-indigo-300 bg-indigo-100 text-indigo-900',
  ISSUED: 'border-emerald-300 bg-emerald-100 text-emerald-900',
  REJECTED: 'border-rose-300 bg-rose-100 text-rose-900',
  CANCELLED: 'border-slate-300 bg-slate-100 text-slate-700',
};

function formatStatusLabel(status: string): string {
  return status.replace(/_/g, ' ');
}

/**
 * EVENT CREATOR DASHBOARD — strictly scoped to events created by the logged-in
 * user, with permission-gated quick actions and zero material cost/pricing.
 */
export function EventCreatorDashboard({ summary }: { summary: EventCreatorDashboardSummary }) {
  const { user } = useAuth();
  const [recentNotifications, setRecentNotifications] = useState<
    { id: string; title: string; message: string; isRead: boolean; createdAt: string }[]
  >([]);
  const [unread, setUnread] = useState(0);

  useEffect(() => {
    fetchNotifications({ pageSize: 4 })
      .then((res) => {
        setRecentNotifications(res.notifications);
        setUnread(res.unreadCount);
      })
      .catch(() => undefined);
  }, []);

  const canCreateEvent = hasFrontendPermission(user, 'events:create');
  const canReadEvents = hasFrontendPermission(user, 'events:read');
  const canUpdateEvents = hasFrontendPermission(user, 'events:update');
  const canReadDishes = hasFrontendPermission(user, 'dishes:read');
  const canReadRequests = hasFrontendPermission(user, 'requests:read');
  const canReadReturns = hasFrontendPermission(user, 'returns:read');

  const { stats, statusBreakdown } = summary;
  const totalBreakdown = Math.max(stats.totalCreated, 1);

  return (
    <div className="space-y-6">
      {/* KPI cards */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
        <StatCard
          icon={<CalendarIcon className="h-5 w-5" />}
          title="Total Created"
          value={stats.totalCreated}
          sub="Your own events"
          tone="primary"
          to={canReadEvents ? '/events' : undefined}
        />
        <StatCard
          icon={<CalendarIcon className="h-5 w-5" />}
          title="Upcoming"
          value={stats.upcomingCount}
          sub="Active scheduled events"
          tone="sky"
          to={canReadEvents ? '/calendar' : undefined}
        />
        <StatCard
          icon={<ClipboardIcon className="h-5 w-5" />}
          title="Pending"
          value={stats.pendingCount}
          sub="Draft & planning stage"
          tone="amber"
          to={canReadEvents ? '/events' : undefined}
        />
        <StatCard
          icon={
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5" aria-hidden="true">
              <path d="M20 6L9 17l-5-5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          }
          title="Completed"
          value={stats.completedCount}
          sub="Finished offerings"
          tone="green"
          to={canReadEvents ? '/events' : undefined}
        />
        <StatCard
          icon={
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5" aria-hidden="true">
              <path d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          }
          title="Needs Attention"
          value={stats.attentionCount}
          sub={stats.attentionCount > 0 ? 'Missing dishes or updates' : 'All active events on track'}
          tone={stats.attentionCount > 0 ? 'red' : 'green'}
          to={canReadEvents ? '/events' : undefined}
        />
      </div>

      {/* Permission-gated quick actions */}
      {(canCreateEvent || canReadEvents || canReadDishes || canReadRequests || canReadReturns) && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-1 text-[10px] font-bold uppercase tracking-[0.2em] text-muted">Quick Actions</span>
          {canCreateEvent && (
            <Link
              to="/events/new"
              className="rounded-xl bg-primary px-3.5 py-2 text-xs font-semibold text-primary-foreground shadow-sm transition hover:bg-primary-dark"
            >
              + Create Event
            </Link>
          )}
          {canReadEvents && (
            <>
              <Link
                to="/events"
                className="rounded-xl border border-border-strong/60 bg-card px-3.5 py-2 text-xs font-semibold text-ink transition hover:border-primary hover:text-primary"
              >
                View My Events
              </Link>
              <Link
                to="/calendar"
                className="rounded-xl border border-border-strong/60 bg-card px-3.5 py-2 text-xs font-semibold text-ink transition hover:border-primary hover:text-primary"
              >
                Event Calendar
              </Link>
            </>
          )}
          {canReadDishes && (
            <Link
              to="/dishes"
              className="rounded-xl border border-border-strong/60 bg-card px-3.5 py-2 text-xs font-semibold text-ink transition hover:border-primary hover:text-primary"
            >
              Browse Dishes
            </Link>
          )}
          {canReadRequests && (
            <Link
              to="/requests"
              className="rounded-xl border border-border-strong/60 bg-card px-3.5 py-2 text-xs font-semibold text-ink transition hover:border-primary hover:text-primary"
            >
              Material Requests
            </Link>
          )}
          {canReadReturns && (
            <Link
              to="/returns"
              className="rounded-xl border border-border-strong/60 bg-card px-3.5 py-2 text-xs font-semibold text-ink transition hover:border-primary hover:text-primary"
            >
              Material Returns
            </Link>
          )}
        </div>
      )}

      {/* Primary row: Events requiring attention + Status Overview */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <DashboardWidget
          title="Events Requiring Attention"
          action={canReadEvents ? 'All Events' : undefined}
          actionTo={canReadEvents ? '/events' : undefined}
          className="xl:col-span-2"
        >
          {summary.attentionEvents.length === 0 ? (
            <WidgetEmpty
              message="No events need immediate attention."
              hint="Your scheduled events have dishes and readiness details up to date."
            />
          ) : (
            <ul className="divide-y divide-border/70">
              {summary.attentionEvents.map((ev) => (
                <li key={ev.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {canReadEvents ? (
                        <Link
                          to={`/events/${ev.id}`}
                          className="truncate text-sm font-semibold text-ink transition hover:text-primary"
                        >
                          {ev.name}
                        </Link>
                      ) : (
                        <span className="truncate text-sm font-semibold text-ink">{ev.name}</span>
                      )}
                      <EventStatusBadge status={ev.status} />
                    </div>
                    <p className="mt-0.5 text-xs text-secondary">
                      {ev.eventCode} · {formatShortDate(ev.eventDate)} at {ev.startTime} · {ev.numberOfPeople} people
                    </p>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {ev.reasons.map((reason) => (
                        <span
                          key={reason}
                          className="inline-flex items-center rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800"
                        >
                          {reason}
                        </span>
                      ))}
                    </div>
                  </div>
                  {(canUpdateEvents || canReadEvents) && (
                    <Link
                      to={canUpdateEvents ? `/events/${ev.id}/edit` : `/events/${ev.id}`}
                      className="flex-none rounded-lg border border-border-strong/60 bg-card px-3 py-1.5 text-xs font-semibold text-ink transition hover:border-primary hover:text-primary"
                    >
                      {canUpdateEvents ? 'Edit Event' : 'View'}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          )}
        </DashboardWidget>

        <DashboardWidget title="Event Status Overview" action={canReadEvents ? 'View All' : undefined} actionTo={canReadEvents ? '/events' : undefined}>
          {stats.totalCreated === 0 ? (
            <WidgetEmpty
              message="No events created yet."
              hint={canCreateEvent ? 'Create your first event to track progress here.' : 'Your event statistics will appear once events are created.'}
            />
          ) : (
            <div className="space-y-3">
              {STATUS_ROWS.map((row) => {
                const count = statusBreakdown[row.key] ?? 0;
                const pct = Math.round((count / totalBreakdown) * 100);
                return (
                  <div key={row.key} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${row.pillClass}`}>
                        {row.label}
                      </span>
                      <span className="font-semibold tabular-nums text-ink">
                        {count} <span className="font-normal text-muted">({pct}%)</span>
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-background">
                      <div
                        className={`h-full rounded-full transition-all ${row.barClass}`}
                        style={{ width: `${count > 0 ? Math.max(pct, 6) : 0}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </DashboardWidget>
      </div>

      {/* Secondary row: Today's & Upcoming Events + Recently Created Events */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <DashboardWidget
          title="Upcoming Events"
          action={canReadEvents ? 'Calendar' : undefined}
          actionTo={canReadEvents ? '/calendar' : undefined}
        >
          <EventList
            events={summary.todaysEvents.length > 0 ? [...summary.todaysEvents, ...summary.upcomingEvents].slice(0, 6) : summary.upcomingEvents}
            emptyMessage="No upcoming events scheduled."
            emptyHint={canCreateEvent ? 'Plan a new event for the coming weeks.' : 'New events you create will appear here.'}
          />
        </DashboardWidget>

        <DashboardWidget
          title="Recently Created Events"
          action={canReadEvents ? 'All Events' : undefined}
          actionTo={canReadEvents ? '/events' : undefined}
        >
          {summary.recentEvents.length === 0 ? (
            <WidgetEmpty
              message="You haven't created any events yet."
              hint={canCreateEvent ? 'Use the Create Event quick action above to get started.' : undefined}
            />
          ) : (
            <ul className="divide-y divide-border/70">
              {summary.recentEvents.map((ev) => (
                <li key={ev.id} className="flex items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <Link
                      to={canReadEvents ? `/events/${ev.id}` : '#'}
                      className="block truncate text-sm font-semibold text-ink transition hover:text-primary"
                    >
                      {ev.name}
                    </Link>
                    <p className="mt-0.5 truncate text-xs text-secondary">
                      {ev.eventCode} · {formatShortDate(ev.eventDate)} · {ev.dishCount} dishes · {ev.numberOfPeople} people
                    </p>
                  </div>
                  <div className="flex flex-none items-center gap-2">
                    <EventStatusBadge status={ev.status} />
                    {canUpdateEvents && (ev.status === 'DRAFT' || ev.status === 'PLANNING') && (
                      <Link
                        to={`/events/${ev.id}/edit`}
                        className="rounded-lg border border-border px-2.5 py-1 text-[11px] font-semibold text-secondary transition hover:border-primary hover:text-primary"
                      >
                        Edit
                      </Link>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </DashboardWidget>
      </div>

      {/* Event-related activities: Requests/Returns + Notifications (no pricing shown) */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <DashboardWidget
          title="Event Material Activity"
          action={canReadRequests ? 'Requests' : canReadReturns ? 'Returns' : undefined}
          actionTo={canReadRequests ? '/requests' : canReadReturns ? '/returns' : undefined}
        >
          {summary.pendingRequests.items.length === 0 && summary.recentReturns.length === 0 ? (
            <WidgetEmpty
              message="No material activity on your events yet."
              hint="Material request and return updates for your events will appear here."
            />
          ) : (
            <div className="space-y-4">
              {summary.pendingRequests.items.length > 0 && (
                <div>
                  <p className="mb-1.5 text-[10px] font-bold uppercase tracking-[0.18em] text-muted">Recent Material Requests</p>
                  <ul className="divide-y divide-border/70">
                    {summary.pendingRequests.items.map((req) => (
                      <li key={req.id} className="flex items-center justify-between gap-3 py-2">
                        <div className="min-w-0">
                          <Link
                            to={canReadRequests ? `/requests/${req.id}` : `/events/${req.eventId}`}
                            className="block truncate text-sm font-semibold text-ink transition hover:text-primary"
                          >
                            {req.requestCode} — {req.eventName}
                          </Link>
                          <p className="text-[11px] text-muted">
                            {req.itemCount} items · {formatShortDate(req.eventDate)}
                          </p>
                        </div>
                        <span
                          className={`flex-none rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                            REQUEST_STATUS_STYLES[req.status] ?? 'border-slate-300 bg-slate-100 text-slate-700'
                          }`}
                        >
                          {formatStatusLabel(req.status)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {summary.recentReturns.length > 0 && (
                <div>
                  <p className="mb-1.5 text-[10px] font-bold uppercase tracking-[0.18em] text-muted">Recent Return Requests</p>
                  <ul className="divide-y divide-border/70">
                    {summary.recentReturns.map((ret) => (
                      <li key={ret.id} className="flex items-center justify-between gap-3 py-2">
                        <div className="min-w-0">
                          <Link
                            to={canReadReturns ? '/returns' : `/events/${ret.eventId}`}
                            className="block truncate text-sm font-semibold text-ink transition hover:text-primary"
                          >
                            {ret.returnCode} — {ret.eventName}
                          </Link>
                          <p className="text-[11px] text-muted">
                            {ret.eventCode} · {ret.itemCount} items
                          </p>
                        </div>
                        <span
                          className={`flex-none rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                            RETURN_STATUS_STYLES[ret.status] ?? 'border-slate-300 bg-slate-100 text-slate-700'
                          }`}
                        >
                          {formatStatusLabel(ret.status)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </DashboardWidget>

        <DashboardWidget title="Notifications" action="View All" actionTo="/notifications">
          {recentNotifications.length === 0 ? (
            <div className="flex items-start gap-3">
              <span className="flex h-10 w-10 flex-none items-center justify-center rounded-xl bg-background text-muted">
                <BellIcon className="h-5 w-5" />
              </span>
              <div>
                <p className="text-sm font-semibold text-ink">You're all caught up.</p>
                <p className="mt-1 text-xs leading-relaxed text-secondary">
                  Event updates, request approvals, and return notifications appear here in real time.
                </p>
              </div>
            </div>
          ) : (
            <ul className="divide-y divide-border/70">
              {recentNotifications.map((n) => (
                <li key={n.id} className="py-2">
                  <p className="text-sm font-semibold text-ink">{n.title}</p>
                  <p className="mt-0.5 truncate text-xs text-secondary">{n.message}</p>
                  <p className="mt-0.5 text-[11px] text-muted">
                    {new Date(n.createdAt).toLocaleString('en-GB', {
                      timeZone: 'Asia/Kolkata',
                      day: '2-digit',
                      month: 'short',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                    {!n.isRead ? ' · unread' : ''}
                  </p>
                </li>
              ))}
            </ul>
          )}
          {unread > 0 && <p className="mt-2 text-xs font-semibold text-primary">{unread} unread — view notifications.</p>}
        </DashboardWidget>
      </div>
    </div>
  );
}
