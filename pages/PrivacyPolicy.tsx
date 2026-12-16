import React from 'react';
import { Shield, Lock, FileText, SlidersHorizontal } from 'lucide-react';
import { Reveal } from '../components/Reveal';
import { COMPANY_NAME, COMPANY_EMAIL } from '../constants';
import { openCookiePreferences } from '../utils/consent';

const PrivacyPolicy: React.FC = () => {
  return (
    <div className="flex-grow flex flex-col bg-slate-50">
      {/* Header */}
      <div className="bg-slate-900 text-white pt-32 pb-20 relative overflow-hidden">
        <div className="absolute inset-0 bg-brand-900/5"></div>
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 text-center relative z-10">
          <Reveal>
            <h1 className="text-4xl font-extrabold mb-4">Privacy Policy</h1>
          </Reveal>
          <Reveal delay={0.1}>
            <p className="text-lg text-slate-300 max-w-2xl mx-auto">
              Transparency about how we collect, use, and protect your data is core to our mission.
            </p>
          </Reveal>
        </div>
      </div>

      <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-16 flex-grow">
        <Reveal delay={0.2}>
          <div className="bg-white p-8 md:p-12 rounded-2xl shadow-sm border border-slate-100">
            <div className="flex items-center gap-2 mb-8 text-brand-600 border-b border-slate-100 pb-6">
              <Shield size={24} />
              <span className="font-bold text-sm uppercase tracking-wide">Data Protection &amp; Privacy</span>
            </div>

            <div className="space-y-8 text-slate-600 leading-relaxed">
              <section>
                <h2 className="text-2xl font-bold text-slate-900 mb-4 flex items-center gap-2">
                  <FileText size={20} className="text-brand-500" /> Introduction
                </h2>
                <p>
                  At {COMPANY_NAME}, we take your privacy seriously. This Privacy Policy explains how we collect, use, disclose, and safeguard your information when you visit our website or use our services. Please read this privacy policy carefully. If you do not agree with the terms of this privacy policy, please do not access the site.
                </p>
              </section>

              <section>
                <h2 className="text-2xl font-bold text-slate-900 mb-4 flex items-center gap-2">
                  <Lock size={20} className="text-brand-500" /> Information We Collect
                </h2>
                <p className="mb-4">
                  We may collect information about you in a variety of ways. The information we may collect on the Site includes:
                </p>
                <ul className="list-disc pl-6 space-y-2">
                  <li><strong>Personal Data:</strong> Personally identifiable information, such as your name, email address, and telephone number, that you voluntarily give to us when you submit an inquiry, apply for training or internship programs, or choose to participate in activities on the Site.</li>
                  <li><strong>Derivative &amp; Technical Data:</strong> Technical information transmitted automatically when you access the Site, such as your IP address, browser type, operating system, access times, and visited page URLs.</li>
                </ul>
              </section>

              <section>
                <h2 className="text-2xl font-bold text-slate-900 mb-4">Cookies, Analytics &amp; Meta Pixel</h2>
                <p className="mb-4">
                  We organize browser storage and third-party measurement technologies into three independent categories. Optional categories remain disabled by default until you actively opt in through our cookie banner or Cookie Preferences settings:
                </p>
                <ul className="list-disc pl-6 space-y-3 mb-4">
                  <li>
                    <strong>Strictly Necessary Storage (Always Active):</strong> Essential for core site operation, security, and storing your consent choices (stored locally in your browser under <code>td_cookie_consent_v1</code>, plus a host-only server-signed <code>HttpOnly</code> consent receipt cookie <code>td_marketing_consent_v1</code> when you save Marketing preferences).
                  </li>
                  <li>
                    <strong>Analytics Cookies (Optional — Disabled by Default):</strong> When you explicitly enable Analytics, we load Google Analytics 4 (GA4) and/or Google Tag Manager to measure site traffic and service interest. Google may receive technical request data (such as IP address, browser details, page URLs, and analytics cookies such as <code>_ga</code>) processed under Google&apos;s privacy terms.
                  </li>
                  <li>
                    <strong>Marketing Cookies — Meta Pixel &amp; Conversions API (Optional — Disabled by Default):</strong> When you explicitly enable Marketing cookies on eligible production domains (<code>techdefends.com</code>, <code>www.techdefends.com</code>, <code>academy.techdefends.com</code>, and the public PHP2Shell landing pages for page-view measurement only), we load the Meta Pixel (<code>fbevents.js</code>) and send deduplicated server-side Meta Conversions API events for approved <strong>PageView</strong>, intentional direct <strong>Contact</strong> (phone/email/WhatsApp click), backend-confirmed <strong>Lead</strong>, and backend-confirmed Academy <strong>SubmitApplication</strong> actions. We do not enable Meta Pixel automatic configuration or Advanced Matching, and we never transmit personal form field values, names, emails, phone numbers, resumes, WhatsApp messages, or scan targets/results to Meta. When Marketing cookies are enabled, Meta Platforms receives standard browser and technical identifiers (such as IP address, user-agent, sanitized canonical page URL, and cookies such as <code>_fbp</code>/<code>_fbc</code>) processed under Meta&apos;s Privacy Policy.
                  </li>
                </ul>
                <p className="mb-4">
                  <strong>Security Scanner &amp; Sensitive Data Exclusions:</strong> Optional Analytics (GA4/GTM) remains disabled across all PHP2Shell Security Check and internship routes. On the approved public PHP2Shell landing pages (<code>php2shell.techdefends.com/</code> and <code>techdefends.com/security-check</code>), only a single sanitized Services <strong>PageView</strong> may be recorded after explicit Marketing consent; scan inputs, submitted target URLs, scan execution APIs, vulnerability findings, and scanner subroutes are never tracked. Sensitive query parameters, hash fragments, and scanner referrers are always excluded.
                </p>
                <p className="mb-4">
                  <strong>Global Privacy Control &amp; Withdrawing Consent:</strong> If your browser sends a Global Privacy Control (GPC) signal, optional Analytics and Marketing categories remain disabled and cannot be overridden. You can change or withdraw your consent at any time using the button below or the &ldquo;Cookie Preferences&rdquo; link in our footer. Withdrawing consent immediately revokes the server consent receipt, stops further optional tracking, attempts to expire applicable first-party cookies on our domain, and reloads the page if optional scripts were previously loaded. Because browsers restrict websites from deleting third-party cookies set on external domains (such as <code>facebook.com</code>), you can also manage or clear third-party cookies directly in your browser settings.
                </p>
                <button
                  type="button"
                  onClick={openCookiePreferences}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-slate-900 hover:bg-brand-600 text-white text-sm font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2"
                >
                  <SlidersHorizontal size={16} aria-hidden="true" />
                  <span>Manage Cookie Preferences</span>
                </button>
              </section>

              <section>
                <h2 className="text-2xl font-bold text-slate-900 mb-4">Use of Your Information</h2>
                <p className="mb-4">
                  Having accurate information about you permits us to provide you with a smooth, efficient, and customized experience. Specifically, we may use information collected about you via the Site to:
                </p>
                <ul className="list-disc pl-6 space-y-2">
                  <li>Respond to your inquiries, service consultations, and training applications.</li>
                  <li>Increase the efficiency, security, and operation of the Site.</li>
                  <li>Monitor and analyze aggregated usage trends when you have enabled Analytics cookies.</li>
                  <li>Measure ad campaign landing page views on eligible domains when you have enabled Marketing cookies.</li>
                  <li>Protect against fraudulent activity and maintain website security.</li>
                </ul>
              </section>

              <section>
                <h2 className="text-2xl font-bold text-slate-900 mb-4">Contact Us</h2>
                <p>
                  If you have questions or comments about this Privacy Policy, please contact us at:
                </p>
                <p className="mt-2 font-semibold text-brand-600">
                  {COMPANY_EMAIL}
                </p>
              </section>
            </div>

            <div className="mt-12 pt-8 border-t border-slate-100 text-sm text-slate-400 italic text-center">
              Last updated: {new Date().toLocaleDateString()}
            </div>
          </div>
        </Reveal>
      </div>
    </div>
  );
};

export default PrivacyPolicy;