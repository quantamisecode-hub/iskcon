import type { Prisma } from '@prisma/client';
import { prisma } from '../config/database.js';
import { eventRepository } from '../repositories/event.repository.js';
import { eventDishRepository } from '../repositories/eventDish.repository.js';
import { eventMaterialRepository } from '../repositories/eventMaterial.repository.js';
import { dishRepository } from '../repositories/dish.repository.js';
import { foodItemRepository } from '../repositories/foodItem.repository.js';
import { unitRepository } from '../repositories/unit.repository.js';
import { assignmentRepository } from '../repositories/assignment.repository.js';
import { notificationRepository } from '../repositories/notification.repository.js';
import { auditLogService } from './auditLog.service.js';
import { AUDIT_ACTIONS } from '../constants/auditActions.js';
import { IST_OFFSET_MS } from '../constants/app.js';
import { ApiError } from '../middleware/error.middleware.js';
import { ERROR_CODES } from '../constants/errorCodes.js';
import { emitNotification, emitToUser, SOCKET_EVENT } from '../lib/socket.js';
import { transactionWithRetry, withDeadlockRetry } from '../lib/dbRetry.js';
import { allocateStockFifo, getDirectEventIssuedByFood } from './fifoInventory.service.js';
import { logger } from '../utils/logger.js';
import { hasUserPermission } from '../middleware/permission.middleware.js';
import type { AuthenticatedUser } from '../utils/safeUser.js';

/**
 * EVENT SERVICE (Phase 4)
 *
 * Planning ONLY. No stock is deducted, reserved, or transacted here - ever.
 * Every read/write is scoped:
 *   ADMIN    -> own events (adminId = actor.id)
 *   EXECUTOR -> events within the assigned Admin's scope (plus anything they created)
 *
 * Status machine: DRAFT -> PLANNING -> READY -> COMPLETED ; DRAFT/PLANNING/READY -> CANCELLED.
 * COMPLETED and CANCELLED are terminal. All other transitions are rejected.
 */

export type Actor = { id: string; role: 'ADMIN' | 'EXECUTOR' | string; permissions?: string[] };

const EVENT_EDITABLE_STATUSES = new Set(['DRAFT', 'PLANNING']);

/** Allowed status transitions. Everything else is DENIED. */
const STATUS_TRANSITIONS: Record<string, readonly string[]> = {
  DRAFT: ['PLANNING', 'CANCELLED'],
  PLANNING: ['READY', 'CANCELLED'],
  READY: ['COMPLETED', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};

const SORTABLE = new Set(['eventDate', 'name', 'createdAt', 'status', 'numberOfPeople', 'eventCode']);

function toDateOnly(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function serializeDateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function notFound(message = 'Event not found.'): ApiError {
  return new ApiError({ statusCode: 404, code: ERROR_CODES.NOT_FOUND, message });
}

function forbidden(message = 'You do not have permission to access this event.'): ApiError {
  return new ApiError({ statusCode: 403, code: ERROR_CODES.FORBIDDEN, message });
}

function conflict(message: string): ApiError {
  return new ApiError({ statusCode: 409, code: ERROR_CODES.CONFLICT, message });
}

function badRequest(message: string): ApiError {
  return new ApiError({ statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message });
}

/** Scope filter for lists/calendar/counts. Executor with no assignment sees nothing. */
async function resolveScope(user: Actor): Promise<Prisma.EventWhereInput> {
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
    return { adminId: '__unassigned__' }; // matches no row
  }
  return { OR: [{ adminId: assignment.adminId }, { createdBy: user.id }] };
}

function isInScope(scope: Prisma.EventWhereInput, event: { adminId: string; createdBy: string }): boolean {
  const or = (scope as { OR?: { adminId?: string; createdBy?: string }[] }).OR;
  if (or) {
    return or.some((clause) => clause.adminId === event.adminId || clause.createdBy === event.createdBy);
  }
  const s = scope as { adminId?: string; createdBy?: string };
  if (s.createdBy !== undefined) return s.createdBy === event.createdBy;
  return s.adminId === event.adminId;
}

/**
 * Loads an event and verifies the actor may access it.
 * Throws 404 when it does not exist (no existence leak), 403 when out of scope.
 */
async function loadEventForActor(user: Actor, id: string) {
  const event = await eventRepository.findById(id);
  if (!event) throw notFound();
  if (user.role === 'ADMIN') return event;
  const scope = await resolveScope(user);
  if (!isInScope(scope, event)) throw forbidden();
  return event;
}

/** Enforces the "planning fields editable" rule (DRAFT/PLANNING only). */
function assertEditableForPlanning(event: { status: string; name?: string }) {
  if (!EVENT_EDITABLE_STATUSES.has(event.status)) {
    throw new ApiError({
      statusCode: 409,
      code: ERROR_CODES.CONFLICT,
      message: `This event can no longer be edited while it is ${event.status}.`,
    });
  }
}

/** Event start (Asia/Kolkata wall time) expressed as an absolute instant. */
function eventStartInstant(event: { eventDate: Date; startTime: string }): Date {
  const [year, month, day] = serializeDateOnly(event.eventDate).split('-').map(Number);
  const [hour, minute] = event.startTime.split(':').map(Number);
  return new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1, hour ?? 0, minute ?? 0) - IST_OFFSET_MS);
}

function summaryOf(event: { dishes: { materials: unknown[] }[] }) {
  const totalDishes = event.dishes.length;
  const totalMaterialLines = event.dishes.reduce((sum, d) => sum + d.materials.length, 0);
  return { totalDishes, totalMaterialLines };
}

/** Statuses an event may be cancelled from. COMPLETED / CANCELLED are terminal. */
const CANCELLABLE_STATUSES = new Set(['DRAFT', 'PLANNING', 'READY']);

/** Requests with no physical issue yet — these become CANCELLED_BY_EVENT. */
const UNISSUED_REQUEST_STATUSES = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'] as const;

/** Statuses that still represent live demand in the material summary. */
const LIVE_REQUEST_STATUSES = [
  'DRAFT',
  'PENDING_APPROVAL',
  'APPROVED',
  'PARTIALLY_ISSUED',
  'ISSUED',
  'REJECTED',
] as const;

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function formatEventDate(value: Date): string {
  return value.toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' });
}

/**
 * Post-commit realtime for event lifecycle notifications (§49 matrix).
 * Same payload shape as EVENT_CANCELLED so every client sees one consistent
 * notification:new event. Emission is best-effort: a socket hiccup can never
 * fail the business operation that already committed.
 */
function emitEventLifecycleNotifications(rows: Awaited<ReturnType<typeof notificationRepository.createMany>>): void {
  for (const row of rows) {
    emitNotification(row.userId, {
      id: row.id,
      type: row.type,
      category: row.category,
      priority: row.priority,
      title: row.title,
      message: row.message,
      referenceType: row.referenceType,
      referenceId: row.referenceId,
      isRead: row.isRead,
      createdAt: row.createdAt.toISOString(),
    });
  }
}

/**
 * Delivers an event lifecycle notification batch AFTER the business operation
 * has committed. Retried on deadlock, then logged — never thrown: a transient
 * notification-insert conflict must not turn an already-committed operation
 * into a 500 (the client would retry a request that already succeeded).
 */
async function deliverEventNotifications(
  recipientIds: Set<string>,
  data: Parameters<typeof notificationRepository.createMany>[1],
): Promise<void> {
  try {
    const rows = await withDeadlockRetry(() => notificationRepository.createMany([...recipientIds], data));
    emitEventLifecycleNotifications(rows);
  } catch (err) {
    logger.warn({ err, type: data.type, referenceId: data.referenceId }, 'Event notification delivery failed after commit');
  }
}

