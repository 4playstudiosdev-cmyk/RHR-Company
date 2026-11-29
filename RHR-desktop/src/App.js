import React, { useEffect, useState } from 'react';
import { Menu, RefreshCw } from 'lucide-react';
import Sidebar from './components/Sidebar';
import ProtectedRoute from './components/ProtectedRoute';
import ErrorBoundary from './components/ErrorBoundary';
import SessionWarning from './components/SessionWarning';
import LocationGate from './components/LocationGate';
import AdminLocationService from './services/adminLocationService';
import api, { hasPermission, releaseServerSession } from './services/api';
import { ToastProvider } from './components/Toast';
import NotificationBell from './components/NotificationBell';
import Topbar from './components/Topbar';
import ThemeToggle from './components/ThemeToggle';
import GlobalSearch from './components/GlobalSearch';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Products from './pages/Products';
import Orders from './pages/Orders';
import Customers from './pages/Customers';
import Salesmen from './pages/Salesmen';
import CustomerVisits from './pages/CustomerVisits';
import SalesmanRecovery from './pages/SalesmanRecovery';
import DriverRecovery from './pages/DriverRecovery';
import VehicleManagement from './pages/VehicleManagement';
import Suppliers from './pages/Suppliers';
import Returns from './pages/Returns';
import Payments from './pages/Payments';
import Bank from './pages/Bank';
import Expenses from './pages/Expenses';
import Ledger from './pages/Ledger';
import VendorLedger from './pages/VendorLedger';
import CashClosing from './pages/CashClosing';
import CashReport from './pages/CashReport';
import CashLedger from './pages/CashLedger';
import DailyReport from './pages/DailyReport';
import MarketDifference from './pages/MarketDifference';
import Reports from './pages/Reports';
import GPS from './pages/GPS';
import Notifications from './pages/Notifications';
import HRM from './pages/HRM';
import AdminManagement from './pages/AdminManagement';
import MobileAccess from './pages/MobileAccess';
import ProductionDashboard from './pages/production/ProductionDashboard';
import RawMaterials from './pages/production/RawMaterials';
import ProductionOrders from './pages/production/ProductionOrders';
import ProductionLog from './pages/production/ProductionLog';
import ProductionReports from './pages/production/ProductionReports';
import RecipesPage from './pages/production/RecipesPage';
import DailyProduction from './pages/production/DailyProduction';
import StockTransfers from './pages/StockTransfers';
import StockReports from './pages/StockReports';
import OpeningBalances from './pages/OpeningBalances';
import DeletedItems from './pages/DeletedItems';
import ManufacturingEmployees from './pages/ManufacturingEmployees';
import Promotions from './pages/Promotions';
import WhatsappBroadcast from './pages/WhatsappBroadcast';
import Outstanding from './pages/Outstanding';
import { isNavCityFresh } from './utils/navCity';

const PAGES = {
  dashboard: Dashboard,
  products: Products,
  orders: Orders,
  customers: Customers,
  salesmen: Salesmen,
  recovery: SalesmanRecovery,
  'driver-recovery': DriverRecovery,
  'customer-visits': CustomerVisits,
  promotions: Promotions,
  'whatsapp-broadcast': WhatsappBroadcast,
  vehicles: VehicleManagement,
  suppliers: Suppliers,
  returns: Returns,
  payments: Payments,
  bank: Bank,
  expenses: Expenses,
  ledger: Ledger,
  'vendor-ledger': VendorLedger,
  outstanding: Outstanding,
  'cash-closing': CashClosing,
  'cash-report': CashReport,
  'cash-ledger': CashLedger,
  'daily-report': DailyReport,
  'market-difference': MarketDifference,
  reports: Reports,
  gps: GPS,
  notifications: Notifications,
  'production-dashboard': ProductionDashboard,
  'production-materials': RawMaterials,
  'production-orders': ProductionOrders,
  'production-log': ProductionLog,
  'production-reports': ProductionReports,
  'production-recipes': RecipesPage,
  'production-daily': DailyProduction,
  'stock-transfers': StockTransfers,
  'stock-reports': StockReports,
  hrm: HRM,
  admins: AdminManagement,
  'mobile-access': MobileAccess,
  'opening-balances': OpeningBalances,
  'deleted-items': DeletedItems,
  'manufacturing-employees': ManufacturingEmployees
};

