import { useEffect } from "react";
import { Route, Routes } from "react-router-dom";
import LandingPage from "../pages/LandingPage";
import PrivacyPolicyPage from "../pages/PrivacyPolicyPage";
import TermsPage from "../pages/TermsPage";
import HelpPage from "../pages/HelpPage";
import ContactPage from "../pages/ContactPage";
import NotFoundPage from "../pages/NotFoundPage";
import PublicShell from "./PublicShell";
import UniversalAuthPage from "../pages/UniversalAuthPage";
import { PublicThemeProvider } from "./PublicTheme";
import { appUrl } from "./surfaceConfig";
import { resolveLegacyQueueJoinRedirect } from "./legacyQueueJoinRedirect";
import { resolveLegacyEmailRedirect } from "./legacyEmailRedirect";
// Marketing can be built as a standalone surface; keep the first-party shell
// reset and layout rules in this entry rather than relying on the legacy app
// entry to import them.
import "../styles.css";
// Universal auth uses the shared shadcn primitives with the `v:` utility
// prefix; load their utility layer in the standalone Marketing bundle too.
import "../vendor/styles.css";
// Keep the universal auth stylesheet in the Marketing entry chunk. The auth
// route is the public landing surface and must not depend on route discovery
// to load its card, field, OAuth, and responsive layout styles.
import "../pages/universal-auth.css";

function LegacyQueueJoinRedirect() {
  const destination = typeof window === "undefined"
    ? null
    : resolveLegacyQueueJoinRedirect(window.location.href, appUrl("marketing"), appUrl("customer"));
  useEffect(() => {
    if (destination) window.location.replace(destination);
  }, [destination]);
  return destination ? <output>Opening your queue…</output> : <NotFoundPage />;
}

function LegacyEmailRedirect() {
  const destination = typeof window === "undefined" ? null : resolveLegacyEmailRedirect(
    window.location.href, appUrl("marketing"), appUrl("customer"), appUrl("vendor")
  );
  useEffect(() => { if (destination) window.location.replace(destination); }, [destination]);
  return destination ? <output>Opening GetPrio…</output> : <NotFoundPage />;
}

export default function MarketingApp() {
  return <PublicThemeProvider><PublicShell marketing><Routes>
    <Route path="/" element={<LandingPage />} />
    {["/login", "/register", "/register/customer", "/register/vendor"].map(path => <Route key={path} path={path} element={<UniversalAuthPage />} />)}
    <Route path="/privacy-policy" element={<PrivacyPolicyPage />} />
    <Route path="/terms" element={<TermsPage />} />
    <Route path="/help" element={<HelpPage />} />
    <Route path="/contact" element={<ContactPage />} />
    <Route path="/join/:tenantSlug/:locationSlug?" element={<LegacyQueueJoinRedirect />} />
    {["/vendors", "/dashboard", "/account/bookings/:bookingId", "/ticket/:tenantSlug/:locationSlug?"].map(path => <Route key={path} path={path} element={<LegacyEmailRedirect />} />)}
    <Route path="*" element={<NotFoundPage />} />
  </Routes></PublicShell></PublicThemeProvider>;
}
