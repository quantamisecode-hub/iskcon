import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { stockLotService } from '../services/stockLot.service.js';
import { authenticate } from '../middleware/auth.middleware.js';
import { requirePermission, requireRoleOrPermission } from '../middleware/permission.middleware.js';
import { validateBody, validateParams, validateQuery } from '../middleware/validation.middleware.js';
import { ROLES } from '../constants/roles.js';
import { sendRouteError } from '../middleware/routeError.js';
import { sendSuccess } from '../utils/apiResponse.js';

/**
 * Permission-gated FIFO lot read & update APIs.
 *  - /api/v1/stock-lots          (list + detail + edit)
 *  - /api/v1/fifo/preview        (non-mutating allocation preview)
 *  - /api/v1/inventory/valuation (current stock value from active lots)
 */
const canReadInventory = [
  authenticate,
  requireRoleOrPermission([ROLES.ADMIN], ['inventory:read', 'inventory:create', 'inventory:update', 'inventory:delete']),
];
const canUpdateLots = [authenticate, requirePermission('inventory:update')];
const canPreviewFifo = [
  authenticate,
  requireRoleOrPermission([ROLES.ADMIN], ['inventory:read', 'inventory:delete', 'requests:update']),
];

const listQuerySchema = z
  .object({
    foodItemId: z.string().uuid().optional(),
    vendorId: z.string().uuid().optional(),
    status: z.string().max(30).optional(),
    stockType: z.enum(['CHARITY', 'EXPENSE', 'UNCLASSIFIED']).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

const previewQuerySchema = z
  .object({
    foodItemId: z.string().uuid(),
    quantity: z.coerce.number().positive(),
  })
  .strict();

const idParamsSchema = z.object({ id: z.string().uuid() }).strict();

const updateStockLotSchema = z
  .object({
    vendorId: z.string().uuid().nullable().optional(),
    stockType: z.enum(['CHARITY', 'EXPENSE']).nullable().optional(),
    donorName: z.string().trim().max(200).nullable().optional(),
    purchaseDate: z.string().nullable().optional(),
    receivedDate: z.string().optional(),
    unitCost: z.number().nonnegative().nullable().optional(),
    status: z.enum(['AVAILABLE', 'PARTIALLY_CONSUMED', 'CONSUMED', 'CANCELLED']).optional(),
  })
  .strict();

type ListQuery = z.infer<typeof listQuerySchema>;
type PreviewQuery = z.infer<typeof previewQuerySchema>;

export const stockLotRouter = Router();

stockLotRouter.get(
  '/',
  canReadInventory,
  validateQuery(listQuerySchema),
  async (_req: Request, res: Response) => {
    try {
      const query = res.locals['validatedQuery'] as ListQuery;
      const result = await stockLotService.list(query);
      sendSuccess(res, result, 'Stock lots retrieved');
    } catch (error: unknown) {
      sendRouteError(res, error);
    }
  },
);

stockLotRouter.get(
  '/:id',
  canReadInventory,
  validateParams(idParamsSchema),
  async (_req: Request, res: Response) => {
    try {
      const { id } = res.locals['validatedParams'] as { id: string };
      const result = await stockLotService.getById(id);
      sendSuccess(res, result, 'Stock lot retrieved');
    } catch (error: unknown) {
      sendRouteError(res, error);
    }
  },
);

stockLotRouter.patch(
  '/:id',
  canUpdateLots,
  validateParams(idParamsSchema),
  validateBody(updateStockLotSchema),
  async (req: Request, res: Response) => {
    try {
      const { id } = res.locals['validatedParams'] as { id: string };
      const body = (req.body ?? res.locals['validatedBody'] ?? {}) as z.infer<typeof updateStockLotSchema>;
      const result = await stockLotService.update(id, body);
      sendSuccess(res, result, 'Stock lot updated successfully');
    } catch (error: unknown) {
      sendRouteError(res, error);
    }
  },
);

export const fifoRouter = Router();

fifoRouter.get(
  '/preview',
  canPreviewFifo,
  validateQuery(previewQuerySchema),
  async (_req: Request, res: Response) => {
    try {
      const { foodItemId, quantity } = res.locals['validatedQuery'] as PreviewQuery;
      const result = await stockLotService.preview(foodItemId, quantity);
      sendSuccess(res, result, 'FIFO allocation preview');
    } catch (error: unknown) {
      sendRouteError(res, error);
    }
  },
);

export const inventoryRouter = Router();

inventoryRouter.get(
  '/valuation',
  canReadInventory,
  async (_req: Request, res: Response) => {
    try {
      const result = await stockLotService.valuation();
      sendSuccess(res, result, 'Inventory valuation retrieved');
    } catch (error: unknown) {
      sendRouteError(res, error);
    }
  },
);