// Admin Roles is the only super_admin-exclusive page now — branch admins
// get everything else (Dashboard and Daily Dashboard included, each with its
// own toggle in Admin Roles) (their own branch's Products, Raw
// Materials, Production, HRM, etc.) per the Karachi/Hyderabad/Sukkur
// access model.
const PAGE_ACCESS = {
  dashboard: { requiredPermission: 'dashboard' },
  payments: { requiredPermission: 'can_view_payments' },
  recovery: { requiredPermission: 'can_view_payments' },
  'driver-recovery': { requiredPermission: 'can_view_payments' },
  'customer-visits': { requiredPermission: 'customer-visits' },
  vehicles: { requiredPermission: 'can_view_payments' },
  bank: { requiredPermission: 'can_view_payments' },
  expenses: { requiredPermission: 'can_view_payments' },
  'cash-closing': { requiredPermission: 'can_view_payments' },
  'cash-report':  { requiredPermission: 'can_view_payments' },
  'cash-ledger':  { requiredPermission: 'can_view_payments' },
  'daily-report': { requiredPermission: 'can_export_reports' },
  'market-difference': { requiredPermission: 'can_export_reports' },
  reports: { requiredPermission: 'can_export_reports' },
  'stock-reports': { requiredPermission: 'can_export_reports' },
  gps: { requiredPermission: 'can_view_gps' },
  admins: { requiredRole: 'super_admin' },
  'mobile-access': { requiredRole: 'super_admin' },
  customers: { requiredPermission: 'can_manage_customers' },
  hrm: { requiredPermission: 'can_manage_hrm' },
  'production-materials': { requiredPermission: 'can_manage_production' },
  suppliers: { requiredPermission: 'suppliers' },
  returns: { requiredPermission: 'can_manage_production' },
  'production-dashboard': { requiredPermission: 'can_manage_production' },
  'production-orders': { requiredPermission: 'can_manage_production' },
  'production-log': { requiredPermission: 'can_manage_production' },
  'production-reports': { requiredPermission: 'can_manage_production' },
  'production-recipes': { requiredPermission: 'can_manage_recipes' },
  'production-daily': { requiredPermission: 'can_manage_production' },
  'manufacturing-employees': { requiredPermission: 'can_manage_production' },
  'opening-balances': { requiredRole: 'super_admin' },
  'whatsapp-broadcast': { requiredRole: 'super_admin' },
  promotions: { requiredPermission: 'promotions' },
  'vendor-ledger': { requiredPermission: 'ledger' },
  outstanding: { requiredPermission: 'ledger' }
};

const SESSION_MAX_AGE_MS = 8 * 60 * 60 * 1000; // 8 hours

function isSessionExpired() {
  const loginTime = localStorage.getItem('rhr_login_time');
  if (!loginTime) return false; // pre-existing sessions with no timestamp aren't force-logged-out
  return Date.now() - parseInt(loginTime, 10) > SESSION_MAX_AGE_MS;
}

