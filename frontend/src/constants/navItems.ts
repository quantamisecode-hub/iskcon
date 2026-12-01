import type { AuthRole } from '../components/routing/RoleGuard';

/**
 * Role-aware navigation structure.
 * Business modules land with their phases; entries already match
 * the final system's structure (ADMIN vs EXECUTOR access scopes).
 * Navigation here is UX — the backend independently enforces every rule.
 */
export interface NavChildItem {
  label: string;
  to: string;
  permissions?: readonly string[];
}

export interface NavItem {
  label: string;
  to: string;
  roles: readonly AuthRole[];
  /** Optional permissions (any-of) controlling visibility for non-admin roles (and returns for all roles). */
  permissions?: readonly string[];
  /** Sub-menu rendered under an expandable parent (e.g. Inventory). */
  children?: readonly NavChildItem[];
}

const ALL_ROLES: readonly AuthRole[] = ['ADMIN', 'EXECUTOR', 'EVENT_CREATOR'];
const EVENT_VIEW_PERMISSIONS: readonly string[] = ['events:read', 'events:create', 'events:update', 'events:delete'];
const DISH_PERMISSIONS: readonly string[] = ['dishes:read', 'dishes:create', 'dishes:update', 'dishes:delete'];
const INVENTORY_PERMISSIONS: readonly string[] = ['inventory:read', 'inventory:create', 'inventory:update', 'inventory:delete'];
const REQUEST_PERMISSIONS: readonly string[] = ['requests:read', 'requests:create', 'requests:update', 'requests:delete'];
const RETURN_PERMISSIONS: readonly string[] = [
  'returns:view_all',
  'returns:view_own',
  'returns:approve',
  'returns:reject',
  'returns:report',
];
const USER_PERMISSIONS: readonly string[] = ['users:read', 'users:create', 'users:update', 'users:delete'];
const VENDOR_PERMISSIONS: readonly string[] = ['vendors:read', 'vendors:create', 'vendors:update', 'vendors:delete'];

export const NAV_ITEMS: readonly NavItem[] = [
  { label: 'Dashboard', to: '/dashboard', roles: ALL_ROLES },
  { label: 'Calendar', to: '/calendar', roles: ALL_ROLES, permissions: EVENT_VIEW_PERMISSIONS },
  { label: 'Events', to: '/events', roles: ALL_ROLES, permissions: EVENT_VIEW_PERMISSIONS },
  { label: 'Dishes', to: '/dishes', roles: ['ADMIN'], permissions: DISH_PERMISSIONS },
  {
    label: 'Inventory',
    to: '/inventory',
    roles: ['ADMIN'],
    permissions: INVENTORY_PERMISSIONS,
    children: [
      { label: 'Stock In', to: '/inventory?stockIn=1', permissions: ['inventory:create'] },
      { label: 'Stock Out', to: '/inventory?stockOut=1', permissions: ['inventory:delete'] },
      { label: 'Ledger', to: '/inventory/ledger', permissions: ['inventory:read'] },
      { label: 'Add/Show Category', to: '/inventory/categories', permissions: ['inventory:read', 'inventory:create', 'inventory:update', 'inventory:delete'] },
      { label: 'Food Items', to: '/inventory/food-items', permissions: ['inventory:read', 'inventory:create', 'inventory:update', 'inventory:delete'] },
    ],
  },
  { label: 'Requests', to: '/requests', roles: ['ADMIN', 'EXECUTOR'], permissions: REQUEST_PERMISSIONS },
  { label: 'Returns', to: '/returns', roles: [], permissions: RETURN_PERMISSIONS },
  { label: 'Manage Users', to: '/users', roles: ['ADMIN'], permissions: USER_PERMISSIONS },
  { label: 'Manage Vendors', to: '/vendors', roles: ['ADMIN'], permissions: VENDOR_PERMISSIONS },
  { label: 'Profile', to: '/profile', roles: ALL_ROLES },
];
