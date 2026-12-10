import { Routes, Route, Navigate, Outlet, useLocation } from "react-router-dom";
import { lazy, Suspense, useEffect } from "react";
import { Toaster } from "sonner";
import { ThemeProvider } from "./contexts/ThemeContext";
import { LanguageProvider } from "./contexts/LanguageContext";
import { useAuth } from "./hooks/useAuth";
import { clearReturnTo, peekReturnTo, saveReturnTo } from "./services/return-to";
import { PageLoader } from "./components/ui";
import Layout from "./components/Layout";
import Login from "./pages/Login";
import SetupGate from "./components/SetupGate";
import AuthStuckGuard from "./components/AuthStuckGuard";
import Dashboard from "./pages/Dashboard";
import Machines from "./pages/Machines";
import MachineEnroll from "./pages/MachineEnroll";

// Lazy: heavy pages (>500 LOC or Recharts/diagrams) — benefit the most
// from code-splitting and aren't on the critical path of the first render.
const MachineDetail = lazy(() => import("./pages/MachineDetail"));
const Docs = lazy(() => import("./pages/Docs"));
const AlertCreate = lazy(() => import("./pages/AlertCreate"));
const AuditLog = lazy(() => import("./pages/AuditLog"));
const Containers = lazy(() => import("./pages/Containers"));
const Compare = lazy(() => import("./pages/Compare"));
const SecurityFleet = lazy(() => import("./pages/SecurityFleet"));
const Alerts = lazy(() => import("./pages/Alerts"));
const Settings = lazy(() => import("./pages/Settings"));
const Account = lazy(() => import("./pages/Account"));

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    // BUGS-R0 — never a spinner without a way out (F5 waiting on Keycloak).
    return (
      <AuthStuckGuard awaitingAuth>
        <PageLoader />
      </AuthStuckGuard>
    );
  }

  if (!isAuthenticated) {
    // BUGS-R0 1b — come back here after signing in (idempotent write).
    saveReturnTo(location, sessionStorage);
    return <Navigate to="/login" replace />;
  }

  return <>{children}</>;
}

// BUGS-R0 1b — once authenticated, /login goes back to the remembered page
// (F5 with Keycloak, kc.login() after an expired session, local login after a
// 401), "/" otherwise. Read during render (same value on StrictMode's double
// render), cleared after the commit.
function AfterLogin() {
  const to = peekReturnTo(sessionStorage);
  useEffect(() => {
    clearReturnTo(sessionStorage);
  }, []);
  return <Navigate to={to} replace />;
}

export default function App() {
  const { isAuthenticated } = useAuth();

  return (
    <LanguageProvider>
    <ThemeProvider>
    <Toaster
      position="top-right"
      theme="system"
      richColors
      closeButton
      toastOptions={{
        classNames: {
          toast: "!bg-card !border-border !text-foreground",
        },
      }}
    />
    {/* INSTALL-2c: first-admin setup screen while the backend reports needsSetup */}
    <SetupGate>
    <Routes>
      <Route
        path="/login"
        element={
          isAuthenticated ? <AfterLogin /> : <Login />
        }
      />
      <Route
        element={
          <ProtectedRoute>
            <Layout />
          </ProtectedRoute>
        }
      >
        {/* Eager routes: critical on first render */}
        <Route path="/" element={<Dashboard />} />
        <Route path="/machines" element={<Machines />} />
        <Route path="/machines/new" element={<MachineEnroll />} />
        <Route path="/machines/:id/enroll" element={<MachineEnroll />} />

        {/* Lazy routes: a single <Suspense> via Outlet to share the fallback */}
        <Route element={<Suspense fallback={<PageLoader />}><Outlet /></Suspense>}>
          <Route path="/machines/:id" element={<MachineDetail />} />
          <Route path="/alerts" element={<Alerts />} />
          <Route path="/alerts/new" element={<AlertCreate />} />
          <Route path="/alerts/:id/edit" element={<AlertCreate />} />
          <Route path="/audit" element={<AuditLog />} />
          <Route path="/containers" element={<Containers />} />
          <Route path="/compare" element={<Compare />} />
          <Route path="/security" element={<SecurityFleet />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/account" element={<Account />} />
          <Route path="/docs" element={<Docs />} />
        </Route>
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
    </SetupGate>
    </ThemeProvider>
    </LanguageProvider>
  );
}
