import type { ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth';
import { hasAnyFrontendPermission } from '../../constants/permissions';
import { PageLoader } from '../common/PageLoader';

/**
 * Role-based rendering guard (UX layer).
 * The backend independently enforces the same rule on every API call
 * with requireRole(...) — role data can never be spoofed from React.
 */
export function RoleGuard({
  allowedRoles,
  requiredPermission,
  children,
}: {
  allowedRoles?: AuthRole[];
  requiredPermission?: string | string[];
  children: ReactNode;
}) {
  const { user, status } = useAuth();

  if (status === 'loading') {
    return <PageLoader />;
  }
  if (!user) {
    return <Navigate to="/unauthorized" replace />;
  }
  const reqList = requiredPermission
    ? Array.isArray(requiredPermission)
      ? requiredPermission
      : [requiredPermission]
    : [];
  const bypassAdminCheck = user.role === 'ADMIN' && !reqList.some((p) => p.startsWith('returns:'));
  if (bypassAdminCheck) {
    return <>{children}</>;
  }
  const hasRequiredPermission = reqList.length > 0 ? hasAnyFrontendPermission(user, reqList) : false;

  if (allowedRoles && !allowedRoles.includes(user.role)) {
    if (!requiredPermission || !hasRequiredPermission) {
      return <Navigate to="/unauthorized" replace />;
    }
  }
  if (requiredPermission && !hasRequiredPermission) {
    return <Navigate to="/unauthorized" replace />;
  }
  return <>{children}</>;
}

export type AuthRole = 'ADMIN' | 'EXECUTOR' | 'EVENT_CREATOR';
