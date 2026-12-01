import { Prisma, type StockType } from '@prisma/client';
import { prisma } from '../config/database.js';
import { materialReturnRepository, type SerializedMaterialReturn } from '../repositories/materialReturn.repository.js';
import { notificationRepository } from '../repositories/notification.repository.js';
import { assignmentRepository } from '../repositories/assignment.repository.js';
import { auditLogService } from './auditLog.service.js';
import { AUDIT_ACTIONS } from '../constants/auditActions.js';
import { ApiError } from '../middleware/error.middleware.js';
import { ERROR_CODES } from '../constants/errorCodes.js';
import { emitNotification, emitToUser, SOCKET_EVENT } from '../lib/socket.js';
import { transactionWithRetry } from '../lib/dbRetry.js';
import { createStockLot, getDirectEventIssuedByFood, roundedMoney, toDecimal } from './fifoInventory.service.js';
import { hasAnyUserPermission, hasUserPermission } from '../middleware/permission.middleware.js';
import type { Actor } from './event.service.js';
import type { AuthenticatedUser } from '../utils/safeUser.js';

/**
 * MATERIAL RETURN SERVICE
 *
 * GOLDEN RULES ENFORCED HERE:
 *  - Only completed events (status = COMPLETED) are eligible for return requests.
 *  - Only authorized Event Creators / Executors (with `returns:create`) in scope can submit returns.
 *  - Approval/creation NEVER move stock on submit. Inventory is incremented ONLY
 *    inside an ACCEPTED / PARTIALLY_ACCEPTED return's Serializable transaction.
 *  - No over-return & no duplicate pending returns:
 *      eligible = issued - acceptedReturned - pendingReturned.
 *  - ORIGINAL COST PRESERVATION: approved returns create a NEW separate StockLot
 *    with `consumptionPriority = 0`, `isReturnedStock = true`, linked to `originalLotId`,
 *    `originalIssueTransactionId`, `returnTransactionId`, `purchaseDate`, `unitCost`,
 *    `stockType`, `vendorId`, `donorName`, `approvedById`, and `approvedAt`.
 *  - Ledger rows are recorded for RETURN_REQUEST (pending, 0 stock change),
 *    RETURN (approved, restocked), and RETURN_REJECTED (declined, 0 stock change).
 */

const REVIEWABLE_STATUSES = ['PENDING_ADMIN_REVIEW'] as const;
const ACCEPTED_RETURN_STATUSES = ['ACCEPTED', 'PARTIALLY_ACCEPTED', 'COMPLETED'] as const;

type ServiceActor = Actor | AuthenticatedUser;

function notFound(message = 'Material return not found.'): ApiError {
  return new ApiError({ statusCode: 404, code: ERROR_CODES.NOT_FOUND, message });
}

function forbidden(message = 'You do not have permission to perform this action.'): ApiError {
  return new ApiError({ statusCode: 403, code: ERROR_CODES.FORBIDDEN, message });
}

function conflict(message: string): ApiError {
  return new ApiError({ statusCode: 409, code: ERROR_CODES.CONFLICT, message });
}

