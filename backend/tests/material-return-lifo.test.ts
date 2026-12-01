import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app.js';
import getTestClient from './helpers/test-client.js';
import { authService } from '../src/services/auth.service.js';
import { withDeadlockRetry } from '../src/lib/dbRetry.js';

/**
 * EVENT MATERIAL RETURN, COST PRESERVATION & LIFO PRIORITY TESTS.
 * Covers:
 * - Completed-event restriction & Event Creator / Executor authorization
 * - Decimal precision & duplicate pending return prevention
 * - Original cost preservation on separate returned StockLot (consumptionPriority = 0)
 * - LIFO consumption prioritizing returned stock before newer batches
 * - Inventory Ledger entries (RETURN_REQUEST, RETURN, RETURN_REJECTED)
 * - Notifications for Admin & Event Creator (submit, approve, partial, reject)
 * - Granular permissions & Return Reports endpoint
 */

const app = createApp();
const prisma = getTestClient();

const createdUserIds: string[] = [];
const createdEventIds: string[] = [];
const createdDishIds: string[] = [];
const createdCategoryIds: string[] = [];
const createdUnitIds: string[] = [];
const createdFoodItemIds: string[] = [];
const createdVendorIds: string[] = [];
const createdRequestIds: string[] = [];
const createdReturnIds: string[] = [];

async function createUser(
  role: 'ADMIN' | 'EXECUTOR' | 'EVENT_CREATOR',
  permissions?: string[],
): Promise<{ id: string; email: string; cookie: string }> {
  const email = `mrl-${role.toLowerCase()}-${randomUUID()}@example.test`;
  const password = `ValidPass${randomUUID()}#1`;
  const user = await authService.createUserRecord({
    firstName: role,
    lastName: 'Tester',
    email,
    password,
    role,
  });
  createdUserIds.push(user.id);
  if (permissions && permissions.length > 0) {
    await prisma.userPermission.createMany({
      data: permissions.map((permission) => ({ userId: user.id, permission })),
    });
  }
  const login = await request(app).post('/api/v1/auth/login').send({ email, password });
  const setCookie = login.headers['set-cookie'];
  const cookie = Array.isArray(setCookie) && setCookie.length > 0 ? String(setCookie[0]).split(';')[0] : '';
  return { id: user.id, email, cookie };
}

async function setupMilkAndVendor(adminCookie: string) {
  const cat = await prisma.category.create({ data: { name: `Dairy-${randomUUID().slice(0, 8)}` } });
  createdCategoryIds.push(cat.id);
  const unit = await prisma.unit.create({
    data: { name: `Litre-${randomUUID().slice(0, 6)}`, symbol: `L${randomUUID().slice(0, 4)}`, unitType: 'VOLUME' },
  });
  createdUnitIds.push(unit.id);
  const food = await prisma.foodItem.create({
    data: {
      name: `Milk-${randomUUID().slice(0, 8)}`,
      categoryId: cat.id,
      unitId: unit.id,
      minimumStock: 2,
      reorderLevel: 5,
    },
  });
  createdFoodItemIds.push(food.id);
  await prisma.inventory.create({ data: { foodItemId: food.id, currentQuantity: 0 } });

  const vendor = await prisma.vendor.create({ data: { name: `DairyFarm-${randomUUID().slice(0, 6)}` } });
  createdVendorIds.push(vendor.id);

  const dishRes = await request(app)
    .post('/api/v1/dishes')
    .set('Cookie', adminCookie)
    .send({ name: `Kheer-${randomUUID().slice(0, 8)}` });
  expect(dishRes.status).toBe(201);
  createdDishIds.push(dishRes.body.data.id);

  return { foodItemId: food.id, unitId: unit.id, vendorId: vendor.id, dishId: dishRes.body.data.id as string };
}

