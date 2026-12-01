/**
 * Central Permission Definitions for Role & Permission Management.
 * Grouped by application module with individual CRUD actions.
 */

export interface PermissionDefinition {
  id: string;
  label: string;
  action: 'create' | 'read' | 'update' | 'delete';
}

export interface PermissionModule {
  id: string;
  name: string;
  permissions: PermissionDefinition[];
}

export const PERMISSION_MODULES: PermissionModule[] = [
  {
    id: 'events',
    name: 'Event Management',
    permissions: [
      { id: 'events:create', label: 'Create Events', action: 'create' },
      { id: 'events:read', label: 'View Events', action: 'read' },
      { id: 'events:update', label: 'Edit Events', action: 'update' },
      { id: 'events:delete', label: 'Delete / Cancel Events', action: 'delete' },
    ],
  },
  {
    id: 'inventory',
    name: 'Inventory Management',
    permissions: [
      { id: 'inventory:create', label: 'Create Food Items & Stock In', action: 'create' },
      { id: 'inventory:read', label: 'View Inventory & Ledger', action: 'read' },
      { id: 'inventory:update', label: 'Edit Food Items & Lots', action: 'update' },
      { id: 'inventory:delete', label: 'Stock Out & Delete Items', action: 'delete' },
    ],
  },
  {
    id: 'dishes',
    name: 'Dishes Management',
    permissions: [
      { id: 'dishes:create', label: 'Create Dishes', action: 'create' },
      { id: 'dishes:read', label: 'View Dishes', action: 'read' },
      { id: 'dishes:update', label: 'Edit Dishes', action: 'update' },
      { id: 'dishes:delete', label: 'Delete Dishes', action: 'delete' },
    ],
  },
  {
    id: 'requests',
    name: 'Material Requests',
    permissions: [
      { id: 'requests:create', label: 'Create Material Requests', action: 'create' },
      { id: 'requests:read', label: 'View Material Requests', action: 'read' },
      { id: 'requests:update', label: 'Edit & Approve Requests', action: 'update' },
      { id: 'requests:delete', label: 'Cancel Material Requests', action: 'delete' },
    ],
  },
  {
    id: 'returns',
    name: 'Material Returns',
    permissions: [
      { id: 'returns:view_materials', label: 'View Return Materials', action: 'read' },
      { id: 'returns:create', label: 'Create Return Request', action: 'create' },
      { id: 'returns:view_own', label: 'View Own Return History', action: 'read' },
      { id: 'returns:view_all', label: 'View All Return Requests', action: 'read' },
      { id: 'returns:approve', label: 'Approve Return Requests', action: 'update' },
      { id: 'returns:reject', label: 'Reject Return Requests', action: 'update' },
      { id: 'returns:modify_quantity', label: 'Modify Approved Return Quantities', action: 'update' },
      { id: 'returns:report', label: 'View Return Reports', action: 'read' },
    ],
  },
  {
    id: 'vendors',
    name: 'Vendors Management',
    permissions: [
      { id: 'vendors:create', label: 'Create Vendors', action: 'create' },
      { id: 'vendors:read', label: 'View Vendors', action: 'read' },
      { id: 'vendors:update', label: 'Edit Vendors', action: 'update' },
      { id: 'vendors:delete', label: 'Deactivate / Delete Vendors', action: 'delete' },
    ],
  },
  {
    id: 'users',
    name: 'User Management',
    permissions: [
      { id: 'users:create', label: 'Create Users', action: 'create' },
      { id: 'users:read', label: 'View Users & Assignments', action: 'read' },
      { id: 'users:update', label: 'Edit Users & Assign/Unassign', action: 'update' },
      { id: 'users:delete', label: 'Deactivate / Delete Users', action: 'delete' },
    ],
  },
  {
    id: 'profile',
    name: 'Profile Management',
    permissions: [
      { id: 'profile:read', label: 'View Profile', action: 'read' },
      { id: 'profile:update', label: 'Edit Profile', action: 'update' },
    ],
  },
];

/** Flat list of all valid permission IDs */
export const ALL_PERMISSION_IDS: string[] = PERMISSION_MODULES.flatMap((m) =>
  m.permissions.map((p) => p.id),
);

/** Default fallback permissions if no custom database permissions have been set */
export const DEFAULT_ROLE_PERMISSIONS: Record<string, string[]> = {
  ADMIN: ALL_PERMISSION_IDS.filter((id) => id !== 'returns:create'),
  EXECUTOR: [
    'events:read',
    'requests:create',
    'requests:read',
    'returns:view_materials',
    'returns:create',
    'returns:view_own',
    'profile:read',
    'profile:update',
  ],
  EVENT_CREATOR: [
    'events:create',
    'events:read',
    'returns:view_materials',
    'returns:create',
    'returns:view_own',
    'profile:read',
    'profile:update',
  ],
};

/**
 * Sentinel stored when an Admin explicitly clears all permissions for a user.
 * Keeps "explicitly empty" distinct from "never customized (use role defaults)" without a schema change.
 */
export const EMPTY_PERMISSIONS_SENTINEL = '__NONE__';

/**
 * Resolves effective permissions for a user.
 * - If custom `UserPermission` rows exist in the DB:
 *   - `[EMPTY_PERMISSIONS_SENTINEL]` resolves to `[]` (all permissions revoked).
 *   - Otherwise returns the saved permissions (stripping any sentinel).
 * - Otherwise, falls back to default permissions for the role.
 */
export function resolveEffectivePermissions(
  role: string,
  assignedPermissions?: string[] | null,
): string[] {
  if (Array.isArray(assignedPermissions) && assignedPermissions.length > 0) {
    return assignedPermissions.filter((p) => p !== EMPTY_PERMISSIONS_SENTINEL);
  }
  if (role === 'ADMIN') {
    return DEFAULT_ROLE_PERMISSIONS.ADMIN ?? [];
  }
  return DEFAULT_ROLE_PERMISSIONS[role] ?? [];
}