function badRequest(message: string): ApiError {
  return new ApiError({ statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message });
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

interface RestoredLotDetail {
  stockLotId: string;
  lotNumber: string;
  originalLotId: string | null;
  originalLotNumber: string | null;
  quantityReturned: number;
  unitCost: number | null;
  totalCost: number | null;
  balanceBefore: number;
  balanceAfter: number;
  legacyFallback: boolean;
}

interface EventReturnStats {
  allocated: number;
  issued: number;
  acceptedReturned: number;
  pendingReturned: number;
  remainingEligible: number;
  acceptRemainingEligible: number;
}

/**
 * Computes per-food-item return eligibility for an event:
 *  - allocated = sum of non-draft EventMaterial.plannedQuantity
 *  - issued = MaterialRequestItem.issuedQuantity + direct EVENT STOCK_OUT transactions
 *  - acceptedReturned = sum of acceptedReturnQuantity on ACCEPTED/PARTIALLY_ACCEPTED/COMPLETED returns
 *  - pendingReturned = sum of requestedReturnQuantity on PENDING_ADMIN_REVIEW returns
 *  - remainingEligible = max(0, issued - acceptedReturned - pendingReturned)
 *  - acceptRemainingEligible = max(0, issued - acceptedReturned)
 */
async function computeEventReturnStats(
  eventId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma,
  excludeReturnId?: string,
): Promise<Map<string, EventReturnStats>> {
  const [plannedMaterials, issuedItems, directIssuedMap, acceptedItems, pendingItems] = await Promise.all([
    client.eventMaterial.findMany({
      where: { isDraft: false, eventDish: { eventId } },
      select: { foodItemId: true, plannedQuantity: true },
    }),
    client.materialRequestItem.findMany({
      where: { request: { eventId } },
      select: { foodItemId: true, issuedQuantity: true },
    }),
    getDirectEventIssuedByFood(eventId, client),
    client.materialReturnItem.findMany({
      where: {
        return: {
          eventId,
          status: { in: [...ACCEPTED_RETURN_STATUSES] },
          ...(excludeReturnId ? { id: { not: excludeReturnId } } : {}),
        },
      },
      select: { foodItemId: true, acceptedReturnQuantity: true },
    }),
    client.materialReturnItem.findMany({
      where: {
        return: {
          eventId,
          status: 'PENDING_ADMIN_REVIEW',
          ...(excludeReturnId ? { id: { not: excludeReturnId } } : {}),
        },
      },
      select: { foodItemId: true, requestedReturnQuantity: true },
    }),
  ]);

  const allocatedMap = new Map<string, number>();
  for (const mat of plannedMaterials) {
    allocatedMap.set(mat.foodItemId, round3((allocatedMap.get(mat.foodItemId) ?? 0) + Number(mat.plannedQuantity)));
  }

  const issuedMap = new Map<string, number>();
  for (const item of issuedItems) {
    const qty = Number(item.issuedQuantity);
    if (qty > 0) {
      issuedMap.set(item.foodItemId, round3((issuedMap.get(item.foodItemId) ?? 0) + qty));
    }
  }
  for (const [foodItemId, directQty] of directIssuedMap) {
    if (directQty > 0) {
      issuedMap.set(foodItemId, round3((issuedMap.get(foodItemId) ?? 0) + directQty));
    }
  }
  const acceptedMap = new Map<string, number>();
  for (const item of acceptedItems) {
    acceptedMap.set(
      item.foodItemId,
      round3((acceptedMap.get(item.foodItemId) ?? 0) + Number(item.acceptedReturnQuantity)),
    );
  }
  const pendingMap = new Map<string, number>();
  for (const item of pendingItems) {
    pendingMap.set(
      item.foodItemId,
      round3((pendingMap.get(item.foodItemId) ?? 0) + Number(item.requestedReturnQuantity)),
    );
  }

  const stats = new Map<string, EventReturnStats>();
  for (const [foodItemId, issued] of issuedMap) {
    const acceptedReturned = acceptedMap.get(foodItemId) ?? 0;
    const pendingReturned = pendingMap.get(foodItemId) ?? 0;
    stats.set(foodItemId, {
      allocated: allocatedMap.get(foodItemId) ?? 0,
      issued,
      acceptedReturned,
      pendingReturned,
      remainingEligible: Math.max(0, round3(issued - acceptedReturned - pendingReturned)),
      acceptRemainingEligible: Math.max(0, round3(issued - acceptedReturned)),
    });
  }
  return stats;
}

interface OutstandingAllocationLot {
  stockLotId: string;
  lotNumber: string;
  unitCost: number | null;
  stockType: StockType | null;
  vendorId: string | null;
  donorName: string | null;
  purchaseDate: Date | null;
  outstanding: number;
  requestId: string | null;
  transactionId: string | null;
  latestAllocatedAt: Date;
}

/**
 * Resolves un-reversed original issue allocations for (eventId, foodItemId),
 * ordered latest-allocated first so cost preservation always traces back to
 * the exact batches issued to that event.
 */
async function getOutstandingIssueAllocations(
  eventId: string,
  foodItemId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<{
  lots: OutstandingAllocationLot[];
  weightedUnitCost: number | null;
  primaryLotId: string | null;
  primaryLotNumber: string | null;
  primaryIssueTransactionId: string | null;
}> {
  const [reqRows, eventTxRows] = await Promise.all([
    client.materialRequest.findMany({ where: { eventId }, select: { id: true } }),
    client.inventoryTransaction.findMany({
      where: { referenceType: 'EVENT', referenceId: eventId },
      select: { id: true },
    }),
  ]);
  const reqIds = reqRows.map((r) => r.id);
  const eventTxIds = eventTxRows.map((t) => t.id);

  const allocations = await client.stockAllocation.findMany({
    where: {
      foodItemId,
      OR: [
        { eventId },
        ...(reqIds.length > 0 ? [{ requestId: { in: reqIds } }] : []),
        ...(eventTxIds.length > 0 ? [{ transactionId: { in: eventTxIds } }] : []),
      ],
    },
    orderBy: { allocatedAt: 'desc' },
    include: { stockLot: true },
  });

  const byLot = new Map<string, OutstandingAllocationLot>();
  for (const allocation of allocations) {
    const quantity = Number(allocation.quantityAllocated);
    const existing = byLot.get(allocation.stockLotId);
    if (existing) {
      existing.outstanding = round3(existing.outstanding + quantity);
      if (quantity > 0 && !existing.transactionId && allocation.transactionId) {
        existing.transactionId = allocation.transactionId;
      }
    } else {
      byLot.set(allocation.stockLotId, {
        stockLotId: allocation.stockLotId,
        lotNumber: allocation.stockLot.lotNumber,
        unitCost: allocation.stockLot.unitCost == null ? null : Number(allocation.stockLot.unitCost),
        stockType: allocation.stockLot.stockType ?? null,
        vendorId: allocation.stockLot.vendorId ?? null,
        donorName: allocation.stockLot.donorName ?? null,
        purchaseDate: allocation.stockLot.purchaseDate ?? null,
        outstanding: quantity,
        requestId: allocation.requestId,
        transactionId: quantity > 0 ? (allocation.transactionId ?? null) : null,
        latestAllocatedAt: allocation.allocatedAt,
      });
    }
  }

  const orderedLots = [...byLot.values()]
    .filter((entry) => entry.outstanding > 0)
    .sort((a, b) => b.latestAllocatedAt.getTime() - a.latestAllocatedAt.getTime());

  let pricedQty = 0;
  let totalCost = 0;
  for (const entry of orderedLots) {
    if (entry.unitCost !== null) {
      pricedQty = round3(pricedQty + entry.outstanding);
      totalCost += entry.outstanding * entry.unitCost;
    }
  }

  const weightedUnitCost = pricedQty > 0 ? round2(totalCost / pricedQty) : null;
  const primary = orderedLots[0] ?? null;

  return {
    lots: orderedLots,
    weightedUnitCost,
    primaryLotId: primary?.stockLotId ?? null,
    primaryLotNumber: primary?.lotNumber ?? null,
    primaryIssueTransactionId: primary?.transactionId ?? null,
  };
}

async function appendTimeline(
  tx: Prisma.TransactionClient,
  input: {
    returnId: string;
    actorId: string | null;
    action: string;
    fromStatus?: string | null;
    toStatus?: string | null;
    message: string;
    metadata?: Prisma.InputJsonValue | null;
  },
) {
  await tx.materialReturnTimeline.create({
    data: {
      returnId: input.returnId,
      actorId: input.actorId,
      action: input.action,
      fromStatus: input.fromStatus ?? null,
      toStatus: input.toStatus ?? null,
      message: input.message,
      metadata: input.metadata ?? undefined,
    },
  });
}

function serializeNotification(n: {
  id: string;
  type: string;
  title: string;
  message: string;
  referenceType: string | null;
  referenceId: string | null;
  isRead: boolean;
  createdAt: Date;
}) {
  return {
    id: n.id,
    type: n.type,
    title: n.title,
    message: n.message,
    referenceType: n.referenceType,
    referenceId: n.referenceId,
    isRead: n.isRead,
    createdAt: n.createdAt.toISOString(),
  };
}

function emitCreated(userId: string, rows: Array<Parameters<typeof serializeNotification>[0]>) {
  for (const row of rows) emitNotification(userId, serializeNotification(row));
}

function asAuthUser(user: ServiceActor): AuthenticatedUser {
  return user as AuthenticatedUser;
}

function redactTimelineMetadata(metadata: unknown): unknown {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata;
  const copy: Record<string, unknown> = { ...(metadata as Record<string, unknown>) };
  delete copy['totalEstimatedValue'];
  delete copy['totalApprovedValue'];
  if (Array.isArray(copy['items'])) {
    copy['items'] = copy['items'].map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const itemCopy: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
      delete itemCopy['originalUnitCost'];
      delete itemCopy['estimatedValue'];
      delete itemCopy['approvedValue'];
      return itemCopy;
    });
  }
  return copy;
}

/**
 * Event Creators must never see unit prices, original issue costs, or estimated/approved return values.
 */
function redactReturnForActor(user: ServiceActor, row: SerializedMaterialReturn): SerializedMaterialReturn {
  if (user.role !== 'EVENT_CREATOR') return row;
  return {
    ...row,
    totalEstimatedValue: null,
    totalApprovedValue: null,
    items: row.items.map((item) => ({
      ...item,
      originalUnitCost: null,
      estimatedReturnValue: null,
      approvedReturnValue: null,
    })),
    timeline: row.timeline.map((entry) => ({
      ...entry,
      metadata: redactTimelineMetadata(entry.metadata) as typeof entry.metadata,
    })),
  };
}

async function loadReturnForActor(user: ServiceActor, id: string): Promise<SerializedMaterialReturn> {
  const row = await materialReturnRepository.findById(id);
  if (!row) throw notFound();
  const authUser = asAuthUser(user);
  const canViewAll = hasUserPermission(authUser, 'returns:view_all');
  const canViewOwn = hasUserPermission(authUser, 'returns:view_own');

  if (!canViewAll && !canViewOwn) {
    throw forbidden();
  }

  if (user.role === 'ADMIN') {
    if (!canViewAll && row.requesterId !== user.id) throw forbidden();
    // Admins can view returns in their own admin scope (or any if creator-owned)
    return row;
  }

  if (canViewAll) return row;

  if (row.requesterId === user.id) return row;
  if (user.role === 'EVENT_CREATOR') throw forbidden();
  const assignment = await assignmentRepository.findActiveByExecutor(user.id);
  if (assignment && assignment.adminId === row.adminId) return row;
  throw forbidden();
}