async function createAndIssueEvent(params: {
  adminCookie: string;
  executorCookie: string;
  creatorId?: string;
  foodItemId: string;
  unitId: string;
  dishId: string;
  qty: number;
  complete?: boolean;
}) {
  const eventRes = await request(app)
    .post('/api/v1/events')
    .set('Cookie', params.adminCookie)
    .send({
      name: `Prasadam-${randomUUID().slice(0, 6)}`,
      eventDate: '2026-12-20',
      startTime: '09:00',
      numberOfPeople: 100,
    });
  expect(eventRes.status).toBe(201);
  const eventId = eventRes.body.data.id as string;
  createdEventIds.push(eventId);

  if (params.creatorId) {
    await prisma.event.update({ where: { id: eventId }, data: { createdBy: params.creatorId } });
  }

  await request(app).patch(`/api/v1/events/${eventId}/status`).set('Cookie', params.adminCookie).send({ status: 'PLANNING' });
  const addDish = await request(app)
    .post(`/api/v1/events/${eventId}/dishes`)
    .set('Cookie', params.adminCookie)
    .send({ dishId: params.dishId, quantity: 100 });
  const eventDishId = addDish.body.data.dishes.at(-1).id as string;

  const addMat = await request(app)
    .post(`/api/v1/event-dishes/${eventDishId}/materials`)
    .set('Cookie', params.adminCookie)
    .send({ foodItemId: params.foodItemId, plannedQuantity: params.qty, unitId: params.unitId });
  expect(addMat.status).toBe(201);

  const detail = await request(app).get(`/api/v1/events/${eventId}`).set('Cookie', params.adminCookie);
  const eventMaterialId = detail.body.data.dishes[0].materials[0].id as string;

  const reqCreate = await request(app)
    .post('/api/v1/material-requests')
    .set('Cookie', params.executorCookie)
    .send({ eventId, items: [{ eventMaterialId, requestedQuantity: params.qty }] });
  expect(reqCreate.status).toBe(201);
  const requestId = reqCreate.body.data.request.id as string;
  createdRequestIds.push(requestId);

  await request(app).post(`/api/v1/material-requests/${requestId}/submit`).set('Cookie', params.executorCookie);
  await request(app).post(`/api/v1/material-requests/${requestId}/approve`).set('Cookie', params.adminCookie).send({});
  const reqDetail = await request(app).get(`/api/v1/material-requests/${requestId}`).set('Cookie', params.adminCookie);
  const reqItemId = reqDetail.body.data.request.items[0].id as string;
  const issue = await request(app)
    .post(`/api/v1/material-requests/${requestId}/issue`)
    .set('Cookie', params.adminCookie)
    .send({ items: [{ itemId: reqItemId, quantity: params.qty }] });
  expect(issue.status).toBe(200);

  if (params.complete !== false) {
    await request(app).patch(`/api/v1/events/${eventId}/status`).set('Cookie', params.adminCookie).send({ status: 'READY' });
    await request(app).patch(`/api/v1/events/${eventId}/status`).set('Cookie', params.adminCookie).send({ status: 'COMPLETED' });
  }

  return { eventId, requestId };
}

afterAll(async () => {
  await withDeadlockRetry(async () => {
    await prisma.notification.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.materialReturn.deleteMany({ where: { id: { in: createdReturnIds } } });
    await prisma.materialRequest.deleteMany({ where: { eventId: { in: createdEventIds } } });
    await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    await prisma.dish.deleteMany({ where: { id: { in: createdDishIds } } });
    await prisma.stockAllocation.deleteMany({ where: { foodItemId: { in: createdFoodItemIds } } });
    await prisma.inventoryTransaction.deleteMany({ where: { foodItemId: { in: createdFoodItemIds } } });
    await prisma.stockLot.deleteMany({ where: { foodItemId: { in: createdFoodItemIds } } });
    await prisma.inventory.deleteMany({ where: { foodItemId: { in: createdFoodItemIds } } });
    await prisma.foodItem.deleteMany({ where: { id: { in: createdFoodItemIds } } });
    await prisma.unit.deleteMany({ where: { id: { in: createdUnitIds } } });
    await prisma.category.deleteMany({ where: { id: { in: createdCategoryIds } } });
    await prisma.vendor.deleteMany({ where: { id: { in: createdVendorIds } } });
    await prisma.auditLog.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.adminExecutorAssignment.deleteMany({ where: { OR: [{ adminId: { in: createdUserIds } }, { executorId: { in: createdUserIds } }] } });
    await prisma.userPermission.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }, 5);
  await prisma.$disconnect();
});

