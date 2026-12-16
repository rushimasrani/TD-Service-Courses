import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Mail, Phone, MapPin, Linkedin, Youtube, Instagram, ExternalLink } from 'lucide-react';
import { COMPANY_ADDRESS, COMPANY_EMAIL, COMPANY_PHONE, SERVICES } from '../constants';
import Logo from './Logo';
import { isAcademyDomain, CrossDomainLink } from '../utils/domain';
import { openCookiePreferences } from '../utils/consent';
import { isExcludedScannerRoute, trackMetaContactAction } from '../utils/metaPixel';

const XIcon: React.FC<{ size?: number; className?: string }> = ({ size = 18, className = "" }) => (
  <svg 
    width={size} 
    height={size} 
    viewBox="0 0 24 24" 
    fill="currentColor" 
    className={className} 
    aria-hidden="true"
  >
    <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
  </svg>
);

const Footer: React.FC = () => {
  const currentYear = new Date().getFullYear();
  const location = useLocation();
  const isAcademy = isAcademyDomain(location.search);
  const isExcludedScanner =
    typeof window !== 'undefined'
      ? isExcludedScannerRoute(window.location.hostname, location.pathname, location.search)
      : false;

  return (
    <footer className="bg-slate-900 text-white pt-16 pb-8 border-t border-slate-800">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-12 mb-12">
          
          {/* Brand Info */}
          <div className="space-y-6">
            <Link to="/" className="flex items-center gap-3 group" aria-label={isAcademy ? "TechDefends Academy Home" : "TechDefends Home"}>
              <div className="transition-transform duration-300 group-hover:scale-105">
                <Logo size={44} className="rounded-xl shadow-md p-1 border border-slate-700/60" />
              </div>
              <div className="flex flex-col">
                <div className="flex items-center gap-1.5">
                  <span className="text-2xl font-bold leading-none text-white">
                    Tech<span className="text-brand-500">Defends</span>
                  </span>
                  {isAcademy && (
                    <span className="text-[9px] font-extrabold uppercase tracking-wider text-brand-400 px-1 py-0.5 bg-brand-950/80 rounded border border-brand-800">
                      Academy
                    </span>
                  )}
                </div>
                <span className="text-[0.55rem] sm:text-[0.65rem] font-medium tracking-widest uppercase mt-1 text-slate-400 group-hover:text-brand-400 transition-colors">
                  {isAcademy ? "Cybersecurity & IT Training Hub" : "Secure Today, Scale Tomorrow"}
                </span>
              </div>
            </Link>

            <p className="text-slate-400 text-sm leading-relaxed">
              Global leader in cybersecurity and managed IT services. We protect your digital assets so you can focus on growth.
            </p>
            
            <div className="flex space-x-4">
              <a 
                href="https://www.linkedin.com/company/techdefends/" 
                target="_blank" 
                rel="noopener noreferrer" 
                aria-label="LinkedIn"
                className="text-slate-400 hover:text-brand-500 transition-colors bg-slate-800 hover:bg-slate-700/80 p-2 rounded-full focus:outline-none focus:ring-2 focus:ring-brand-500/50"
              >
                <Linkedin size={18} />
              </a>
              <a 
                href="https://x.com/techdefends" 
                target="_blank" 
                rel="noopener noreferrer" 
                aria-label="X"
                className="text-slate-400 hover:text-brand-500 transition-colors bg-slate-800 hover:bg-slate-700/80 p-2 rounded-full focus:outline-none focus:ring-2 focus:ring-brand-500/50"
              >
                <XIcon size={18} />
              </a>
              <a 
                href="https://youtube.com/@techdefendsacademy?si=-WX23BF05pyRxoAf" 
                target="_blank" 
                rel="noopener noreferrer" 
                aria-label="YouTube"
                className="text-slate-400 hover:text-brand-500 transition-colors bg-slate-800 hover:bg-slate-700/80 p-2 rounded-full focus:outline-none focus:ring-2 focus:ring-brand-500/50"
              >
                <Youtube size={18} />
              </a>
              <a 
                href="https://www.instagram.com/techdefends?vrfl=cTU3bDU5NG95ZHc4" 
                target="_blank" 
                rel="noopener noreferrer" 
                aria-label="Instagram"
                className="text-slate-400 hover:text-brand-500 transition-colors bg-slate-800 hover:bg-slate-700/80 p-2 rounded-full focus:outline-none focus:ring-2 focus:ring-brand-500/50"
              >
                <Instagram size={18} />
              </a>
            </div>
          </div>

          
          {/* Industries */}
          <div>
            <h3 className="text-lg font-semibold mb-6 border-b border-brand-900 pb-2 inline-block">Industries</h3>
            <ul className="space-y-3">
              <li><Link to="/industries/financial-services" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Financial Services</Link></li>
              <li><Link to="/industries/ca-accounting-firms" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">CA & Accounting Firms</Link></li>
              <li><Link to="/industries/it-companies" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">IT Companies & MSPs</Link></li>
              <li><Link to="/industries/smes-startups" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">SMEs & Startups</Link></li>
              <li><Link to="/industries/healthcare" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Healthcare</Link></li>
            </ul>
          </div>

          {/* Quick Links */}
          <div>
            <h3 className="text-lg font-semibold mb-6 border-b border-brand-900 pb-2 inline-block">Quick Links</h3>
            <ul className="space-y-3">
              {isAcademy ? (
                <>
                  <li><Link to="/" className="text-slate-400 hover:text-brand-500 text-sm transition-colors font-medium text-white">Training Hub</Link></li>
                  <li><Link to="/trainings" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">All Programs</Link></li>
                  <li><Link to="/trainings/internship" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Internship Application</Link></li>
                  <li>
                    <CrossDomainLink to="/" targetDomain="main" className="text-slate-400 hover:text-brand-500 text-sm transition-colors flex items-center gap-1.5">
                      <span>TechDefends Corporate</span>
                      <ExternalLink size={12} className="text-slate-500" />
                    </CrossDomainLink>
                  </li>
                  <li><CrossDomainLink to="/about" targetDomain="main" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">About TechDefends</CrossDomainLink></li>
                  <li><CrossDomainLink to="/contact" targetDomain="main" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Contact Us</CrossDomainLink></li>
                  <li><Link to="/privacy-policy" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Privacy Policy</Link></li>
                  {!isExcludedScanner && (
                    <li>
                      <button
                        type="button"
                        onClick={openCookiePreferences}
                        className="text-slate-400 hover:text-brand-500 text-sm transition-colors text-left"
                      >
                        Cookie Preferences
                      </button>
                    </li>
                  )}
                </>
              ) : (
                <>
                  <li><Link to="/" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Home</Link></li>
                  <li><Link to="/about" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">About Us</Link></li>
                  <li><CrossDomainLink to="/trainings" targetDomain="academy" className="text-brand-400 hover:text-brand-300 text-sm transition-colors font-medium flex items-center gap-1.5"><span>TechDefends Academy</span><ExternalLink size={12} /></CrossDomainLink></li>
                  <li><CrossDomainLink to="/trainings/internship" targetDomain="academy" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Internship Program</CrossDomainLink></li>
                  <li><Link to="/case-studies" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Case Studies</Link></li>
                  <li><Link to="/resources" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Resources</Link></li>
                  <li><Link to="/careers" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Careers</Link></li>
                  <li><Link to="/contact" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Contact Us</Link></li>
                  <li><a href="/security-check" rel="noreferrer" className="text-brand-400 hover:text-brand-300 text-sm transition-colors font-semibold flex items-center gap-1.5"><span>Free Security Check</span><ExternalLink size={12} /></a></li>
                  <li><Link to="/privacy-policy" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Privacy Policy</Link></li>
                  {!isExcludedScanner && (
                    <li>
                      <button
                        type="button"
                        onClick={openCookiePreferences}
                        className="text-slate-400 hover:text-brand-500 text-sm transition-colors text-left"
                      >
                        Cookie Preferences
                      </button>
                    </li>
                  )}
                </>
              )}
            </ul>
          </div>

          {/* Services / Programs */}
          <div>
            <h3 className="text-lg font-semibold mb-6 border-b border-brand-900 pb-2 inline-block">
              {isAcademy ? "Top Programs" : "Core Services"}
            </h3>
            <ul className="space-y-3">
              {isAcademy ? (
                <>
                  <li><Link to="/courses/aws-solution-architect" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">AWS Solution Architect</Link></li>
                  <li><Link to="/courses/elite-offensive-security" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Ethical Hacking & VAPT</Link></li>
                  <li><Link to="/courses/devops-master-program" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Cloud & DevOps Master</Link></li>
                  <li><Link to="/courses/soc-monitoring-incident-response" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">SOC Monitoring & IR</Link></li>
                  <li><Link to="/courses/network-engineering-diploma" className="text-slate-400 hover:text-brand-500 text-sm transition-colors">Network Engineering</Link></li>
                </>
              ) : (
                SERVICES.slice(0, 5).map(service => (
                  <li key={service.id}>
                    <Link to={`/services/${service.id}`} className="text-slate-400 hover:text-brand-500 text-sm transition-colors">
                      {service.title}
                    </Link>
                  </li>
                ))
              )}
            </ul>
          </div>

          {/* Contact Info */}
          <div>
            <h3 className="text-lg font-semibold mb-6 border-b border-brand-900 pb-2 inline-block">Contact Info</h3>
            <ul className="space-y-4">
              <li className="flex items-start gap-3">
                <MapPin className="text-brand-500 mt-1 flex-shrink-0" size={18} />
                <span className="text-slate-400 text-sm leading-relaxed">{COMPANY_ADDRESS}</span>
              </li>
              <li className="flex items-center gap-3">
                <Phone className="text-brand-500 flex-shrink-0" size={18} />
                <a 
                  href={`tel:${COMPANY_PHONE.replace(/[^0-9+]/g, '')}`} 
                  onClick={() =>
                    trackMetaContactAction('phone', {
                      pathname: location.pathname,
                      search: location.search,
                      hash: location.hash,
                    })
                  }
                  className="text-slate-400 hover:text-brand-500 text-sm transition-colors"
                >
                  {COMPANY_PHONE}
                </a>
              </li>
              <li className="flex items-center gap-3">
                <Mail className="text-brand-500 flex-shrink-0" size={18} />
                <a 
                  href={`mailto:${COMPANY_EMAIL}`} 
                  onClick={() =>
                    trackMetaContactAction('email', {
                      pathname: location.pathname,
                      search: location.search,
                      hash: location.hash,
                    })
                  }
                  className="text-slate-400 hover:text-brand-500 text-sm transition-colors"
                >
                  {COMPANY_EMAIL}
                </a>
              </li>
            </ul>
          </div>

        </div>

        <div className="border-t border-slate-800 pt-8 text-center">
          <p className="text-slate-500 text-sm">
            &copy; {currentYear} TechDefends. All rights reserved. 
            <span className="hidden sm:inline"> | Designed for Excellence.</span>
          </p>
        </div>
      </div>
    </footer>
  );
};

export default Footer;