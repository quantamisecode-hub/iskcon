import type { Prisma } from '@prisma/client';
import { prisma } from '../config/database.js';
import { assignmentRepository } from '../repositories/assignment.repository.js';
import type { Actor } from './event.service.js';
import { env } from '../config/env.js';
import { APP_CONSTANTS, IST_OFFSET_MS } from '../constants/app.js';

/**
 * DASHBOARD SUMMARY SERVICE (read-only, deterministic).
 * No mutations. No AI. Every number is computed from real tables:
 * Event / EventMaterial / FoodItem / Inventory / InventoryTransaction / User.
 *
 * Scope rule (same as events):
 *   ADMIN    -> own events (adminId = actor.id)
 *   EXECUTOR -> events in assigned Admin scope (+ own)
 * Inventory facts are shared operational data visible to both roles
 * (executors already see live stock in the planning UI).
 */

function istDateParts(base: Date): { year: number; month: number; day: number } {
  const ist = new Date(base.getTime() + IST_OFFSET_MS);
  return { year: ist.getUTCFullYear(), month: ist.getUTCMonth() + 1, day: ist.getUTCDate() };
}

function istToday(): { year: number; month: number; day: number } {
  return istDateParts(new Date());
}

function istDateString(date: Date): string {
  const { year, month, day } = istDateParts(date);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addDays(base: { year: number; month: number; day: number }, days: number): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(base.year, base.month - 1, base.day + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function toDateOnlyString(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

async function resolveEventScope(user: Actor): Promise<Prisma.EventWhereInput> {
  if (user.role === 'ADMIN') {
    return {
      OR: [
        { adminId: user.id },
        { createdBy: user.id },
        { creator: { role: 'EVENT_CREATOR' } },
      ],
    };
  }
  if (user.role === 'EVENT_CREATOR') {
    return { createdBy: user.id };
  }
  const assignment = await assignmentRepository.findActiveByExecutor(user.id);
  if (!assignment) {
    return { OR: [{ createdBy: user.id }, { executions: { some: { assigneeId: user.id } } }] };
  }
  return {
    OR: [
      { adminId: assignment.adminId },
      { createdBy: user.id },
      { executions: { some: { assigneeId: user.id } } },
    ],
  };
}

function serializeEvent(event: {
  id: string;
  eventCode: string;
  name: string;
  eventDate: Date;
  startTime: string;
  numberOfPeople: number;
  location: string | null;
  status: string;
  _count?: { dishes: number };
}) {
  return {
    id: event.id,
    eventCode: event.eventCode,
    name: event.name,
    eventDate: event.eventDate.toISOString().slice(0, 10),
    startTime: event.startTime,
    numberOfPeople: event.numberOfPeople,
    location: event.location,
    status: event.status,
    dishCount: event._count?.dishes ?? 0,
  };
}

export const dashboardService = {
  async summary(user: Actor) {
    const today = istToday();
    const todayStr = toDateOnlyString(today.year, today.month, today.day);
    const in14Days = addDays(today, 14);
    const in30Days = addDays(today, 30);
    const tomorrow = addDays(today, 1);
    const todayStart = new Date(Date.UTC(today.year, today.month - 1, today.day));
    const todayEnd = new Date(Date.UTC(tomorrow.year, tomorrow.month - 1, tomorrow.day));
    const upcomingEnd = new Date(Date.UTC(in14Days.year, in14Days.month - 1, in14Days.day + 1));
    const to30 = new Date(Date.UTC(in30Days.year, in30Days.month - 1, in30Days.day + 1));

    const scope = await resolveEventScope(user);

    // ---- Event data (scoped) ----
    const [scopedToday, scopedUpcoming, scopedLongRange] = await Promise.all([
      prisma.event.findMany({
        where: { AND: [scope, { eventDate: { gte: todayStart, lt: todayEnd } }] },
        orderBy: [{ startTime: 'asc' }],
        include: { _count: { select: { dishes: true } } },
      }),
      prisma.event.findMany({
        where: {
          AND: [scope, { eventDate: { gte: todayEnd, lt: upcomingEnd } }],
        },
        orderBy: [{ eventDate: 'asc' }, { startTime: 'asc' }],
        take: 5,
        include: { _count: { select: { dishes: true } } },
      }),
      prisma.event.findMany({
        where: {
          AND: [
            scope,
            { status: { in: ['PLANNING', 'READY'] }, eventDate: { gte: todayStart, lt: to30 } },
          ],
        },
        select: { id: true, name: true, eventDate: true },
      }),
    ]);

    const todaysEvents = scopedToday.map(serializeEvent);
    const upcomingEvents = scopedUpcoming.map(serializeEvent);

    if (user.role === 'EVENT_CREATOR') {
      const in7Days = addDays(today, 7);
      const sevenDayCutoff = new Date(Date.UTC(in7Days.year, in7Days.month - 1, in7Days.day + 1));

      const [
        totalCreated,
        upcomingCount,
        completedCount,
        draftCount,
        planningCount,
        readyCount,
        cancelledCount,
        recentCreatedRaw,
        attentionCandidates,
        pendingReqCount,
        recentReqs,
        recentReturnsRaw,
      ] = await Promise.all([
        prisma.event.count({ where: scope }),
        prisma.event.count({
          where: {
            AND: [
              scope,
              { eventDate: { gte: todayStart }, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
            ],
          },
        }),
        prisma.event.count({ where: { AND: [scope, { status: 'COMPLETED' }] } }),
        prisma.event.count({ where: { AND: [scope, { status: 'DRAFT' }] } }),
        prisma.event.count({ where: { AND: [scope, { status: 'PLANNING' }] } }),
        prisma.event.count({ where: { AND: [scope, { status: 'READY' }] } }),
        prisma.event.count({ where: { AND: [scope, { status: 'CANCELLED' }] } }),
        prisma.event.findMany({
          where: scope,
          orderBy: [{ createdAt: 'desc' }],
          take: 5,
          include: { _count: { select: { dishes: true } } },
        }),
        prisma.event.findMany({
          where: { AND: [scope, { status: { in: ['DRAFT', 'PLANNING', 'READY'] } }] },
          orderBy: [{ eventDate: 'asc' }, { startTime: 'asc' }],
          take: 25,
          include: { _count: { select: { dishes: true, materialRequests: true } } },
        }),
        prisma.materialRequest.count({ where: { requestedById: user.id, status: 'PENDING_APPROVAL' } }),
        prisma.materialRequest.findMany({
          where: { requestedById: user.id },
          orderBy: { createdAt: 'desc' },
          take: 5,
          include: {
            event: { select: { id: true, name: true, eventDate: true } },
            _count: { select: { items: true } },
          },
        }),
        prisma.materialReturn.findMany({
          where: { event: { createdBy: user.id } },
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: {
            id: true,
            returnCode: true,
            eventId: true,
            status: true,
            requestedAt: true,
            event: { select: { name: true, eventCode: true } },
            _count: { select: { items: true } },
          },
        }),
      ]);

      const attentionEvents = attentionCandidates
        .map((ev) => {
          const reasons: string[] = [];
          if (ev.eventDate < todayStart) {
            reasons.push('Event date has passed — update or mark completed');
          }
          if (ev.status === 'DRAFT') {
            reasons.push('Still in Draft');
          }
          if ((ev._count?.dishes ?? 0) === 0) {
            reasons.push('No dishes added yet');
          }
          if (
            ev.eventDate >= todayStart &&
            ev.eventDate < sevenDayCutoff &&
            ev.status !== 'READY'
          ) {
            reasons.push('Scheduled within 7 days — not Ready yet');
          }
          if (
            ev.status === 'READY' &&
            (ev._count?.materialRequests ?? 0) === 0 &&
            (ev._count?.dishes ?? 0) > 0
          ) {
            reasons.push('Ready event has no material request yet');
          }
          return { event: ev, reasons };
        })
        .filter((entry) => entry.reasons.length > 0)
        .slice(0, 6)
        .map(({ event, reasons }) => ({
          ...serializeEvent(event),
          reasons,
        }));

      return {
        role: 'EVENT_CREATOR' as const,
        generatedAt: new Date().toISOString(),
        timezone: env.NODE_ENV === 'test' ? 'UTC' : APP_CONSTANTS.timeZone,
        today: todayStr,
        stats: {
          totalCreated,
          upcomingCount,
          completedCount,
          pendingCount: draftCount + planningCount,
          readyCount,
          cancelledCount,
          attentionCount: attentionEvents.length,
          pendingRequestCount: pendingReqCount,
        },
        statusBreakdown: {
          DRAFT: draftCount,
          PLANNING: planningCount,
          READY: readyCount,
          COMPLETED: completedCount,
          CANCELLED: cancelledCount,
        },
        todaysEvents,
        upcomingEvents,
        attentionEvents,
        recentEvents: recentCreatedRaw.map((ev) => ({
          ...serializeEvent(ev),
          createdAt: ev.createdAt.toISOString(),
        })),
        pendingRequests: {
          pendingCount: pendingReqCount,
          items: recentReqs.map((r) => ({
            id: r.id,
            requestCode: r.requestCode,
            eventId: r.eventId,
            eventName: r.event.name,
            eventDate: r.event.eventDate.toISOString().slice(0, 10),
            itemCount: r._count.items,
            status: r.status,
            createdAt: r.createdAt.toISOString(),
          })),
        },
        // Never expose material prices/values to EVENT_CREATOR.
        recentReturns: recentReturnsRaw.map((ret) => ({
          id: ret.id,
          returnCode: ret.returnCode,
          eventId: ret.eventId,
          eventName: ret.event.name,
          eventCode: ret.event.eventCode,
          status: ret.status,
          requestedAt: ret.requestedAt.toISOString(),
          itemCount: ret._count.items,
        })),
      };
    }

    if (user.role !== 'ADMIN') {
      const requestWhere: Prisma.MaterialRequestWhereInput = { requestedById: user.id };
      const scopedEventsList = await prisma.event.findMany({
        where: scope,
        select: { id: true, name: true, eventCode: true },
        take: 250,
      });
      const scopedEventIds = scopedEventsList.map((e) => e.id);
      const scopedEventMap = new Map(scopedEventsList.map((e) => [e.id, e]));

      const [
        assignedEventsCount,
        upcomingCount,
        inProgressCount,
        pendingExecutionCount,
        completedCount,
        assignedEventsRaw,
        executionTasksRaw,
        pendingCount,
        recentRequests,
        issuedMaterialsCount,
        recentIssuedRaw,
        pendingReturnsCount,
        recentReturnsRaw,
      ] = await Promise.all([
        prisma.event.count({ where: scope }),
        prisma.event.count({
          where: {
            AND: [
              scope,
              { eventDate: { gte: todayStart }, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
            ],
          },
        }),
        prisma.executionTask.count({
          where: {
            assigneeId: user.id,
            status: { in: ['IN_PROGRESS', 'PREPARATION_COMPLETED', 'DISTRIBUTION_COMPLETED'] },
          },
        }),
        prisma.executionTask.count({
          where: { assigneeId: user.id, status: 'ASSIGNED' },
        }),
        prisma.event.count({ where: { AND: [scope, { status: 'COMPLETED' }] } }),
        prisma.event.findMany({
          where: { AND: [scope, { status: { in: ['DRAFT', 'PLANNING', 'READY'] } }] },
          orderBy: [{ eventDate: 'asc' }, { startTime: 'asc' }],
          take: 8,
          include: {
            _count: { select: { dishes: true } },
            executions: {
              where: { assigneeId: user.id },
              select: { id: true, status: true },
              take: 1,
            },
          },
        }),
        prisma.executionTask.findMany({
          where: { assigneeId: user.id, status: { not: 'CANCELLED' } },
          orderBy: [{ updatedAt: 'desc' }],
          take: 6,
          include: {
            event: {
              select: {
                id: true,
                eventCode: true,
                name: true,
                eventDate: true,
                startTime: true,
                location: true,
                status: true,
              },
            },
          },
        }),
        prisma.materialRequest.count({ where: { ...requestWhere, status: 'PENDING_APPROVAL' } }),
        prisma.materialRequest.findMany({
          where: requestWhere,
          orderBy: { createdAt: 'desc' },
          take: 5,
          include: {
            event: { select: { id: true, name: true, eventDate: true } },
            _count: { select: { items: true } },
          },
        }),
        scopedEventIds.length > 0
          ? prisma.inventoryTransaction.count({
              where: { transactionType: 'STOCK_OUT', eventId: { in: scopedEventIds } },
            })
          : Promise.resolve(0),
        scopedEventIds.length > 0
          ? prisma.inventoryTransaction.findMany({
              where: { transactionType: 'STOCK_OUT', eventId: { in: scopedEventIds } },
              orderBy: { createdAt: 'desc' },
              take: 8,
              select: {
                id: true,
                eventId: true,
                quantity: true,
                createdAt: true,
                remarks: true,
                foodItem: {
                  select: {
                    name: true,
                    unit: { select: { symbol: true } },
                  },
                },
              },
            })
          : Promise.resolve([]),
        prisma.materialReturn.count({
          where: {
            OR: [{ requesterId: user.id }, ...(scopedEventIds.length > 0 ? [{ eventId: { in: scopedEventIds } }] : [])],
            status: 'PENDING_ADMIN_REVIEW',
          },
        }),
        prisma.materialReturn.findMany({
          where: {
            OR: [{ requesterId: user.id }, ...(scopedEventIds.length > 0 ? [{ eventId: { in: scopedEventIds } }] : [])],
          },
          orderBy: { requestedAt: 'desc' },
          take: 5,
          select: {
            id: true,
            returnCode: true,
            eventId: true,
            status: true,
            requestedAt: true,
            event: { select: { name: true, eventCode: true } },
            _count: { select: { items: true } },
          },
        }),
      ]);

      return {
        role: 'EXECUTOR' as const,
        generatedAt: new Date().toISOString(),
        timezone: env.NODE_ENV === 'test' ? 'UTC' : APP_CONSTANTS.timeZone,
        today: todayStr,
        todaysEvents,
        upcomingEvents,
        assignedEvents: assignedEventsRaw.map((ev) => ({
          ...serializeEvent(ev),
          executionStatus: ev.executions[0]?.status ?? null,
        })),
        executionTasks: executionTasksRaw.map((t) => ({
          id: t.id,
          eventId: t.eventId,
          eventCode: t.event.eventCode,
          eventName: t.event.name,
          eventDate: t.event.eventDate.toISOString().slice(0, 10),
          startTime: t.event.startTime,
          location: t.event.location,
          eventStatus: t.event.status,
          status: t.status,
          updatedAt: t.updatedAt.toISOString(),
        })),
        issuedMaterials: recentIssuedRaw.map((tx) => {
          const ev = tx.eventId ? scopedEventMap.get(tx.eventId) : undefined;
          return {
            id: tx.id,
            eventId: tx.eventId,
            eventName: ev?.name ?? 'Event Issue',
            eventCode: ev?.eventCode ?? null,
            itemName: tx.foodItem.name,
            unit: tx.foodItem.unit.symbol,
            quantity: Number(tx.quantity),
            createdAt: tx.createdAt.toISOString(),
            remarks: tx.remarks,
          };
        }),
        materialReturns: {
          pendingCount: pendingReturnsCount,
          items: recentReturnsRaw.map((ret) => ({
            id: ret.id,
            returnCode: ret.returnCode,
            eventId: ret.eventId,
            eventName: ret.event.name,
            eventCode: ret.event.eventCode,
            status: ret.status,
            requestedAt: ret.requestedAt.toISOString(),
            itemCount: ret._count.items,
          })),
        },
        pendingRequests: {
          pendingCount,
          items: recentRequests.map((r) => ({
            id: r.id,
            requestCode: r.requestCode,
            eventId: r.eventId,
            eventName: r.event.name,
            eventDate: r.event.eventDate.toISOString().slice(0, 10),
            itemCount: r._count.items,
            status: r.status,
            createdAt: r.createdAt.toISOString(),
          })),
        },
        stats: {
          assignedEventsCount,
          upcomingCount,
          inProgressCount,
          pendingExecutionCount,
          completedCount,
          pendingRequestsCount: pendingCount,
          issuedMaterialsCount,
          pendingReturnsCount,
        },
        kpis: {
          pendingRequestCount: pendingCount,
        },
      };
    }

    // ---- Pending material requests (ADMIN scope) ----
    const pendingRequestsRaw = await prisma.materialRequest.findMany({
      where: { adminId: user.id, status: 'PENDING_APPROVAL' },
      orderBy: { createdAt: 'desc' },
      take: 5,
      include: {
        event: { select: { id: true, name: true, eventDate: true, numberOfPeople: true } },
        requestedBy: { select: { id: true, firstName: true, lastName: true, email: true } },
        _count: { select: { items: true } },
      },
    });
    const pendingApprovalCount = await prisma.materialRequest.count({ where: { adminId: user.id, status: 'PENDING_APPROVAL' } });
    const draftCount = await prisma.materialRequest.count({ where: { adminId: user.id, status: 'DRAFT' } });

    const [pendingReturnsCount, materialReturnsRaw] = await Promise.all([
      prisma.materialReturn.count({ where: { status: 'PENDING_ADMIN_REVIEW' } }),
      prisma.materialReturn.findMany({
        where: { status: { not: 'DRAFT' } },
        orderBy: [{ requestedAt: 'desc' }],
        take: 15,
        include: {
          event: { select: { id: true, name: true, eventCode: true } },
          requester: { select: { id: true, firstName: true, lastName: true } },
          items: {
            select: {
              requestedReturnQuantity: true,
              foodItem: { select: { name: true } },
              unit: { select: { symbol: true } },
            },
          },
        },
      }),
    ]);
    // Keep PENDING_ADMIN_REVIEW entries at the top for immediate admin action.
    materialReturnsRaw.sort((a, b) => {
      const aPending = a.status === 'PENDING_ADMIN_REVIEW' ? 0 : 1;
      const bPending = b.status === 'PENDING_ADMIN_REVIEW' ? 0 : 1;
      if (aPending !== bPending) return aPending - bPending;
      return b.requestedAt.getTime() - a.requestedAt.getTime();
    });
    // Recent trend for top items: STOCK_OUT count last 7 days vs previous 7 days (deterministic)
    const last7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const last14 = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    const [recentOut, previousOut] = await Promise.all([
      prisma.inventoryTransaction.groupBy({ by: ['foodItemId'], where: { transactionType: 'STOCK_OUT', createdAt: { gte: last7 } }, _count: { id: true } }),
      prisma.inventoryTransaction.groupBy({ by: ['foodItemId'], where: { transactionType: 'STOCK_OUT', createdAt: { gte: last14, lt: last7 } }, _count: { id: true } }),
    ]);
    const itemNames = await prisma.foodItem.findMany({ where: { id: { in: [...recentOut, ...previousOut].map((g) => g.foodItemId) } }, select: { id: true, name: true } });
    const nameMap = new Map(itemNames.map((i) => [i.id, i.name]));
    const demandTrend = recentOut
      .map((g) => {
        const prev = previousOut.find((p) => p.foodItemId === g.foodItemId)?._count.id ?? 0;
        const cur = g._count.id;
        const delta = prev === 0 ? (cur > 0 ? 100 : 0) : Math.round(((cur - prev) / prev) * 100);
        return {
          foodItemId: g.foodItemId,
          name: nameMap.get(g.foodItemId) ?? 'Unknown',
          recentCount: cur,
          previousCount: prev,
          deltaPct: delta,
          trend: delta > 10 ? ('increasing' as const) : delta < -10 ? ('decreasing' as const) : ('stable' as const),
        };
      })
      .sort((a, b) => b.recentCount - a.recentCount)
      .slice(0, 3);
    const allItems = await prisma.foodItem.findMany({ select: { id: true, name: true } });
    const txCount = await prisma.inventoryTransaction.groupBy({ by: ['foodItemId'], _count: { id: true } });
    const hasData = txCount.length > 0;
    const notEnoughDataFor = allItems.filter((i) => !txCount.some((t) => t.foodItemId === i.id)).map((i) => i.name).slice(0, 3);

    // ---- Inventory facts (ADMIN sees the full operational picture) ----
    const inventories = await prisma.inventory.findMany({
      include: {
        foodItem: {
          select: { id: true, name: true, isActive: true, minimumStock: true, reorderLevel: true, unit: { select: { symbol: true } } },
        },
      },
    });

    let totalActiveItems = 0;
    let totalStock = 0;
    let itemsInStock = 0;
    let outOfStock = 0;
    let critical = 0;
    let low = 0;
    let healthy = 0;
    // Mixed units (kg / L / pcs …) can never be summed meaningfully, so the
    // KPI card shows coverage + a per-unit breakdown instead of one total.
    const stockByUnit = new Map<string, number>();
    const lowStockItems: { id: string; name: string; quantity: number; minimumStock: number; reorderLevel: number; unit: string }[] = [];

    for (const row of inventories) {
      if (row.foodItem.isActive) totalActiveItems += 1;
      const qty = Number(row.currentQuantity);
      totalStock += qty;
      if (qty > 0) itemsInStock += 1;
      const unitSymbol = row.foodItem.unit.symbol;
      stockByUnit.set(unitSymbol, (stockByUnit.get(unitSymbol) ?? 0) + qty);
      if (qty === 0) {
        outOfStock += 1;
        if (row.foodItem.isActive) lowStockItems.push({ id: row.foodItem.id, name: row.foodItem.name, quantity: 0, minimumStock: row.foodItem.minimumStock, reorderLevel: row.foodItem.reorderLevel, unit: row.foodItem.unit.symbol });
      } else if (qty <= row.foodItem.minimumStock) {
        critical += 1;
        if (row.foodItem.isActive) lowStockItems.push({ id: row.foodItem.id, name: row.foodItem.name, quantity: qty, minimumStock: row.foodItem.minimumStock, reorderLevel: row.foodItem.reorderLevel, unit: row.foodItem.unit.symbol });
      } else if (qty <= row.foodItem.reorderLevel) {
        low += 1;
        if (row.foodItem.isActive) lowStockItems.push({ id: row.foodItem.id, name: row.foodItem.name, quantity: qty, minimumStock: row.foodItem.minimumStock, reorderLevel: row.foodItem.reorderLevel, unit: row.foodItem.unit.symbol });
      } else {
        healthy += 1;
      }
    }
    lowStockItems.sort((a, b) => a.quantity - b.quantity);

    // ---- Stock movement (last 7 days, IST) ----
    const weekAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
    const recentTx = await prisma.inventoryTransaction.findMany({
      where: {
        createdAt: { gte: weekAgo },
        transactionType: { in: ['STOCK_IN', 'STOCK_OUT', 'ADJUSTMENT', 'RETURN'] },
      },
      select: { quantity: true, transactionType: true, createdAt: true },
    });
    const movementMap = new Map<string, { stockIn: number; stockOut: number }>();
    for (let i = 6; i >= 0; i -= 1) {
      const d = new Date(Date.now() - i * 24 * 60 * 60 * 1000);
      movementMap.set(istDateString(d), { stockIn: 0, stockOut: 0 });
    }
    for (const tx of recentTx) {
      const key = istDateString(tx.createdAt);
      const bucket = movementMap.get(key);
      if (!bucket) continue;
      if (tx.transactionType === 'STOCK_IN' || tx.transactionType === 'RETURN') bucket.stockIn += Number(tx.quantity);
      if (tx.transactionType === 'STOCK_OUT') bucket.stockOut += Number(tx.quantity);
    }
    const stockMovement7d = [...movementMap.entries()].map(([date, values]) => ({ date, ...values }));

    // "Stock Today" reuses TODAY'S BUCKET from the chart above rather than
    // re-querying, so the KPI and the 7-day chart can never disagree again.
    // Quantities (not transaction counts), and an accepted RETURN counts as
    // stock-in — it physically restocks inventory, exactly like the chart.
    const todayBucket = movementMap.get(istDateString(new Date())) ?? { stockIn: 0, stockOut: 0 };
    const stockInToday = todayBucket.stockIn;
    const stockOutToday = todayBucket.stockOut;

    // ---- Frequently used items (all-time, deterministic) ----
    const topGroups = await prisma.inventoryTransaction.groupBy({
      by: ['foodItemId'],
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
      take: 5,
    });
    const topIds = topGroups.map((g) => g.foodItemId);
    const topItems = topIds.length
      ? await prisma.foodItem.findMany({ where: { id: { in: topIds } }, select: { id: true, name: true } })
      : [];
    const nameById = new Map(topItems.map((item) => [item.id, item.name]));
    const frequentlyUsedItems = topGroups.map((group) => ({
      foodItemId: group.foodItemId,
      name: nameById.get(group.foodItemId) ?? 'Unknown',
      transactionCount: group._count.id,
    }));

    // ---- Recent activity (last 10) ----
    const recentRaw = await prisma.inventoryTransaction.findMany({
      orderBy: { createdAt: 'desc' },
      take: 10,
      include: { foodItem: { select: { name: true } } },
    });
    const actorIds = [...new Set(recentRaw.map((tx) => tx.performedBy).filter((id): id is string => Boolean(id)))];
    const actors = actorIds.length
      ? await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, firstName: true, lastName: true } })
      : [];
    const actorById = new Map(actors.map((actor) => [actor.id, `${actor.firstName} ${actor.lastName}`]));
    const recentActivity = recentRaw.map((tx) => ({
      id: tx.id,
      item: tx.foodItem.name,
      transactionType: tx.transactionType,
      quantity: tx.quantity,
      createdAt: tx.createdAt.toISOString(),
      performedBy: tx.performedBy ? actorById.get(tx.performedBy) ?? 'Unknown' : 'System',
    }));

    // ---- Deterministic operational alerts ----
    const alerts: { id: string; severity: 'danger' | 'warning' | 'info'; title: string; detail: string }[] = [];
    for (const item of lowStockItems.filter((i) => i.quantity === 0).slice(0, 2)) {
      alerts.push({ id: `out-${item.id}`, severity: 'danger', title: `${item.name} is out of stock`, detail: `Current stock 0 ${item.unit}. Reorder immediately.` });
    }
    for (const item of lowStockItems.filter((i) => i.quantity > 0).slice(0, 2)) {
      alerts.push({ id: `low-${item.id}`, severity: 'warning', title: `${item.name} running low`, detail: `${item.quantity} ${item.unit} remaining — reorder level ${item.reorderLevel} ${item.unit}.` });
    }

    const largeEvents = scopedUpcoming.filter((event) => event.numberOfPeople >= 200);
    for (const event of largeEvents.slice(0, 2)) {
      alerts.push({
        id: `large-${event.id}`,
        severity: 'info',
        title: `Large event: ${event.name}`,
        detail: `${event.numberOfPeople} people on ${event.eventDate.toISOString().slice(0, 10)}. Review material planning.`,
      });
    }

    if (scopedLongRange.length > 0) {
      const shortEvents = scopedLongRange.slice(0, 3);
      for (const event of shortEvents) {
        const lines = await prisma.eventMaterial.findMany({
          where: { eventDish: { eventId: event.id } },
          select: { plannedQuantity: true, foodItemId: true, foodItem: { select: { name: true, inventory: { select: { currentQuantity: true } }, unit: { select: { symbol: true } } } } },
        });
        const plannedByItem = new Map<string, { name: string; planned: number; current: number; unit: string }>();
        for (const line of lines) {
          const existing = plannedByItem.get(line.foodItemId);
          if (existing) {
            existing.planned += Number(line.plannedQuantity);
          } else {
            plannedByItem.set(line.foodItemId, {
              name: line.foodItem.name,
              planned: Number(line.plannedQuantity),
              current: Number(line.foodItem.inventory?.currentQuantity ?? 0),
              unit: line.foodItem.unit.symbol,
            });
          }
        }
        for (const [foodItemId, aggregate] of plannedByItem) {
          if (aggregate.planned > aggregate.current) {
            alerts.push({
              id: `shortfall-${event.id}-${foodItemId}`,
              severity: 'danger',
              title: `Insufficient stock for ${event.name}`,
              detail: `Planned ${aggregate.planned} ${aggregate.unit} of ${aggregate.name}, only ${aggregate.current} ${aggregate.unit} in stock.`,
            });
          }
        }
      }
    }

    return {
      role: 'ADMIN' as const,
      generatedAt: new Date().toISOString(),
      timezone: APP_CONSTANTS.timeZone,
      today: todayStr,
      kpis: {
        totalFoodItems: totalActiveItems,
        totalCurrentStock: totalStock,
        /** Coverage: how many tracked items actually hold stock right now. */
        itemsInStock,
        totalItems: inventories.length,
        lowStockCount: low,
        criticalCount: critical,
        outOfStockCount: outOfStock,
        healthyCount: healthy,
        todaysEventCount: todaysEvents.length,
        stockInToday,
        stockOutToday,
        pendingRequestCount: pendingApprovalCount,
        draftRequestCount: draftCount,
        reorderRequiredCount: low + critical + outOfStock,
      },
      /** Per-unit totals — the only honest way to total mixed units of measure. */
      stockByUnit: [...stockByUnit.entries()]
        .map(([unit, quantity]) => ({ unit, quantity }))
        .sort((a, b) => b.quantity - a.quantity),
      todaysEvents,
      upcomingEvents,
      lowStockItems: lowStockItems.slice(0, 6),
      inventoryHealth: { healthy, low, critical, outOfStock },
      reorderRequired: lowStockItems.slice(0, 6),
      stockMovement7d,
      frequentlyUsedItems,
      recentActivity,
      alerts,
      demandTrend,
      hasData,
      notEnoughDataFor,
      pendingRequests: {
        pendingCount: pendingApprovalCount,
        draftCount,
        items: pendingRequestsRaw.map((r) => ({
          id: r.id,
          requestCode: r.requestCode,
          eventId: r.eventId,
          eventName: r.event.name,
          eventDate: r.event.eventDate.toISOString().slice(0, 10),
          itemCount: r._count.items,
          status: r.status,
          requestedBy: `${r.requestedBy.firstName} ${r.requestedBy.lastName}`.trim(),
          createdAt: r.createdAt.toISOString(),
        })),
      },
      materialReturns: {
        pendingCount: pendingReturnsCount,
        items: materialReturnsRaw.map((mr) => ({
          id: mr.id,
          returnCode: mr.returnCode,
          eventId: mr.eventId,
          eventName: mr.event.name,
          eventCode: mr.event.eventCode,
          requesterId: mr.requesterId,
          requesterName: `${mr.requester.firstName} ${mr.requester.lastName}`.trim(),
          requestedAt: mr.requestedAt.toISOString(),
          itemCount: mr.items.length,
          quantitySummary: mr.items
            .map((i) => `${Number(i.requestedReturnQuantity)} ${i.unit.symbol} ${i.foodItem.name}`)
            .join(', '),
          totalEstimatedValue: mr.totalEstimatedValue === null ? null : Number(mr.totalEstimatedValue),
          status: mr.status,
        })),
      },
    };
  },
};
