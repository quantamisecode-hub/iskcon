import {
  API_ENDPOINTS,
  eventReturnablePath,
  eventReturnsPath,
  returnActionPath,
  returnsPath,
  returnsReportPath,
} from '../../../constants/apiEndpoints';
import { apiClient } from '../../../services/api/apiClient';
import type { ApiSuccess } from '../../../types/api';

/**
 * MATERIAL RETURN API (Phase 7 extension).
 *
 * A MaterialReturn is the FOURTH distinct concept — never merged with a dish
 * material definition, a material request or an inventory issue:
 * "what quantity physically came back".
 *
 * Golden rules mirrored here:
 *  - Only an EXECUTOR creates a return (POST /events/:eventId/returns).
 *  - Only an ADMIN accepts/rejects (POST /returns/:id/accept|reject).
 *  - Submitting never moves stock; only an ACCEPTED return restocks inventory.
 */

export type MaterialReturnStatus =
  | 'DRAFT'
  | 'SUBMITTED'
  | 'PENDING_ADMIN_REVIEW'
  | 'ACCEPTED'
  | 'PARTIALLY_ACCEPTED'
  | 'REJECTED'
  | 'COMPLETED'
  | 'CANCELLED';

export interface MaterialReturnItem {
  id: string;
  foodItemId: string;
  foodItemName: string;
  unitId: string;
  unitSymbol: string;
  unitName: string;
  issuedQuantity: number;
  consumedQuantity: number;
  previouslyReturnedQuantity: number;
  requestedReturnQuantity: number;
  acceptedReturnQuantity: number;
  rejectedReturnQuantity: number;
  /** Snapshot at submit: issued − acceptedReturned back then. */
  returnableAtSubmit: number;
  originalUnitCost: number | null;
  estimatedReturnValue: number | null;
  approvedReturnValue: number | null;
  originalLotId: string | null;
  originalIssueTransactionId: string | null;
  reason?: string | null;
}

export interface MaterialReturnTimelineEntry {
  id: string;
  action: string;
  fromStatus: string | null;
  toStatus: string | null;
  message: string;
  metadata?: unknown;
  actorId: string | null;
  actorName: string | null;
  createdAt: string;
}

export interface MaterialReturn {
  id: string;
  returnCode: string;
  eventId: string;
  event: {
    id: string;
    name: string;
    eventCode: string;
    eventDate: string;
    status: string;
    adminId: string;
    cancellationReason?: string | null;
  };
  requesterId: string;
  requester: { id: string; firstName: string; lastName: string; email?: string };
  adminId: string;
  admin: { id: string; firstName: string; lastName: string; email?: string };
  reviewedById?: string | null;
  reviewer?: { id: string; firstName: string; lastName: string; email?: string } | null;
  status: MaterialReturnStatus;
  reason?: string | null;
  reasonNote?: string | null;
  notes?: string | null;
  rejectionReason?: string | null;
  adminRemarks?: string | null;
  totalEstimatedValue?: number | null;
  totalApprovedValue?: number | null;
  requestedAt: string;
  reviewedAt?: string | null;
  completedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  items: MaterialReturnItem[];
  timeline?: MaterialReturnTimelineEntry[];
}

