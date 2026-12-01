import { Router } from 'express';
import { materialReturnController } from '../controllers/materialReturn.controller.js';
import { authenticate } from '../middleware/auth.middleware.js';
import { requirePermission, requireRoleOrPermission } from '../middleware/permission.middleware.js';
import { validateBody, validateParams, validateQuery } from '../middleware/validation.middleware.js';
import {
  acceptMaterialReturnSchema,
  listMaterialReturnsQuerySchema,
  rejectMaterialReturnSchema,
  returnIdParamsSchema,
  returnReportQuerySchema,
} from '../validators/materialReturn.validator.js';

/**
 * MATERIAL RETURN ROUTES.
 * Creation lives under /events/:eventId/returns (see event.routes.ts).
 * Review (accept/reject) and reports enforce granular returns:* permissions.
 * ONLY POST /:id/accept ever moves inventory.
 */
export const materialReturnRouter = Router();

const canViewReturns = [authenticate, requireRoleOrPermission([], ['returns:view_all', 'returns:view_own'])];
const canViewReports = [authenticate, requireRoleOrPermission([], ['returns:report', 'returns:view_all'])];
const canApproveReturns = [authenticate, requirePermission('returns:approve')];
const canRejectReturns = [authenticate, requirePermission('returns:reject')];

materialReturnRouter.get('/reports', canViewReports, validateQuery(returnReportQuerySchema), materialReturnController.report);
materialReturnRouter.get('/', canViewReturns, validateQuery(listMaterialReturnsQuerySchema), materialReturnController.list);
materialReturnRouter.get('/:id', canViewReturns, validateParams(returnIdParamsSchema), materialReturnController.getById);
materialReturnRouter.post('/:id/accept', canApproveReturns, validateParams(returnIdParamsSchema), validateBody(acceptMaterialReturnSchema), materialReturnController.accept);
materialReturnRouter.post('/:id/reject', canRejectReturns, validateParams(returnIdParamsSchema), validateBody(rejectMaterialReturnSchema), materialReturnController.reject);
