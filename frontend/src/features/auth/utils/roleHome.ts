import type { AuthRole } from '../../../components/routing/RoleGuard';

/** Safe landing page for each role — every authenticated role now has a dedicated dashboard. */
export function roleHome(role: AuthRole | undefined): string {
  return role ? '/dashboard' : '/login';
}

/** Check a post-login target against the role's allowed route prefixes. */
export function isRouteAllowedForRole(role: AuthRole | undefined, path: string): boolean {
  if (!role) return false;
  if (role === 'ADMIN') return true;
  if (role === 'EXECUTOR') {
    return ['/dashboard', '/calendar', '/events', '/requests', '/returns', '/notifications', '/profile', '/auth'].some(
      (prefix) => path === prefix || path.startsWith(`${prefix}/`),
    );
  }
  return ['/dashboard', '/calendar', '/events', '/returns', '/notifications', '/profile'].some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

/** Returns the requested target if the role may open it, otherwise the role home. */
export function safeTargetForRole(role: AuthRole | undefined, target: string): string {
  return isRouteAllowedForRole(role, target) ? target : roleHome(role);
}
