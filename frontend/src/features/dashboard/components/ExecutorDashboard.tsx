import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../../hooks/useAuth';
import { hasFrontendPermission } from '../../../constants/permissions';
import { EventStatusBadge } from '../../events/components/EventStatusBadge';
import { fetchNotifications } from '../../notifications/api/notifications.api';
import type { ExecutorDashboardSummary } from '../api/dashboard.api';
import { formatShortDate } from '../utils';
import { DashboardWidget, WidgetEmpty } from './DashboardWidget';
import { EventList } from './EventList';
import { StatCard } from './StatCard';
import { BellIcon, CalendarIcon, ClipboardIcon } from './icons';

const EXECUTION_STATUS_STYLES: Record<string, string> = {
  ASSIGNED: 'border-amber-300 bg-amber-100 text-amber-900',
  IN_PROGRESS: 'border-sky-300 bg-sky-100 text-sky-900',
  PREPARATION_COMPLETED: 'border-indigo-300 bg-indigo-100 text-indigo-900',
  DISTRIBUTION_COMPLETED: 'border-teal-300 bg-teal-100 text-teal-900',
  COMPLETED: 'border-emerald-300 bg-emerald-100 text-emerald-900',
  CANCELLED: 'border-rose-300 bg-rose-100 text-rose-900',
};

const REQUEST_STATUS_STYLES: Record<string, string> = {
  PENDING_APPROVAL: 'border-amber-300 bg-amber-100 text-amber-900',
  APPROVED: 'border-sky-300 bg-sky-100 text-sky-900',
  PARTIALLY_ISSUED: 'border-indigo-300 bg-indigo-100 text-indigo-900',
  ISSUED: 'border-emerald-300 bg-emerald-100 text-emerald-900',
  REJECTED: 'border-rose-300 bg-rose-100 text-rose-900',
};

const RETURN_STATUS_STYLES: Record<string, string> = {
  PENDING_ADMIN_REVIEW: 'border-amber-300 bg-amber-100 text-amber-900',
  ACCEPTED: 'border-emerald-300 bg-emerald-100 text-emerald-900',
  PARTIALLY_ACCEPTED: 'border-sky-300 bg-sky-100 text-sky-900',
  REJECTED: 'border-rose-300 bg-rose-100 text-rose-900',
};

function formatStatusLabel(status: string): string {
  return status.replace(/_/g, ' ');
}

/**
 * EXECUTOR DASHBOARD — focused operational view: assigned events, execution tasks,
 * issued materials, material returns, requests, and permission-gated quick actions.
 */
