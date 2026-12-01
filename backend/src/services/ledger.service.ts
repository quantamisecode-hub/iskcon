import type { Prisma } from '@prisma/client';
import { prisma } from '../config/database.js';
import type { ListLedgerQuery } from '../validators/ledger.validator.js';

/**
 * GLOBAL INVENTORY LEDGER (read-only).
 * All balance changes are recorded here by stock operations - never
 * written by hand. ADMIN only (route-level requireRole(ADMIN)).
 */

type ReferenceRow = { referenceType: string | null; referenceId: string | null };

/**
 * Resolve a human, copy-pasteable label for each transaction reference so the
 * UI never has to render a raw UUID (e.g. "REQ-2026-000001", "RET-2026-000003",
 * "EV-2026-0012"). Batched: at most 3 queries regardless of page size.
 * Returns a map of `${referenceType}:${referenceId}` -> label.
 */
async function resolveReferenceLabels(rows: ReferenceRow[]): Promise<Map<string, string>> {
  const requestIds = new Set<string>();
  const returnIds = new Set<string>();
  const eventIds = new Set<string>();

  for (const row of rows) {
    if (!row.referenceId) continue;
    if (row.referenceType === 'MATERIAL_REQUEST_ISSUE' || row.referenceType === 'MATERIAL_REQUEST') {
      requestIds.add(row.referenceId);
    } else if (row.referenceType === 'MATERIAL_RETURN') {
      returnIds.add(row.referenceId);
    } else if (row.referenceType === 'EVENT') {
      eventIds.add(row.referenceId);
    }
  }

  const [requests, returns, events] = await Promise.all([
    requestIds.size
      ? prisma.materialRequest.findMany({ where: { id: { in: [...requestIds] } }, select: { id: true, requestCode: true } })
      : [],
    returnIds.size
      ? prisma.materialReturn.findMany({ where: { id: { in: [...returnIds] } }, select: { id: true, returnCode: true } })
      : [],
    eventIds.size
      ? prisma.event.findMany({ where: { id: { in: [...eventIds] } }, select: { id: true, eventCode: true, name: true } })
      : [],
  ]);

  const labels = new Map<string, string>();
  const put = (type: string, id: string, label: string) => labels.set(`${type}:${id}`, label);
  for (const row of requests) {
    put('MATERIAL_REQUEST_ISSUE', row.id, row.requestCode);
    put('MATERIAL_REQUEST', row.id, row.requestCode);
  }
  for (const row of returns) put('MATERIAL_RETURN', row.id, row.returnCode);
  for (const row of events) put('EVENT', row.id, `${row.eventCode} · ${row.name}`);
  return labels;
}

const labelKey = (row: ReferenceRow) => `${row.referenceType ?? ''}:${row.referenceId ?? ''}`;

