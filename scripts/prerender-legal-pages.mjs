// Prerenders the legal / trust pages (About, Privacy, Terms, Disclaimer,
// Copyright, Contact, Cookie Policy) as static HTML at build time, using the
// same pattern as finalize-core-technical-seo.mjs for hubs: the Vite
// index.html template gets its own title, meta description, self-canonical,
// WebPage JSON-LD, and crawlable static content inside #root. Without this,
// curl / no-JS crawlers only see the identical homepage SPA shell for every
// legal route, and /cookies returns 404.
//
// IMPORTANT: this script must run BEFORE finalize-core-technical-seo.mjs in
// run-prerender.mjs, because finalize rewrites dist/index.html itself (the
// homepage static page). This script reads the untouched Vite template.
//
// Content below is a faithful, condensed reuse of the wording already in
// src/pages/Legal.tsx, src/pages/About.tsx and src/pages/Contact.tsx. No
// founder name, postal address, or other fact is invented here — naming a
// person is Fix 4, which needs the user to supply it.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const DIST = resolve("dist");
const INDEX = resolve(DIST, "index.html");
const BASE = "https://www.booknomics.com";
const LOGO = `${BASE}/og-default.svg`;

const escapeHtml = (value = "") => String(value)
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#039;");

function replaceMeta(html, attr, key, value) {
  const escaped = escapeHtml(value);
  const pattern = new RegExp(`<meta\\s+${attr}=["']${key}["'][^>]*>`, "i");
  const tag = `<meta ${attr}="${key}" content="${escaped}" />`;
  return pattern.test(html) ? html.replace(pattern, tag) : html.replace("</head>", `  ${tag}\n</head>`);
}

function prepareStaticPage(template, { lang, title, description, canonical, root, jsonLd }) {
  let html = template;
  html = html.replace(/<html\s+lang=["'][^"']+["']>/i, `<html lang="${lang}">`);
  html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(title)}</title>`);
  html = replaceMeta(html, "name", "description", description);
  html = replaceMeta(html, "name", "author", "Booknomics Editorial");
  html = replaceMeta(html, "name", "robots", "index,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1");
  html = replaceMeta(html, "name", "googlebot", "index,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1");
  html = replaceMeta(html, "property", "og:title", title);
  html = replaceMeta(html, "property", "og:description", description);
  html = replaceMeta(html, "property", "og:url", canonical);
  html = replaceMeta(html, "name", "twitter:title", title);
  html = replaceMeta(html, "name", "twitter:description", description);
  html = html.replace(/<link\s+rel=["']canonical["'][^>]*>/gi, "");
  html = html.replace(/<link\s+rel=["']alternate["'][^>]*hreflang=["'][^"']+["'][^>]*>/gi, "");
  html = html.replace(/<script\s+type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi, "");
  html = html.replace(
    "</head>",
    `  <link rel="canonical" href="${escapeHtml(canonical)}" />\n  <script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, "\\u003c")}</script>\n</head>`,
  );
  if (!html.includes('<div id="root"></div>')) {
    throw new Error("prerender-legal-pages: dist/index.html template has no empty #root div; run order changed (must run before finalize-core-technical-seo.mjs).");
  }
  html = html.replace('<div id="root"></div>', `<div id="root">${root}</div>`);
  return html;
}

function writeRoute(pathname, html) {
  const clean = pathname.replace(/^\//, "");
  const file = clean ? resolve(DIST, clean, "index.html") : INDEX;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, html);
}

const organizationLd = {
  "@type": "Organization",
  "@id": `${BASE}/#organization`,
  name: "Booknomics",
  url: `${BASE}/`,
  logo: { "@type": "ImageObject", url: LOGO },
  description: "Booknomics publishes practical English and Hindi book summaries, key ideas, deeper analysis, and action-oriented reading guides.",
  knowsLanguage: ["en", "hi"],
  publishingPrinciples: `${BASE}/about#editorial-process`,
  founder: {
    "@type": "Person",
    "@id": `${BASE}/about#founder`,
    name: "Shivam Srivastav",
    jobTitle: "Founder and Editor, Booknomics",
  },
};
const websiteLd = {
  "@type": "WebSite",
  "@id": `${BASE}/#website`,
  url: `${BASE}/`,
  name: "Booknomics",
  publisher: { "@id": `${BASE}/#organization` },
  inLanguage: ["en", "hi"],
};

