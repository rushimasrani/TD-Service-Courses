import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { BrowserRouter, Routes, Route, useLocation, Navigate } from 'react-router-dom';
import Navbar from './components/Navbar';
import Footer from './components/Footer';
import Home from './pages/Home';
import About from './pages/About';
import Contact from './pages/Contact';
import Careers from './pages/Careers';
import ServiceDetail from './pages/ServiceDetail';

import VaptService from './pages/services/Vapt';
import ManagedSocService from './pages/services/ManagedSoc';
import Microsoft365Service from './pages/services/Microsoft365';
import NetworkSecurityService from './pages/services/NetworkSecurity';

import CourseDetail from './pages/CourseDetail';

import CaseStudies from './pages/CaseStudies';
import CaseStudyDetail from './pages/CaseStudyDetail';
import Resources from './pages/Resources';
import ResourceDetail from './pages/ResourceDetail';

import PrivacyPolicy from './pages/PrivacyPolicy';
import Trainings from './pages/Trainings';
import InternshipApplication from './pages/InternshipApplication';
import SecurityCheck from './pages/SecurityCheck';

import FinancialServices from './pages/industries/FinancialServices';
import CAFirms from './pages/industries/CAFirms';
import ITCompanies from './pages/industries/ITCompanies';
import SmesStartups from './pages/industries/SmesStartups';
import Healthcare from './pages/industries/Healthcare';

import ChatWidget from './components/ChatWidget';
import WhatsAppButton from './components/WhatsAppButton';
import CookieConsentBanner from './components/CookieConsentBanner';
import { isAcademyDomain, isScannerDomain } from './utils/domain';
import {
  ConsentPreferences,
  ServerConsentSyncStatus,
  getConsentPreferences,
  getServerMarketingConsentStatus,
  isGlobalPrivacyControlEnabled,
  refreshServerConsentStatus,
  subscribeConsent,
  subscribeServerConsentSync,
} from './utils/consent';
import { isAnalyticsLoadedInDocument, syncAnalyticsConsent } from './utils/analytics';
import {
  SERVICES_META_PIXEL_ID,
  getInitializedMetaPixelId,
  hasSensitiveHashFragment,
  hasSensitiveQueryParams,
  isApprovedScannerLandingRoute,
  isExcludedScannerRoute,
  isMetaPixelLoadedInDocument,
  isScannerContext,
  isSensitiveMetaTrackingContext,
  isSensitiveTrackingContext,
  revokeMetaPixel,
  syncAndTrackMetaPageView,
} from './utils/metaPixel';

const ScrollToTop = () => {
  const { pathname, search } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname, search]);
  return null;
};

const IsolatedScannerGuard: React.FC = () => {
  const location = useLocation();
  const hostname = typeof window !== 'undefined' ? window.location.hostname : '';

  const isApprovedLanding =
    isApprovedScannerLandingRoute(hostname, location.pathname, location.search) &&
    !hasSensitiveQueryParams(location.search) &&
    !hasSensitiveHashFragment(location.hash);

  const loadedMetaId = getInitializedMetaPixelId();
  const analyticsLoaded = isAnalyticsLoadedInDocument();
  const disallowedMetaLoaded = isApprovedLanding
    ? Boolean(loadedMetaId && loadedMetaId !== SERVICES_META_PIXEL_ID)
    : isMetaPixelLoadedInDocument();

  // Always evict GA4/GTM Analytics on any scanner route, and evict Meta Pixel on any
  // excluded scanner route or if a non-Services Pixel was ever loaded in memory.
  const needsCleanIsolation = analyticsLoaded || disallowedMetaLoaded;

  useLayoutEffect(() => {
    if (!needsCleanIsolation || typeof window === 'undefined') return;
    const host = window.location.hostname;
    const consent = getConsentPreferences();
    if (disallowedMetaLoaded) {
      revokeMetaPixel(host, { triggerReloadIfLoaded: false });
    }
    syncAnalyticsConsent(consent, {
      hostname: host,
      pathname: window.location.pathname,
      search: window.location.search,
      hash: window.location.hash,
      referrer: typeof document !== 'undefined' ? document.referrer : '',
    });
    window.location.replace(window.location.href);
  }, [needsCleanIsolation, disallowedMetaLoaded]);

  if (needsCleanIsolation) {
    return (
      <div className="flex-grow flex items-center justify-center bg-slate-50 text-slate-600 text-sm py-24">
        Loading isolated security check environment...
      </div>
    );
  }

  return <SecurityCheck />;
};