export const materialReturnService = {
  /**
   * CREATE RETURN (Event Creator / Executor / user with `returns:create`).
   * Only COMPLETED events are eligible. Persists PENDING_ADMIN_REVIEW, creates
   * pending RETURN_REQUEST ledger entries (0 stock change), and notifies Admins + Creator.
   */
  async create(
    user: ServiceActor,
    eventId: string,
    input: {
      reason?: string | null;
      reasonNote?: string | null;
      notes?: string | null;
      items: Array<{ foodItemId: string; quantity: number; reason?: string | null }>;
    },
    context: { ipAddress?: string; userAgent?: string },
  ) {
    const authUser = asAuthUser(user);
    if (!hasUserPermission(authUser, 'returns:create')) {
      throw forbidden('You do not have permission to create a material return.');
    }

    const event = await prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, name: true, eventCode: true, status: true, adminId: true, createdBy: true },
    });
    if (!event) throw notFound('Event not found.');

    if (event.status !== 'COMPLETED') {
      throw conflict('Only completed events are eligible for material return requests.');
    }

    const assignment = await assignmentRepository.findActiveByExecutor(user.id);
    const inScope =
      user.role === 'EVENT_CREATOR'
        ? event.createdBy === user.id
        : event.createdBy === user.id ||
          event.adminId === user.id ||
          (assignment !== null && assignment.adminId === event.adminId);
    if (!inScope) throw forbidden('You do not have permission to access this event.');

    const reason = input.reason?.trim() || null;
    const reasonNote = input.reasonNote?.trim() || null;
    if (reason && reason.toUpperCase() === 'OTHER' && !reasonNote) {
      throw badRequest('A note is required when the reason is "Other".');
    }

    if (input.items.length === 0) throw badRequest('Select at least one material to return.');
    const seen = new Set<string>();
    for (const entry of input.items) {
      if (seen.has(entry.foodItemId)) throw badRequest('Each material can appear only once in a return.');
      seen.add(entry.foodItemId);
      const quantity = Number(entry.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        throw badRequest('Return quantity must be greater than zero.');
      }
    }

    const requesterUser = await prisma.user.findUnique({
      where: { id: user.id },
      select: { firstName: true, lastName: true },
    });
    const requesterName = requesterUser ? `${requesterUser.firstName} ${requesterUser.lastName}` : 'User';

    const created = await transactionWithRetry(async (tx) => {
      // Serialise concurrent returns for the same event.
      await tx.$queryRaw`SELECT id FROM \`Event\` WHERE id = ${eventId} FOR UPDATE`;

      const lockedEvent = await tx.event.findUnique({
        where: { id: eventId },
        select: { status: true },
      });
      if (!lockedEvent || lockedEvent.status !== 'COMPLETED') {
        throw conflict('Only completed events are eligible for material return requests.');
      }

      // Live returnable recomputed INSIDE the lock (prevents over-return & duplicate pending returns).
      const statsMap = await computeEventReturnStats(eventId, tx);
      const rows: Array<{
        foodItemId: string;
        quantity: number;
        issued: number;
        acceptedReturned: number;
        consumed: number;
        unitCost: number | null;
        estimatedValue: number | null;
        primaryLotId: string | null;
        primaryLotNumber: string | null;
        primaryIssueTransactionId: string | null;
      }> = [];

      for (const entry of input.items) {
        const quantity = round3(Number(entry.quantity));
        const stat = statsMap.get(entry.foodItemId);
        if (!stat || stat.issued <= 0) {
          throw conflict('Only material that has actually been issued can be returned.');
        }
        if (quantity > stat.remainingEligible) {
          if (stat.pendingReturned > 0) {
            throw conflict(
              `Only ${stat.remainingEligible} of this material is eligible to return (${stat.pendingReturned} already pending approval).`,
            );
          }
          throw conflict(`Only ${stat.remainingEligible} of this material is still returnable.`);
        }

        const costInfo = await getOutstandingIssueAllocations(eventId, entry.foodItemId, tx);
        const estimatedValue = costInfo.weightedUnitCost === null ? null : round2(quantity * costInfo.weightedUnitCost);
        const consumed = Math.max(0, round3(stat.issued - stat.acceptedReturned - quantity));

        rows.push({
          foodItemId: entry.foodItemId,
          quantity,
          issued: stat.issued,
          acceptedReturned: stat.acceptedReturned,
          consumed,
          unitCost: costInfo.weightedUnitCost,
          estimatedValue,
          primaryLotId: costInfo.primaryLotId,
          primaryLotNumber: costInfo.primaryLotNumber,
          primaryIssueTransactionId: costInfo.primaryIssueTransactionId,
        });
      }

      const year = new Date().getUTCFullYear();
      const returnCode = await materialReturnRepository.nextReturnCode(year, tx);

      const [issuedItems, plannedItems, foods] = await Promise.all([
        tx.materialRequestItem.findMany({
          where: { request: { eventId } },
          select: { foodItemId: true, unitId: true },
        }),
        tx.eventMaterial.findMany({
          where: { eventDish: { eventId } },
          select: { foodItemId: true, unitId: true },
        }),
        tx.foodItem.findMany({
          where: { id: { in: rows.map((r) => r.foodItemId) } },
          select: { id: true, unitId: true },
        }),
      ]);
      const unitByFood = new Map<string, string>();
      for (const item of issuedItems) {
        if (!unitByFood.has(item.foodItemId)) unitByFood.set(item.foodItemId, item.unitId);
      }
      for (const mat of plannedItems) {
        if (!unitByFood.has(mat.foodItemId)) unitByFood.set(mat.foodItemId, mat.unitId);
      }
      for (const f of foods) {
        if (!unitByFood.has(f.id)) unitByFood.set(f.id, f.unitId);
      }

      const pricedRows = rows.filter((r) => r.estimatedValue !== null);
      const totalEstimatedValue =
        pricedRows.length > 0
          ? round2(pricedRows.reduce((sum, r) => sum + (r.estimatedValue ?? 0), 0))
          : null;

      const row = await tx.materialReturn.create({
        data: {
          returnCode,
          eventId,
          requesterId: user.id,
          adminId: event.adminId,
          status: 'PENDING_ADMIN_REVIEW',
          reason,
          reasonNote,
          notes: input.notes?.trim() || null,
          totalEstimatedValue,
          requestedAt: new Date(),
          items: {
            create: rows.map((entry) => {
              const unitId = unitByFood.get(entry.foodItemId);
              if (!unitId) {
                throw conflict('Only material that has actually been issued can be returned.');
              }
              return {
                foodItemId: entry.foodItemId,
                unitId,
                issuedQuantity: entry.issued,
                consumedQuantity: entry.consumed,
                previouslyReturnedQuantity: entry.acceptedReturned,
                requestedReturnQuantity: entry.quantity,
                originalUnitCost: entry.unitCost,
                estimatedReturnValue: entry.estimatedValue,
                originalLotId: entry.primaryLotId,
                originalIssueTransactionId: entry.primaryIssueTransactionId,
                reason: input.items.find((i) => i.foodItemId === entry.foodItemId)?.reason?.trim() || null,
              };
            }),
          },
        },
      });

      // Record pending ledger transactions (0 stock movement — audit & pending visibility).
      const invRows = await tx.inventory.findMany({
        where: { foodItemId: { in: rows.map((r) => r.foodItemId) } },
        select: { foodItemId: true, currentQuantity: true },
      });
      const invByFood = new Map(invRows.map((r) => [r.foodItemId, Number(r.currentQuantity)]));

      for (const entry of rows) {
        const currentBalance = invByFood.get(entry.foodItemId) ?? 0;
        await tx.inventoryTransaction.create({
          data: {
            foodItemId: entry.foodItemId,
            transactionType: 'RETURN_REQUEST',
            quantity: entry.quantity,
            balanceBefore: currentBalance,
            balanceAfter: currentBalance,
            unitCost: entry.unitCost,
            totalCost: entry.estimatedValue,
            stockLotId: entry.primaryLotId,
            sourceBatchNumber: entry.primaryLotNumber,
            eventId,
            issuedQty: entry.issued,
            returnedQty: entry.quantity,
            referenceType: 'MATERIAL_RETURN',
            referenceId: row.id,
            performedBy: user.id,
            remarks: `Return request ${returnCode} submitted (Pending Approval)`,
          },
        });
      }

      await appendTimeline(tx, {
        returnId: row.id,
        actorId: user.id,
        action: 'RETURN_REQUESTED',
        toStatus: 'PENDING_ADMIN_REVIEW',
        message: `Return ${returnCode} submitted for Admin review.`,
        metadata: {
          items: rows.map((entry) => ({
            foodItemId: entry.foodItemId,
            quantity: entry.quantity,
            originalUnitCost: entry.unitCost,
            estimatedValue: entry.estimatedValue,
          })),
          totalEstimatedValue,
          reason,
          reasonNote,
        },
      });

      await auditLogService.createAuditLog(
        {
          userId: user.id,
          action: AUDIT_ACTIONS.RETURN_REQUESTED,
          entityType: 'MATERIAL_RETURN',
          entityId: row.id,
          newValues: {
            returnCode,
            eventId,
            reason,
            reasonNote,
            totalEstimatedValue,
            items: rows.map((entry) => ({ foodItemId: entry.foodItemId, quantity: entry.quantity })),
          },
          ipAddress: context.ipAddress,
          userAgent: context.userAgent,
        },
        tx,
      );

      // Notify all active Admins in scope (event admin + other active admins, minus actor).
      const activeAdmins = await tx.user.findMany({
        where: { role: 'ADMIN', isActive: true },
        select: { id: true },
      });
      const adminRecipientIds = new Set<string>([event.adminId, ...activeAdmins.map((a) => a.id)]);
      adminRecipientIds.delete(user.id);

      const adminNotifications = await notificationRepository.createMany(
        [...adminRecipientIds],
        {
          type: 'RETURN_REQUESTED',
          title: `Return ${returnCode} awaiting review`,
          message: `New material return request received from ${requesterName} for ${event.name} (${event.eventCode}). Please review and approve.`,
          referenceType: 'MATERIAL_RETURN',
          referenceId: row.id,
          category: 'RETURN',
          priority: 'HIGH',
        },
        tx,
      );

      const requesterNotifications = await notificationRepository.createMany(
        [user.id],
        {
          type: 'RETURN_SUBMITTED',
          title: `Return request ${returnCode} submitted`,
          message: `Your material return request for ${event.name} has been submitted successfully.`,
          referenceType: 'MATERIAL_RETURN',
          referenceId: row.id,
          category: 'RETURN',
          priority: 'NORMAL',
        },
        tx,
      );

      const result = await materialReturnRepository.findById(row.id, tx);
      if (!result) throw notFound();
      return { result, adminNotifications, requesterNotifications, adminRecipientIds: [...adminRecipientIds] };
    });

    for (const row of created.adminNotifications) {
      emitNotification(row.userId, serializeNotification(row));
      emitToUser(SOCKET_EVENT.MATERIAL_RETURN_CREATED, row.userId, {
        returnId: created.result.id,
        returnCode: created.result.returnCode,
        eventId,
        status: created.result.status,
      });
    }
    emitCreated(user.id, created.requesterNotifications);
    return redactReturnForActor(user, created.result);
  },

  /** LIST — scoped by `returns:view_all` vs `returns:view_own`. */
  async list(
    user: ServiceActor,
    filters: {
      status?: string;
      completed?: 'true' | 'false';
      mine?: 'true' | 'false';
      eventId?: string;
      requesterId?: string;
      foodItemId?: string;
      dateFrom?: string;
      dateTo?: string;
      search?: string;
      page: number;
      pageSize: number;
      sort: 'createdAt' | 'requestedAt' | 'status';
      order: 'asc' | 'desc';
    },
  ) {
    const authUser = asAuthUser(user);
    const canViewAll = hasUserPermission(authUser, 'returns:view_all');
    const canViewOwn = hasUserPermission(authUser, 'returns:view_own');
    if (!canViewAll && !canViewOwn) {
      throw forbidden('You do not have permission to view material returns.');
    }

    const where: Prisma.MaterialReturnWhereInput = {};
    if (filters.mine === 'true' || !canViewAll) {
      if (user.role === 'EXECUTOR') {
        const assignment = await assignmentRepository.findActiveByExecutor(user.id);
        where.OR = [
          { requesterId: user.id },
          ...(assignment ? [{ adminId: assignment.adminId }] : []),
        ];
      } else {
        where.requesterId = user.id;
      }
    } else if (user.role === 'ADMIN') {
      // Admin with returns:view_all sees own-scope + event-creator returns
      where.OR = [{ adminId: user.id }, { event: { adminId: user.id } }, { requester: { role: 'EVENT_CREATOR' } }];
    }

    if (filters.status) {
      const statuses = filters.status.split(',').map((part) => part.trim()).filter(Boolean) as never[];
      where.status = statuses.length === 1 ? statuses[0] : { in: statuses };
    }
    if (filters.completed === 'true') where.completedAt = { not: null };
    if (filters.completed === 'false') where.completedAt = null;
    if (filters.eventId) where.eventId = filters.eventId;
    if (filters.requesterId && canViewAll) where.requesterId = filters.requesterId;
    if (filters.foodItemId) {
      where.items = { some: { foodItemId: filters.foodItemId } };
    }
    if (filters.dateFrom || filters.dateTo) {
      where.requestedAt = {};
      if (filters.dateFrom) where.requestedAt.gte = new Date(`${filters.dateFrom}T00:00:00.000Z`);
      if (filters.dateTo) where.requestedAt.lte = new Date(`${filters.dateTo}T23:59:59.999Z`);
    }
    if (filters.search) {
      where.AND = [
        {
          OR: [
            { returnCode: { contains: filters.search } },
            { event: { name: { contains: filters.search } } },
            { requester: { firstName: { contains: filters.search } } },
            { requester: { lastName: { contains: filters.search } } },
          ],
        },
      ];
    }
    const orderBy: Prisma.MaterialReturnOrderByWithRelationInput =
      filters.sort === 'status'
        ? { status: filters.order }
        : filters.sort === 'requestedAt'
          ? { requestedAt: filters.order }
          : { createdAt: filters.order };
    const result = await materialReturnRepository.list({
      where,
      skip: (filters.page - 1) * filters.pageSize,
      take: filters.pageSize,
      orderBy,
    });
    return {
      ...result,
      returns: result.returns.map((row) => redactReturnForActor(user, row)),
    };
  },

  async getById(user: ServiceActor, id: string) {
    return redactReturnForActor(user, await loadReturnForActor(user, id));
  },

  /**
   * ACCEPT (requires `returns:approve`; quantity overrides also require `returns:modify_quantity`).
   * Restocks approved quantities as SEPARATE `StockLot` rows with `consumptionPriority = 0`
   * and `isReturnedStock = true`, preserving original batch ID, purchase date, unit cost,
   * original issue transaction, and approval details.
   */
  async accept(
    user: ServiceActor,
    id: string,
    input: { items?: Array<{ itemId: string; acceptedQuantity: number }>; adminRemarks?: string | null } | undefined,
    context: { ipAddress?: string; userAgent?: string },
  ) {
    const authUser = asAuthUser(user);
    if (!hasUserPermission(authUser, 'returns:approve')) {
      throw forbidden('You do not have permission to approve material returns.');
    }
    const existing = await loadReturnForActor(user, id);
    if (existing.requesterId === user.id) {
      throw forbidden('You cannot approve your own material return request.');
    }
    if (user.role !== 'ADMIN' && existing.adminId !== user.id) {
      throw forbidden('You can only review returns within your own scope.');
    }
    if (!REVIEWABLE_STATUSES.includes(existing.status as (typeof REVIEWABLE_STATUSES)[number])) {
      throw conflict('Only returns pending admin review can be accepted.');
    }

    const byId = new Map(existing.items.map((item) => [item.id, item]));
    const overrides = new Map<string, number>();
    let hasQuantityModification = false;
    for (const entry of input?.items ?? []) {
      if (overrides.has(entry.itemId)) throw badRequest('Each item can be accepted only once.');
      const item = byId.get(entry.itemId);
      if (!item) throw badRequest('One or more items do not belong to this return.');
      const quantity = Number(entry.acceptedQuantity);
      if (!Number.isFinite(quantity) || quantity < 0) {
        throw badRequest('Accepted quantity cannot be negative.');
      }
      if (quantity > item.requestedReturnQuantity) {
        throw badRequest('Accepted quantity cannot exceed the requested quantity.');
      }
      const rounded = round3(quantity);
      if (rounded !== round3(item.requestedReturnQuantity)) {
        hasQuantityModification = true;
      }
      overrides.set(entry.itemId, rounded);
    }

    if (hasQuantityModification && !hasUserPermission(authUser, 'returns:modify_quantity')) {
      throw forbidden('You do not have permission to modify approved return quantities.');
    }

    const adminRemarks = input?.adminRemarks?.trim() || null;

    const decisions = existing.items.map((item) => {
      const accepted = overrides.has(item.id) ? (overrides.get(item.id) ?? 0) : item.requestedReturnQuantity;
      return {
        itemId: item.id,
        foodItemId: item.foodItemId,
        foodItemName: item.foodItemName,
        unitSymbol: item.unitSymbol,
        issuedQuantity: item.issuedQuantity,
        previouslyReturnedQuantity: item.previouslyReturnedQuantity,
        requestedQuantity: item.requestedReturnQuantity,
        acceptedQuantity: round3(accepted),
        rejectedQuantity: round3(item.requestedReturnQuantity - accepted),
      };
    });
    if (!decisions.some((decision) => decision.acceptedQuantity > 0)) {
      throw badRequest('At least one item must be accepted. Use Reject to decline the whole return.');
    }
    const isPartial = decisions.some((decision) => decision.rejectedQuantity > 0);

    const { result, notifications } = await transactionWithRetry(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM \`MaterialReturn\` WHERE id = ${id} FOR UPDATE`;
        const current = await tx.materialReturn.findUnique({
          where: { id },
          include: { items: true, event: { select: { id: true, name: true, eventCode: true, status: true } } },
        });
        if (!current) throw notFound();
        if (!REVIEWABLE_STATUSES.includes(current.status as (typeof REVIEWABLE_STATUSES)[number])) {
          throw conflict('Only returns pending admin review can be accepted.');
        }

        await tx.$queryRaw`SELECT id FROM \`MaterialRequest\` WHERE eventId = ${current.eventId} FOR UPDATE`;
        const statsMap = await computeEventReturnStats(current.eventId, tx, id);

        const itemById = new Map(current.items.map((item) => [item.id, item]));
        const foodIds = [...new Set(decisions.map((d) => d.foodItemId))].sort();
        const balances = new Map<string, number>();
        for (const foodItemId of foodIds) {
          const rows = await tx.$queryRaw<Array<{ currentQuantity: number }>>`
            SELECT currentQuantity FROM \`Inventory\` WHERE foodItemId = ${foodItemId} FOR UPDATE
          `;
          balances.set(foodItemId, Number(rows[0]?.currentQuantity ?? 0));
        }

        const lotIdsToLock = new Set<string>();
        for (const foodItemId of foodIds) {
          const allocations = await tx.stockAllocation.findMany({
            where: { eventId: current.eventId, foodItemId },
            select: { stockLotId: true },
          });
          for (const allocation of allocations) lotIdsToLock.add(allocation.stockLotId);
        }
        for (const stockLotId of [...lotIdsToLock].sort()) {
          await tx.$queryRaw`SELECT id FROM \`StockLot\` WHERE id = ${stockLotId} FOR UPDATE`;
        }

        const now = new Date();
        const posted: Array<{
          foodItemId: string;
          foodItemName: string;
          unitSymbol: string;
          quantity: number;
          balanceBefore: number;
          balanceAfter: number;
          lots: RestoredLotDetail[];
          legacyFallback: boolean;
        }> = [];
        let totalApprovedValueSum = 0;
        let hasAnyPricedLine = false;

        const decisionByItem = new Map(decisions.map((d) => [d.itemId, d]));
        for (const itemId of [...byId.keys()].sort()) {
          const decision = decisionByItem.get(itemId);
          if (!decision) continue;
          const currentItem = itemById.get(itemId);
          if (decision.acceptedQuantity <= 0) {
            await tx.materialReturnItem.update({
              where: { id: itemId },
              data: {
                acceptedReturnQuantity: 0,
                rejectedReturnQuantity: currentItem?.requestedReturnQuantity ?? 0,
                approvedReturnValue: 0,
              },
            });
            continue;
          }

          const stat = statsMap.get(decision.foodItemId);
          const available = stat?.acceptRemainingEligible ?? 0;
          if (decision.acceptedQuantity > available) {
            throw conflict(`Only ${available} of this material is still returnable.`);
          }
          if (stat) {
            stat.acceptRemainingEligible = round3(stat.acceptRemainingEligible - decision.acceptedQuantity);
          }

          const balanceBefore = balances.get(decision.foodItemId) ?? 0;
          let runningBalance = balanceBefore;

          // Trace back to original issued allocations (latest-consumed first)
          const { lots: orderedLots } = await getOutstandingIssueAllocations(
            current.eventId,
            decision.foodItemId,
            tx,
          );

          let remainingToRestore = decision.acceptedQuantity;
          let legacyFallback = false;
          let itemApprovedValue = 0;
          let itemHasCost = false;
          const restoredLots: RestoredLotDetail[] = [];

          for (const entry of orderedLots) {
            if (remainingToRestore <= 0) break;
            const restoreQty = round3(Math.min(remainingToRestore, entry.outstanding));
            if (restoreQty <= 0) continue;

            const origLot = await tx.stockLot.findUnique({ where: { id: entry.stockLotId } });
            if (!origLot) continue;

            const unitCost = origLot.unitCost === null ? null : Number(origLot.unitCost);
            const totalCost = unitCost === null ? null : roundedMoney(toDecimal(unitCost).times(restoreQty)).toNumber();
            if (totalCost !== null) {
              itemApprovedValue = round2(itemApprovedValue + totalCost);
              itemHasCost = true;
            }

            // CRITICAL REQUIREMENT (Section 4 & 5):
            // Store returned stock as a SEPARATE inventory batch/stock layer
            // linked to original batch ID, purchase date, original unit cost,
            // original issue transaction, return transaction, and approval details,
            // with consumptionPriority = 0 so it is consumed BEFORE regular stock.
            const returnedLot = await createStockLot(tx, {
              foodItemId: decision.foodItemId,
              quantityReceived: restoreQty,
              vendorId: origLot.vendorId,
              stockType: origLot.stockType,
              donorName: origLot.donorName,
              consumptionPriority: 0,
              isReturnedStock: true,
              originalLotId: origLot.id,
              originalIssueTransactionId: entry.transactionId,
              materialReturnId: current.id,
              approvedById: user.id,
              approvedAt: now,
              purchaseDate: origLot.purchaseDate,
              receivedDate: now,
              unitCost,
              totalCost,
              referenceType: 'MATERIAL_RETURN',
              referenceId: current.id,
              createdBy: user.id,
              status: 'AVAILABLE',
            });

            const lotBalanceBefore = runningBalance;
            const lotBalanceAfter = new Prisma.Decimal(runningBalance).plus(restoreQty).toDecimalPlaces(3).toNumber();
            runningBalance = lotBalanceAfter;

            const txn = await tx.inventoryTransaction.create({
              data: {
                foodItemId: decision.foodItemId,
                transactionType: 'RETURN',
                quantity: restoreQty,
                balanceBefore: lotBalanceBefore,
                balanceAfter: lotBalanceAfter,
                unitCost,
                totalCost,
                stockLotId: returnedLot.id,
                sourceBatchNumber: origLot.lotNumber,
                eventId: current.eventId,
                issuedQty: decision.issuedQuantity,
                returnedQty: decision.requestedQuantity,
                approvedQty: restoreQty,
                referenceType: 'MATERIAL_RETURN',
                referenceId: current.id,
                performedBy: current.requesterId,
                approvedBy: user.id,
                remarks: adminRemarks
                  ? `Returned against ${current.returnCode} (orig ${origLot.lotNumber}) — ${adminRemarks}`
                  : `Returned against ${current.returnCode} (orig ${origLot.lotNumber})`,
              },
            });

            await tx.stockLot.update({
              where: { id: returnedLot.id },
              data: { returnTransactionId: txn.id },
            });

            // Negative StockAllocation on original lot prevents restoring the same issued batch twice.
            await tx.stockAllocation.create({
              data: {
                stockLotId: origLot.id,
                foodItemId: decision.foodItemId,
                transactionId: txn.id,
                requestId: entry.requestId,
                eventId: current.eventId,
                quantityAllocated: new Prisma.Decimal(-restoreQty),
                unitCost,
                totalCost,
                createdBy: user.id,
              },
            });

            remainingToRestore = round3(remainingToRestore - restoreQty);
            restoredLots.push({
              stockLotId: returnedLot.id,
              lotNumber: returnedLot.lotNumber,
              originalLotId: origLot.id,
              originalLotNumber: origLot.lotNumber,
              quantityReturned: restoreQty,
              unitCost,
              totalCost,
              balanceBefore: lotBalanceBefore,
              balanceAfter: lotBalanceAfter,
              legacyFallback: false,
            });
          }

          // Legacy data issued before FIFO/lots: create a separate returned lot with NULL cost.
          if (remainingToRestore > 0) {
            legacyFallback = true;
            const restoreQty = remainingToRestore;
            const returnedLot = await createStockLot(tx, {
              foodItemId: decision.foodItemId,
              quantityReceived: restoreQty,
              consumptionPriority: 0,
              isReturnedStock: true,
              materialReturnId: current.id,
              approvedById: user.id,
              approvedAt: now,
              receivedDate: now,
              unitCost: null,
              totalCost: null,
              referenceType: 'MATERIAL_RETURN',
              referenceId: current.id,
              createdBy: user.id,
              status: 'AVAILABLE',
            });

            const lotBalanceBefore = runningBalance;
            const lotBalanceAfter = new Prisma.Decimal(runningBalance).plus(restoreQty).toDecimalPlaces(3).toNumber();
            runningBalance = lotBalanceAfter;

            const txn = await tx.inventoryTransaction.create({
              data: {
                foodItemId: decision.foodItemId,
                transactionType: 'RETURN',
                quantity: restoreQty,
                balanceBefore: lotBalanceBefore,
                balanceAfter: lotBalanceAfter,
                unitCost: null,
                totalCost: null,
                stockLotId: returnedLot.id,
                sourceBatchNumber: returnedLot.lotNumber,
                eventId: current.eventId,
                issuedQty: decision.issuedQuantity,
                returnedQty: decision.requestedQuantity,
                approvedQty: restoreQty,
                referenceType: 'MATERIAL_RETURN',
                referenceId: current.id,
                performedBy: current.requesterId,
                approvedBy: user.id,
                remarks: `Returned against ${current.returnCode} (legacy restock)`,
              },
            });

            await tx.stockLot.update({
              where: { id: returnedLot.id },
              data: { returnTransactionId: txn.id },
            });

            restoredLots.push({
              stockLotId: returnedLot.id,
              lotNumber: returnedLot.lotNumber,
              originalLotId: null,
              originalLotNumber: null,
              quantityReturned: restoreQty,
              unitCost: null,
              totalCost: null,
              balanceBefore: lotBalanceBefore,
              balanceAfter: lotBalanceAfter,
              legacyFallback: true,
            });
            remainingToRestore = 0;
          }

          await tx.inventory.upsert({
            where: { foodItemId: decision.foodItemId },
            update: { currentQuantity: new Prisma.Decimal(balanceBefore).plus(decision.acceptedQuantity) },
            create: {
              foodItemId: decision.foodItemId,
              currentQuantity: new Prisma.Decimal(balanceBefore).plus(decision.acceptedQuantity),
            },
          });
          balances.set(decision.foodItemId, runningBalance);
          posted.push({
            foodItemId: decision.foodItemId,
            foodItemName: decision.foodItemName,
            unitSymbol: decision.unitSymbol,
            quantity: decision.acceptedQuantity,
            balanceBefore,
            balanceAfter: runningBalance,
            lots: restoredLots,
            legacyFallback,
          });

          if (itemHasCost) {
            hasAnyPricedLine = true;
            totalApprovedValueSum = round2(totalApprovedValueSum + itemApprovedValue);
          }

          await tx.materialReturnItem.update({
            where: { id: decision.itemId },
            data: {
              acceptedReturnQuantity: decision.acceptedQuantity,
              rejectedReturnQuantity: decision.rejectedQuantity,
              approvedReturnValue: itemHasCost ? itemApprovedValue : null,
              consumedQuantity: Math.max(
                0,
                round3(decision.issuedQuantity - decision.previouslyReturnedQuantity - decision.acceptedQuantity),
              ),
            },
          });
        }

        const newStatus = isPartial ? 'PARTIALLY_ACCEPTED' : 'ACCEPTED';
        await tx.materialReturn.update({
          where: { id },
          data: {
            status: newStatus,
            reviewedById: user.id,
            reviewedAt: current.reviewedAt ?? now,
            completedAt: isPartial ? current.completedAt : now,
            adminRemarks,
            totalApprovedValue: hasAnyPricedLine ? totalApprovedValueSum : null,
          },
        });

        await appendTimeline(tx, {
          returnId: id,
          actorId: user.id,
          action: isPartial ? 'PARTIALLY_ACCEPTED' : 'ACCEPTED',
          fromStatus: current.status,
          toStatus: newStatus,
          message: isPartial
            ? `Return partially accepted. Restocked: ${posted.length} line(s).${adminRemarks ? ` Remarks: ${adminRemarks}` : ''}`
            : `Return accepted. Restocked: ${posted.length} line(s).${adminRemarks ? ` Remarks: ${adminRemarks}` : ''}`,
          metadata: JSON.parse(JSON.stringify({ items: decisions, posted, adminRemarks })) as Prisma.InputJsonValue,
        });

        await auditLogService.createAuditLog(
          {
            userId: user.id,
            action: isPartial ? AUDIT_ACTIONS.RETURN_PARTIALLY_ACCEPTED : AUDIT_ACTIONS.RETURN_ACCEPTED,
            entityType: 'MATERIAL_RETURN',
            entityId: id,
            newValues: {
              status: newStatus,
              adminRemarks,
              totalApprovedValue: hasAnyPricedLine ? totalApprovedValueSum : null,
              items: decisions,
              restocked: posted.map((entry) => ({
                foodItemId: entry.foodItemId,
                quantity: entry.quantity,
                lots: entry.lots,
                legacyFallback: entry.legacyFallback,
              })),
            },
            ipAddress: context.ipAddress,
            userAgent: context.userAgent,
          },
          tx,
        );

        if (posted.length > 0) {
          await auditLogService.createAuditLog(
            {
              userId: user.id,
              action: AUDIT_ACTIONS.INVENTORY_RETURN_POSTED,
              entityType: 'MATERIAL_RETURN',
              entityId: id,
              newValues: {
                returnCode: current.returnCode,
                entries: posted.map((entry) => ({
                  foodItemId: entry.foodItemId,
                  quantity: entry.quantity,
                  balanceBefore: entry.balanceBefore,
                  balanceAfter: entry.balanceAfter,
                  legacyFallback: entry.legacyFallback,
                  lots: entry.lots,
                })),
              },
              ipAddress: context.ipAddress,
              userAgent: context.userAgent,
            },
            tx,
          );
        }

        const updated = await materialReturnRepository.findById(id, tx);
        if (!updated) throw notFound();

        const summaryText = posted.map((p) => `${p.quantity} ${p.unitSymbol} of ${p.foodItemName}`).join(', ');
        const remarksSuffix = adminRemarks ? ` Remarks: ${adminRemarks}` : '';
        const rows = await notificationRepository.createMany(
          [updated.requesterId],
          {
            type: isPartial ? 'RETURN_PARTIALLY_ACCEPTED' : 'RETURN_ACCEPTED',
            title: `${updated.returnCode} ${isPartial ? 'partially approved' : 'approved'}`,
            message: isPartial
              ? `Your return request for ${updated.event.name} has been partially approved. ${summaryText} added back to inventory.${remarksSuffix}`
              : `Your return request for ${updated.event.name} has been approved. ${summaryText} added back to inventory.${remarksSuffix}`,
            referenceType: 'MATERIAL_RETURN',
            referenceId: updated.id,
            category: 'RETURN',
            priority: 'NORMAL',
          },
          tx,
        );
        return { result: updated, notifications: rows };
      },
      'Serializable',
    );

    emitCreated(result.requesterId, notifications);
    emitToUser(
      isPartial ? SOCKET_EVENT.MATERIAL_RETURN_PARTIALLY_ACCEPTED : SOCKET_EVENT.MATERIAL_RETURN_ACCEPTED,
      result.requesterId,
      { returnId: result.id, returnCode: result.returnCode, status: result.status },
    );
    return result;
  },

  /**
   * REJECT (requires `returns:reject`, from PENDING_ADMIN_REVIEW). Whole-return decline:
   * no stock moves, every line is marked rejected, RETURN_REJECTED ledger entry written.
   */
  async reject(
    user: ServiceActor,
    id: string,
    reason: string,
    context: { ipAddress?: string; userAgent?: string },
    adminRemarksInput?: string | null,
  ) {
    const authUser = asAuthUser(user);
    if (!hasUserPermission(authUser, 'returns:reject')) {
      throw forbidden('You do not have permission to reject material returns.');
    }
    const existing = await loadReturnForActor(user, id);
    if (user.role !== 'ADMIN' && existing.adminId !== user.id) {
      throw forbidden('You can only review returns within your own scope.');
    }
    if (!REVIEWABLE_STATUSES.includes(existing.status as (typeof REVIEWABLE_STATUSES)[number])) {
      throw conflict('Only returns pending admin review can be rejected.');
    }
    const trimmedReason = reason.trim();
    if (!trimmedReason) throw badRequest('A rejection reason is required.');
    const adminRemarks = adminRemarksInput?.trim() || null;

    const { result, notifications } = await transactionWithRetry(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM \`MaterialReturn\` WHERE id = ${id} FOR UPDATE`;
        const current = await tx.materialReturn.findUnique({ where: { id }, include: { items: true } });
        if (!current) throw notFound();
        if (!REVIEWABLE_STATUSES.includes(current.status as (typeof REVIEWABLE_STATUSES)[number])) {
          throw conflict('Only returns pending admin review can be rejected.');
        }

        const now = new Date();
        await tx.materialReturn.update({
          where: { id },
          data: {
            status: 'REJECTED',
            reviewedById: user.id,
            rejectionReason: trimmedReason,
            adminRemarks,
            totalApprovedValue: 0,
            reviewedAt: current.reviewedAt ?? now,
            completedAt: now,
          },
        });

        const invRows = await tx.inventory.findMany({
          where: { foodItemId: { in: current.items.map((i) => i.foodItemId) } },
          select: { foodItemId: true, currentQuantity: true },
        });
        const invByFood = new Map(invRows.map((r) => [r.foodItemId, Number(r.currentQuantity)]));

        for (const item of current.items) {
          await tx.materialReturnItem.update({
            where: { id: item.id },
            data: {
              acceptedReturnQuantity: 0,
              rejectedReturnQuantity: item.requestedReturnQuantity,
              approvedReturnValue: 0,
              consumedQuantity: Math.max(
                0,
                round3(Number(item.issuedQuantity) - Number(item.previouslyReturnedQuantity)),
              ),
            },
          });

          const currentBalance = invByFood.get(item.foodItemId) ?? 0;
          await tx.inventoryTransaction.create({
            data: {
              foodItemId: item.foodItemId,
              transactionType: 'RETURN_REJECTED',
              quantity: item.requestedReturnQuantity,
              balanceBefore: currentBalance,
              balanceAfter: currentBalance,
              unitCost: item.originalUnitCost,
              totalCost: 0,
              stockLotId: item.originalLotId,
              eventId: current.eventId,
              issuedQty: item.issuedQuantity,
              returnedQty: item.requestedReturnQuantity,
              approvedQty: 0,
              referenceType: 'MATERIAL_RETURN',
              referenceId: current.id,
              performedBy: current.requesterId,
              approvedBy: user.id,
              remarks: `Return ${current.returnCode} rejected. Reason: ${trimmedReason}`,
            },
          });
        }

        await appendTimeline(tx, {
          returnId: id,
          actorId: user.id,
          action: 'REJECTED',
          fromStatus: current.status,
          toStatus: 'REJECTED',
          message: `Return rejected. Reason: ${trimmedReason}${adminRemarks ? ` (${adminRemarks})` : ''}`,
        });

        await auditLogService.createAuditLog(
          {
            userId: user.id,
            action: AUDIT_ACTIONS.RETURN_REJECTED,
            entityType: 'MATERIAL_RETURN',
            entityId: id,
            newValues: { status: 'REJECTED', reason: trimmedReason, adminRemarks },
            ipAddress: context.ipAddress,
            userAgent: context.userAgent,
          },
          tx,
        );

        const updated = await materialReturnRepository.findById(id, tx);
        if (!updated) throw notFound();

        const remarksSuffix = adminRemarks ? ` Remarks: ${adminRemarks}` : '';
        const rows = await notificationRepository.createMany(
          [updated.requesterId],
          {
            type: 'RETURN_REJECTED',
            title: `${updated.returnCode} rejected`,
            message: `Your return request for ${updated.event.name} has been rejected. Reason: ${trimmedReason}.${remarksSuffix}`,
            referenceType: 'MATERIAL_RETURN',
            referenceId: updated.id,
            category: 'RETURN',
            priority: 'NORMAL',
          },
          tx,
        );
        return { result: updated, notifications: rows };
      },
      'Serializable',
    );

    emitCreated(result.requesterId, notifications);
    emitToUser(SOCKET_EVENT.MATERIAL_RETURN_REJECTED, result.requesterId, {
      returnId: result.id,
      returnCode: result.returnCode,
      status: result.status,
    });
    return result;
  },

  /**
   * Returnable lines for the "Return Materials" modal:
   * Only COMPLETED events are eligible. Includes Total Issued, Consumed,
   * Previously Returned, Pending Return, Remaining Eligible, and Original Unit Cost.
   */
  async returnableLines(user: ServiceActor, eventId: string) {
    const authUser = asAuthUser(user);
    if (!hasAnyUserPermission(authUser, ['returns:view_materials', 'returns:create', 'returns:view_all'])) {
      throw forbidden('You do not have permission to view returnable materials.');
    }

    const event = await prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, name: true, eventCode: true, status: true, adminId: true, createdBy: true },
    });
    if (!event) throw notFound('Event not found.');
    const assignment = await assignmentRepository.findActiveByExecutor(user.id);
    const inScope =
      user.role === 'ADMIN'
        ? event.adminId === user.id || event.createdBy === user.id || hasUserPermission(authUser, 'returns:view_all')
        : user.role === 'EVENT_CREATOR'
          ? event.createdBy === user.id
          : event.adminId === user.id ||
            event.createdBy === user.id ||
            (assignment !== null && assignment.adminId === event.adminId);
    if (!inScope) throw forbidden('You do not have permission to access this event.');

    if (event.status !== 'COMPLETED') {
      return {
        eventId,
        eventStatus: event.status,
        eligible: false,
        hasAllocatedMaterials: false,
        hasAnyIssuedMaterials: false,
        lines: [],
      };
    }

    const [statsMap, allocatedCount] = await Promise.all([
      computeEventReturnStats(eventId),
      prisma.eventMaterial.count({ where: { isDraft: false, eventDish: { eventId } } }),
    ]);
    const hasAllocatedMaterials = allocatedCount > 0;
    const hasAnyIssuedMaterials = [...statsMap.values()].some((s) => s.issued > 0);

    if (statsMap.size === 0) {
      return {
        eventId,
        eventStatus: event.status,
        eligible: true,
        hasAllocatedMaterials,
        hasAnyIssuedMaterials: false,
        lines: [],
      };
    }
    const foods = await prisma.foodItem.findMany({
      where: { id: { in: [...statsMap.keys()] } },
      select: {
        id: true,
        name: true,
        unit: { select: { id: true, symbol: true, name: true } },
        inventory: { select: { currentQuantity: true } },
      },
    });

    const hidePricing = user.role === 'EVENT_CREATOR';
    const lines = (
      await Promise.all(
        foods.map(async (food) => {
          const stat = statsMap.get(food.id)!;
          if (stat.remainingEligible <= 0) return null;
          const costInfo = await getOutstandingIssueAllocations(eventId, food.id);
          return {
            foodItemId: food.id,
            foodItemName: food.name,
            unitId: food.unit.id,
            unitSymbol: food.unit.symbol,
            unitName: food.unit.name,
            availableStock: Number(food.inventory?.currentQuantity ?? 0),
            allocatedQuantity: stat.allocated,
            totalIssuedQuantity: stat.issued,
            consumedQuantity: Math.max(0, round3(stat.issued - stat.acceptedReturned)),
            previouslyReturnedQuantity: stat.acceptedReturned,
            pendingReturnQuantity: stat.pendingReturned,
            returnableQuantity: stat.remainingEligible,
            originalUnitCost: hidePricing ? null : costInfo.weightedUnitCost,
            sourceLotId: costInfo.primaryLotId,
            sourceLotNumber: costInfo.primaryLotNumber,
          };
        }),
      )
    ).filter((line): line is NonNullable<typeof line> => line !== null);

    lines.sort((a, b) => a.foodItemName.localeCompare(b.foodItemName));
    return {
      eventId,
      eventStatus: event.status,
      eligible: true,
      hasAllocatedMaterials,
      hasAnyIssuedMaterials,
      lines,
    };
  },

  /**
   * Admin Return History & Reporting endpoint (`returns:report` or `returns:view_all`).
   */
  async report(
    user: ServiceActor,
    filters: {
      dateFrom?: string;
      dateTo?: string;
      eventId?: string;
      requesterId?: string;
      foodItemId?: string;
      status?: string;
    },
  ) {
    const authUser = asAuthUser(user);
    if (!hasAnyUserPermission(authUser, ['returns:report', 'returns:view_all'])) {
      throw forbidden('You do not have permission to view return reports.');
    }

    const where: Prisma.MaterialReturnWhereInput = {};
    if (filters.status) {
      const statuses = filters.status.split(',').map((part) => part.trim()).filter(Boolean) as never[];
      where.status = statuses.length === 1 ? statuses[0] : { in: statuses };
    }
    if (filters.eventId) where.eventId = filters.eventId;
    if (filters.requesterId) where.requesterId = filters.requesterId;
    if (filters.foodItemId) where.items = { some: { foodItemId: filters.foodItemId } };
    if (filters.dateFrom || filters.dateTo) {
      where.requestedAt = {};
      if (filters.dateFrom) where.requestedAt.gte = new Date(`${filters.dateFrom}T00:00:00.000Z`);
      if (filters.dateTo) where.requestedAt.lte = new Date(`${filters.dateTo}T23:59:59.999Z`);
    }

    const rows = await prisma.materialReturn.findMany({
      where,
      include: materialReturnRepository.returnInclude,
      orderBy: { requestedAt: 'desc' },
    });

    let pendingCount = 0;
    let approvedCount = 0;
    let partiallyApprovedCount = 0;
    let rejectedCount = 0;
    let totalReturnedQuantity = 0;
    let totalEstimatedValue = 0;
    let totalApprovedValue = 0;

    const byEventMap = new Map<
      string,
      { eventId: string; eventCode: string; eventName: string; requestCount: number; returnedQty: number; approvedValue: number }
    >();
    const byCreatorMap = new Map<
      string,
      { requesterId: string; requesterName: string; requestCount: number; returnedQty: number; approvedValue: number }
    >();
    const byMaterialMap = new Map<
      string,
      { foodItemId: string; foodItemName: string; unitSymbol: string; requestedQty: number; approvedQty: number; rejectedQty: number; approvedValue: number }
    >();

    for (const r of rows) {
      if (r.status === 'PENDING_ADMIN_REVIEW') pendingCount += 1;
      else if (r.status === 'ACCEPTED' || r.status === 'COMPLETED') approvedCount += 1;
      else if (r.status === 'PARTIALLY_ACCEPTED') partiallyApprovedCount += 1;
      else if (r.status === 'REJECTED') rejectedCount += 1;

      const estVal = r.totalEstimatedValue === null ? 0 : Number(r.totalEstimatedValue);
      const appVal = r.totalApprovedValue === null ? 0 : Number(r.totalApprovedValue);
      totalEstimatedValue = round2(totalEstimatedValue + estVal);
      totalApprovedValue = round2(totalApprovedValue + appVal);

      let rowApprovedQty = 0;
      for (const item of r.items) {
        const reqQty = Number(item.requestedReturnQuantity);
        const appQty = Number(item.acceptedReturnQuantity);
        const rejQty = Number(item.rejectedReturnQuantity);
        const itemAppVal = item.approvedReturnValue === null ? 0 : Number(item.approvedReturnValue);
        rowApprovedQty = round3(rowApprovedQty + appQty);
        totalReturnedQuantity = round3(totalReturnedQuantity + appQty);

        const m = byMaterialMap.get(item.foodItemId) ?? {
          foodItemId: item.foodItemId,
          foodItemName: item.foodItem.name,
          unitSymbol: item.unit.symbol,
          requestedQty: 0,
          approvedQty: 0,
          rejectedQty: 0,
          approvedValue: 0,
        };
        m.requestedQty = round3(m.requestedQty + reqQty);
        m.approvedQty = round3(m.approvedQty + appQty);
        m.rejectedQty = round3(m.rejectedQty + rejQty);
        m.approvedValue = round2(m.approvedValue + itemAppVal);
        byMaterialMap.set(item.foodItemId, m);
      }

      const ev = byEventMap.get(r.eventId) ?? {
        eventId: r.eventId,
        eventCode: r.event.eventCode,
        eventName: r.event.name,
        requestCount: 0,
        returnedQty: 0,
        approvedValue: 0,
      };
      ev.requestCount += 1;
      ev.returnedQty = round3(ev.returnedQty + rowApprovedQty);
      ev.approvedValue = round2(ev.approvedValue + appVal);
      byEventMap.set(r.eventId, ev);

      const cr = byCreatorMap.get(r.requesterId) ?? {
        requesterId: r.requesterId,
        requesterName: `${r.requester.firstName} ${r.requester.lastName}`.trim(),
        requestCount: 0,
        returnedQty: 0,
        approvedValue: 0,
      };
      cr.requestCount += 1;
      cr.returnedQty = round3(cr.returnedQty + rowApprovedQty);
      cr.approvedValue = round2(cr.approvedValue + appVal);
      byCreatorMap.set(r.requesterId, cr);
    }

    return {
      summary: {
        totalRequests: rows.length,
        pendingCount,
        approvedCount,
        partiallyApprovedCount,
        rejectedCount,
        totalReturnedQuantity,
        totalEstimatedValue,
        totalApprovedValue,
      },
      byEvent: [...byEventMap.values()].sort((a, b) => b.approvedValue - a.approvedValue),
      byCreator: [...byCreatorMap.values()].sort((a, b) => b.requestCount - a.requestCount),
      byMaterial: [...byMaterialMap.values()].sort((a, b) => b.approvedValue - a.approvedValue),
    };
  },
};