function pageJsonLd(canonical, title, description, breadcrumbName) {
  return {
    "@context": "https://schema.org",
    "@graph": [organizationLd, websiteLd, {
      "@type": "WebPage",
      "@id": `${canonical}#webpage`,
      url: canonical,
      name: title,
      description,
      isPartOf: { "@id": `${BASE}/#website` },
      publisher: { "@id": `${BASE}/#organization` },
      inLanguage: "en",
      breadcrumb: {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Home", item: `${BASE}/` },
          { "@type": "ListItem", position: 2, name: breadcrumbName, item: canonical },
        ],
      },
    }],
  };
}

const MAIN_STYLE = 'font-family:system-ui,-apple-system,sans-serif;max-width:920px;margin:0 auto;padding:36px 20px;line-height:1.7';

function rootHtml({ eyebrow, h1, intro, updated, sections }) {
  const body = sections.map((s) => `<section><h2>${s.heading}</h2>${s.html}</section>`).join("\n");
  return `<main style="${MAIN_STYLE}">\n<nav aria-label="Breadcrumb"><a href="/">Home</a> › ${escapeHtml(h1)}</nav>\n<header><p>${escapeHtml(eyebrow)}</p><h1>${escapeHtml(h1)}</h1><p>${escapeHtml(intro)}</p>${updated ? `<p>Last updated · ${escapeHtml(updated)}</p>` : ""}</header>\n${body}\n</main>`;
}

// --- Page content: condensed, faithful reuse of the React page wording. ---

const privacySections = [
  { heading: "What Data We Collect", html: `<p>We collect only what is necessary to run a personal, useful product: account info (email, display name, language preference, and optional profile photo); reading history (books opened, summaries read, time spent, notes saved, and habits tracked); community activity (reviews, ratings, comments, and upvotes); referral data; subscription data (plan status and payment provider IDs — we never see your card details); and technical data (anonymised analytics — pages viewed, device type, broad region).</p>` },
  { heading: "How We Use Your Data", html: `<p>We use your data to deliver the core service (your library, dashboard, progress, and notes), personalise recommendations, improve the product, manage subscriptions and verify referral rewards, and send essential service emails. Marketing emails are sent only with your consent. We never sell your data to advertisers, brokers, or third parties.</p>` },
  { heading: "Data Security", html: `<p>Your data is protected by industry-standard practices: all traffic encrypted in transit via HTTPS / TLS, data at rest encrypted in our managed database, row-level security policies so you can only access your own data, authentication handled by a trusted identity provider, regular backups, and least-privilege access.</p>` },
  { heading: "Your Rights", html: `<p>You are always in control of your data. You can request a copy of everything we hold about you, edit your profile, export your notes archive, request full account deletion (we will erase your data within 30 days), and withdraw consent. To exercise any right, email privacy@booknomics.com. European users (GDPR) and California users (CCPA/CPRA) have the additional rights described on this page, including access, correction, export, deletion, and restriction of processing. We do not sell your personal data.</p>` },
  { heading: "Cookies & Analytics", html: `<p>We use cookies and similar technologies to run the site and understand how it is used: essential cookies required for login, authentication, and account security; preference cookies that remember your language, theme, and dashboard settings; and analytics cookies with anonymised, aggregated usage data via Google Analytics. You can block or delete cookies in your browser settings at any time. Blocking essential cookies will stop you from logging in, but the rest of the site remains usable. See our <a href="/cookies">Cookie Policy</a> for full details.</p>` },
  { heading: "Third-Party Advertising (Google AdSense)", html: `<p>We display advertisements served by Google AdSense. Third-party vendors, including Google, use cookies to serve ads based on a user\u2019s prior visits to this website or other websites on the Internet. Google\u2019s use of advertising cookies enables it and its partners to serve ads to you based on your visits to this site and/or other sites on the Internet. You can opt out of personalised advertising at any time by visiting Google Ads Settings (https://adssettings.google.com). You can also opt out of some third-party vendors\u2019 cookies by visiting www.aboutads.info. Advertising cookies do not give us access to your personal data. We never sell personal data to anyone, including advertisers.</p>` },
  { heading: "Contact", html: `<p>Questions or concerns? Reach us at privacy@booknomics.com — we respond within 48 hours.</p>` },
];

