import React, { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Shield, SlidersHorizontal, X } from 'lucide-react';
import {
  ConsentPreferences,
  acceptAllConsent,
  getConsentPreferences,
  isGlobalPrivacyControlEnabled,
  rejectAllConsent,
  saveCustomConsent,
  subscribeConsent,
  subscribeCookiePreferencesModal,
  syncConsentPreferencesWithServer,
} from '../utils/consent';
import { isExcludedScannerRoute } from '../utils/metaPixel';

const CookieConsentBanner: React.FC = () => {
  const location = useLocation();
  const [consent, setConsent] = useState<ConsentPreferences>(() => getConsentPreferences());
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [analyticsDraft, setAnalyticsDraft] = useState<boolean>(false);
  const [marketingDraft, setMarketingDraft] = useState<boolean>(false);

  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
  const isExcludedScanner = isExcludedScannerRoute(hostname, location.pathname, location.search);
  const gpcEnabled = isGlobalPrivacyControlEnabled();

  useEffect(() => {
    const unsubscribeConsent = subscribeConsent((next) => {
      setConsent(next);
    });

    const unsubscribeModal = subscribeCookiePreferencesModal(() => {
      const latest = getConsentPreferences();
      setConsent(latest);
      setAnalyticsDraft(latest.status === 'decided' ? latest.analytics : false);
      setMarketingDraft(latest.status === 'decided' ? latest.marketing : false);
      if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
        previousFocusRef.current = document.activeElement;
      }
      setIsModalOpen(true);
    });

    return () => {
      unsubscribeConsent();
      unsubscribeModal();
    };
  }, []);

  // Close modal cleanly if navigating onto an excluded scanner context
  useEffect(() => {
    if (isExcludedScanner && isModalOpen) {
      setIsModalOpen(false);
    }
  }, [isExcludedScanner, isModalOpen]);

  // Keyboard Escape handling & focus trapping for the Preferences modal
  useEffect(() => {
    if (!isModalOpen) return;

    const focusTimer = window.setTimeout(() => {
      closeButtonRef.current?.focus();
    }, 0);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setIsModalOpen(false);
        previousFocusRef.current?.focus();
        return;
      }

      if (event.key === 'Tab' && modalRef.current) {
        const focusable = modalRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
        );
        if (focusable.length === 0) return;

        const first = focusable[0];
        const last = focusable[focusable.length - 1];

        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isModalOpen]);

  if (isExcludedScanner) {
    return null;
  }

  const openModal = () => {
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      previousFocusRef.current = document.activeElement;
    }
    setAnalyticsDraft(consent.status === 'decided' ? consent.analytics : false);
    setMarketingDraft(consent.status === 'decided' ? consent.marketing : false);
    setIsModalOpen(true);
  };

  const closeModal = () => {
    setIsModalOpen(false);
    previousFocusRef.current?.focus();
  };

  const handleAcceptAll = () => {
    const saved = acceptAllConsent();
    setIsModalOpen(false);
    void syncConsentPreferencesWithServer(saved);
  };

  const handleRejectAll = () => {
    const saved = rejectAllConsent();
    setIsModalOpen(false);
    void syncConsentPreferencesWithServer(saved);
  };

  const handleSavePreferences = (e: React.FormEvent) => {
    e.preventDefault();
    const saved = saveCustomConsent({
      analytics: analyticsDraft,
      marketing: marketingDraft,
    });
    setIsModalOpen(false);
    previousFocusRef.current?.focus();
    void syncConsentPreferencesWithServer(saved);
  };

  const showBanner = !isModalOpen && consent.status === 'undecided';

  return (
    <>
      {showBanner && (
        <aside
          role="region"
          aria-label="Cookie consent"
          data-testid="cookie-consent-banner"
          className="fixed bottom-24 left-3 right-3 md:bottom-6 md:left-24 md:right-24 md:mx-auto md:max-w-4xl z-40 bg-white border border-slate-200 rounded-2xl shadow-2xl p-4 sm:p-5 text-slate-800"
        >
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 p-2 rounded-lg bg-brand-50 text-brand-600 flex-shrink-0">
                <Shield size={18} aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-semibold text-slate-900">
                  Your Privacy &amp; Cookie Choices
                </p>
                <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
                  We use strictly necessary storage to run this website and optional Analytics and
                  Marketing measurement (Meta Pixel and Conversions API on eligible domains) only if
                  you opt in. Read our{' '}
                  <Link
                    to="/privacy-policy"
                    className="text-brand-600 hover:text-brand-700 underline font-medium"
                  >
                    Privacy Policy
                  </Link>
                  .
                </p>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 flex-shrink-0">
              <button
                type="button"
                onClick={openModal}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs sm:text-sm font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2"
              >
                <SlidersHorizontal size={14} aria-hidden="true" />
                <span>Customize Preferences</span>
              </button>
              <button
                type="button"
                onClick={handleRejectAll}
                className="inline-flex items-center justify-center px-4 py-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-slate-900 focus:ring-offset-2"
              >
                Reject All
              </button>
              <button
                type="button"
                onClick={handleAcceptAll}
                className="inline-flex items-center justify-center px-4 py-2.5 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-xs sm:text-sm font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2"
              >
                Accept All
              </button>
            </div>
          </div>
        </aside>
      )}

      {isModalOpen && (
        <div
          className="fixed inset-0 z-[60] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              closeModal();
            }
          }}
        >
          <div
            ref={modalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="cookie-preferences-title"
            data-testid="cookie-preferences-modal"
            className="w-full max-w-xl bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden max-h-[90vh] flex flex-col"
          >
            {/* Header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
              <div className="flex items-center gap-2.5">
                <Shield size={20} className="text-brand-600" aria-hidden="true" />
                <h2 id="cookie-preferences-title" className="text-lg font-bold text-slate-900">
                  Cookie Preferences
                </h2>
              </div>
              <button
                ref={closeButtonRef}
                type="button"
                onClick={closeModal}
                aria-label="Close cookie preferences"
                className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-200/70 transition-colors focus:outline-none focus:ring-2 focus:ring-brand-500"
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>

            {/* Body */}
            <form onSubmit={handleSavePreferences} className="overflow-y-auto flex-1 flex flex-col">
              <div className="p-6 space-y-4">
                <p className="text-sm text-slate-600 leading-relaxed">
                  Manage your privacy preferences below. Optional categories remain off unless you
                  explicitly enable them. You can update or withdraw consent at any time. See our{' '}
                  <Link
                    to="/privacy-policy"
                    onClick={() => setIsModalOpen(false)}
                    className="text-brand-600 hover:text-brand-700 underline font-medium"
                  >
                    Privacy Policy
                  </Link>{' '}
                  for details.
                </p>

                {gpcEnabled && (
                  <div className="rounded-lg bg-slate-100 border border-slate-200 px-3.5 py-2.5 text-xs text-slate-700">
                    Global Privacy Control (GPC) is active in your browser. Optional Analytics and
                    Marketing tracking remain disabled while GPC is enabled.
                  </div>
                )}

                {/* Strictly Necessary */}
                <div className="rounded-xl border border-slate-200 p-4 bg-slate-50/70">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <p className="text-sm font-semibold text-slate-900">Strictly Necessary</p>
                      <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                        Essential for core website navigation, security, and remembering your
                        privacy preferences. Cannot be disabled.
                      </p>
                    </div>
                    <span className="inline-flex items-center px-2.5 py-1 rounded-md text-xs font-semibold bg-slate-200 text-slate-700 flex-shrink-0">
                      Always Active
                    </span>
                  </div>
                </div>

                {/* Analytics */}
                <label
                  htmlFor="cookie-toggle-analytics"
                  className={`block rounded-xl border border-slate-200 p-4 transition-colors ${
                    gpcEnabled ? 'bg-slate-50/70 opacity-75 cursor-not-allowed' : 'hover:border-slate-300 cursor-pointer'
                  }`}
                >
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <span className="text-sm font-semibold text-slate-900 block">
                        Analytics Cookies
                      </span>
                      <span className="text-xs text-slate-600 mt-1 block leading-relaxed">
                        Helps us understand website traffic and service interest using Google
                        Analytics (GA4) / Google Tag Manager. Disabled by default.
                      </span>
                    </div>
                    <div className="flex items-center flex-shrink-0 pt-0.5">
                      <input
                        id="cookie-toggle-analytics"
                        type="checkbox"
                        checked={gpcEnabled ? false : analyticsDraft}
                        disabled={gpcEnabled}
                        onChange={(e) => setAnalyticsDraft(e.target.checked)}
                        className="h-5 w-5 rounded border-slate-300 text-brand-600 focus:ring-brand-500 cursor-pointer accent-brand-600 disabled:cursor-not-allowed"
                      />
                    </div>
                  </div>
                </label>

                {/* Marketing */}
                <label
                  htmlFor="cookie-toggle-marketing"
                  className={`block rounded-xl border border-slate-200 p-4 transition-colors ${
                    gpcEnabled ? 'bg-slate-50/70 opacity-75 cursor-not-allowed' : 'hover:border-slate-300 cursor-pointer'
                  }`}
                >
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <span className="text-sm font-semibold text-slate-900 block">
                        Marketing Cookies
                      </span>
                      <span className="text-xs text-slate-600 mt-1 block leading-relaxed">
                        Enables Meta Pixel and Conversions API measurement (page views, direct
                        contact actions, and confirmed enquiries/applications) on eligible
                        TechDefends and Academy pages. Disabled by default; never sends personal
                        form fields, resumes, or PHP2Shell scan targets or results.
                      </span>
                    </div>
                    <div className="flex items-center flex-shrink-0 pt-0.5">
                      <input
                        id="cookie-toggle-marketing"
                        type="checkbox"
                        checked={gpcEnabled ? false : marketingDraft}
                        disabled={gpcEnabled}
                        onChange={(e) => setMarketingDraft(e.target.checked)}
                        className="h-5 w-5 rounded border-slate-300 text-brand-600 focus:ring-brand-500 cursor-pointer accent-brand-600 disabled:cursor-not-allowed"
                      />
                    </div>
                  </div>
                </label>
              </div>

              {/* Footer Actions */}
              <div className="px-6 py-4 border-t border-slate-200 bg-slate-50 flex flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-2.5">
                <div className="flex flex-col sm:flex-row gap-2.5">
                  <button
                    type="button"
                    onClick={handleRejectAll}
                    className="px-4 py-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-slate-900 focus:ring-offset-2"
                  >
                    Reject All
                  </button>
                  {!gpcEnabled && (
                    <button
                      type="button"
                      onClick={handleAcceptAll}
                      className="px-4 py-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-900 text-sm font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2"
                    >
                      Accept All
                    </button>
                  )}
                </div>
                <button
                  type="submit"
                  className="px-5 py-2.5 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-sm font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2"
                >
                  Save Preferences
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
};

export default CookieConsentBanner;
