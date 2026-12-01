import { Router } from 'express';
import { userController } from '../controllers/user.controller.js';
import { authenticate } from '../middleware/auth.middleware.js';
import { requirePermission, requireRoleOrPermission } from '../middleware/permission.middleware.js';
import { validateBody, validateParams, validateQuery } from '../middleware/validation.middleware.js';
import { ROLES } from '../constants/roles.js';
import {
  createUserSchema,
  idParamsSchema,
  resetPasswordSchema,
  updateUserSchema,
  updateUserStatusSchema,
  listUsersQuerySchema,
  updatePermissionsSchema,
} from '../validators/user.validator.js';

/**
 * USER MANAGEMENT ROUTES (/api/v1/users).
 * Enforces `users:read`, `users:create`, `users:update`, `users:delete` (with ADMIN retaining full access).
 */
export const userRouter = Router();

const canReadUsers = [
  authenticate,
  requireRoleOrPermission([ROLES.ADMIN], ['users:read', 'users:create', 'users:update', 'users:delete', 'events:create', 'events:update']),
];
const canCreateUser = [authenticate, requirePermission('users:create')];
const canUpdateUser = [authenticate, requirePermission('users:update')];
const canDeleteUser = [authenticate, requirePermission('users:delete')];

userRouter.get('/', canReadUsers, validateQuery(listUsersQuerySchema), userController.list);
userRouter.post('/', canCreateUser, validateBody(createUserSchema), userController.create);
userRouter.get('/:id', canReadUsers, validateParams(idParamsSchema), userController.getById);
userRouter.patch('/:id', canUpdateUser, validateParams(idParamsSchema), validateBody(updateUserSchema), userController.update);
userRouter.patch('/:id/status', canUpdateUser, validateParams(idParamsSchema), validateBody(updateUserStatusSchema), userController.updateStatus);
userRouter.get('/:id/permissions', canReadUsers, validateParams(idParamsSchema), userController.getPermissions);
userRouter.put('/:id/permissions', canUpdateUser, validateParams(idParamsSchema), validateBody(updatePermissionsSchema), userController.updatePermissions);
userRouter.post('/:id/reset-password', canUpdateUser, validateParams(idParamsSchema), validateBody(resetPasswordSchema), userController.resetPassword);
userRouter.delete('/:id', canDeleteUser, validateParams(idParamsSchema), userController.deleteUser);
