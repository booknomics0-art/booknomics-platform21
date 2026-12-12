import { Link, useLocation } from "react-router-dom";
import { ExternalLink } from "lucide-react";
import { SOCIAL_LINKS, SOCIAL_REL, withUtm, BUSINESS_PROFILES, BUSINESS_PROFILE_REL } from "@/config/social";
import { SocialIcon } from "./SocialIcon";
import { BrandLogo } from "./BrandLogo";

const DISCLAIMER_EN =
  "Booknomics provides educational summaries, key insights, and commentary on published books. Book titles, author names, and cover images are property of their respective publishers and copyright holders, used here under fair use principles for editorial and educational purposes. We do not reproduce copyrighted book content. We encourage readers to purchase original books from authors and publishers.";

const DISCLAIMER_HI =
  "Booknomics प्रकाशित पुस्तकों पर शैक्षिक सारांश, मुख्य विचार और टिप्पणी प्रदान करता है। पुस्तक के शीर्षक, लेखक के नाम और कवर चित्र उनके संबंधित प्रकाशकों और कॉपीराइट धारकों की संपत्ति हैं, जिनका उपयोग यहाँ संपादकीय और शैक्षिक उद्देश्यों के लिए उचित उपयोग सिद्धांतों के तहत किया गया है। हम कॉपीराइट सामग्री का पुनरुत्पादन नहीं करते। हम पाठकों को मूल पुस्तकें खरीदने के लिए प्रोत्साहित करते हैं।";

const footerLinkClass = "inline-flex min-h-11 md:min-h-0 items-center hover:text-primary transition-colors";

export const Footer = () => {
  const { pathname } = useLocation();
  const isHindi = pathname.startsWith("/hindi") || pathname.startsWith("/best-hindi");
  const openCookieSettings = () => window.dispatchEvent(new Event("bn-open-cookie-settings"));

  return (
    <footer className="bn-site-footer border-t border-border mt-12 md:mt-24">
      <div className="container py-8 md:py-14">
        <div className="grid grid-cols-3 md:grid-cols-4 gap-5 md:gap-10">
          <div className="hidden md:block">
            <div className="flex items-center gap-2 mb-4">
              <BrandLogo iconClassName="h-8 w-8" wordmarkClassName="w-[136px]" />
            </div>
            <p className="text-sm text-muted-foreground max-w-xs leading-relaxed">
              A practical library for ideas worth understanding, remembering and applying.
            </p>
          </div>
          <div>
            <h2 className="font-serif text-xs md:text-sm font-semibold mb-2 md:mb-3">Books</h2>
            <ul className="space-y-1.5 md:space-y-2 text-xs md:text-sm text-muted-foreground">
              <li><Link to="/browse" className={footerLinkClass}>Browse</Link></li>
              <li><Link to="/english" className={footerLinkClass}>English</Link></li>
              <li><Link to="/hindi" className={footerLinkClass}>हिंदी</Link></li>
              <li><Link to="/library" className={footerLinkClass}>Library</Link></li>
              <li><Link to="/request-book" className={footerLinkClass}>Request a book</Link></li>
            </ul>
          </div>
          <div>
            <h2 className="font-serif text-xs md:text-sm font-semibold mb-2 md:mb-3">Explore</h2>
            <ul className="space-y-1.5 md:space-y-2 text-xs md:text-sm text-muted-foreground">
              <li><Link to="/paths" className={footerLinkClass}>Learning paths</Link></li>
              <li><Link to="/community" className={footerLinkClass}>Community</Link></li>
              <li><Link to="/blog" className={footerLinkClass}>Blog</Link></li>
              <li><Link to="/resources" className={footerLinkClass}>Free resources</Link></li>
              <li><Link to="/dashboard" className={footerLinkClass}>Dashboard</Link></li>
              <li><Link to="/pricing" className={footerLinkClass}>Premium plans</Link></li>
              <li><Link to="/account/subscription" className={footerLinkClass}>My subscription</Link></li>
            </ul>
          </div>
          <div>
            <h2 className="font-serif text-xs md:text-sm font-semibold mb-2 md:mb-3">Company</h2>
            <ul className="space-y-1.5 md:space-y-2 text-xs md:text-sm text-muted-foreground">
              <li><Link to="/about" className={footerLinkClass}>About</Link></li>
              <li><Link to="/about#editorial-process" className={footerLinkClass}>Editorial standards</Link></li>
              <li><Link to="/contact" className={footerLinkClass}>Contact</Link></li>
              <li><Link to="/press" className={footerLinkClass}>Press &amp; Media</Link></li>
              <li><Link to="/privacy" className={footerLinkClass}>Privacy</Link></li>
              <li><Link to="/terms" className={footerLinkClass}>Terms</Link></li>
              <li><Link to="/copyright" className={footerLinkClass}>Copyright / DMCA</Link></li>
              <li><Link to="/cookies" className={footerLinkClass}>Cookie Policy</Link></li>
              <li>
                <button type="button" onClick={openCookieSettings} className={`${footerLinkClass} text-left`}>
                  Cookie settings
                </button>
              </li>
            </ul>
          </div>
        </div>

        <div className="mt-7 md:mt-10 pt-5 md:pt-7 border-t border-border">
          <div className="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4">
            <span className="text-xs md:text-sm font-serif font-semibold text-foreground/80">Follow Booknomics</span>
            <ul className="flex flex-wrap gap-2">
              {SOCIAL_LINKS.map((s) => (
                <li key={s.platform}>
                  <a
                    href={withUtm(s.url, "footer_social")}
                    target="_blank"
                    rel={SOCIAL_REL}
                    aria-label={s.ariaLabel}
                    title={s.name}
                    className="grid place-items-center h-11 w-11 rounded-full border border-border bg-card/70 text-foreground/70 hover:text-primary hover:border-primary transition-colors"
                  >
                    <SocialIcon platform={s.platform} className="h-4 w-4" />
                  </a>
                </li>
              ))}
              {/* Business profiles: clean dofollow links (no UTM) so Google can
                  verify the website ↔ Crunchbase entity connection. */}
              {BUSINESS_PROFILES.map((p) => (
                <li key={p.url}>
                  <a
                    href={p.url}
                    target="_blank"
                    rel={BUSINESS_PROFILE_REL}
                    aria-label={p.ariaLabel}
                    title={p.name}
                    className="inline-flex items-center gap-1.5 h-11 px-4 rounded-full border border-border bg-card/70 text-xs md:text-sm text-foreground/70 hover:text-primary hover:border-primary transition-colors"
                  >
                    {p.name}
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  </a>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <p className="mt-6 md:mt-8 text-[10px] md:text-xs text-muted-foreground leading-relaxed max-w-4xl" lang={isHindi ? "hi" : "en"}>
          {isHindi ? DISCLAIMER_HI : DISCLAIMER_EN}
        </p>

        <div className="flex items-center justify-between mt-6 pt-5 border-t border-border">
          <div className="flex items-center gap-2 md:hidden">
            <BrandLogo iconClassName="h-6 w-6" wordmarkClassName="w-[106px]" />
          </div>
          <span className="text-[10px] md:text-xs text-muted-foreground">© {new Date().getFullYear()} Booknomics. Original educational analyses.</span>
        </div>
      </div>
    </footer>
  );
};
