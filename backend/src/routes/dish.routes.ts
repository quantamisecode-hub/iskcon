import { Router } from 'express';
import { dishController } from '../controllers/dish.controller.js';
import { authenticate } from '../middleware/auth.middleware.js';
import { requirePermission, requireRoleOrPermission } from '../middleware/permission.middleware.js';
import { validateBody, validateParams, validateQuery } from '../middleware/validation.middleware.js';
import { ROLES } from '../constants/roles.js';
import {
  createDishMaterialSchema,
  createDishSchema,
  dishIdParamsSchema,
  dishMaterialParamsSchema,
  dishStatusSchema,
  listDishesQuerySchema,
  updateDishMaterialSchema,
  updateDishSchema,
} from '../validators/event.validator.js';

/**
 * DISH MASTER + DISH MATERIAL ROUTES (/api/v1/dishes).
 *  - Reads: ADMIN, EXECUTOR, or users granted dish/event-planning permissions.
 *  - Mutations: ADMIN or users explicitly granted the matching dishes:* permission.
 */
export const dishRouter = Router();

const canReadDishes = [
  authenticate,
  requireRoleOrPermission(
    [ROLES.ADMIN, ROLES.EXECUTOR],
    ['dishes:read', 'dishes:create', 'dishes:update', 'dishes:delete', 'events:update'],
  ),
];
const canCreateDish = [authenticate, requirePermission('dishes:create')];
const canUpdateDish = [authenticate, requirePermission('dishes:update')];
const canToggleDishStatus = [
  authenticate,
  requireRoleOrPermission([ROLES.ADMIN], ['dishes:update', 'dishes:delete']),
];
const canMutateDishMaterials = [
  authenticate,
  requireRoleOrPermission([ROLES.ADMIN], ['dishes:create', 'dishes:update']),
];
const canRemoveDishMaterials = [
  authenticate,
  requireRoleOrPermission([ROLES.ADMIN], ['dishes:create', 'dishes:update', 'dishes:delete']),
];

dishRouter.get('/', canReadDishes, validateQuery(listDishesQuerySchema), dishController.list);
dishRouter.get('/:id', canReadDishes, validateParams(dishIdParamsSchema), dishController.getById);

dishRouter.post('/', canCreateDish, validateBody(createDishSchema), dishController.create);
dishRouter.patch('/:id', canUpdateDish, validateParams(dishIdParamsSchema), validateBody(updateDishSchema), dishController.update);
dishRouter.patch('/:id/status', canToggleDishStatus, validateParams(dishIdParamsSchema), validateBody(dishStatusSchema), dishController.setStatus);

// --- Dish materials (recipe template mapping) ---
dishRouter.get('/:id/materials', canReadDishes, validateParams(dishIdParamsSchema), dishController.listMaterials);
dishRouter.post('/:id/materials', canMutateDishMaterials, validateParams(dishIdParamsSchema), validateBody(createDishMaterialSchema), dishController.addMaterial);
dishRouter.patch('/:id/materials/:materialId', canMutateDishMaterials, validateParams(dishMaterialParamsSchema), validateBody(updateDishMaterialSchema), dishController.updateMaterial);
dishRouter.delete('/:id/materials/:materialId', canRemoveDishMaterials, validateParams(dishMaterialParamsSchema), dishController.removeMaterial);
