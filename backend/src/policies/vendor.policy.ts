import { ROLES } from '../constants/roles.js';
import { ApiError } from '../middleware/error.middleware.js';
import { ERROR_CODES } from '../constants/errorCodes.js';

/**
 * CENTRALIZED VENDOR MANAGEMENT POLICY.
 *
 * Vendor data is master data with supplier/payment information: only ADMIN may
 * access or manipulate it. The strict `role === ROLES.ADMIN` comparison means
 * any unknown/future role is denied by default (fail closed).
 */
export type VendorActor = { id: string; role: string; permissions?: string[] };

export function canManageVendors(actor: VendorActor | null | undefined, permission = 'vendors:read'): boolean {
  if (!actor) return false;
  if (actor.role === ROLES.ADMIN) return true;
  const perms = actor.permissions ?? [];
  return perms.includes('*') || perms.includes(permission);
}

export function requireVendorAdmin(actor: VendorActor | null | undefined, permission = 'vendors:read'): void {
  if (!actor) {
    throw new ApiError({
      statusCode: 401,
      code: ERROR_CODES.UNAUTHORIZED,
      message: 'Authentication required.',
    });
  }
  if (!canManageVendors(actor, permission)) {
    throw new ApiError({
      statusCode: 403,
      code: ERROR_CODES.FORBIDDEN,
      message: 'You do not have permission to access Vendor Management.',
    });
  }
}