const cookieSections = [
  { heading: "What Cookies We Use", html: `<p>We use cookies and similar technologies to run the site and understand how it is used. Essential cookies are required for login, authentication, and account security. Preference cookies remember your language, theme, and dashboard settings. Analytics cookies collect anonymised, aggregated usage data via Google Analytics to help us improve the product.</p>` },
  { heading: "Advertising Cookies (Google AdSense)", html: `<p>We display advertisements served by Google AdSense. Third-party vendors, including Google, use cookies to serve ads based on a user\u2019s prior visits to this website or other websites on the Internet. Google\u2019s use of advertising cookies enables it and its partners to serve ads to you based on your visits to this site and/or other sites on the Internet. You can opt out of personalised advertising at any time by visiting Google Ads Settings (https://adssettings.google.com). You can also opt out of some third-party vendors\u2019 cookies by visiting www.aboutads.info.</p>` },
  { heading: "Managing Your Cookie Choices", html: `<p>You can block or delete cookies in your browser settings at any time. Blocking essential cookies will stop you from logging in, but the rest of the site remains usable. You can also change your choice later from the footer of this site, using Cookie settings, and by adjusting your preferences in the cookie banner. For how we handle personal data more broadly, read our <a href="/privacy">Privacy Policy</a>. Questions? Email privacy@booknomics.com — we respond within 48 hours.</p>` },
];