function AppShell() {
  const [token, setToken] = useState(() => {
    if (isSessionExpired()) {
      releaseServerSession();
      localStorage.removeItem('rhr_token');
      localStorage.removeItem('rhr_user');
      localStorage.removeItem('rhr_login_time');
      return null;
    }
    return localStorage.getItem('rhr_token');
  });
  const [user, setUser] = useState(() => {
    if (isSessionExpired()) return null;
    const stored = localStorage.getItem('rhr_user');
    return stored ? JSON.parse(stored) : null;
  });
  // Everyone lands on the Dashboard when their account allows it (super_admin
  // always does); a branch admin with Dashboard switched off in Admin Roles
  // lands on Products instead — on a fresh page load (restored session) and
  // right after handleLogin below.
  const [page, setPage] = useState(() => {
    try {
      const stored = JSON.parse(localStorage.getItem('rhr_user') || 'null');
      // a refresh keeps you on the page you were on (saved below); only a fresh login starts on the Dashboard
      const saved = localStorage.getItem('rhr_page');
      if (stored && saved && PAGES[saved]) return saved;
      return stored && stored.role !== 'super_admin' && stored.permissions?.dashboard === false ? 'products' : 'dashboard';
    } catch {
      return 'dashboard';
    }
  });
  useEffect(() => {
    try { localStorage.setItem('rhr_page', page); } catch { /* storage unavailable — fine */ }
  }, [page]);
  // Lets Customers.js jump straight to a specific customer's ledger
  const [ledgerCustomerId, setLedgerCustomerId] = useState(null);
  // Lets Ledger.js's clickable order-number links jump straight to that
  // order's detail view on the Orders page.
  const [targetOrderNumber, setTargetOrderNumber] = useState(null);
  // Opens a page on a specific tab (e.g. a notification -> Salesman Recovery > Pending Approvals).
  const [targetTab, setTargetTab] = useState(null); // { page, tab, token }
  const goToTab = (pageKey, tab) => {
    setTargetTab(tab ? { page: pageKey, tab, token: Date.now() } : null);
    // already on that page but a notification asks for another city: reopen it
    if (pageKey === page && isNavCityFresh()) setRefreshKey((k) => k + 1);
    setPage(pageKey);
    setSidebarOpen(false);
  };
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // Tracks whichever city is active in the current page's CityFilter so the
  // sidebar badge counts stay scoped to the same branch the admin is looking at.
  const [globalCompanyId, setGlobalCompanyId] = useState(user?.company_id || '');
  const [searchOpen, setSearchOpen] = useState(false);
  // { page, token } — token changes on every trigger so a page's
  // useEffect([autoOpenCreate]) fires again even if re-triggered for
  // the same page back-to-back.
  const [quickActionTarget, setQuickActionTarget] = useState(null);
  // Header refresh button: bumping refreshKey remounts the current page,
  // so it re-runs its own data loading without a full browser reload
  // (login, sidebar and the open page all stay put). `refreshing` just
  // spins the icon for a moment so the click visibly did something.
  const [refreshKey, setRefreshKey] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const handleRefresh = () => {
    setRefreshKey((k) => k + 1);
    setRefreshing(true);
    setTimeout(() => setRefreshing(false), 1000);
  };
  // Desktop-only icon-rail mode — persisted so it survives a refresh.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => localStorage.getItem('sidebar_collapsed') === 'true'
  );
  useEffect(() => {
    localStorage.setItem('sidebar_collapsed', sidebarCollapsed);
  }, [sidebarCollapsed]);

  // Closes the mobile drawer whenever a nav item is picked, without
  // affecting desktop where the sidebar is always static/visible anyway.
  const navigate = (nextPage) => {
    setPage(nextPage);
    setSidebarOpen(false);
  };

  const handleLogin = (newToken, newUser) => {
    localStorage.setItem('rhr_token', newToken);
    localStorage.setItem('rhr_user', JSON.stringify(newUser));
    localStorage.setItem('rhr_login_time', Date.now().toString());
    setToken(newToken);
    setUser(newUser);
    setPage(newUser.role !== 'super_admin' && newUser.permissions?.dashboard === false ? 'products' : 'dashboard');
  };

  const handleLogout = async () => {
    // Releases the single-session lock so this account can be logged
    // into elsewhere right away. Must be AWAITED before clearing
    // localStorage below — api.js's request interceptor reads the token
    // out of localStorage at send time, not at call time, so clearing it
    // first (as this used to do, firing the request without awaiting)
    // meant /auth/logout went out with no Authorization header, always
    // 401'd, and the lock never actually cleared — which is why logging
    // back in kept saying "already logged in on another device" even
    // right after a real logout. Best-effort past this point: the
    // client-side logout below always proceeds either way.
    try {
      await api.post('/auth/logout');
    } catch (e) { /* still log out locally either way */ }
    localStorage.removeItem('rhr_token');
    localStorage.removeItem('rhr_user');
    localStorage.removeItem('rhr_login_time');
    setToken(null);
    setUser(null);
    setPage('dashboard');
  };

  const goToLedger = (customerId) => {
    setLedgerCustomerId(customerId);
    setPage('ledger');
  };

  const [vendorLedgerId, setVendorLedgerId] = useState(null);
  const goToVendorLedger = (supplierId) => {
    setVendorLedgerId(supplierId);
    setPage('vendor-ledger');
  };

  const goToOrder = (orderNumber) => {
    setTargetOrderNumber(orderNumber);
    if (page === 'orders' && isNavCityFresh()) setRefreshKey((k) => k + 1);
    setPage('orders');
  };

  const [recoveryDeepLink, setRecoveryDeepLink] = useState(null);
  const goToRecovery = (salesmanId, date) => {
    setRecoveryDeepLink({ salesman_id: salesmanId, from: date, to: date, token: Date.now() });
    setPage('recovery');
    setSidebarOpen(false);
  };

  const triggerQuickAction = (pageKey, autoOpen) => {
    setPage(pageKey);
    setSidebarOpen(false);
    if (autoOpen) setQuickActionTarget({ page: pageKey, token: Date.now() });
  };

  // Ctrl+K / Cmd+K opens the global search from anywhere.
  useEffect(() => {
    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Continuous admin location tracking, same lifecycle as the salesman
  // app's GPS service — starts whenever a session exists (fresh login or
  // still-logged-in on app relaunch), stops on logout.
  useEffect(() => {
    if (token) {
      AdminLocationService.start();
    } else {
      AdminLocationService.stop();
    }
    return () => AdminLocationService.stop();
  }, [token]);

  if (!token) {
    return <Login onLogin={handleLogin} />;
  }

  const PageComponent = PAGES[page] || Dashboard;
  const access = PAGE_ACCESS[page];

  return (
    <div className="flex h-screen bg-cream overflow-hidden">
      <Sidebar
        page={page}
        setPage={navigate}
        user={user}
        onLogout={handleLogout}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
        refreshKey={refreshKey}
        companyFilter={globalCompanyId}
      />
      {/* md:pl-10 when collapsed clears the floating toggle arrow, which
          otherwise sits right where a page's title/heading starts once
          the sidebar itself is 0-width. */}
      <div className={`flex-1 flex flex-col min-w-0 transition-all duration-300 ${sidebarCollapsed ? 'md:pl-10' : ''}`}>
        <header className="md:hidden flex items-center gap-3 px-4 py-3 bg-navy text-white flex-shrink-0">
          <button
            onClick={() => setSidebarOpen(true)}
            className="p-1 -ml-1 text-white"
            aria-label="Open menu"
          >
            <Menu size={24} />
          </button>
          <h1 className="text-base font-bold tracking-wide flex-1">RHR & Company</h1>
          <ThemeToggle className="p-1 text-white" iconSize={20} />
          <button
            onClick={handleRefresh}
            className="p-1 text-white"
            aria-label="Refresh"
            title="Refresh"
          >
            <RefreshCw size={20} className={refreshing ? 'animate-spin' : ''} />
          </button>
        </header>
        <Topbar
          onOpenSearch={() => setSearchOpen(true)}
          onRefresh={handleRefresh}
          refreshing={refreshing}
          onQuickAction={triggerQuickAction}
          companyLabel={user?.full_name ? `${user.full_name} · ${user.role === 'super_admin' ? 'Head Office' : 'Branch Admin'}` : null}
        />
        <main className="flex-1 overflow-y-auto">
          <ErrorBoundary resetKey={`${page}-${refreshKey}`}>
            <ProtectedRoute
              user={user}
              requiredRole={access?.requiredRole}
              requiredPermission={access?.requiredPermission}
            >
              <PageComponent
                key={refreshKey}
                user={user}
                setPage={setPage}
                onViewLedger={goToLedger}
                onViewVendorLedger={goToVendorLedger}
                onQuickAction={triggerQuickAction}
                initialCustomerId={ledgerCustomerId}
                initialSupplierId={vendorLedgerId}
                onViewOrderNumber={goToOrder}
                initialOrderNumber={targetOrderNumber}
                initialTab={targetTab?.page === page ? targetTab.tab : null}
                initialTabToken={targetTab?.page === page ? targetTab.token : null}
                onNavigate={goToTab}
                autoOpenCreate={quickActionTarget?.page === page ? quickActionTarget.token : null}
                onGoToRecovery={goToRecovery}
                initialRecoveryFilter={recoveryDeepLink?.token && page === 'recovery' ? recoveryDeepLink : null}
                onGlobalCompanyChange={setGlobalCompanyId}
              />
            </ProtectedRoute>
          </ErrorBoundary>
        </main>
      </div>
      <SessionWarning />
      <LocationGate user={user} />
      {hasPermission('notifications', user) && <NotificationBell refreshKey={refreshKey} setPage={setPage} onViewOrderNumber={goToOrder} onNavigate={goToTab} companyFilter={globalCompanyId} />}
      <GlobalSearch
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        setPage={setPage}
        onViewOrderNumber={goToOrder}
        onViewLedger={goToLedger}
      />
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <AppShell />
    </ToastProvider>
  );
}