export const eventService = {
  // ---------------------------------------------------------------
  // EVENTS
  // ---------------------------------------------------------------

  async list(user: Actor, query: {
    search?: string;
    status?: string;
    dateFrom?: string;
    dateTo?: string;
    adminId?: string;
    createdBy?: string;
    page: number;
    pageSize: number;
    sort: string;
    order: 'asc' | 'desc';
  }) {
    const scope = await resolveScope(user);

    const filters: Prisma.EventWhereInput[] = [scope];
    if (query.search) {
      filters.push({
        OR: [
          { name: { contains: query.search } },
          { eventCode: { contains: query.search } },
        ],
      });
    }
    if (query.status) filters.push({ status: query.status as never });
    if (query.dateFrom) filters.push({ eventDate: { gte: toDateOnly(query.dateFrom) } });
    if (query.dateTo) filters.push({ eventDate: { lte: toDateOnly(query.dateTo) } });
    if (query.adminId) filters.push({ adminId: query.adminId });
    if (query.createdBy) filters.push({ createdBy: query.createdBy });

    const where: Prisma.EventWhereInput = { AND: filters };
    const sortField = SORTABLE.has(query.sort) ? query.sort : 'eventDate';
    const orderBy = { [sortField]: query.order } as Prisma.EventOrderByWithRelationInput;

    const [events, total] = await Promise.all([
      eventRepository.findMany({ where, skip: (query.page - 1) * query.pageSize, take: query.pageSize, orderBy }),
      eventRepository.count(where),
    ]);

    const ids = events.map((e) => e.id);
    const [dishGroups, materialLines] = ids.length
      ? await Promise.all([
          prisma.eventDish.groupBy({ by: ['eventId'], where: { eventId: { in: ids } }, _count: { id: true } }),
          prisma.eventDish.findMany({
            where: { eventId: { in: ids } },
            select: { eventId: true, _count: { select: { materials: true } } },
          }),
        ])
      : [[], []];

    const dishCount = new Map(dishGroups.map((g) => [g.eventId, g._count.id]));
    const materialCount = new Map<string, number>();
    for (const row of materialLines) {
      materialCount.set(row.eventId, (materialCount.get(row.eventId) ?? 0) + row._count.materials);
    }

    return {
      events: events.map((event) => ({
        id: event.id,
        eventCode: event.eventCode,
        name: event.name,
        eventDate: serializeDateOnly(event.eventDate),
        startTime: event.startTime,
        numberOfPeople: event.numberOfPeople,
        location: event.location,
        status: event.status,
        createdAt: event.createdAt,
        admin: event.admin,
        creator: event.creator,
        dishCount: dishCount.get(event.id) ?? 0,
        materialLineCount: materialCount.get(event.id) ?? 0,
      })),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  },

  async getById(user: Actor, id: string) {
    const event = await loadEventForActor(user, id);
    return {
      ...serializeEvent(event),
      summary: summaryOf(event),
    };
  },

  async create(user: Actor, input: {
    name: string;
    description?: string | null;
    eventDate: string;
    startTime: string;
    numberOfPeople: number;
    location?: string | null;
    notes?: string | null;
    donationAmount?: number | null;
    donationGivenBy?: string | null;
    trNumber?: string | null;
    eventType?: string | null;
    servingType?: string | null;
    contactPerson?: string | null;
    mobileNumber?: string | null;
    status?: 'DRAFT' | 'PLANNING';
    eventCreatorId?: string | null;
  }, context: { ipAddress?: string; userAgent?: string }) {
    let adminId: string;
    let createdBy: string = user.id;

    if (user.role === 'ADMIN') {
      adminId = user.id;
      if (input.eventCreatorId) {
        const creator = await prisma.user.findUnique({ where: { id: input.eventCreatorId } });
        if (!creator || creator.role !== 'EVENT_CREATOR' || !creator.isActive) {
          throw new ApiError({
            statusCode: 400,
            code: ERROR_CODES.VALIDATION_ERROR,
            message: 'Selected Event Creator was not found or is inactive.',
          });
        }
        createdBy = input.eventCreatorId;
      }
    } else if (user.role === 'EVENT_CREATOR') {
      createdBy = user.id;
      const assignment = await assignmentRepository.findActiveByExecutor(user.id);
      if (assignment) {
        adminId = assignment.adminId;
      } else {
        const defaultAdmin = await prisma.user.findFirst({
          where: { role: 'ADMIN', isActive: true },
          select: { id: true },
        });
        adminId = defaultAdmin?.id ?? user.id;
      }
    } else {
      throw new ApiError({
        statusCode: 403,
        code: ERROR_CODES.FORBIDDEN,
        message: 'Only an Admin or Event Creator can create an event.',
      });
    }

    const event = await transactionWithRetry(async (tx) => {
      const year = new Date().getUTCFullYear();
      const eventCode = await eventRepository.nextEventCode(year, tx);
      return tx.event.create({
        data: {
          eventCode,
          name: input.name,
          description: input.description ?? null,
          eventDate: toDateOnly(input.eventDate),
          startTime: input.startTime,
          numberOfPeople: input.numberOfPeople,
          location: input.location ?? null,
          notes: input.notes ?? null,
          donationAmount: user.role === 'ADMIN' ? input.donationAmount ?? null : null,
          donationGivenBy: user.role === 'ADMIN' ? input.donationGivenBy ?? null : null,
          trNumber: user.role === 'ADMIN' ? input.trNumber ?? null : null,
          eventType: input.eventType ?? null,
          servingType: input.servingType ?? null,
          contactPerson: input.contactPerson ?? null,
          mobileNumber: input.mobileNumber ?? null,
          status: input.status ?? 'DRAFT',
          adminId,
          createdBy,
        },
        include: {
          admin: { select: { id: true, firstName: true, lastName: true, email: true } },
          creator: { select: { id: true, firstName: true, lastName: true, email: true } },
        },
      });
    });

    await auditLogService.createAuditLog({
      userId: user.id,
      action: AUDIT_ACTIONS.CREATE_EVENT,
      entityType: 'EVENT',
      entityId: event.id,
      newValues: { eventCode: event.eventCode, name: event.name, eventDate: input.eventDate, numberOfPeople: event.numberOfPeople, adminId, createdBy, donationAmount: event.donationAmount, donationGivenBy: event.donationGivenBy, trNumber: event.trNumber },
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });

    // Notify appropriate users:
    const recipientIds = new Set<string>();
    if (user.role === 'ADMIN') {
      if (input.eventCreatorId) {
        recipientIds.add(input.eventCreatorId);
      }
      const assigned = await assignmentRepository.findManyForAdmin(adminId, { activeOnly: true });
      for (const row of assigned) {
        if (row.executor.isActive && row.executor.role === 'EXECUTOR') recipientIds.add(row.executorId);
      }
    } else if (user.role === 'EVENT_CREATOR') {
      const activeAdmins = await prisma.user.findMany({
        where: { role: 'ADMIN', isActive: true },
        select: { id: true },
      });
      for (const adm of activeAdmins) recipientIds.add(adm.id);
      const assigned = await assignmentRepository.findManyForAdmin(adminId, { activeOnly: true });
      for (const row of assigned) {
        if (row.executor.isActive && row.executor.role === 'EXECUTOR') recipientIds.add(row.executorId);
      }
    } else {
      recipientIds.add(adminId);
    }
    recipientIds.delete(user.id);

    const actorUser = await prisma.user.findUnique({
      where: { id: user.id },
      select: { firstName: true, lastName: true },
    });
    const creatorName = actorUser ? `${actorUser.firstName} ${actorUser.lastName}` : 'Event Creator';

    await deliverEventNotifications(recipientIds, {
      type: 'EVENT_CREATED',
      title: user.role === 'EVENT_CREATOR' ? `New Event Created: ${event.name}` : `New event: ${event.name}`,
      message:
        user.role === 'EVENT_CREATOR'
          ? `Event Creator ${creatorName} created event "${event.name}" (${event.eventCode}) on ${formatEventDate(event.eventDate)}.`
          : input.eventCreatorId && recipientIds.has(input.eventCreatorId)
            ? `You have been assigned as creator for event "${event.name}" (${event.eventCode}) scheduled for ${formatEventDate(event.eventDate)}.`
            : `${event.name} (${event.eventCode}) is scheduled for ${formatEventDate(event.eventDate)} and is open for planning and material requests.`,
      referenceType: 'EVENT',
      referenceId: event.id,
      category: 'EVENT',
      priority: 'NORMAL',
    });

    return serializeEvent({ ...event, dishes: [] });
  },

  async update(user: Actor, id: string, input: {
    name?: string;
    description?: string | null;
    eventDate?: string;
    startTime?: string;
    numberOfPeople?: number;
    location?: string | null;
    notes?: string | null;
    donationAmount?: number | null;
    donationGivenBy?: string | null;
    trNumber?: string | null;
    eventType?: string | null;
    servingType?: string | null;
    contactPerson?: string | null;
    mobileNumber?: string | null;
    eventCreatorId?: string | null;
  }, context: { ipAddress?: string; userAgent?: string }) {
    const event = await loadEventForActor(user, id);
    assertEditableForPlanning(event);

    const data: Prisma.EventUpdateInput = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.description !== undefined) data.description = input.description ?? null;
    if (input.eventDate !== undefined) data.eventDate = toDateOnly(input.eventDate);
    if (input.startTime !== undefined) data.startTime = input.startTime;
    if (input.numberOfPeople !== undefined) data.numberOfPeople = input.numberOfPeople;
    if (input.location !== undefined) data.location = input.location ?? null;
    if (input.notes !== undefined) data.notes = input.notes ?? null;
    // Donation data & creator assignment are ADMIN-only regardless of what the client sends.
    if (user.role === 'ADMIN') {
      if (input.donationAmount !== undefined) data.donationAmount = input.donationAmount ?? null;
      if (input.donationGivenBy !== undefined) data.donationGivenBy = input.donationGivenBy ?? null;
      if (input.trNumber !== undefined) data.trNumber = input.trNumber ?? null;
      if (input.eventCreatorId !== undefined) {
        if (input.eventCreatorId) {
          const creator = await prisma.user.findUnique({ where: { id: input.eventCreatorId } });
          if (!creator || creator.role !== 'EVENT_CREATOR' || !creator.isActive) {
            throw new ApiError({
              statusCode: 400,
              code: ERROR_CODES.VALIDATION_ERROR,
              message: 'Selected Event Creator was not found or is inactive.',
            });
          }
          data.creator = { connect: { id: input.eventCreatorId } };
        } else {
          data.creator = { connect: { id: event.adminId } };
        }
      }
    }
    if (input.eventType !== undefined) data.eventType = input.eventType ?? null;
    if (input.servingType !== undefined) data.servingType = input.servingType ?? null;
    if (input.contactPerson !== undefined) data.contactPerson = input.contactPerson ?? null;
    if (input.mobileNumber !== undefined) data.mobileNumber = input.mobileNumber ?? null;

    await eventRepository.update(id, data);

    await auditLogService.createAuditLog({
      userId: user.id,
      action: AUDIT_ACTIONS.UPDATE_EVENT,
      entityType: 'EVENT',
      entityId: id,
      oldValues: { name: event.name, eventDate: serializeDateOnly(event.eventDate), startTime: event.startTime, numberOfPeople: event.numberOfPeople, location: event.location },
      newValues: { ...input, eventDate: input.eventDate },
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });

    const updated = await eventService.getById(user, id);
    return updated;
  },

  async changeStatus(
    user: Actor,
    id: string,
    status: string,
    context: { ipAddress?: string; userAgent?: string },
    reason?: string,
    donation?: { type?: string; amount?: number | null; trNumber?: string | null },
  ) {
    // Cancellation is a lifecycle of its own (reason + cascade + notifications),
    // so PATCH /events/:id/status { CANCELLED } delegates to cancel().
    if (status === 'CANCELLED') {
      return eventService.cancel(user, id, { reason: reason ?? 'Cancelled by admin.' }, context);
    }
    const event = await loadEventForActor(user, id);
    const allowed = STATUS_TRANSITIONS[event.status] ?? [];
    if (!allowed.includes(status)) {
      throw new ApiError({
        statusCode: 409,
        code: ERROR_CODES.CONFLICT,
        message: `Cannot move event from ${event.status} to ${status}.`,
      });
    }

    // READY is the planning gate: every dish must carry an explicit positive
    // quantity. Headcount is only a display fallback, never a valid quantity.
    if (status === 'READY') {
      const missing = event.dishes.filter((d) => d.quantity === null || Number(d.quantity) <= 0);
      if (missing.length > 0) {
        throw badRequest(
          `Set a positive quantity for every dish before marking the event ready: ${missing.map((d) => d.dish.name).join(', ')}.`,
        );
      }
    }

    const updateData: Prisma.EventUpdateInput = { status: status as never };
    if (status === 'COMPLETED' && donation?.type) {
      if (user.role !== 'ADMIN') throw forbidden('Only an Admin can record donation details.');
      updateData.donationType = donation.type;
      if (donation.type === 'DONATION') {
        if (donation.amount === undefined || donation.amount === null) {
          throw badRequest('A donation amount is required.');
        }
        updateData.donationAmount = donation.amount;
        updateData.trNumber = donation.trNumber ?? null;
      }
    }
    await eventRepository.update(id, updateData);

    await auditLogService.createAuditLog({
      userId: user.id,
      action: status === 'CANCELLED' ? AUDIT_ACTIONS.CANCEL_EVENT : AUDIT_ACTIONS.CHANGE_EVENT_STATUS,
      entityType: 'EVENT',
      entityId: id,
      oldValues: { status: event.status, donationType: event.donationType },
      newValues: { status, donationType: donation?.type ?? undefined },
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });

    // §49 milestones — READY and COMPLETED notify creator + event admin +
    // assigned executors (minus the actor). CANCELLED has its own matrix in
    // cancel(); other transitions are internal planning moves, no notification.
    if (status === 'READY' || status === 'COMPLETED') {
      const recipientIds = new Set<string>([event.createdBy, event.adminId]);
      const assigned = await assignmentRepository.findManyForAdmin(event.adminId, { activeOnly: true });
      for (const row of assigned) recipientIds.add(row.executorId);
      recipientIds.delete(user.id);
      await deliverEventNotifications(recipientIds, {
        type: status === 'READY' ? 'EVENT_READY' : 'EVENT_COMPLETED',
        title: status === 'READY' ? `Event ready: ${event.name}` : `Event completed: ${event.name}`,
        message:
          status === 'READY'
            ? `${event.name} (${event.eventCode}) scheduled for ${formatEventDate(event.eventDate)} is ready — material requests can now be approved and issued.`
            : `${event.name} (${event.eventCode}) has been completed. Outstanding material returns can still be submitted and reconciled.`,
        referenceType: 'EVENT',
        referenceId: event.id,
        category: 'EVENT',
        priority: 'NORMAL',
      });
    }

    return eventService.getById(user, id);
  },

  /**
   * READY FOR DISPATCH — records destination/verifier only; the status is NOT
   * changed (Mark as Completed stays a separate step). Available to both roles.
   */
  async dispatch(
    user: Actor,
    id: string,
    input: { destinationAddress: string; verifiedById: string },
    context: { ipAddress?: string; userAgent?: string },
  ) {
    const event = await loadEventForActor(user, id);
    if (event.status !== 'READY' && event.status !== 'COMPLETED') {
      throw conflict(`Dispatch details can only be recorded while the event is READY or COMPLETED (currently ${event.status}).`);
    }
    const now = new Date();
    if (eventStartInstant(event) < now) {
      throw conflict('The event date and time cannot be earlier than the date and time of dispatch.');
    }
    const verifier = await prisma.user.findFirst({
      where: { id: input.verifiedById, role: 'EXECUTOR', isActive: true },
      select: { id: true, firstName: true, lastName: true },
    });
    if (!verifier) throw badRequest('Verified By must be an active executor.');

    await eventRepository.update(id, {
      dispatchDestination: input.destinationAddress,
      dispatchedAt: now,
      verifiedBy: { connect: { id: verifier.id } },
      dispatchedBy: { connect: { id: user.id } },
    });

    await auditLogService.createAuditLog({
      userId: user.id,
      action: AUDIT_ACTIONS.DISPATCH_EVENT,
      entityType: 'EVENT',
      entityId: id,
      oldValues: {
        dispatchDestination: event.dispatchDestination,
        verifiedById: event.verifiedById,
        dispatchedAt: event.dispatchedAt,
      },
      newValues: { dispatchDestination: input.destinationAddress, verifiedById: verifier.id, dispatchedAt: now },
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });

    const recipientIds = new Set<string>([event.createdBy, event.adminId]);
    const assigned = await assignmentRepository.findManyForAdmin(event.adminId, { activeOnly: true });
    for (const row of assigned) recipientIds.add(row.executorId);
    recipientIds.delete(user.id);
    await deliverEventNotifications(recipientIds, {
      type: 'EVENT_READY_FOR_DISPATCH',
      title: `Ready for dispatch: ${event.name}`,
      message: `${event.name} (${event.eventCode}) has dispatch details recorded — verified by ${verifier.firstName} ${verifier.lastName}, destination: ${input.destinationAddress}.`,
      referenceType: 'EVENT',
      referenceId: event.id,
      category: 'EVENT',
      priority: 'NORMAL',
    });

    return eventService.getById(user, id);
  },

  /** Active executors assigned to the event's admin — Verified By dropdown options. */
  async listDispatchVerifiers(user: Actor, id: string) {
    const event = await loadEventForActor(user, id);
    const assigned = await assignmentRepository.findManyForAdmin(event.adminId, { activeOnly: true });
    const ids = assigned.map((row) => row.executorId);
    if (ids.length === 0) return [];
    const rows = await prisma.user.findMany({
      where: { id: { in: ids }, role: 'EXECUTOR', isActive: true },
      select: { id: true, firstName: true, lastName: true, email: true },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });
    return rows.map((row) => ({ id: row.id, firstName: row.firstName, lastName: row.lastName, email: row.email }));
  },

  /**
   * UNDO the last lifecycle move: READY -> PLANNING, COMPLETED -> READY.
   * Reopens a locked event for planning without deleting any history.
   */
  async undo(user: Actor, id: string, context: { ipAddress?: string; userAgent?: string }) {
    const event = await loadEventForActor(user, id);
    const target = event.status === 'READY' ? 'PLANNING' : event.status === 'COMPLETED' ? 'READY' : null;
    if (!target) {
      throw conflict(`This event cannot be undone while it is ${event.status}.`);
    }
    await eventRepository.update(id, { status: target as never });
    await auditLogService.createAuditLog({
      userId: user.id,
      action: AUDIT_ACTIONS.UNDO_EVENT_STATUS,
      entityType: 'EVENT',
      entityId: id,
      oldValues: { status: event.status },
      newValues: { status: target },
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });
    return eventService.getById(user, id);
  },

  /**
   * EVENT CANCELLATION (Phase 7 extension, §28–§34).
   * ADMIN only. A reason is mandatory. Inside ONE transaction:
   *   1. lock the event row,
   *   2. flip status -> CANCELLED + stamp reason/actor/timestamp,
   *   3. cascade every request with ZERO issued quantity to CANCELLED_BY_EVENT
   *      (requests that already issued material stay untouched — their issued
   *      history must remain visible so the executor can still return stock),
   *   4. append timeline rows + audit.
   * Notifications and socket events fire only after a successful commit.
   * Cancellation NEVER moves inventory.
   */
  async cancel(
    user: Actor,
    id: string,
    input: { reason: string },
    context: { ipAddress?: string; userAgent?: string },
  ) {
    const reason = input.reason.trim();
    if (!reason) throw badRequest('A cancellation reason is required.');

    const preloaded = await loadEventForActor(user, id);
    if (!CANCELLABLE_STATUSES.has(preloaded.status)) {
      throw conflict(`This event can no longer be cancelled while it is ${preloaded.status}.`);
    }

    const { event: cancelled, cascadedRequests, notifications } = await transactionWithRetry(async (tx) => {
      // Serialise concurrent cancellation / status change on the same event.
      await tx.$queryRaw`SELECT id FROM \`Event\` WHERE id = ${id} FOR UPDATE`;

      const current = await tx.event.findUnique({
        where: { id },
        include: {
          admin: { select: { id: true, firstName: true, lastName: true, email: true } },
          creator: { select: { id: true, firstName: true, lastName: true, email: true } },
        },
      });
      if (!current) throw notFound();
      if (!CANCELLABLE_STATUSES.has(current.status)) {
        throw conflict(`This event can no longer be cancelled while it is ${current.status}.`);
      }

      const now = new Date();
      await tx.event.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          cancellationReason: reason,
          cancelledAt: now,
          cancelledById: user.id,
        },
      });

      // Cascade only requests with zero issued quantity.
      const unissued = await tx.materialRequest.findMany({
        where: { eventId: id, status: { in: [...UNISSUED_REQUEST_STATUSES] } },
        select: { id: true, requestCode: true, status: true, requestedById: true },
      });

      for (const request of unissued) {
        await tx.materialRequest.update({
          where: { id: request.id },
          data: { status: 'CANCELLED_BY_EVENT' },
        });
        await tx.materialRequestItem.updateMany({
          where: { requestId: request.id, status: { in: ['REQUESTED', 'APPROVED'] } },
          data: { status: 'CANCELLED_BY_EVENT' },
        });
        await tx.materialRequestTimeline.create({
          data: {
            requestId: request.id,
            actorId: user.id,
            action: 'CANCELLED_BY_EVENT',
            fromStatus: request.status,
            toStatus: 'CANCELLED_BY_EVENT',
            message: `Request cancelled because the event was cancelled. Reason: ${reason}`,
            metadata: { eventId: id, eventCode: current.eventCode },
          },
        });
      }

      await auditLogService.createAuditLog(
        {
          userId: user.id,
          action: AUDIT_ACTIONS.CANCEL_EVENT,
          entityType: 'EVENT',
          entityId: id,
          oldValues: { status: current.status },
          newValues: {
            status: 'CANCELLED',
            reason,
            cancelledRequestCount: unissued.length,
            cancelledRequestCodes: unissued.map((r) => r.requestCode),
          },
          ipAddress: context.ipAddress,
          userAgent: context.userAgent,
        },
        tx,
      );

      // §50 EVENT_CANCELLED (HIGH / EVENT): requesters of the cancelled
      // requests -> event creator (if an executor) -> assigned executors.
      const recipientIds = new Set<string>();
      for (const request of unissued) recipientIds.add(request.requestedById);
      if (current.createdBy !== user.id) recipientIds.add(current.createdBy);
      const assigned = await assignmentRepository.findManyForAdmin(current.adminId, { activeOnly: true });
      for (const row of assigned) recipientIds.add(row.executorId);
      recipientIds.delete(user.id);

      const eventDate = formatEventDate(current.eventDate);
      const rows = await notificationRepository.createMany(
        [...recipientIds],
        {
          type: 'EVENT_CANCELLED',
          title: `Event cancelled: ${current.name}`,
          message: `The event ${current.name} (${current.eventCode}) scheduled for ${eventDate} has been cancelled. Reason: ${reason}${
            unissued.length > 0 ? ` ${unissued.length} material request(s) linked to it were cancelled automatically.` : ''
          }`,
          referenceType: 'EVENT',
          referenceId: current.id,
          category: 'EVENT',
          priority: 'HIGH',
        },
        tx,
      );

      const updated = await tx.event.findUnique({
        where: { id },
        include: {
          admin: { select: { id: true, firstName: true, lastName: true, email: true } },
          creator: { select: { id: true, firstName: true, lastName: true, email: true } },
          cancelledBy: { select: { id: true, firstName: true, lastName: true, email: true } },
        },
      });
      if (!updated) throw notFound();
      return { event: updated, cascadedRequests: unissued, notifications: rows };
    });

    // Post-commit realtime: notifications first, then the lifecycle event.
    emitEventLifecycleNotifications(notifications);
    for (const row of notifications) {
      emitToUser(SOCKET_EVENT.EVENT_CANCELLED, row.userId, {
        eventId: cancelled.id,
        eventCode: cancelled.eventCode,
        name: cancelled.name,
        status: cancelled.status,
        reason,
      });
    }

    return {
      ...serializeEvent(cancelled),
      cancelledRequests: cascadedRequests.map((r) => ({ id: r.id, requestCode: r.requestCode })),
    };
  },

  /**
   * EVENT MATERIAL SUMMARY (Phase 7 extension, §39/§40/§47).
   * Purely computed from EventMaterial + MaterialRequest(Item) + MaterialReturn
   * rows — NEVER stored, so it can never drift from the source tables.
   * Per food item: Planned / Requested / Approved / Rejected / Issued /
   * Returned + pendingIssue / pendingApproval / returnable, plus a derived
   * lifecycle status. Approval never deducts; only issue and accepted returns
   * move the stock columns.
   */
  async materialSummary(user: Actor, id: string) {
    const event = await loadEventForActor(user, id);

    // 1) Planned: committed (non-draft) event material lines, per food item.
    const plannedByFood = new Map<string, { quantity: number; unitId: string; unitSymbol: string; unitName: string; name: string; dishIds: Set<string> }>();
    for (const eventDish of event.dishes) {
      for (const material of eventDish.materials) {
        if (material.isDraft) continue; // draft lines are not committed demand
        const key = material.foodItemId;
        const existing = plannedByFood.get(key);
        const quantity = Number(material.plannedQuantity);
        if (existing) {
          existing.quantity = round3(existing.quantity + quantity);
          existing.dishIds.add(eventDish.dishId);
        } else {
          plannedByFood.set(key, {
            quantity,
            unitId: material.unitId,
            unitSymbol: material.unit.symbol,
            unitName: material.unit.name,
            name: material.foodItem.name,
            dishIds: new Set([eventDish.dishId]),
          });
        }
      }
    }

    // 2) Requested / Approved / Rejected / Issued from request items.
    //    Requested excludes CANCELLED / CANCELLED_BY_EVENT demand.
    //    Issued NEVER excludes anything (history is immutable).
    const requestItems = await prisma.materialRequestItem.findMany({
      where: { request: { eventId: id } },
      select: {
        foodItemId: true,
        requestedQuantity: true,
        approvedQuantity: true,
        rejectedQuantity: true,
        issuedQuantity: true,
        status: true,
        request: { select: { status: true, requestType: true, requestCode: true } },
      },
    });

    const agg = new Map<string, { requested: number; approved: number; rejected: number; issued: number; pendingApproval: number; pendingIssue: number }>();
    const seed = (foodItemId: string) => {
      let row = agg.get(foodItemId);
      if (!row) {
        row = { requested: 0, approved: 0, rejected: 0, issued: 0, pendingApproval: 0, pendingIssue: 0 };
        agg.set(foodItemId, row);
      }
      return row;
    };
    for (const item of requestItems) {
      const row = seed(item.foodItemId);
      const requestStatus = item.request.status;
      const excluded = !LIVE_REQUEST_STATUSES.includes(
        requestStatus as (typeof LIVE_REQUEST_STATUSES)[number],
      );
      if (!excluded) {
        row.requested = round3(row.requested + Number(item.requestedQuantity));
        row.approved = round3(row.approved + Number(item.approvedQuantity));
        row.rejected = round3(row.rejected + Number(item.rejectedQuantity));
        if (requestStatus === 'PENDING_APPROVAL') {
          row.pendingApproval = round3(row.pendingApproval + Number(item.requestedQuantity));
        }
        const pending = round3(Number(item.approvedQuantity) - Number(item.issuedQuantity));
        if (pending > 0) row.pendingIssue = round3(row.pendingIssue + pending);
      }
      row.issued = round3(row.issued + Number(item.issuedQuantity));
    }

    // 2b) Include direct event STOCK_OUTs (linked via Stock Out or Direct Issue).
    const directIssuedByFood = await getDirectEventIssuedByFood(id);
    for (const [foodItemId, qty] of directIssuedByFood) {
      if (qty <= 0) continue;
      const row = seed(foodItemId);
      row.issued = round3(row.issued + qty);
    }

    // 3) Returned: ACCEPTED + PARTIALLY_ACCEPTED returns only (never DRAFT/PENDING/REJECTED).
    const returnItems = await prisma.materialReturnItem.findMany({
      where: { return: { eventId: id, status: { in: ['ACCEPTED', 'PARTIALLY_ACCEPTED', 'COMPLETED'] } } },
      select: { foodItemId: true, acceptedReturnQuantity: true },
    });
    const returnedByFood = new Map<string, number>();
    for (const item of returnItems) {
      returnedByFood.set(
        item.foodItemId,
        round3((returnedByFood.get(item.foodItemId) ?? 0) + Number(item.acceptedReturnQuantity)),
      );
    }

    // 4) Join every food item that appears in plan OR demand OR stock movement.
    const foodIds = new Set<string>([
      ...plannedByFood.keys(),
      ...agg.keys(),
      ...returnedByFood.keys(),
    ]);
    const foods = foodIds.size
      ? await prisma.foodItem.findMany({
          where: { id: { in: [...foodIds] } },
          select: {
            id: true,
            name: true,
            isActive: true,
            unit: { select: { symbol: true, name: true } },
            inventory: { select: { currentQuantity: true } },
          },
        })
      : [];
    const foodById = new Map(foods.map((f) => [f.id, f]));

    const lines = [...foodIds].map((foodItemId) => {
      const planned = plannedByFood.get(foodItemId);
      const demand = agg.get(foodItemId) ?? { requested: 0, approved: 0, rejected: 0, issued: 0, pendingApproval: 0, pendingIssue: 0 };
      const returned = returnedByFood.get(foodItemId) ?? 0;
      const food = foodById.get(foodItemId);
      // returnable = issued - acceptedReturned (never negative)
      const returnable = Math.max(0, round3(demand.issued - returned));
      return {
        foodItemId,
        foodItemName: food?.name ?? planned?.name ?? 'Unknown material',
        unitSymbol: food?.unit.symbol ?? planned?.unitSymbol ?? '',
        unitName: food?.unit.name ?? planned?.unitName ?? '',
        dishIds: planned ? [...planned.dishIds] : [],
        plannedQuantity: planned?.quantity ?? 0,
        requestedQuantity: demand.requested,
        approvedQuantity: demand.approved,
        rejectedQuantity: demand.rejected,
        issuedQuantity: demand.issued,
        returnedQuantity: returned,
        pendingApprovalQuantity: demand.pendingApproval,
        pendingIssueQuantity: Math.max(0, round3(demand.approved - demand.issued)),
        /** §39 label: "Unreturned Issued Quantity" — physical stock out there. */
        returnableQuantity: returnable,
        availableStock: Number(food?.inventory?.currentQuantity ?? 0),
        isActive: food?.isActive ?? true,
        hasPlan: Boolean(planned),
      };
    });
    lines.sort((a, b) => a.foodItemName.localeCompare(b.foodItemName));

    const totals = lines.reduce(
      (acc, line) => ({
        plannedQuantity: round3(acc.plannedQuantity + line.plannedQuantity),
        requestedQuantity: round3(acc.requestedQuantity + line.requestedQuantity),
        approvedQuantity: round3(acc.approvedQuantity + line.approvedQuantity),
        rejectedQuantity: round3(acc.rejectedQuantity + line.rejectedQuantity),
        issuedQuantity: round3(acc.issuedQuantity + line.issuedQuantity),
        returnedQuantity: round3(acc.returnedQuantity + line.returnedQuantity),
        pendingApprovalQuantity: round3(acc.pendingApprovalQuantity + line.pendingApprovalQuantity),
        pendingIssueQuantity: round3(acc.pendingIssueQuantity + line.pendingIssueQuantity),
        returnableQuantity: round3(acc.returnableQuantity + line.returnableQuantity),
      }),
      {
        plannedQuantity: 0,
        requestedQuantity: 0,
        approvedQuantity: 0,
        rejectedQuantity: 0,
        issuedQuantity: 0,
        returnedQuantity: 0,
        pendingApprovalQuantity: 0,
        pendingIssueQuantity: 0,
        returnableQuantity: 0,
      },
    );

    // §47 derived lifecycle status (never stored). Precedence follows the
    // next action an operator must take: cancel → approve → issue → reconcile
    // returns → done.
    const lifecycleStatus =
      event.status === 'CANCELLED'
        ? 'CANCELLED'
        : totals.pendingApprovalQuantity > 0
          ? 'APPROVAL_PENDING'
          : totals.pendingIssueQuantity > 0
            ? 'ISSUE_PENDING'
            : totals.returnableQuantity > 0
              ? 'RETURN_RECONCILIATION_PENDING'
              : totals.issuedQuantity > 0
                ? 'FULLY_ISSUED'
                : totals.requestedQuantity > 0
                  ? 'REQUESTED'
                  : 'PLANNED';

    return {
      eventId: event.id,
      eventCode: event.eventCode,
      eventName: event.name,
      eventDate: serializeDateOnly(event.eventDate),
      eventStatus: event.status,
      lifecycleStatus,
      cancellation: {
        reason: event.cancellationReason ?? null,
        cancelledAt: event.cancelledAt ?? null,
      },
      lines,
      totals,
      generatedAt: new Date().toISOString(),
    };
  },

  /**
   * Direct ADMIN inventory issue against an event (PLANNING or READY).
   * Deducts stock via LIFO + returned-priority engine, creating STOCK_OUT ledger
   * rows and StockAllocation records tied to eventId with original batch/cost.
   */
  async issueMaterials(
    user: Actor,
    id: string,
    input: { items: Array<{ foodItemId: string; quantity: number }>; notes?: string | null },
    context: { ipAddress?: string; userAgent?: string },
  ) {
    if (user.role !== 'ADMIN' && !hasUserPermission(user as AuthenticatedUser, 'inventory:delete')) {
      throw forbidden('You do not have permission to directly issue inventory materials to an event.');
    }

    const assignment = user.role !== 'ADMIN' ? await assignmentRepository.findActiveByExecutor(user.id) : null;
    const issuedSummary = await transactionWithRetry(async (tx) => {
      await tx.$queryRaw`SELECT id FROM \`Event\` WHERE id = ${id} FOR UPDATE`;

      const current = await tx.event.findUnique({
        where: { id },
        select: { id: true, name: true, eventCode: true, status: true, adminId: true, createdBy: true },
      });
      if (!current) throw notFound();
      const inIssueScope =
        user.role === 'ADMIN'
          ? current.adminId === user.id
          : current.createdBy === user.id || (assignment !== null && assignment.adminId === current.adminId);
      if (!inIssueScope) {
        throw forbidden('You can only issue materials for events within your scope.');
      }
      if (current.status === 'CANCELLED' || current.status === 'COMPLETED') {
        throw conflict(`Cannot issue additional materials while event is ${current.status}.`);
      }

      const issuedLines: Array<{ foodItemId: string; quantity: number; totalCost: number | null }> = [];
      for (const line of input.items) {
        const qty = round3(Number(line.quantity));
        if (!Number.isFinite(qty) || qty <= 0) {
          throw badRequest('Issue quantity must be greater than zero.');
        }
        const food = await tx.foodItem.findUnique({ where: { id: line.foodItemId }, select: { id: true, name: true } });
        if (!food) throw notFound('Food item not found.');

        const fifo = await allocateStockFifo(tx, {
          foodItemId: line.foodItemId,
          quantity: qty,
          actorId: user.id,
          eventId: current.id,
          referenceType: 'EVENT',
          referenceId: current.id,
          remarks: input.notes?.trim() || `Issued directly for ${current.eventCode}`,
        });
        issuedLines.push({ foodItemId: line.foodItemId, quantity: qty, totalCost: fifo.totalCost });
      }

      await auditLogService.createAuditLog(
        {
          userId: user.id,
          action: AUDIT_ACTIONS.STOCK_ISSUED,
          entityType: 'EVENT',
          entityId: current.id,
          newValues: { eventCode: current.eventCode, items: issuedLines, notes: input.notes?.trim() || null },
          ipAddress: context.ipAddress,
          userAgent: context.userAgent,
        },
        tx,
      );

      return issuedLines;
    });

    const summary = await eventService.materialSummary(user, id);
    return { issued: issuedSummary, summary };
  },

  async remove(user: Actor, id: string, context: { ipAddress?: string; userAgent?: string }) {
    const event = await loadEventForActor(user, id);
    assertEditableForPlanning(event); // terminal events cannot be deleted - history
    await eventRepository.delete(id);
    await auditLogService.createAuditLog({
      userId: user.id,
      action: AUDIT_ACTIONS.DELETE_EVENT,
      entityType: 'EVENT',
      entityId: id,
      oldValues: { eventCode: event.eventCode, name: event.name, status: event.status },
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });
    return { deleted: true };
  },

  // ---------------------------------------------------------------
  // EVENT DISHES
  // ---------------------------------------------------------------

  async addDish(
    user: Actor,
    eventId: string,
    input: { dishId: string; notes?: string | null; displayOrder?: number; quantity?: number | null; quantityUnit?: string | null },
    context: { ipAddress?: string; userAgent?: string },
  ) {
    const event = await loadEventForActor(user, eventId);
    assertEditableForPlanning(event);

    const dish = await dishRepository.findById(input.dishId);
    if (!dish) {
      throw new ApiError({ statusCode: 404, code: ERROR_CODES.NOT_FOUND, message: 'Dish not found.' });
    }
    if (!dish.isActive) {
      throw new ApiError({
        statusCode: 409,
        code: ERROR_CODES.CONFLICT,
        message: 'This dish is deactivated and cannot be added to an event.',
      });
    }

    const existing = await eventDishRepository.findExisting(eventId, input.dishId);
    if (existing) {
      throw new ApiError({
        statusCode: 409,
        code: ERROR_CODES.CONFLICT,
        message: 'This dish is already in the event.',
      });
    }

    const displayOrder = input.displayOrder ?? (await eventDishRepository.maxDisplayOrder(eventId)) + 1;
    await eventDishRepository.create({
      eventId,
      dishId: dish.id,
      displayOrder,
      notes: input.notes ?? null,
      quantity: input.quantity ?? null,
      quantityUnit: input.quantityUnit ?? null,
    });

    await auditLogService.createAuditLog({
      userId: user.id,
      action: AUDIT_ACTIONS.ADD_EVENT_DISH,
      entityType: 'EVENT',
      entityId: eventId,
      newValues: { dish: dish.name, displayOrder },
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });

    return eventService.getById(user, eventId);
  },

  async updateEventDish(
    user: Actor,
    eventId: string,
    eventDishId: string,
    input: { displayOrder?: number; notes?: string | null; quantity?: number | null; quantityUnit?: string | null },
    context: { ipAddress?: string; userAgent?: string },
  ) {
    const event = await loadEventForActor(user, eventId);
    assertEditableForPlanning(event);

    const eventDish = await eventDishRepository.findById(eventDishId);
    if (!eventDish || eventDish.event.id !== eventId) {
      throw notFound('Dish not found in this event.');
    }

    const data: { displayOrder?: number; notes?: string | null; quantity?: number | null; quantityUnit?: string | null } = {};
    if (input.displayOrder !== undefined) data.displayOrder = input.displayOrder;
    if (input.notes !== undefined) data.notes = input.notes ?? null;
    if (input.quantity !== undefined) data.quantity = input.quantity;
    if (input.quantityUnit !== undefined) data.quantityUnit = input.quantityUnit;

    await eventDishRepository.update(eventDishId, data);

    await auditLogService.createAuditLog({
      userId: user.id,
      action: AUDIT_ACTIONS.UPDATE_EVENT_DISH,
      entityType: 'EVENT',
      entityId: eventId,
      oldValues: {
        displayOrder: eventDish.displayOrder,
        notes: eventDish.notes,
        quantity: eventDish.quantity,
        quantityUnit: eventDish.quantityUnit,
      },
      newValues: { ...input },
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });

    return eventService.getById(user, eventId);
  },

  async removeDish(user: Actor, eventId: string, eventDishId: string, context: { ipAddress?: string; userAgent?: string }) {
    const event = await loadEventForActor(user, eventId);
    assertEditableForPlanning(event);

    const eventDish = await eventDishRepository.findById(eventDishId);
    if (!eventDish || eventDish.event.id !== eventId) {
      throw notFound('Dish not found in this event.');
    }

    await eventDishRepository.delete(eventDishId);

    await auditLogService.createAuditLog({
      userId: user.id,
      action: AUDIT_ACTIONS.REMOVE_EVENT_DISH,
      entityType: 'EVENT',
      entityId: eventId,
      oldValues: { dish: eventDish.dish.name },
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });

    return eventService.getById(user, eventId);
  },

  // ---------------------------------------------------------------
  // EVENT MATERIALS (planning only - no inventory deduction)
  // ---------------------------------------------------------------

  async addMaterial(user: Actor, eventDishId: string, input: {
    foodItemId: string;
    plannedQuantity: number;
    unitId?: string;
    notes?: string | null;
    isDraft?: boolean;
  }, context: { ipAddress?: string; userAgent?: string }) {
    const eventDish = await eventDishRepository.findById(eventDishId);
    if (!eventDish) throw notFound('Event dish not found.');

    const event = await loadEventForActor(user, eventDish.event.id);
    assertEditableForPlanning(event);

    const food = await foodItemRepository.findById(input.foodItemId);
    if (!food) {
      throw new ApiError({ statusCode: 404, code: ERROR_CODES.NOT_FOUND, message: 'Food item not found.' });
    }
    if (!food.isActive) {
      throw new ApiError({
        statusCode: 409,
        code: ERROR_CODES.CONFLICT,
        message: 'This food item is deactivated and cannot be planned.',
      });
    }

    const duplicate = await eventMaterialRepository.findExisting(eventDishId, input.foodItemId);
    if (duplicate) {
      throw new ApiError({
        statusCode: 409,
        code: ERROR_CODES.CONFLICT,
        message: 'This food item is already planned for this dish.',
      });
    }

    // Adding to the plan requires the stock to cover it. Shortfall lines must be
    // parked as drafts and committed by an ADMIN once the item is stocked in.
    const isDraft = input.isDraft === true;
    if (!isDraft) {
      const stock = await prisma.inventory.findUnique({ where: { foodItemId: food.id } });
      const available = Number(stock?.currentQuantity ?? 0);
      if (available < input.plannedQuantity) {
        throw new ApiError({
          statusCode: 409,
          code: ERROR_CODES.CONFLICT,
          message: `Not enough stock for ${food.name} — ${available} available. Save it to the draft instead and add it once stock arrives.`,
        });
      }
    }

    const unitId = input.unitId ?? food.unitId;
    const unit = await unitRepository.findById(unitId);
    if (!unit) {
      throw new ApiError({ statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: 'Invalid unit.' });
    }

    const material = await eventMaterialRepository.create({
      eventDishId,
      foodItemId: food.id,
      plannedQuantity: input.plannedQuantity,
      unitId: unit.id,
      notes: input.notes ?? null,
      isDraft,
    });

    await auditLogService.createAuditLog({
      userId: user.id,
      action: AUDIT_ACTIONS.ADD_EVENT_MATERIAL,
      entityType: 'EVENT_MATERIAL',
      entityId: material.id,
      newValues: { eventDishId, foodItem: food.name, plannedQuantity: input.plannedQuantity, unit: unit.symbol, isDraft },
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });

    return eventService.getById(user, eventDish.event.id);
  },

  async updateMaterial(user: Actor, eventDishId: string, materialId: string, input: {
    plannedQuantity?: number;
    unitId?: string;
    notes?: string | null;
    isDraft?: boolean;
  }, context: { ipAddress?: string; userAgent?: string }) {
    const eventDish = await eventDishRepository.findById(eventDishId);
    if (!eventDish) throw notFound('Event dish not found.');

    const event = await loadEventForActor(user, eventDish.event.id);
    assertEditableForPlanning(event);

    const material = await eventMaterialRepository.findById(materialId);
    if (!material || material.eventDishId !== eventDishId) {
      throw notFound('Material line not found.');
    }

    const data: { plannedQuantity?: number; unitId?: string; notes?: string | null; isDraft?: boolean } = {};
    if (input.plannedQuantity !== undefined) data.plannedQuantity = input.plannedQuantity;
    if (input.notes !== undefined) data.notes = input.notes ?? null;
    if (input.unitId !== undefined) {
      const unit = await unitRepository.findById(input.unitId);
      if (!unit) {
        throw new ApiError({ statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: 'Invalid unit.' });
      }
      data.unitId = unit.id;
    }

    // Committing a draft -> planned line. ADMIN-only, and only once stock covers it.
    const isCommit = input.isDraft === false && material.isDraft;
    if (isCommit) {
      if (user.role !== 'ADMIN') {
        throw new ApiError({
          statusCode: 403,
          code: ERROR_CODES.FORBIDDEN,
          message: 'Only an ADMIN can add a draft material once stock is available.',
        });
      }
      const targetQty = input.plannedQuantity ?? Number(material.plannedQuantity);
      const stockRow = await prisma.inventory.findUnique({ where: { foodItemId: material.foodItemId } });
      const available = Number(stockRow?.currentQuantity ?? 0);
      if (available < targetQty) {
        throw new ApiError({
          statusCode: 409,
          code: ERROR_CODES.CONFLICT,
          message: `Still short — ${available} in stock vs ${targetQty} planned. Stock in the item first, then add it.`,
        });
      }
      data.isDraft = false;
    } else if (input.isDraft === true && !material.isDraft) {
      data.isDraft = true;
    }

    await eventMaterialRepository.update(materialId, data);

    await auditLogService.createAuditLog({
      userId: user.id,
      action: isCommit ? AUDIT_ACTIONS.COMMIT_EVENT_MATERIAL : AUDIT_ACTIONS.UPDATE_EVENT_MATERIAL,
      entityType: 'EVENT_MATERIAL',
      entityId: materialId,
      oldValues: { plannedQuantity: material.plannedQuantity, notes: material.notes, isDraft: material.isDraft },
      newValues: { ...input },
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });

    return eventService.getById(user, eventDish.event.id);
  },

  async removeMaterial(user: Actor, eventDishId: string, materialId: string, context: { ipAddress?: string; userAgent?: string }) {
    const eventDish = await eventDishRepository.findById(eventDishId);
    if (!eventDish) throw notFound('Event dish not found.');

    const event = await loadEventForActor(user, eventDish.event.id);
    assertEditableForPlanning(event);

    const material = await eventMaterialRepository.findById(materialId);
    if (!material || material.eventDishId !== eventDishId) {
      throw notFound('Material line not found.');
    }

    await eventMaterialRepository.delete(materialId);

    await auditLogService.createAuditLog({
      userId: user.id,
      action: AUDIT_ACTIONS.REMOVE_EVENT_MATERIAL,
      entityType: 'EVENT_MATERIAL',
      entityId: materialId,
      oldValues: { foodItem: material.foodItem.name, plannedQuantity: material.plannedQuantity },
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });

    return eventService.getById(user, eventDish.event.id);
  },

  async listMaterials(user: Actor, eventDishId: string) {
    const eventDish = await eventDishRepository.findById(eventDishId);
    if (!eventDish) throw notFound('Event dish not found.');

    await loadEventForActor(user, eventDish.event.id);
    const materials = await eventMaterialRepository.listByEventDish(eventDishId);
    return materials.map((material) => ({
      id: material.id,
      plannedQuantity: Number(material.plannedQuantity),
      notes: material.notes,
      isDraft: material.isDraft,
      unit: material.unit,
      createdAt: material.createdAt,
      foodItem: {
        id: material.foodItem.id,
        name: material.foodItem.name,
        minimumStock: material.foodItem.minimumStock,
        reorderLevel: material.foodItem.reorderLevel,
        isActive: material.foodItem.isActive,
        unit: material.foodItem.unit,
        currentStock: Number(material.foodItem.inventory?.currentQuantity ?? 0),
      },
    }));
  },

  // ---------------------------------------------------------------
  // CALENDAR
  // ---------------------------------------------------------------

  async calendar(user: Actor, query: { from: string; to: string }) {
    const scope = await resolveScope(user);
    const where: Prisma.EventWhereInput = {
      AND: [
        scope,
        { eventDate: { gte: toDateOnly(query.from), lte: toDateOnly(query.to) } },
      ],
    };

    const events = await eventRepository.findForCalendar(where);
    return events.map((event) => ({
      id: event.id,
      eventCode: event.eventCode,
      name: event.name,
      date: serializeDateOnly(event.eventDate),
      startTime: event.startTime,
      numberOfPeople: event.numberOfPeople,
      status: event.status,
      location: event.location,
      dishCount: event._count.dishes,
    }));
  },
};