export const ledgerService = {
  async list(query: ListLedgerQuery) {
    const where: Prisma.InventoryTransactionWhereInput = {
      ...(query.itemId ? { foodItemId: query.itemId } : {}),
      ...(query.type ? { transactionType: query.type } : {}),
      ...(query.userId ? { performedBy: query.userId } : {}),
      ...(query.stockType
        ? {
            stockLot:
              query.stockType === 'UNCLASSIFIED'
                ? { stockType: null }
                : { stockType: query.stockType },
          }
        : {}),
    };

    if (query.dateFrom || query.dateTo) {
      where.createdAt = {};
      if (query.dateFrom) where.createdAt.gte = new Date(`${query.dateFrom}T00:00:00.000Z`);
      if (query.dateTo) where.createdAt.lte = new Date(`${query.dateTo}T23:59:59.999Z`);
    }

    const [transactions, total] = await Promise.all([
      prisma.inventoryTransaction.findMany({
        where,
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        orderBy: { createdAt: 'desc' },
        include: {
          foodItem: {
            select: {
              id: true,
              name: true,
              unit: { select: { id: true, symbol: true, name: true } },
            },
          },
          vendor: { select: { id: true, name: true } },
          stockLot: { select: { lotNumber: true, stockType: true } },
        },
      }),
      prisma.inventoryTransaction.count({ where }),
    ]);

    const actorIds = [
      ...new Set(
        transactions
          .flatMap((tx) => [tx.performedBy, tx.approvedBy])
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const eventIds = [
      ...new Set(transactions.map((tx) => tx.eventId).filter((id): id is string => Boolean(id))),
    ];
    const [actors, events] = await Promise.all([
      actorIds.length
        ? prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, firstName: true, lastName: true } })
        : [],
      eventIds.length
        ? prisma.event.findMany({ where: { id: { in: eventIds } }, select: { id: true, name: true, eventCode: true } })
        : [],
    ]);
    const actorById = new Map(actors.map((actor) => [actor.id, `${actor.firstName} ${actor.lastName}`]));
    const eventById = new Map(events.map((ev) => [ev.id, ev]));

    const referenceLabels = await resolveReferenceLabels(transactions);

    return {
      transactions: transactions.map((tx) => {
        const ev = tx.eventId ? eventById.get(tx.eventId) : undefined;
        return {
          id: tx.id,
          createdAt: tx.createdAt.toISOString(),
          item: tx.foodItem.name,
          foodItemId: tx.foodItem.id,
          unit: tx.foodItem.unit.symbol,
          transactionType: tx.transactionType,
          quantity: Number(tx.quantity),
          balanceBefore: Number(tx.balanceBefore),
          balanceAfter: Number(tx.balanceAfter),
          unitCost: tx.unitCost === null ? null : Number(tx.unitCost),
          totalCost: tx.totalCost === null ? null : Number(tx.totalCost),
          stockLotId: tx.stockLotId ?? null,
          lotNumber: tx.stockLot?.lotNumber ?? null,
          sourceBatchNumber: tx.sourceBatchNumber ?? tx.stockLot?.lotNumber ?? null,
          stockType: tx.stockLot?.stockType ?? null,
          eventId: tx.eventId ?? null,
          eventName: ev ? ev.name : null,
          eventCode: ev ? ev.eventCode : null,
          issuedQty: tx.issuedQty === null ? null : Number(tx.issuedQty),
          returnedQty: tx.returnedQty === null ? null : Number(tx.returnedQty),
          approvedQty: tx.approvedQty === null ? null : Number(tx.approvedQty),
          referenceType: tx.referenceType,
          referenceId: tx.referenceId,
          referenceLabel: referenceLabels.get(labelKey(tx)) ?? null,
          remarks: tx.remarks,
          performedBy: tx.performedBy ? actorById.get(tx.performedBy) ?? 'Unknown' : 'System',
          performedById: tx.performedBy ?? null,
          approvedBy: tx.approvedBy ? actorById.get(tx.approvedBy) ?? 'Unknown' : null,
          approvedById: tx.approvedBy ?? null,
          vendor: tx.vendor ? { id: tx.vendor.id, name: tx.vendor.name } : null,
        };
      }),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  },

  async getById(id: string) {
    const tx = await prisma.inventoryTransaction.findUnique({
      where: { id },
      include: {
        foodItem: { select: { id: true, name: true, unit: { select: { symbol: true, name: true } } } },
        vendor: { select: { id: true, name: true } },
        stockLot: { select: { lotNumber: true, stockType: true } },
      },
    });
    if (!tx) return null;
    const [actor, approver, ev] = await Promise.all([
      tx.performedBy
        ? prisma.user.findUnique({ where: { id: tx.performedBy }, select: { firstName: true, lastName: true } })
        : null,
      tx.approvedBy
        ? prisma.user.findUnique({ where: { id: tx.approvedBy }, select: { firstName: true, lastName: true } })
        : null,
      tx.eventId
        ? prisma.event.findUnique({ where: { id: tx.eventId }, select: { name: true, eventCode: true } })
        : null,
    ]);
    const referenceLabels = await resolveReferenceLabels([tx]);
    return {
      id: tx.id,
      createdAt: tx.createdAt.toISOString(),
      item: tx.foodItem.name,
      foodItemId: tx.foodItem.id,
      unit: tx.foodItem.unit.symbol,
      unitName: tx.foodItem.unit.name,
      transactionType: tx.transactionType,
      quantity: Number(tx.quantity),
      balanceBefore: Number(tx.balanceBefore),
      balanceAfter: Number(tx.balanceAfter),
      unitCost: tx.unitCost === null ? null : Number(tx.unitCost),
      totalCost: tx.totalCost === null ? null : Number(tx.totalCost),
      stockLotId: tx.stockLotId ?? null,
      lotNumber: tx.stockLot?.lotNumber ?? null,
      sourceBatchNumber: tx.sourceBatchNumber ?? tx.stockLot?.lotNumber ?? null,
      stockType: tx.stockLot?.stockType ?? null,
      eventId: tx.eventId ?? null,
      eventName: ev?.name ?? null,
      eventCode: ev?.eventCode ?? null,
      issuedQty: tx.issuedQty === null ? null : Number(tx.issuedQty),
      returnedQty: tx.returnedQty === null ? null : Number(tx.returnedQty),
      approvedQty: tx.approvedQty === null ? null : Number(tx.approvedQty),
      referenceType: tx.referenceType,
      referenceId: tx.referenceId,
      referenceLabel: referenceLabels.get(labelKey(tx)) ?? null,
      remarks: tx.remarks,
      performedBy: actor ? `${actor.firstName} ${actor.lastName}` : 'System',
      performedById: tx.performedBy ?? null,
      approvedBy: approver ? `${approver.firstName} ${approver.lastName}` : null,
      approvedById: tx.approvedBy ?? null,
      vendor: tx.vendor ? { id: tx.vendor.id, name: tx.vendor.name } : null,
    };
  },
};