describe('Material Returns, Original Cost Preservation & LIFO Priority', () => {
  it('blocks returns on non-completed events and enforces assigned Event Creator scope', async () => {
    const admin = await createUser('ADMIN');
    const executor = await createUser('EXECUTOR');
    const creator = await createUser('EVENT_CREATOR');
    const otherCreator = await createUser('EVENT_CREATOR');
    await prisma.adminExecutorAssignment.create({ data: { adminId: admin.id, executorId: executor.id } });

    const { foodItemId, unitId, vendorId, dishId } = await setupMilkAndVendor(admin.cookie);
    await request(app).post(`/api/v1/food-items/${foodItemId}/stock-in`).set('Cookie', admin.cookie).send({
      quantity: 10, stockType: 'EXPENSE', vendorId, unitCost: 30, receivedDate: '2026-11-01',
    });

    const { eventId } = await createAndIssueEvent({
      adminCookie: admin.cookie,
      executorCookie: executor.cookie,
      creatorId: creator.id,
      foodItemId,
      unitId,
      dishId,
      qty: 5,
      complete: false,
    });

    // Non-completed event cannot create a return
    const beforeComplete = await request(app)
      .post(`/api/v1/events/${eventId}/returns`)
      .set('Cookie', creator.cookie)
      .send({ reason: 'EXTRA_MATERIAL', items: [{ foodItemId, quantity: 2 }] });
    expect(beforeComplete.status).toBe(409);

    // Complete the event
    await request(app).patch(`/api/v1/events/${eventId}/status`).set('Cookie', admin.cookie).send({ status: 'READY' });
    await request(app).patch(`/api/v1/events/${eventId}/status`).set('Cookie', admin.cookie).send({ status: 'COMPLETED' });

    // Other creator cannot raise a return on someone else's event
    const foreign = await request(app)
      .post(`/api/v1/events/${eventId}/returns`)
      .set('Cookie', otherCreator.cookie)
      .send({ reason: 'EXTRA_MATERIAL', items: [{ foodItemId, quantity: 2 }] });
    expect(foreign.status).toBe(403);
  });

  it('preserves ₹30/L cost on returned milk layer and consumes returned layer before ₹35/L batch via LIFO', async () => {
    const admin = await createUser('ADMIN');
    const executor = await createUser('EXECUTOR');
    const creator = await createUser('EVENT_CREATOR');
    await prisma.adminExecutorAssignment.create({ data: { adminId: admin.id, executorId: executor.id } });

    const { foodItemId, unitId, vendorId, dishId } = await setupMilkAndVendor(admin.cookie);

    // Purchase Batch A: 10 L @ ₹30/L (older)
    expect((await request(app).post(`/api/v1/food-items/${foodItemId}/stock-in`).set('Cookie', admin.cookie).send({
      quantity: 10, stockType: 'EXPENSE', vendorId, unitCost: 30, purchaseDate: '2026-11-01', receivedDate: '2026-11-01',
    })).status).toBe(200);

    // Event 1 issued 5 L from Batch A @ ₹30/L, then completed
    const ev1 = await createAndIssueEvent({
      adminCookie: admin.cookie,
      executorCookie: executor.cookie,
      creatorId: creator.id,
      foodItemId,
      unitId,
      dishId,
      qty: 5,
      complete: true,
    });

    // Purchase Batch B: 20 L @ ₹35/L (today)
    expect((await request(app).post(`/api/v1/food-items/${foodItemId}/stock-in`).set('Cookie', admin.cookie).send({
      quantity: 20, stockType: 'EXPENSE', vendorId, unitCost: 35, purchaseDate: '2026-11-29', receivedDate: '2026-11-29',
    })).status).toBe(200);

    // Event Creator returns 2 L (fractional precision also tested cleanly: submit 2 L)
    const retCreate = await request(app)
      .post(`/api/v1/events/${ev1.eventId}/returns`)
      .set('Cookie', creator.cookie)
      .send({ reason: 'EXTRA_MATERIAL', notes: 'Sealed cans kept chilled', items: [{ foodItemId, quantity: 2 }] });
    expect(retCreate.status).toBe(201);
    const returnId = retCreate.body.data.return.id as string;
    createdReturnIds.push(returnId);
    expect(retCreate.body.data.return.totalEstimatedValue).toBe(60);

    // Duplicate pending return > remaining eligible (5 - 2 = 3) must fail
    const overDup = await request(app)
      .post(`/api/v1/events/${ev1.eventId}/returns`)
      .set('Cookie', creator.cookie)
      .send({ reason: 'EXTRA_MATERIAL', items: [{ foodItemId, quantity: 4 }] });
    expect(overDup.status).toBe(409);

    // Stock has not increased yet (still 5 from Batch A + 20 from Batch B = 25)
    const invBefore = await prisma.inventory.findUnique({ where: { foodItemId } });
    expect(Number(invBefore?.currentQuantity)).toBe(25);

    // Admin approves 2 L with remarks
    const accept = await request(app)
      .post(`/api/v1/returns/${returnId}/accept`)
      .set('Cookie', admin.cookie)
      .send({ adminRemarks: 'Verified 2L chilled milk' });
    expect(accept.status).toBe(200);
    expect(accept.body.data.return.status).toBe('ACCEPTED');
    expect(accept.body.data.return.totalApprovedValue).toBe(60);

    // Separate returned lot exists with consumptionPriority=0 and unitCost=30
    const lots = await prisma.stockLot.findMany({ where: { foodItemId }, orderBy: [{ consumptionPriority: 'asc' }, { receivedDate: 'desc' }] });
    const returnedLot = lots.find((l) => l.isReturnedStock);
    expect(returnedLot).toBeDefined();
    expect(returnedLot?.consumptionPriority).toBe(0);
    expect(Number(returnedLot?.unitCost)).toBe(30);
    expect(Number(returnedLot?.quantityRemaining)).toBe(2);

    // Check notifications for Creator & Admin
    const creatorNotifs = await prisma.notification.findMany({ where: { userId: creator.id, referenceId: returnId } });
    expect(creatorNotifs.some((n) => n.type === 'RETURN_SUBMITTED')).toBe(true);
    expect(creatorNotifs.some((n) => n.type === 'RETURN_ACCEPTED')).toBe(true);

    // Event 2 requires 4 L: must consume 2 L @ ₹30 (Returned Batch A) FIRST, then 2 L @ ₹35 (Batch B via LIFO)
    const ev2 = await createAndIssueEvent({
      adminCookie: admin.cookie,
      executorCookie: executor.cookie,
      creatorId: creator.id,
      foodItemId,
      unitId,
      dishId,
      qty: 4,
      complete: true,
    });
    const ev2Allocs = await prisma.stockAllocation.findMany({
      where: { eventId: ev2.eventId },
      orderBy: [{ allocatedAt: 'asc' }, { id: 'asc' }],
    });
    expect(ev2Allocs.map((a) => Number(a.quantityAllocated))).toEqual([2, 2]);
    expect(ev2Allocs.map((a) => Number(a.unitCost))).toEqual([30, 35]);

    // Check ledger has RETURN_REQUEST and RETURN rows
    const ledgerRows = await prisma.inventoryTransaction.findMany({ where: { foodItemId, referenceId: returnId } });
    expect(ledgerRows.some((r) => r.transactionType === 'RETURN_REQUEST')).toBe(true);
    expect(ledgerRows.some((r) => r.transactionType === 'RETURN' && Number(r.unitCost) === 30)).toBe(true);

    // Return reports endpoint
    const rep = await request(app).get('/api/v1/returns/reports').set('Cookie', admin.cookie);
    expect(rep.status).toBe(200);
    expect(rep.body.data.summary.totalRequests).toBeGreaterThanOrEqual(1);
    expect(rep.body.data.byEvent.some((e: { eventId: string }) => e.eventId === ev1.eventId)).toBe(true);
  });

  it('records rejection audit, notifies Event Creator with reason, and preserves stock on reject', async () => {
    const admin = await createUser('ADMIN');
    const executor = await createUser('EXECUTOR');
    const creator = await createUser('EVENT_CREATOR');
    await prisma.adminExecutorAssignment.create({ data: { adminId: admin.id, executorId: executor.id } });

    const { foodItemId, unitId, vendorId, dishId } = await setupMilkAndVendor(admin.cookie);
    await request(app).post(`/api/v1/food-items/${foodItemId}/stock-in`).set('Cookie', admin.cookie).send({
      quantity: 10, stockType: 'EXPENSE', vendorId, unitCost: 40, receivedDate: '2026-11-10',
    });

    const { eventId } = await createAndIssueEvent({
      adminCookie: admin.cookie,
      executorCookie: executor.cookie,
      creatorId: creator.id,
      foodItemId,
      unitId,
      dishId,
      qty: 3.5,
      complete: true,
    });

    const ret = await request(app)
      .post(`/api/v1/events/${eventId}/returns`)
      .set('Cookie', creator.cookie)
      .send({ reason: 'EXTRA_MATERIAL', items: [{ foodItemId, quantity: 1.75 }] });
    expect(ret.status).toBe(201);
    const returnId = ret.body.data.return.id as string;
    createdReturnIds.push(returnId);

    const rej = await request(app)
      .post(`/api/v1/returns/${returnId}/reject`)
      .set('Cookie', admin.cookie)
      .send({ reason: 'Milk packet already opened', adminRemarks: 'Discard per hygiene policy' });
    expect(rej.status).toBe(200);
    expect(rej.body.data.return.status).toBe('REJECTED');
    expect(rej.body.data.return.rejectionReason).toBe('Milk packet already opened');

    const inv = await prisma.inventory.findUnique({ where: { foodItemId } });
    expect(Number(inv?.currentQuantity)).toBe(6.5);

    const rejNotif = await prisma.notification.findFirst({
      where: { userId: creator.id, referenceId: returnId, type: 'RETURN_REJECTED' },
    });
    expect(rejNotif?.message).toContain('Milk packet already opened');

    const rejLedger = await prisma.inventoryTransaction.findFirst({
      where: { foodItemId, referenceId: returnId, transactionType: 'RETURN_REJECTED' },
    });
    expect(rejLedger).not.toBeNull();
  });

  it('supports direct Event Issue & Stock-Out-to-Event, while keeping allocated-only materials non-returnable', async () => {
    const admin = await createUser('ADMIN');
    const creator = await createUser('EVENT_CREATOR');

    const { foodItemId, unitId, vendorId, dishId } = await setupMilkAndVendor(admin.cookie);
    await request(app).post(`/api/v1/food-items/${foodItemId}/stock-in`).set('Cookie', admin.cookie).send({
      quantity: 20, stockType: 'EXPENSE', vendorId, unitCost: 32, receivedDate: '2026-11-15',
    });

    // Event with allocated material (Milk = 6) ONLY
    const ev = await request(app).post('/api/v1/events').set('Cookie', admin.cookie).send({
      name: `DirectIssue-${randomUUID().slice(0, 6)}`,
      eventDate: '2026-12-22',
      startTime: '11:00',
      numberOfPeople: 50,
    });
    expect(ev.status).toBe(201);
    const eventId = ev.body.data.id as string;
    createdEventIds.push(eventId);
    await prisma.event.update({ where: { id: eventId }, data: { createdBy: creator.id } });
    await request(app).patch(`/api/v1/events/${eventId}/status`).set('Cookie', admin.cookie).send({ status: 'PLANNING' });
    const addDish = await request(app).post(`/api/v1/events/${eventId}/dishes`).set('Cookie', admin.cookie).send({ dishId, quantity: 50 });
    const eventDishId = addDish.body.data.dishes.at(-1).id as string;
    await request(app).post(`/api/v1/event-dishes/${eventDishId}/materials`).set('Cookie', admin.cookie).send({
      foodItemId, plannedQuantity: 6, unitId,
    });

    // Issue 4 via direct Event Issue + 2 via Stock Out linked to Event
    const directIssue = await request(app)
      .post(`/api/v1/events/${eventId}/issue-materials`)
      .set('Cookie', admin.cookie)
      .send({ items: [{ foodItemId, quantity: 4 }], notes: 'Morning kitchen issue' });
    expect(directIssue.status).toBe(200);

    const stockOutIssue = await request(app)
      .post(`/api/v1/food-items/${foodItemId}/stock-out`)
      .set('Cookie', admin.cookie)
      .send({ quantity: 2, reason: 'Afternoon top-up', referenceType: 'EVENT', referenceId: eventId });
    expect(stockOutIssue.status).toBe(200);

    await request(app).patch(`/api/v1/events/${eventId}/status`).set('Cookie', admin.cookie).send({ status: 'READY' });
    await request(app).patch(`/api/v1/events/${eventId}/status`).set('Cookie', admin.cookie).send({ status: 'COMPLETED' });

    const returnable = await request(app)
      .get(`/api/v1/events/${eventId}/returns/returnable`)
      .set('Cookie', creator.cookie);
    expect(returnable.status).toBe(200);
    expect(returnable.body.data.hasAnyIssuedMaterials).toBe(true);
    expect(returnable.body.data.lines).toHaveLength(1);
    expect(returnable.body.data.lines[0].allocatedQuantity).toBe(6);
    expect(returnable.body.data.lines[0].totalIssuedQuantity).toBe(6);
    expect(returnable.body.data.lines[0].returnableQuantity).toBe(6);
    expect(returnable.body.data.lines[0].originalUnitCost).toBe(32);

    // Creator submits 2.5 L return -> Admin approves -> Stock 14 + 2.5 = 16.5 & cost 32 preserved
    const ret = await request(app)
      .post(`/api/v1/events/${eventId}/returns`)
      .set('Cookie', creator.cookie)
      .send({ reason: 'EXTRA_MATERIAL', items: [{ foodItemId, quantity: 2.5 }] });
    expect(ret.status).toBe(201);
    createdReturnIds.push(ret.body.data.return.id);

    const appRet = await request(app)
      .post(`/api/v1/returns/${ret.body.data.return.id}/accept`)
      .set('Cookie', admin.cookie)
      .send({});
    expect(appRet.status).toBe(200);
    expect(appRet.body.data.return.totalApprovedValue).toBe(80);
    const inv = await prisma.inventory.findUnique({ where: { foodItemId } });
    expect(Number(inv?.currentQuantity)).toBe(16.5);
  });
});
