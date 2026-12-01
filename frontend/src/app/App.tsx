  import { Suspense, lazy } from 'react';
  import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
  import { AppLayout } from '../components/layout/AppLayout';
  import { ProtectedRoute } from '../components/routing/ProtectedRoute';
  import { RoleGuard } from '../components/routing/RoleGuard';
  import { RootRedirect } from '../components/routing/RootRedirect';
  import { RouteFallback } from '../components/routing/RouteFallback';
  import { LoginPage } from '../pages/LoginPage';
  import { NotFoundPage } from '../pages/NotFoundPage';
  import { UnauthorizedPage } from '../pages/UnauthorizedPage';


/**
 * Route-level lazy loading. Each page chunk is fetched on first navigation,
 * and the Suspense fallback (RouteFallback) renders immediately so the user
 * always sees a designed loading state — never a blank screen.
 */
const DashboardPage = lazy(() => import('../pages/DashboardPage').then((m) => ({ default: m.DashboardPage })));
const CalendarPage = lazy(() => import('../pages/CalendarPage').then((m) => ({ default: m.CalendarPage })));
const EventsListPage = lazy(() => import('../pages/EventsListPage').then((m) => ({ default: m.EventsListPage })));
const EventNewPage = lazy(() => import('../pages/EventNewPage').then((m) => ({ default: m.EventNewPage })));
const EventDetailPage = lazy(() => import('../pages/EventDetailPage').then((m) => ({ default: m.EventDetailPage })));
const DishesPage = lazy(() => import('../pages/DishesPage').then((m) => ({ default: m.DishesPage })));
const DishDetailPage = lazy(() => import('../pages/DishDetailPage').then((m) => ({ default: m.DishDetailPage })));
const InventoryPage = lazy(() => import('../pages/InventoryPage').then((m) => ({ default: m.InventoryPage })));
const FoodItemsPage = lazy(() => import('../pages/FoodItemsPage').then((m) => ({ default: m.FoodItemsPage })));
const FoodItemDetailPage = lazy(() => import('../pages/FoodItemDetailPage').then((m) => ({ default: m.FoodItemDetailPage })));
const CategoriesPage = lazy(() => import('../pages/CategoriesPage').then((m) => ({ default: m.CategoriesPage })));
const UnitsPage = lazy(() => import('../pages/UnitsPage').then((m) => ({ default: m.UnitsPage })));
const LedgerPage = lazy(() => import('../pages/LedgerPage').then((m) => ({ default: m.LedgerPage })));
const RequestsPage = lazy(() => import('../pages/RequestsPage').then((m) => ({ default: m.RequestsPage })));
const RequestDetailPage = lazy(() => import('../pages/RequestDetailPage').then((m) => ({ default: m.RequestDetailPage })));
const ReturnsPage = lazy(() => import('../pages/ReturnsPage').then((m) => ({ default: m.ReturnsPage })));
const ReturnDetailPage = lazy(() => import('../pages/ReturnDetailPage').then((m) => ({ default: m.ReturnDetailPage })));
const NotificationsPage = lazy(() => import('../pages/NotificationsPage').then((m) => ({ default: m.NotificationsPage })));
const UsersPage = lazy(() => import('../pages/UsersPage').then((m) => ({ default: m.UsersPage })));
const UserDetailPage = lazy(() => import('../pages/UserDetailPage').then((m) => ({ default: m.UserDetailPage })));
const VendorsPage = lazy(() => import('../pages/VendorsPage').then((m) => ({ default: m.VendorsPage })));
const ProfilePage = lazy(() => import('../pages/ProfilePage').then((m) => ({ default: m.ProfilePage })));

