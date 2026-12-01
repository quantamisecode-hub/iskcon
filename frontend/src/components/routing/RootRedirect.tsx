import { Navigate } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth';
import { roleHome } from '../../features/auth/utils/roleHome';
import { PageLoader } from '../common/PageLoader';

/**
 * Landing page decision point:
 *  - signed in  -> role's home (/dashboard)
 *  - signed out -> /login
 *  - session still being restored -> loader (no wrong-way flash)
 */
export function RootRedirect() {
  const { isAuthenticated, status, user } = useAuth();

  if (status === 'loading') {
    return <PageLoader label="Checking your session…" />;
  }

  const target = !isAuthenticated ? '/login' : roleHome(user?.role);
  return <Navigate to={target} replace />;
}