export function ExecutorDashboard({ summary }: { summary: ExecutorDashboardSummary }) {
  const { user } = useAuth();
  const pending = summary.pendingRequests ?? { pendingCount: 0, items: [] };
  const stats = summary.stats ?? {
    assignedEventsCount: summary.todaysEvents.length + summary.upcomingEvents.length,
    upcomingCount: summary.upcomingEvents.length,
    inProgressCount: 0,
    pendingExecutionCount: 0,
    completedCount: 0,
    pendingRequestsCount: pending.pendingCount,
    issuedMaterialsCount: 0,
    pendingReturnsCount: 0,
  };
  const assignedEvents = summary.assignedEvents ?? [];
  const executionTasks = summary.executionTasks ?? [];
  const issuedMaterials = summary.issuedMaterials ?? [];
  const materialReturns = summary.materialReturns ?? { pendingCount: 0, items: [] };

  const [recentNotifications, setRecentNotifications] = useState<
    { id: string; title: string; message: string; referenceType?: string | null; referenceId?: string | null; isRead: boolean; createdAt: string }[]
  >([]);
  const [unread, setUnread] = useState(0);

  useEffect(() => {
    fetchNotifications({ pageSize: 4 })
      .then((r) => {
        setRecentNotifications(r.notifications);
        setUnread(r.unreadCount);
      })
      .catch(() => undefined);
  }, []);

  const canReadEvents = hasFrontendPermission(user, 'events:read');
  const canCreateEvents = hasFrontendPermission(user, 'events:create');
  const canReadRequests = hasFrontendPermission(user, 'requests:read');
  const canReadReturns = hasFrontendPermission(user, 'returns:read');
  const canReadInventory = hasFrontendPermission(user, 'inventory:read');

  return (
    <div className="space-y-6">
      {/* KPI stats */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        <StatCard
          icon={<CalendarIcon className="h-5 w-5" />}
          title="Assigned Events"
          value={stats.assignedEventsCount}
          sub="Events in your scope"
          tone="sky"
          to={canReadEvents ? '/events' : undefined}
        />
        <StatCard
          icon={<CalendarIcon className="h-5 w-5" />}
          title="Upcoming"
          value={stats.upcomingCount}
          sub="Scheduled ahead"
          tone="primary"
          to={canReadEvents ? '/calendar' : undefined}
        />
        <StatCard
          icon={
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5" aria-hidden="true">
              <path d="M12 6v6l4 2m6-2a10 10 0 11-20 0 10 10 0 0120 0z" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          }
          title="In Progress"
          value={stats.inProgressCount}
          sub={`${stats.pendingExecutionCount} awaiting start`}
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
          sub="Finished events"
          tone="green"
          to={canReadEvents ? '/events' : undefined}
        />
        <StatCard
          icon={<ClipboardIcon className="h-5 w-5" />}
          title="Materials Issued"
          value={stats.issuedMaterialsCount}
          sub={`${pending.pendingCount} pending requests`}
          tone="primary"
          to={canReadRequests ? '/requests' : undefined}
        />
        <StatCard
          icon={
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-5 w-5" aria-hidden="true">
              <path d="M9 14l-4-4 4-4M5 10h11a4 4 0 110 8h-1" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          }
          title="Pending Returns"
          value={stats.pendingReturnsCount}
          sub="Awaiting admin review"
          tone="amber"
          to={canReadReturns ? '/returns' : undefined}
        />
      </div>

      {/* Permission-gated quick actions */}
      {(canReadEvents || canCreateEvents || canReadRequests || canReadReturns || canReadInventory) && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-1 text-[10px] font-bold uppercase tracking-[0.2em] text-muted">Quick Actions</span>
          {canReadEvents && (
            <>
              <Link
                to="/events"
                className="rounded-xl bg-primary px-3.5 py-2 text-xs font-semibold text-primary-foreground shadow-sm transition hover:bg-primary-dark"
              >
                View Assigned Events
              </Link>
              <Link
                to="/calendar"
                className="rounded-xl border border-border-strong/60 bg-card px-3.5 py-2 text-xs font-semibold text-ink transition hover:border-primary hover:text-primary"
              >
                Event Calendar
              </Link>
            </>
          )}
          {canCreateEvents && (
            <Link
              to="/events/new"
              className="rounded-xl border border-border-strong/60 bg-card px-3.5 py-2 text-xs font-semibold text-ink transition hover:border-primary hover:text-primary"
            >
              + Create Event
            </Link>
          )}
          {canReadRequests && (
            <Link
              to="/requests"
              className="rounded-xl border border-border-strong/60 bg-card px-3.5 py-2 text-xs font-semibold text-ink transition hover:border-primary hover:text-primary"
            >
              Manage Issued Materials
            </Link>
          )}
          {canReadReturns && (
            <Link
              to="/returns"
              className="rounded-xl border border-border-strong/60 bg-card px-3.5 py-2 text-xs font-semibold text-ink transition hover:border-primary hover:text-primary"
            >
              Return Remaining Materials
            </Link>
          )}
          {canReadInventory && (
            <Link
              to="/inventory"
              className="rounded-xl border border-border-strong/60 bg-card px-3.5 py-2 text-xs font-semibold text-ink transition hover:border-primary hover:text-primary"
            >
              View Inventory
            </Link>
          )}
        </div>
      )}

      {/* Today's events */}
      <DashboardWidget
        title="Today's Assigned Events"
        action={canReadEvents ? 'Open Calendar' : undefined}
        actionTo={canReadEvents ? '/calendar' : undefined}
      >
        <EventList
          events={summary.todaysEvents}
          emptyMessage="No events scheduled for today."
          emptyHint="Check your assigned and upcoming events below."
        />
      </DashboardWidget>

      {/* Assigned Events & Pending Execution Activities */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <DashboardWidget
          title="Assigned & Upcoming Events"
          action={canReadEvents ? 'All Events' : undefined}
          actionTo={canReadEvents ? '/events' : undefined}
        >
          {assignedEvents.length === 0 ? (
            <WidgetEmpty
              message="No active events assigned right now."
              hint="Upcoming assigned events will appear here automatically."
            />
          ) : (
            <ul className="divide-y divide-border/70">
              {assignedEvents.map((ev) => (
                <li key={ev.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <Link
                      to={canReadEvents ? `/events/${ev.id}` : '#'}
                      className="block truncate text-sm font-semibold text-ink transition hover:text-primary"
                    >
                      {ev.name}
                    </Link>
                    <p className="mt-0.5 truncate text-xs text-secondary">
                      {ev.eventCode} · {formatShortDate(ev.eventDate)} · {ev.startTime} · {ev.numberOfPeople} people
                    </p>
                  </div>
                  <div className="flex flex-none items-center gap-2">
                    <EventStatusBadge status={ev.status} />
                    {ev.executionStatus && (
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                          EXECUTION_STATUS_STYLES[ev.executionStatus] ?? 'border-slate-300 bg-slate-100 text-slate-700'
                        }`}
                      >
                        {formatStatusLabel(ev.executionStatus)}
                      </span>
                    )}
                    {canReadEvents && (
                      <Link
                        to={`/events/${ev.id}`}
                        className="rounded-lg border border-border-strong/60 px-2.5 py-1 text-[11px] font-semibold text-ink transition hover:border-primary hover:text-primary"
                      >
                        Details
                      </Link>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </DashboardWidget>

        <DashboardWidget
          title="Execution Activities"
          action={canReadEvents ? 'View Events' : undefined}
          actionTo={canReadEvents ? '/events' : undefined}
        >
          {executionTasks.length === 0 ? (
            <WidgetEmpty
              message="No execution tasks assigned yet."
              hint="Tasks appear here once execution is assigned after materials are issued."
            />
          ) : (
            <ul className="divide-y divide-border/70">
              {executionTasks.map((task) => (
                <li key={task.id} className="flex items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <Link
                      to={canReadEvents ? `/events/${task.eventId}` : '#'}
                      className="block truncate text-sm font-semibold text-ink transition hover:text-primary"
                    >
                      {task.eventName}
                    </Link>
                    <p className="mt-0.5 truncate text-xs text-secondary">
                      {task.eventCode} · {formatShortDate(task.eventDate)} at {task.startTime}
                      {task.location ? ` · ${task.location}` : ''}
                    </p>
                  </div>
                  <div className="flex flex-none items-center gap-2">
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                        EXECUTION_STATUS_STYLES[task.status] ?? 'border-slate-300 bg-slate-100 text-slate-700'
                      }`}
                    >
                      {formatStatusLabel(task.status)}
                    </span>
                    {canReadEvents && task.status !== 'COMPLETED' && (
                      <Link
                        to={`/events/${task.eventId}`}
                        className="rounded-lg border border-primary/40 bg-primary/5 px-2.5 py-1 text-[11px] font-semibold text-primary transition hover:bg-primary hover:text-primary-foreground"
                      >
                        Update
                      </Link>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </DashboardWidget>
      </div>

      {/* Materials Issued & Material Returns */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <DashboardWidget
          title="Materials Issued for Assigned Events"
          action={canReadRequests ? 'Requests' : undefined}
          actionTo={canReadRequests ? '/requests' : undefined}
        >
          {issuedMaterials.length === 0 ? (
            <WidgetEmpty
              message="No materials issued to your events yet."
              hint="Approved material issues will be listed here once dispatched."
            />
          ) : (
            <ul className="divide-y divide-border/70">
              {issuedMaterials.map((item) => (
                <li key={item.id} className="flex items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-ink">{item.itemName}</p>
                    <p className="mt-0.5 truncate text-xs text-secondary">
                      {item.eventCode ? `${item.eventCode} · ` : ''}
                      {item.eventName}
                    </p>
                  </div>
                  <div className="flex-none text-right">
                    <p className="text-sm font-bold tabular-nums text-primary">
                      {item.quantity} {item.unit}
                    </p>
                    <p className="text-[11px] text-muted">
                      {new Date(item.createdAt).toLocaleDateString('en-GB', {
                        timeZone: 'Asia/Kolkata',
                        day: '2-digit',
                        month: 'short',
                      })}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </DashboardWidget>

        <DashboardWidget
          title="Material Return Status"
          action={canReadReturns ? 'View Returns' : undefined}
          actionTo={canReadReturns ? '/returns' : undefined}
        >
          {materialReturns.items.length === 0 ? (
            <WidgetEmpty
              message="No material returns recorded."
              hint="Submit unused issued stock after event completion from the Returns page or event view."
            />
          ) : (
            <ul className="divide-y divide-border/70">
              {materialReturns.items.map((ret) => (
                <li key={ret.id} className="flex items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <Link
                      to={canReadReturns ? '/returns' : `/events/${ret.eventId}`}
                      className="block truncate text-sm font-semibold text-ink transition hover:text-primary"
                    >
                      {ret.returnCode} — {ret.eventName}
                    </Link>
                    <p className="mt-0.5 text-xs text-secondary">
                      {ret.eventCode} · {ret.itemCount} items ·{' '}
                      {new Date(ret.requestedAt).toLocaleDateString('en-GB', {
                        timeZone: 'Asia/Kolkata',
                        day: '2-digit',
                        month: 'short',
                      })}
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
          )}
        </DashboardWidget>
      </div>

      {/* Material Requests & Notifications */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <DashboardWidget
          title="My Material Requests"
          action={canReadRequests ? 'View All' : undefined}
          actionTo={canReadRequests ? '/requests' : undefined}
        >
          {pending.items.length === 0 ? (
            <WidgetEmpty
              message="No material requests yet."
              hint="Create one from an assigned event with material planning."
            />
          ) : (
            <ul className="divide-y divide-border/70">
              {pending.items.map((r) => (
                <li key={r.id}>
                  <Link
                    to={canReadRequests ? `/requests/${r.id}` : `/events/${r.eventId}`}
                    className="flex items-center justify-between gap-3 py-2.5 transition hover:text-primary"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-ink">{r.requestCode} — {r.eventName}</p>
                      <p className="mt-0.5 text-[11px] text-muted">{r.itemCount} items · {formatShortDate(r.eventDate)}</p>
                    </div>
                    <span
                      className={`flex-none rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                        REQUEST_STATUS_STYLES[r.status] ?? 'border-slate-300 bg-slate-100 text-slate-700'
                      }`}
                    >
                      {formatStatusLabel(r.status)}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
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
                  New assignments, request approvals, and return reviews update in real time.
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
          {unread > 0 && <p className="mt-2 text-xs font-semibold text-primary">{unread} unread — open the bell to act.</p>}
        </DashboardWidget>
      </div>
    </div>
  );
}