const TrackingController: React.FC = () => {
  const location = useLocation();
  const [consent, setConsent] = useState<ConsentPreferences>(() => getConsentPreferences());
  const [serverConsentStatus, setServerConsentStatus] = useState<ServerConsentSyncStatus>(() =>
    getServerMarketingConsentStatus()
  );
  const prevConsentRef = useRef<ConsentPreferences>(consent);
  const bootCheckedRef = useRef<boolean>(false);

  useEffect(() => {
    const unsubConsent = subscribeConsent((next) => {
      setConsent(next);
    });
    const unsubServer = subscribeServerConsentSync((status) => {
      setServerConsentStatus(status);
    });

    // For returning visitors who previously saved Marketing consent in localStorage,
    // verify the host-only HttpOnly server consent receipt before unlocking Meta tracking.
    if (!bootCheckedRef.current) {
      bootCheckedRef.current = true;
      const initial = getConsentPreferences();
      if (
        initial.status === 'decided' &&
        initial.marketing === true &&
        !isGlobalPrivacyControlEnabled()
      ) {
        void refreshServerConsentStatus();
      }
    }

    return () => {
      unsubConsent();
      unsubServer();
    };
  }, []);

  // Guard against browser history restoration (bfcache pageshow) and Back/Forward (popstate)
  // landing on an excluded scanner or sensitive context while disallowed tracking scripts are in memory.
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const enforceHistoryIsolationBoundary = () => {
      const hostname = window.location.hostname;
      const pathname = window.location.pathname;
      const search = window.location.search;
      const hash = window.location.hash;
      const referrer = typeof document !== 'undefined' ? document.referrer : '';

      const isScanner = isScannerContext(hostname, pathname, search);
      const isExcludedScanner = isExcludedScannerRoute(hostname, pathname, search);
      const isSensitiveForAnalytics = isSensitiveTrackingContext({ hostname, pathname, search, hash, referrer });
      const isSensitiveForMeta = isSensitiveMetaTrackingContext({ hostname, pathname, search, hash, referrer });

      const loadedMetaId = getInitializedMetaPixelId();
      const metaMustEvict =
        (isExcludedScanner || isSensitiveForMeta) && isMetaPixelLoadedInDocument() ||
        (isScanner && Boolean(loadedMetaId && loadedMetaId !== SERVICES_META_PIXEL_ID));
      const analyticsMustEvict =
        (isScanner || isSensitiveForAnalytics) && isAnalyticsLoadedInDocument();

      if (metaMustEvict || analyticsMustEvict) {
        if (metaMustEvict) {
          revokeMetaPixel(hostname, { triggerReloadIfLoaded: false });
        }
        syncAnalyticsConsent(getConsentPreferences(), { hostname, pathname, search, hash, referrer });
        window.location.replace(window.location.href);
      }
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        enforceHistoryIsolationBoundary();
      }
    };

    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('popstate', enforceHistoryIsolationBoundary);
    return () => {
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('popstate', enforceHistoryIsolationBoundary);
    };
  }, []);

  // Run isolation & tracking synchronization before paint via useLayoutEffect so
  // excluded scanner or sensitive URLs never remain interactive alongside disallowed tracking scripts.
  useLayoutEffect(() => {
    if (typeof window === 'undefined') return;

    const hostname = window.location.hostname;
    const pathname = location.pathname;
    const search = location.search;
    const hash = location.hash;
    const referrer = typeof document !== 'undefined' ? document.referrer : '';

    const prevConsent = prevConsentRef.current;
    const marketingWithdrawn = prevConsent.marketing && !consent.marketing;
    const analyticsWithdrawn = prevConsent.analytics && !consent.analytics;
    prevConsentRef.current = consent;

    const isScanner = isScannerContext(hostname, pathname, search);
    const isExcludedScanner = isExcludedScannerRoute(hostname, pathname, search);
    const isSensitiveForAnalytics = isSensitiveTrackingContext({ hostname, pathname, search, hash, referrer });
    const isSensitiveForMeta = isSensitiveMetaTrackingContext({ hostname, pathname, search, hash, referrer });

    // Strict Analytics isolation on all scanner routes & sensitive routes (including /trainings/internship)
    if (isScanner || isSensitiveForAnalytics) {
      const analyticsWasLoaded = isAnalyticsLoadedInDocument();
      syncAnalyticsConsent(consent, { hostname, pathname, search, hash, referrer });
      if (analyticsWasLoaded) {
        if (isExcludedScanner || isSensitiveForMeta) {
          revokeMetaPixel(hostname, { triggerReloadIfLoaded: false });
        }
        window.location.replace(window.location.href);
        return;
      }
    }

    // Strict Meta isolation on excluded scanner subroutes & sensitive contexts
    if (isExcludedScanner || isSensitiveForMeta) {
      const metaWasLoaded = isMetaPixelLoadedInDocument();
      revokeMetaPixel(hostname, { triggerReloadIfLoaded: false });
      if (metaWasLoaded) {
        window.location.replace(window.location.href);
      }
      return;
    }

    // Handle explicit withdrawal transitions cleanly (evict loaded third-party scripts)
    if (marketingWithdrawn) {
      const { reloaded } = revokeMetaPixel(hostname, { triggerReloadIfLoaded: true });
      if (reloaded) {
        syncAnalyticsConsent(consent, { hostname, pathname, search, hash, referrer });
        return;
      }
    }

    if (analyticsWithdrawn) {
      const analyticsWasLoaded = isAnalyticsLoadedInDocument();
      syncAnalyticsConsent(consent, { hostname, pathname, search, hash, referrer });
      if (analyticsWasLoaded) {
        window.location.replace(window.location.href);
        return;
      }
    }

    // Synchronize GA4 / GTM according to Analytics consent (never active on scanner/sensitive routes)
    syncAnalyticsConsent(consent, { hostname, pathname, search, hash, referrer });

    // Synchronize Meta Pixel + CAPI PageView only when both client consent AND server receipt are verified
    syncAndTrackMetaPageView(
      { hostname, pathname, search, hash, referrer },
      consent,
      { serverConsentVerified: serverConsentStatus === 'verified' }
    );
  }, [location.pathname, location.search, location.hash, consent, serverConsentStatus]);

  return null;
};