const pages = [
  {
    pathname: "/about",
    title: "About Booknomics — Hindi & English Book Summaries and Editorial Standards",
    description: "Learn how Booknomics creates structured Hindi and English book summaries, separates source works from editorial guides, and applies quality and indexing checks.",
    breadcrumb: "About",
    root: rootHtml({
      eyebrow: "Our story",
      h1: "A practical library for readers who want to understand and apply books.",
      intro: "Booknomics is a bilingual learning platform for Hindi and English readers. We turn books into structured study guides with concise answers, deeper analysis, key ideas, reflection, and practical application.",
      sections: [
        { heading: "Our Mission", html: `<p>We exist to make serious reading easier to understand, revisit, and apply. A summary should not be a pile of generic bullet points; it should help a reader grasp what a book is about, why its ideas matter, and where the limits or practical implications are. Hindi is a major focus for Booknomics. We are building a dedicated Hindi discovery layer for Indian readers while continuing to serve English readers on the same platform.</p>` },
        { heading: "Meet the Founder", html: `<p><strong>Shivam Srivastav</strong> is the founder of Booknomics and an agentic AI freelancer. With an MSc in Geography, he builds without writing traditional code — using vibe coding to turn ideas into working products.</p><p>He started Booknomics to build a platform for people who love reading: a place where serious books become easier to understand, revisit, and apply in everyday life. He leads the site&apos;s editorial direction and the AI-assisted workflow behind its summaries, with the same standard for every page — useful, book-specific, and accurate enough to earn a reader&apos;s trust.</p><p>You can reach him at booknomics0@gmail.com.</p>` },
        { heading: "What We Publish", html: `<p>Booknomics covers literature, classics, philosophy, self-improvement, business, psychology, spirituality, history, and other reading categories. Individual pages may include a concise book-at-a-glance answer, the original book title and author, overview, key ideas, and deeper analysis, practical application and reflection prompts, related books and topic paths, and audio or other learning assets when available. Booknomics pages are independent study guides. Unless explicitly stated otherwise, they are not written, sponsored, or endorsed by the original author or publisher.</p>` },
        { heading: "How Our Editorial Workflow Works", html: `<p>Our workflow can use software and AI-assisted drafting, formatting, translation, enrichment, and quality checks. Automation is a production tool, not a substitute for factual standards. For public, indexable pages we aim to verify and preserve the things that matter most: identity (correct title, author, language, category, and canonical URL); specificity (the page should discuss the actual book rather than repeat generic boilerplate); answer clarity (important questions should have concise, extractable answers before deeper context); source separation (the original book is the source work; Booknomics is the publisher of the independent summary page); and search quality (incomplete, duplicate, or lower-confidence pages can remain noindex until they meet the publishing gate).</p>` },
        { heading: "How Booknomics Is Funded", html: `<p>Booknomics may use clearly identified advertising, affiliate links, and optional paid features to help fund free access to the library and ongoing editorial work. Commercial relationships do not determine which books we cover, how we rank books, or the conclusions of a summary or analysis. Advertising is kept separate from editorial decisions, and any sponsored material will be clearly labelled if we publish it.</p>` },
        { heading: "Accuracy and Corrections", html: `<p>Book summaries can contain factual, bibliographic, translation, or interpretation errors. When we identify a material problem, our preferred response is to correct it, quarantine the page from indexing when necessary, and keep the canonical record consistent rather than amplify a known error. Readers should use Booknomics as a learning guide, not as a replacement for the original book or a scholarly edition when exact quotations, editions, or academic citation are required.</p>` },
        { heading: "Our Values", html: `<p>Quality before scale: a public page should be useful, book-specific, and accurate enough to earn indexing. Hindi + English accessibility: we build dedicated Hindi and English discovery experiences so readers can learn in the language that works best for them. Practical learning: summaries are designed to move from understanding to application. Respect the source work: the original book and author remain the source work; Booknomics publishes an independent study guide and does not pretend to be the author or publisher.</p>` },
        { heading: "Our Promise", html: `<p>We will keep the reader experience primary. Search engines and AI answer systems should be able to understand our pages because the content is clear and structured — not because the page is stuffed with hidden keywords or manufactured claims. The goal is simple: when someone searches for a book, author, idea, character, theme, or practical lesson, Booknomics should be a useful source worth reading and, when an answer engine chooses, worth citing.</p>` },
      ],
    }),
  },
  {
    pathname: "/privacy",
    title: "Privacy Policy | Booknomics",
    description: "Booknomics Privacy Policy — what data we collect, how we use it, our use of cookies and Google AdSense advertising, and your GDPR & CCPA rights.",
    breadcrumb: "Privacy Policy",
    root: rootHtml({
      eyebrow: "Legal",
      h1: "Privacy Policy",
      intro: "We take your trust seriously. This page explains, in plain language, what we collect, why we collect it, and the rights you have over your data.",
      updated: "August 11, 2026",
      sections: privacySections,
    }),
  },
  {
    pathname: "/privacy-policy",
    canonical: "/privacy",
    title: "Privacy Policy | Booknomics",
    description: "Booknomics Privacy Policy — what data we collect, how we use it, our use of cookies and Google AdSense advertising, and your GDPR & CCPA rights.",
    breadcrumb: "Privacy Policy",
    root: null, // filled from /privacy below
  },
  {
    pathname: "/terms",
    title: "Terms of Service | Booknomics",
    description: "The terms governing your use of Booknomics — user conduct, intellectual property, account responsibility, subscriptions, and liability.",
    breadcrumb: "Terms of Service",
    root: rootHtml({
      eyebrow: "Legal",
      h1: "Terms of Service",
      intro: "The agreement between you and Booknomics. By using the site you agree to these terms — written in plain English so they are actually readable.",
      updated: "1 June 2026",
      sections: [
        { heading: "Acceptance of Terms", html: `<p>By creating an account or using Booknomics in any form, you agree to these terms. If you do not agree, please do not use the service.</p>` },
        { heading: "User Conduct", html: `<p>Booknomics is a thoughtful community of readers. We expect everyone to engage respectfully in reviews, comments, and discussions; keep contributions honest, on-topic, and free of spam or self-promotion; refrain from harassment, hate speech, or personal attacks; and not impersonate authors, publishers, or other users. We may remove content or suspend accounts that violate this.</p>` },
        { heading: "Intellectual Property", html: `<p>All summaries, action plans, curated learning paths, illustrations, and editorial commentary on Booknomics are original works owned by Booknomics. They are licensed to you for personal, non-commercial use only. You may not republish, resell, or redistribute summaries or action plans; scrape, mirror, or train AI models on our content; or remove credit, branding, or links when sharing insights. Book titles, author names, and covers belong to their respective publishers and are used under fair-use principles for educational reference.</p>` },
        { heading: "Account Responsibility", html: `<p>You are responsible for the security of your login credentials. Do not share your account; each subscription is for one person. Notify us immediately at security@booknomics.com if you suspect unauthorised access. You must be at least 13 years old to create an account.</p>` },
        { heading: "Subscriptions & Payments", html: `<p>Booknomics offers recurring Premium at ₹19 per week or ₹49 per month, charged automatically by Razorpay for the selected billing cycle until you cancel or the plan reaches its stated maximum cycles (52 weekly or 12 monthly). Prices shown at checkout include applicable taxes. You authorise recurring charges when you accept the mandate. Cancel future renewals from My Subscription before the next charge; already-paid access continues to the end of the paid period. Older one-time memberships retain their originally purchased validity and do not automatically renew. Refunds are handled under applicable law and our payment policy; contact support for a failed activation or billing dispute. The site may display third-party advertisements, including ads served by Google AdSense. Advertisements are clearly marked and never influence our editorial choices or book recommendations.</p>` },
        { heading: "Limitation of Liability", html: `<p>Booknomics provides educational content \u201cas is\u201d. To the maximum extent permitted by law: we make no warranties about the accuracy or completeness of any summary; we are not liable for decisions you make based on our content — see our Disclaimer; our total liability for any claim is limited to the amount you paid us in the previous 12 months; and we are not liable for service outages, data loss caused by third-party providers, or force-majeure events.</p>` },
        { heading: "Changes to These Terms", html: `<p>We may update these terms occasionally. Material changes will be communicated by email or an in-app notice. Continued use of Booknomics after updates means you accept the new terms.</p>` },
      ],
    }),
  },
  {
    pathname: "/disclaimer",
    title: "Disclaimer | Booknomics",
    description: "Booknomics summaries are educational, not professional advice. Read our affiliate, accuracy, and content policy disclosures.",
    breadcrumb: "Disclaimer",
    root: rootHtml({
      eyebrow: "Important",
      h1: "Disclaimer",
      intro: "Booknomics is built to inspire action — but with honesty about what we are and what we are not. Please read carefully.",
      updated: "1 June 2026",
      sections: [
        { heading: "Not Professional Advice", html: `<p>The summaries, action plans, and articles on Booknomics are provided for educational and inspirational purposes only. They are not a substitute for financial advice from a qualified planner or accountant, medical advice from a licensed physician or therapist, psychological or psychiatric advice from a mental health professional, or legal advice from a qualified attorney. Always consult a qualified professional before making decisions that materially affect your money, health, relationships, or career.</p>` },
        { heading: "Affiliate Disclosure", html: `<p>Some links on Booknomics — particularly to Amazon — are affiliate links. If you purchase the original book through one of these links, we may earn a small commission at no additional cost to you. This helps fund the site and our editorial work. It never influences which books we choose or how we summarise them.</p>` },
        { heading: "Accuracy of Information", html: `<p>We strive for accuracy in every summary, but interpretations can vary and we may not capture every nuance of the original work. Summaries reflect our editorial reading of the book. We update content when authors release new editions or correct errors. Booknomics is not responsible for outcomes resulting from applying ideas from our content. Spot something off? Email editorial@booknomics.com — we read every message.</p>` },
        { heading: "Copyright & Fair Use", html: `<p>Book titles, author names, and cover images remain the property of their respective publishers. We use them for identification and reference under fair-use principles (and Section 52 of the Indian Copyright Act, 1957) for the purposes of education, commentary, criticism, and research. We always encourage purchasing the original book to support its author.</p>` },
        { heading: "External Links", html: `<p>We link to external sites (Amazon, Goodreads, publisher websites). We are not responsible for their content, privacy practices, or terms.</p>` },
        { heading: "Rights Holder Contact", html: `<p>Copyright holders with concerns about specific content can email legal@booknomics.com. We respond within 48 hours and remove content if a valid claim is made.</p>` },
      ],
    }),
  },
  {
    pathname: "/copyright",
    title: "Content Policy & Copyright | Booknomics",
    description: "The Booknomics Standard for curation, action plans, and community reviews — plus a transparent DMCA process with 48-hour response.",
    breadcrumb: "Content Policy & Copyright",
    root: rootHtml({
      eyebrow: "Legal",
      h1: "Content Policy & Copyright",
      intro: "The Booknomics Standard — how we curate books, craft action plans, moderate the community, and respond to copyright concerns.",
      updated: "1 June 2026",
      sections: [
        { heading: "The Booknomics Standard", html: `<p>Every piece of content on Booknomics is held to the same editorial bar. We do not publish unless it clears these checks.</p>` },
        { heading: "How We Curate Books", html: `<p>We do not try to summarise every book ever written. We choose carefully: proven impact (at least 5+ years of demonstrable influence or 100k+ thoughtful reviews); actionable substance (the book must contain ideas the reader can apply, not just appreciate); original thinking (not derivative of another book already in our library); and diverse perspectives across categories — wealth, mindset, productivity, relationships, philosophy.</p>` },
        { heading: "How We Create Action Plans", html: `<p>Every action plan follows the same craft process: distil (the editorial team extracts the book\u2019s core operating system); translate (ideas are reframed into concrete daily, weekly, and 30-day actions); test (drafts are reviewed for clarity, realism, and habit-design soundness); and localise (every action plan is rewritten — not auto-translated — for Hindi readers).</p>` },
        { heading: "Community Review Guidelines", html: `<p>Reviews and discussions on Booknomics should help other readers decide and apply. We expect honest, specific reviews based on actually reading or applying the summary; no spam, affiliate links, or external promotions; no personal attacks — disagree with ideas, not people; and constructive discussion of how ideas worked (or did not) in your life. Our moderators remove anything that violates these standards.</p>` },
        { heading: "DMCA & Takedown Process", html: `<p>To report copyright infringement, email legal@booknomics.com with your identification (name, address, email, phone); the copyrighted work (title, author, publisher, ISBN); the exact URL of the allegedly infringing content; a good-faith statement that the use is not authorised; an accuracy statement under penalty of perjury; and your signature (electronic accepted). Our response: acknowledgement within 24 hours, review within 48 hours, action within 72 hours. Repeat infringers have their accounts terminated.</p>` },
      ],
    }),
  },
  {
    pathname: "/contact",
    title: "Contact Booknomics — Get in touch with our editorial team",
    description: "Questions, feedback, partnership ideas, or copyright concerns? Reach the Booknomics editorial team. We reply within 48 hours.",
    breadcrumb: "Contact",
    root: rootHtml({
      eyebrow: "Contact",
      h1: "Get in touch",
      intro: "Feedback, partnership ideas, or a copyright question? Send us a note — our editorial team replies within 48 hours.",
      sections: [
        { heading: "Email Us", html: `<p>General enquiries: booknomics0@gmail.com. Sending the form on this page opens your email app addressed to booknomics0@gmail.com. You can also email us directly. Please include your name and the book or page your message is about, so we can reply helpfully.</p>` },
        { heading: "Social", html: `<p>Instagram: @booknomics_official (https://www.instagram.com/booknomics_official/).</p>` },
        { heading: "What to Include", html: `<p>For copyright concerns, email legal@booknomics.com; for privacy requests, email privacy@booknomics.com; for corrections to a summary, email editorial@booknomics.com. We respond within 48 hours.</p>` },
      ],
    }),
  },
  {
    pathname: "/cookies",
    title: "Cookie Policy | Booknomics",
    description: "Booknomics Cookie Policy — the cookies we use for login, preferences, analytics, and Google AdSense advertising, and how to manage your choices.",
    breadcrumb: "Cookie Policy",
    root: rootHtml({
      eyebrow: "Legal",
      h1: "Cookie Policy",
      intro: "This page explains the cookies and similar technologies Booknomics uses, why we use them, and how you can manage your choices.",
      updated: "August 11, 2026",
      sections: cookieSections,
    }),
  },
];

// /privacy-policy is an alias route: same content, canonical /privacy.
const privacyPage = pages.find((p) => p.pathname === "/privacy");
const aliasPage = pages.find((p) => p.pathname === "/privacy-policy");
aliasPage.root = privacyPage.root;

const template = readFileSync(INDEX, "utf8");

for (const page of pages) {
  const canonicalPath = page.canonical ?? page.pathname;
  const canonical = `${BASE}${canonicalPath}`;
  const html = prepareStaticPage(template, {
    lang: "en",
    title: page.title,
    description: page.description,
    canonical,
    root: page.root,
    jsonLd: pageJsonLd(canonical, page.title, page.description, page.breadcrumb),
  });
  writeRoute(page.pathname, html);
  console.log(`[prerender-legal-pages] ${page.pathname} -> canonical ${canonical}`);
}