export interface ReturnsPageResult {
  returns: MaterialReturn[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ReturnsFilters {
  /** Single status or comma-separated list (tab filters). */
  status?: string;
  /** true → only completed (completedAt set) returns. */
  completed?: boolean;
  /** true → only returns submitted by the logged-in user. */
  mine?: boolean;
  eventId?: string;
  requesterId?: string;
  foodItemId?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  page?: number;
  pageSize?: number;
  sort?: string;
  order?: 'asc' | 'desc';
}

export interface ReturnableLine {
  foodItemId: string;
  foodItemName: string;
  unitId?: string;
  unitSymbol: string;
  unitName: string;
  availableStock: number;
  allocatedQuantity: number;
  totalIssuedQuantity: number;
  consumedQuantity: number;
  previouslyReturnedQuantity: number;
  pendingReturnQuantity: number;
  /** issued − acceptedReturned − pendingReturned > 0 eligibility. */
  returnableQuantity: number;
  originalUnitCost: number | null;
  sourceLotId?: string | null;
  sourceLotNumber?: string | null;
}

export interface ReturnableLinesResponse {
  eventId: string;
  eventStatus: string;
  eligible: boolean;
  hasAllocatedMaterials?: boolean;
  hasAnyIssuedMaterials?: boolean;
  lines: ReturnableLine[];
}

function params(filters: ReturnsFilters): Record<string, string | number | boolean> {
  const p: Record<string, string | number | boolean> = {};
  if (filters.status) p['status'] = filters.status;
  if (filters.completed !== undefined) p['completed'] = String(filters.completed);
  if (filters.mine !== undefined) p['mine'] = String(filters.mine);
  if (filters.eventId) p['eventId'] = filters.eventId;
  if (filters.requesterId) p['requesterId'] = filters.requesterId;
  if (filters.foodItemId) p['foodItemId'] = filters.foodItemId;
  if (filters.dateFrom) p['dateFrom'] = filters.dateFrom;
  if (filters.dateTo) p['dateTo'] = filters.dateTo;
  if (filters.search) p['search'] = filters.search;
  if (filters.page) p['page'] = filters.page;
  if (filters.pageSize) p['pageSize'] = filters.pageSize;
  if (filters.sort) p['sort'] = filters.sort;
  if (filters.order) p['order'] = filters.order;
  return p;
}

/** GET /returns — scoped server-side (admin: own events; executor: own + assigned). */
export async function fetchMaterialReturns(filters: ReturnsFilters = {}): Promise<ReturnsPageResult> {
  const resp = await apiClient.get<ApiSuccess<ReturnsPageResult>>(API_ENDPOINTS.materialReturns, { params: params(filters) });
  return resp.data.data;
}

/** GET /returns/:id */
export async function fetchMaterialReturn(id: string): Promise<MaterialReturn> {
  const resp = await apiClient.get<ApiSuccess<{ return: MaterialReturn }>>(returnsPath(id));
  return resp.data.data.return;
}

/** POST /events/:eventId/returns — EXECUTOR only; never moves stock. */
export async function createMaterialReturn(
  eventId: string,
  payload: {
    reason?: string | null;
    reasonNote?: string | null;
    notes?: string | null;
    items: Array<{ foodItemId: string; quantity: number; reason?: string | null }>;
  },
): Promise<MaterialReturn> {
  const resp = await apiClient.post<ApiSuccess<{ return: MaterialReturn }>>(eventReturnsPath(eventId), payload);
  return resp.data.data.return;
}

/** POST /returns/:id/accept — ADMIN only; THE call that restocks inventory. */
export async function acceptMaterialReturn(
  id: string,
  items?: Array<{ itemId: string; acceptedQuantity: number }>,
  adminRemarks?: string | null,
): Promise<MaterialReturn> {
  const payload: { items?: Array<{ itemId: string; acceptedQuantity: number }>; adminRemarks?: string | null } = {};
  if (items) payload.items = items;
  if (adminRemarks !== undefined) payload.adminRemarks = adminRemarks;
  const resp = await apiClient.post<ApiSuccess<{ return: MaterialReturn }>>(
    returnActionPath(id, 'accept'),
    payload,
  );
  return resp.data.data.return;
}

/** POST /returns/:id/reject — ADMIN only; no stock movement. */
export async function rejectMaterialReturn(
  id: string,
  reason: string,
  adminRemarks?: string | null,
): Promise<MaterialReturn> {
  const payload: { reason: string; adminRemarks?: string | null } = { reason };
  if (adminRemarks !== undefined) payload.adminRemarks = adminRemarks;
  const resp = await apiClient.post<ApiSuccess<{ return: MaterialReturn }>>(returnActionPath(id, 'reject'), payload);
  return resp.data.data.return;
}

/** GET /events/:eventId/returns/returnable — live eligible lines for the modal. */
export async function fetchReturnableLines(eventId: string): Promise<ReturnableLinesResponse> {
  const resp = await apiClient.get<ApiSuccess<ReturnableLinesResponse>>(eventReturnablePath(eventId));
  return resp.data.data;
}

export interface ReturnReportFilters {
  dateFrom?: string;
  dateTo?: string;
  eventId?: string;
  requesterId?: string;
  foodItemId?: string;
  status?: string;
}

export interface ReturnReportResult {
  summary: {
    totalRequests: number;
    pendingCount: number;
    approvedCount: number;
    partiallyApprovedCount: number;
    rejectedCount: number;
    totalReturnedQuantity: number;
    totalEstimatedValue: number;
    totalApprovedValue: number;
  };
  byEvent: Array<{
    eventId: string;
    eventCode: string;
    eventName: string;
    requestCount: number;
    returnedQty: number;
    approvedValue: number;
  }>;
  byCreator: Array<{
    requesterId: string;
    requesterName: string;
    requestCount: number;
    returnedQty: number;
    approvedValue: number;
  }>;
  byMaterial: Array<{
    foodItemId: string;
    foodItemName: string;
    unitSymbol: string;
    requestedQty: number;
    approvedQty: number;
    rejectedQty: number;
    approvedValue: number;
  }>;
}

/** GET /returns/reports — aggregated return summaries and breakdowns. */
export async function fetchReturnReports(filters: ReturnReportFilters = {}): Promise<ReturnReportResult> {
  const p: Record<string, string> = {};
  if (filters.dateFrom) p['dateFrom'] = filters.dateFrom;
  if (filters.dateTo) p['dateTo'] = filters.dateTo;
  if (filters.eventId) p['eventId'] = filters.eventId;
  if (filters.requesterId) p['requesterId'] = filters.requesterId;
  if (filters.foodItemId) p['foodItemId'] = filters.foodItemId;
  if (filters.status) p['status'] = filters.status;
  const resp = await apiClient.get<ApiSuccess<ReturnReportResult>>(returnsReportPath(), { params: p });
  return resp.data.data;
}
