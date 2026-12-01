import { Router } from 'express';
import { assignmentController } from '../controllers/assignment.controller.js';
import { authenticate } from '../middleware/auth.middleware.js';
import { requirePermission, requireRoleOrPermission } from '../middleware/permission.middleware.js';
import { validateBody, validateParams, validateQuery } from '../middleware/validation.middleware.js';
import { ROLES } from '../constants/roles.js';
import {
  createAssignmentSchema,
} from '../validators/assignment.validator.js';
import { idParamsSchema } from '../validators/user.validator.js';
import { listAssignmentsQuerySchema } from '../validators/assignment.validator.js';

/**
 * ASSIGNMENT ROUTES (/api/v1/assignments). Guarded by `users:read` / `users:update`.
 * DELETE ends an assignment WITHOUT destroying history.
 */
export const assignmentRouter = Router();

const canReadAssignments = [
  authenticate,
  requireRoleOrPermission([ROLES.ADMIN], ['users:read', 'users:update', 'users:create', 'users:delete']),
];
const canUpdateAssignments = [authenticate, requirePermission('users:update')];

assignmentRouter.get('/', canReadAssignments, validateQuery(listAssignmentsQuerySchema), assignmentController.list);
assignmentRouter.post('/', canUpdateAssignments, validateBody(createAssignmentSchema), assignmentController.create);
assignmentRouter.delete('/:id', canUpdateAssignments, validateParams(idParamsSchema), assignmentController.end);