const RootRouteElement: React.FC = () => {
  const location = useLocation();
  const isAcademy = isAcademyDomain(location.search);
  const isScanner = isScannerDomain(location.search);

  if (isScanner) {
    return <IsolatedScannerGuard />;
  }
  if (isAcademy) {
    return <Trainings />;
  }
  return <Home />;
};

const App: React.FC = () => {
  return (
    <BrowserRouter>
      <ScrollToTop />
      <TrackingController />
      <div className="flex flex-col min-h-screen">
        <Navbar />
        <main className="flex-grow flex flex-col">
          <Routes>
            {/* On Scanner subdomain (php2shell.techdefends.com or ?subdomain=php2shell), root serves Security Check */}
            {/* On Academy subdomain (academy.techdefends.com or ?subdomain=academy), root serves Training Hub */}
            {/* On Main corporate domain, root serves Home */}
            <Route path="/" element={<RootRouteElement />} />
            
            <Route path="/trainings/internship" element={<InternshipApplication />} />
            <Route path="/internship" element={<Navigate to="/trainings/internship" replace />} />
            <Route path="/trainings" element={<Trainings />} />
            <Route path="/courses" element={<Trainings />} />
            <Route path="/courses/:slug" element={<CourseDetail />} />

            <Route path="/about" element={<About />} />

            {/* Industries */}
            <Route path="/industries/financial-services" element={<FinancialServices />} />
            <Route path="/industries/ca-accounting-firms" element={<CAFirms />} />
            <Route path="/industries/it-companies" element={<ITCompanies />} />
            <Route path="/industries/smes-startups" element={<SmesStartups />} />
            <Route path="/industries/healthcare" element={<Healthcare />} />

            <Route path="/contact" element={<Contact />} />
            <Route path="/careers" element={<Careers />} />
            
            <Route path="/services/vapt" element={<VaptService />} />
            <Route path="/services/managed-soc" element={<ManagedSocService />} />
            <Route path="/services/microsoft-365" element={<Microsoft365Service />} />
            <Route path="/services/network-security" element={<NetworkSecurityService />} />
            <Route path="/services/:slug" element={<ServiceDetail />} />
            
            {/* Case Studies & Resources */}
            <Route path="/case-studies" element={<CaseStudies />} />
            <Route path="/case-studies/:slug" element={<CaseStudyDetail />} />
            <Route path="/resources" element={<Resources />} />
            <Route path="/resources/:slug" element={<ResourceDetail />} />
            <Route path="/security-check" element={<IsolatedScannerGuard />} />

            <Route path="/privacy-policy" element={<PrivacyPolicy />} />
          </Routes>
        </main>
        <Footer />
        <CookieConsentBanner />
        <WhatsAppButton />
        <ChatWidget />
      </div>
    </BrowserRouter>
  );
};

export default App;