export function App() {
  return (
    <BrowserRouter>
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          {/* Landing decision: signed in -> /dashboard, signed out -> /login */}
          <Route path="/" element={<RootRedirect />} />

          {/* Authenticated shell: layout + session guard wrapping all app pages */}
          <Route
            element={
              <ProtectedRoute>
                <AppLayout />
              </ProtectedRoute>
            }
          >
            {/* Dashboards — ADMIN, EXECUTOR, and EVENT_CREATOR each get their tailored dashboard. */}
            <Route path="/dashboard" element={<RoleGuard allowedRoles={['ADMIN', 'EXECUTOR', 'EVENT_CREATOR']}><DashboardPage /></RoleGuard>} />
            <Route path="/calendar" element={<RoleGuard requiredPermission={['events:read', 'events:create', 'events:update', 'events:delete']}><CalendarPage /></RoleGuard>} />

            {/* Events */}
            <Route path="/events" element={<RoleGuard requiredPermission={['events:read', 'events:create', 'events:update', 'events:delete']}><EventsListPage /></RoleGuard>} />
            <Route path="/events/calendar" element={<Navigate to="/calendar" replace />} />
            <Route path="/events/new" element={<RoleGuard requiredPermission="events:create"><EventNewPage /></RoleGuard>} />
            <Route path="/events/:id" element={<RoleGuard requiredPermission={['events:read', 'events:create', 'events:update', 'events:delete']}><EventDetailPage /></RoleGuard>} />

            {/* Dishes — ADMIN or users granted dish permissions */}
            <Route
              path="/dishes"
              element={
                <RoleGuard requiredPermission={['dishes:read', 'dishes:create', 'dishes:update', 'dishes:delete']}>
                  <DishesPage />
                </RoleGuard>
              }
            />
            <Route
              path="/dishes/:id"
              element={
                <RoleGuard requiredPermission={['dishes:read', 'dishes:create', 'dishes:update', 'dishes:delete']}>
                  <DishDetailPage />
                </RoleGuard>
              }
            />

            {/* Inventory — permission-gated */}
            <Route
              path="/inventory"
              element={
                <RoleGuard requiredPermission={['inventory:read', 'inventory:create', 'inventory:update', 'inventory:delete']}>
                  <InventoryPage />
                </RoleGuard>
              }
            />
            <Route
              path="/inventory/stock"
              element={
                <RoleGuard requiredPermission={['inventory:read', 'inventory:create', 'inventory:update', 'inventory:delete']}>
                  <InventoryPage />
                </RoleGuard>
              }
            />
            <Route path="/inventory/stock-in" element={<Navigate to="/inventory?stockIn=1" replace />} />
            <Route
              path="/inventory/items"
              element={
                <RoleGuard requiredPermission={['inventory:read', 'inventory:create', 'inventory:update', 'inventory:delete']}>
                  <FoodItemsPage />
                </RoleGuard>
              }
            />
            <Route
              path="/inventory/food-items"
              element={
                <RoleGuard requiredPermission={['inventory:read', 'inventory:create', 'inventory:update', 'inventory:delete']}>
                  <FoodItemsPage />
                </RoleGuard>
              }
            />
            <Route
              path="/inventory/food-items/:id"
              element={
                <RoleGuard requiredPermission={['inventory:read', 'inventory:create', 'inventory:update', 'inventory:delete']}>
                  <FoodItemDetailPage />
                </RoleGuard>
              }
            />
            <Route
              path="/inventory/items/:id"
              element={
                <RoleGuard requiredPermission={['inventory:read', 'inventory:create', 'inventory:update', 'inventory:delete']}>
                  <FoodItemDetailPage />
                </RoleGuard>
              }
            />
            <Route
              path="/inventory/categories"
              element={
                <RoleGuard requiredPermission={['inventory:read', 'inventory:create', 'inventory:update', 'inventory:delete']}>
                  <CategoriesPage />
                </RoleGuard>
              }
            />
            <Route
              path="/inventory/units"
              element={
                <RoleGuard requiredPermission={['inventory:read', 'inventory:create', 'inventory:update', 'inventory:delete']}>
                  <UnitsPage />
                </RoleGuard>
              }
            />
            <Route
              path="/inventory/ledger"
              element={
                <RoleGuard requiredPermission="inventory:read">
                  <LedgerPage />
                </RoleGuard>
              }
            />

            {/* Material Requests — permission-gated */}
            <Route path="/requests" element={<RoleGuard requiredPermission={['requests:read', 'requests:create', 'requests:update', 'requests:delete']}><RequestsPage /></RoleGuard>} />
            <Route path="/requests/:id" element={<RoleGuard requiredPermission={['requests:read', 'requests:create', 'requests:update', 'requests:delete']}><RequestDetailPage /></RoleGuard>} />

            {/* Material Returns — permission-gated for Admin, Executor & Event Creator. */}
            <Route
              path="/returns"
              element={
                <RoleGuard requiredPermission={['returns:view_all', 'returns:view_own', 'returns:report']}>
                  <ReturnsPage />
                </RoleGuard>
              }
            />
            <Route
              path="/returns/:id"
              element={
                <RoleGuard requiredPermission={['returns:view_all', 'returns:view_own']}>
                  <ReturnDetailPage />
                </RoleGuard>
              }
            />

            <Route path="/notifications" element={<RoleGuard allowedRoles={['ADMIN', 'EXECUTOR', 'EVENT_CREATOR']}><NotificationsPage /></RoleGuard>} />

            {/* Users — permission-gated */}
            <Route
              path="/users"
              element={
                <RoleGuard requiredPermission={['users:read', 'users:create', 'users:update', 'users:delete']}>
                  <UsersPage />
                </RoleGuard>
              }
            />
            <Route
              path="/users/:id"
              element={
                <RoleGuard requiredPermission={['users:read', 'users:create', 'users:update', 'users:delete']}>
                  <UserDetailPage />
                </RoleGuard>
              }
            />

            {/* Vendors — permission-gated (including direct URLs for create/edit/detail) */}
            <Route
              path="/vendors"
              element={
                <RoleGuard requiredPermission={['vendors:read', 'vendors:create', 'vendors:update', 'vendors:delete']}>
                  <VendorsPage />
                </RoleGuard>
              }
            />
            {/* `/new` is registered before `/:id` so it is never treated as an id. */}
            <Route
              path="/vendors/new"
              element={
                <RoleGuard requiredPermission="vendors:create">
                  <VendorsPage />
                </RoleGuard>
              }
            />
            <Route
              path="/vendors/:id/edit"
              element={
                <RoleGuard requiredPermission="vendors:update">
                  <VendorsPage />
                </RoleGuard>
              }
            />
            <Route
              path="/vendors/:id"
              element={
                <RoleGuard requiredPermission={['vendors:read', 'vendors:create', 'vendors:update', 'vendors:delete']}>
                  <VendorsPage />
                </RoleGuard>
              }
            />

            {/* Profile — accessible to all authenticated users */}
            <Route path="/profile" element={<RoleGuard allowedRoles={['ADMIN', 'EXECUTOR', 'EVENT_CREATOR']}><ProfilePage /></RoleGuard>} />
          </Route>

          <Route path="/unauthorized" element={<UnauthorizedPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}