/** Serializes an event (with nested dishes/materials) to API output. */
function serializeEvent(event: {
  id: string;
  eventCode: string;
  name: string;
  description: string | null;
  eventDate: Date;
  startTime: string;
  numberOfPeople: number;
  location: string | null;
  notes: string | null;
  donationAmount?: Prisma.Decimal | number | null;
  donationGivenBy?: string | null;
  trNumber?: string | null;
  donationType?: string | null;
  eventType?: string | null;
  servingType?: string | null;
  contactPerson?: string | null;
  mobileNumber?: string | null;
  status: string;
  adminId: string;
  createdBy: string;
  createdAt: Date;
  updatedAt?: Date;
  cancellationReason?: string | null;
  cancelledAt?: Date | null;
  cancelledById?: string | null;
  admin?: { id: string; firstName: string; lastName: string; email: string };
  creator?: { id: string; firstName: string; lastName: string; email: string };
  cancelledBy?: { id: string; firstName: string; lastName: string; email: string } | null;
  dispatchDestination?: string | null;
  dispatchedAt?: Date | null;
  dispatchedById?: string | null;
  verifiedById?: string | null;
  verifiedBy?: { id: string; firstName: string; lastName: string; email: string } | null;
  dispatchedBy?: { id: string; firstName: string; lastName: string; email: string } | null;
  dishes?: {
    id: string;
    dishId: string;
    displayOrder: number;
    notes: string | null;
    quantity?: { toString(): string } | number | null;
    quantityUnit?: string | null;
    dish: { id: string; name: string; description: string | null; isActive: boolean };
    materials: {
      id: string;
      plannedQuantity: { toString(): string } | number;
      notes: string | null;
      isDraft: boolean;
      unit: { id: string; symbol: string; name: string };
      foodItem: {
        id: string;
        name: string;
        minimumStock: number;
        reorderLevel: number;
        isActive: boolean;
        unit: { symbol: string; name: string };
        inventory: { currentQuantity: Prisma.Decimal } | null;
      };
    }[];
  }[];
}) {
  return {
    id: event.id,
    eventCode: event.eventCode,
    name: event.name,
    description: event.description,
    eventDate: serializeDateOnly(event.eventDate),
    startTime: event.startTime,
    numberOfPeople: event.numberOfPeople,
    location: event.location,
    notes: event.notes,
    donationAmount: event.donationAmount !== null && event.donationAmount !== undefined ? Number(event.donationAmount) : null,
    donationGivenBy: event.donationGivenBy ?? null,
    trNumber: event.trNumber ?? null,
    donationType: event.donationType ?? null,
    eventType: event.eventType ?? null,
    servingType: event.servingType ?? null,
    contactPerson: event.contactPerson ?? null,
    mobileNumber: event.mobileNumber ?? null,
    status: event.status,
    cancellationReason: event.cancellationReason ?? null,
    cancelledAt: event.cancelledAt ?? null,
    cancelledBy: event.cancelledBy ?? null,
    dispatchDestination: event.dispatchDestination ?? null,
    dispatchedAt: event.dispatchedAt ?? null,
    dispatchedById: event.dispatchedById ?? null,
    verifiedById: event.verifiedById ?? null,
    verifiedBy: event.verifiedBy ?? null,
    dispatchedBy: event.dispatchedBy ?? null,
    adminId: event.adminId,
    createdBy: event.createdBy,
    createdAt: event.createdAt,
    updatedAt: event.updatedAt,
    admin: event.admin,
    creator: event.creator,
    dishes: (event.dishes ?? []).map((eventDish) => ({
      id: eventDish.id,
      dishId: eventDish.dishId,
      displayOrder: eventDish.displayOrder,
      notes: eventDish.notes,
      quantity: eventDish.quantity !== null && eventDish.quantity !== undefined ? Number(eventDish.quantity) : null,
      quantityUnit: eventDish.quantityUnit ?? null,
      dish: eventDish.dish,
      materials: eventDish.materials.map((material) => ({
        id: material.id,
        plannedQuantity: Number(material.plannedQuantity),
        notes: material.notes,
        isDraft: material.isDraft,
        unit: material.unit,
        foodItem: {
          id: material.foodItem.id,
          name: material.foodItem.name,
          minimumStock: material.foodItem.minimumStock,
          reorderLevel: material.foodItem.reorderLevel,
          isActive: material.foodItem.isActive,
          unit: material.foodItem.unit,
          currentStock: Number(material.foodItem.inventory?.currentQuantity ?? 0),
        },
      })),
    })),
  };
}
