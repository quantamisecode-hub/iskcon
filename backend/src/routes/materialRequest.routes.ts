import { Router } from 'express';
import { materialRequestController } from '../controllers/materialRequest.controller.js';
import { authenticate } from '../middleware/auth.middleware.js';
import { requirePermission, requireRoleOrPermission } from '../middleware/permission.middleware.js';
import { validateBody, validateParams, validateQuery } from '../middleware/validation.middleware.js';
import { ROLES } from '../constants/roles.js';
import {
  approveMaterialRequestSchema,
  createMaterialRequestSchema,
  issueMaterialRequestSchema,
  listMaterialRequestsQuerySchema,
  rejectMaterialRequestSchema,
  notificationParamsSchema,
} from '../validators/materialRequest.validator.js';

export const materialRequestRouter = Router();

const canReadRequests = [
  authenticate,
  requireRoleOrPermission([ROLES.ADMIN], ['requests:read', 'requests:create', 'requests:update', 'requests:delete']),
];
const canCreateRequests = [authenticate, requirePermission('requests:create')];
const canApproveRequests = [authenticate, requirePermission('requests:update')];
const canIssueRequests = [authenticate, requireRoleOrPermission([ROLES.ADMIN], ['requests:update', 'inventory:delete'])];
const canCancelRequests = [
  authenticate,
  requireRoleOrPermission([ROLES.ADMIN], ['requests:delete', 'requests:create']),
];

// List / detail — scoped by role/permission inside service.
materialRequestRouter.get('/', canReadRequests, validateQuery(listMaterialRequestsQuerySchema), materialRequestController.list);
materialRequestRouter.get('/:id', canReadRequests, validateParams(notificationParamsSchema), materialRequestController.getById);

// Users with requests:create raise/submit a request.
materialRequestRouter.post('/', canCreateRequests, validateBody(createMaterialRequestSchema), materialRequestController.create);

// Lifecycle
materialRequestRouter.post('/:id/submit', canCreateRequests, validateParams(notificationParamsSchema), materialRequestController.submit);
materialRequestRouter.post('/:id/approve', canApproveRequests, validateParams(notificationParamsSchema), validateBody(approveMaterialRequestSchema), materialRequestController.approve);
materialRequestRouter.post('/:id/reject', canApproveRequests, validateParams(notificationParamsSchema), validateBody(rejectMaterialRequestSchema), materialRequestController.reject);
materialRequestRouter.post('/:id/issue', canIssueRequests, validateParams(notificationParamsSchema), validateBody(issueMaterialRequestSchema), materialRequestController.issue);
materialRequestRouter.post('/:id/cancel', canCancelRequests, validateParams(notificationParamsSchema), materialRequestController.cancel);
