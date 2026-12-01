import { Router } from 'express';
import { eventController } from '../controllers/event.controller.js';
import { materialRequestController } from '../controllers/materialRequest.controller.js';
import { materialReturnController } from '../controllers/materialReturn.controller.js';
import { authenticate } from '../middleware/auth.middleware.js';
import { requirePermission, requireRoleOrPermission } from '../middleware/permission.middleware.js';
import { validateBody, validateParams, validateQuery } from '../middleware/validation.middleware.js';
import { ROLES } from '../constants/roles.js';
import { createAdditionalMaterialRequestSchema } from '../validators/materialRequest.validator.js';
import { createMaterialReturnSchema, eventReturnParamsSchema } from '../validators/materialReturn.validator.js';
import {
  cancelEventSchema,
  changeEventStatusSchema,
  createEventDishSchema,
  createEventMaterialSchema,
  createEventSchema,
  dispatchEventSchema,
  eventDishMaterialParamsSchema,
  eventDishParamsSchema,
  eventDishesMaterialParamsSchema,
  eventIdParamsSchema,
  eventNestedParamsSchema,
  issueEventMaterialsSchema,
  listEventsQuerySchema,
  updateEventDishSchema,
  updateEventMaterialSchema,
  updateEventSchema,
} from '../validators/event.validator.js';

/**
 * EVENT + EVENT-DISH + EVENT-MATERIAL ROUTES.
 * Planning ONLY - NO route in this file can deduct inventory stock.
 * Every route requires an authenticated session; role + scope are enforced
 * server-side in eventService (ADMIN: own events / EXECUTOR: assigned scope).
 */
export const eventRouter = Router();

// --- Events CRUD ---
eventRouter.get('/', authenticate, requirePermission('events:read'), validateQuery(listEventsQuerySchema), eventController.list);
eventRouter.post('/', authenticate, requirePermission('events:create'), validateBody(createEventSchema), eventController.create);
eventRouter.get('/:id', authenticate, requirePermission('events:read'), validateParams(eventIdParamsSchema), eventController.getById);
eventRouter.patch('/:id', authenticate, requirePermission('events:update'), validateParams(eventIdParamsSchema), validateBody(updateEventSchema), eventController.update);
eventRouter.patch('/:id/status', authenticate, requirePermission('events:update'), validateParams(eventIdParamsSchema), validateBody(changeEventStatusSchema), eventController.changeStatus);
// Phase 7 extension: cancellation with a mandatory reason.
eventRouter.post('/:id/cancel', authenticate, requirePermission('events:delete'), validateParams(eventIdParamsSchema), validateBody(cancelEventSchema), eventController.cancel);
// Ready for Dispatch: record dispatch details (ADMIN + EXECUTOR or events:update).
eventRouter.post('/:id/dispatch', authenticate, requirePermission('events:update'), validateParams(eventIdParamsSchema), validateBody(dispatchEventSchema), eventController.dispatch);
// Verifier dropdown options: active executors in the event's admin scope.
eventRouter.get('/:id/dispatch/verifiers', authenticate, requirePermission('events:read'), validateParams(eventIdParamsSchema), eventController.dispatchVerifiers);
// Phase 7 extension: computed §39/§40 material summary (never stored).
eventRouter.get('/:id/material-summary', authenticate, requirePermission('events:read'), validateParams(eventIdParamsSchema), eventController.materialSummary);
// ADMIN or user granted `inventory:delete` direct issue of materials to a PLANNING/READY event (creates STOCK_OUT + StockAllocation).
eventRouter.post('/:id/issue-materials', authenticate, requireRoleOrPermission([ROLES.ADMIN], ['inventory:delete']), validateParams(eventIdParamsSchema), validateBody(issueEventMaterialsSchema), eventController.issueMaterials);
// UNDO the last lifecycle move (READY -> PLANNING, COMPLETED -> READY).
eventRouter.post('/:id/undo', authenticate, requirePermission('events:update'), validateParams(eventIdParamsSchema), eventController.undo);
// Phase 7 extension: additional material request — users granted requests:create.
eventRouter.post(
  '/:eventId/material-requests',
  authenticate,
  requirePermission('requests:create'),
  validateParams(eventNestedParamsSchema),
  validateBody(createAdditionalMaterialRequestSchema),
  materialRequestController.createAdditional,
);
// Event material returns: completed events can be returned by assigned Event Creator / Executor with returns:create.
eventRouter.post(
  '/:eventId/returns',
  authenticate,
  requireRoleOrPermission([], ['returns:create']),
  validateParams(eventReturnParamsSchema),
  validateBody(createMaterialReturnSchema),
  materialReturnController.create,
);
// Live returnable lines for the "Return Materials" modal (issued - acceptedReturned - pendingReturned).
eventRouter.get(
  '/:eventId/returns/returnable',
  authenticate,
  requireRoleOrPermission([], ['returns:view_materials', 'returns:create', 'returns:view_all', 'returns:view_own']),
  validateParams(eventReturnParamsSchema),
  materialReturnController.returnable,
);
eventRouter.delete('/:id', authenticate, requirePermission('events:delete'), validateParams(eventIdParamsSchema), eventController.remove);

const canReadEventPlanning = [
  authenticate,
  requireRoleOrPermission(
    [ROLES.ADMIN, ROLES.EXECUTOR],
    ['events:update', 'dishes:read', 'dishes:create', 'dishes:update'],
  ),
];
const canEditEventPlanning = [
  authenticate,
  requireRoleOrPermission([ROLES.ADMIN], ['events:update', 'dishes:create', 'dishes:update']),
];

// --- Event dishes ---
eventRouter.get('/:id/dishes', canReadEventPlanning, validateParams(eventIdParamsSchema), eventController.listDishes);
eventRouter.post('/:id/dishes', canEditEventPlanning, validateParams(eventIdParamsSchema), validateBody(createEventDishSchema), eventController.addDish);
eventRouter.patch('/:id/dishes/:eventDishId', canEditEventPlanning, validateParams(eventDishParamsSchema), validateBody(updateEventDishSchema), eventController.updateDish);
eventRouter.delete('/:id/dishes/:eventDishId', canEditEventPlanning, validateParams(eventDishParamsSchema), eventController.removeDish);

/**
 * EVENT-MATERIAL ROUTES (mounted at /api/v1/event-dishes).
 * Nested under event-dishes so the parent eventDish scope is always resolvable.
 */
export const eventMaterialRouter = Router();

eventMaterialRouter.get('/:eventDishId/materials', canReadEventPlanning, validateParams(eventDishesMaterialParamsSchema), eventController.listMaterials);
eventMaterialRouter.post('/:eventDishId/materials', canEditEventPlanning, validateParams(eventDishesMaterialParamsSchema), validateBody(createEventMaterialSchema), eventController.addMaterial);
eventMaterialRouter.patch('/:eventDishId/materials/:id', canEditEventPlanning, validateParams(eventDishMaterialParamsSchema), validateBody(updateEventMaterialSchema), eventController.updateMaterial);
eventMaterialRouter.delete('/:eventDishId/materials/:id', canEditEventPlanning, validateParams(eventDishMaterialParamsSchema), eventController.removeMaterial);
