// Content scripts run in the page context and cannot access popup-shared.js globals.

// Idempotency guard: this file can be injected both by the manifest
// (auto-injection at document_idle) AND on demand by the background's
// injectContentScript (for tabs already open before the extension loaded).
// Running it twice in the same page would throw "redeclaration of const" on
// the first declaration and abort. The whole script is wrapped so a second
// injection is a clean no-op — the first-registered message listener keeps
// serving. The sentinel lives on window (page context), cleared on every
// navigation, so a fresh page load always re-runs this cleanly.
if (!window.__seoInspectorContentLoaded) {
window.__seoInspectorContentLoaded = true;

// Update this when the model tier used for alt-text generation changes.
const CONTENT_MODEL_LIGHT = 'claude-haiku-4-5-20251001';

const OVERLAY_ATTR  = 'data-seo-overlay';
const CONTAINER_ID  = 'seo-inspector-overlay';
const TOOLTIP_ID    = 'seo-inspector-tooltip';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function wordCount(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

// ─── Page data ───────────────────────────────────────────────────────────────

function getCleanBodyText() {
  const clone = document.body.cloneNode(true);
  ['script','style','noscript','nav','header','footer','aside'].forEach(tag =>
    clone.querySelectorAll(tag).forEach(el => el.remove())
  );
  ['navigation','banner','contentinfo','complementary'].forEach(role =>
    clone.querySelectorAll(`[role="${role}"]`).forEach(el => el.remove())
  );
  return clone.textContent.replace(/\s+/g, ' ').trim();
}

function getBodyWordCount(bodyText) {
  return bodyText ? bodyText.split(' ').filter(Boolean).length : 0;
}

function getIndexability() {
  const robotsMeta    = document.querySelector('meta[name="robots"]')?.getAttribute('content') ?? '';
  const googlebotMeta = document.querySelector('meta[name="googlebot"]')?.getAttribute('content') ?? '';
  const combined      = (robotsMeta + ',' + googlebotMeta).toLowerCase();

  const noindex  = combined.includes('noindex');
  const nofollow = combined.includes('nofollow');

  const canonicalHref = document.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? null;
  let canonicalAbsolute = null;
  if (canonicalHref) {
    try { canonicalAbsolute = new URL(canonicalHref, window.location.href).href; } catch { canonicalAbsolute = canonicalHref; }
  }

  const norm = url => url.replace(/\/$/, '').split('#')[0];
  const canonicalMismatch = !!(canonicalAbsolute && norm(canonicalAbsolute) !== norm(window.location.href));

  return { noindex, nofollow, canonicalMismatch, canonicalUrl: canonicalAbsolute, robotsMeta: robotsMeta || null };
}

function getOpenGraph() {
  const og = {}, twitter = {};
  document.querySelectorAll('meta[property^="og:"], meta[name^="og:"]').forEach(m => {
    const key = m.getAttribute('property') || m.getAttribute('name');
    if (key) og[key] = m.getAttribute('content') ?? '';
  });
  document.querySelectorAll('meta[name^="twitter:"]').forEach(m => {
    const key = m.getAttribute('name');
    if (key) twitter[key] = m.getAttribute('content') ?? '';
  });
  return { og, twitter };
}

function getStructuredData() {
  const schemas = [];
  let invalid = 0;
  document.querySelectorAll('script[type="application/ld+json"]').forEach(script => {
    const raw = script.textContent.trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      const items  = Array.isArray(parsed) ? parsed : parsed['@graph'] ? parsed['@graph'] : [parsed];
      schemas.push(...items.filter(item => item && item['@type']));
    } catch { invalid++; }
  });
  return { schemas, invalid };
}

function getDates() {
  let published = null, modified = null;

  document.querySelectorAll('script[type="application/ld+json"]').forEach(script => {
    try {
      const parsed = JSON.parse(script.textContent);
      const items  = Array.isArray(parsed) ? parsed : parsed['@graph'] ? parsed['@graph'] : [parsed];
      items.forEach(item => {
        if (!item) return;
        if (item.datePublished && !published) published = item.datePublished;
        if (item.dateModified  && !modified)  modified  = item.dateModified;
      });
    } catch { /* invalid JSON-LD */ }
  });

  if (!published) published =
    document.querySelector('meta[property="article:published_time"]')?.getAttribute('content') ??
    document.querySelector('meta[name="date"]')?.getAttribute('content') ?? null;

  if (!modified) modified =
    document.querySelector('meta[property="article:modified_time"]')?.getAttribute('content') ??
    document.querySelector('meta[name="last-modified"]')?.getAttribute('content') ?? null;

  return { published, modified };
}

// Body-content links: skip nav/header/footer/aside elements.
// Uses closest() which is O(depth) but simple and correct.
function isBodyContent(el) {
  return !el.closest('nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"]');
}

function getHreflang() {
  const tags = [];
  document.querySelectorAll('link[rel="alternate"][hreflang]').forEach(el => {
    const lang = (el.getAttribute('hreflang') || '').trim().toLowerCase();
    const href = el.href || '';
    if (lang) tags.push({ lang, href });
  });
  const pageLanguage = (document.documentElement.getAttribute('lang') || '').trim().toLowerCase() || null;
  return { tags, pageLanguage };
}

function getFavicon() {
  const icons = [];
  document.querySelectorAll(
    'link[rel~="icon"], link[rel="apple-touch-icon"], link[rel="apple-touch-icon-precomposed"], link[rel="mask-icon"]'
  ).forEach(el => {
    const rel   = (el.getAttribute('rel')   || '').trim().toLowerCase();
    const href  = el.href || '';                                // resolved absolute
    const type  = (el.getAttribute('type')  || '').trim().toLowerCase();
    const sizes = (el.getAttribute('sizes') || '').trim().toLowerCase();
    if (href) icons.push({ rel, href, type, sizes });
  });
  const manEl = document.querySelector('link[rel="manifest"]');
  let origin = '';
  try { origin = new URL(document.baseURI).origin; } catch { /* ignore */ }
  const titleEl = document.querySelector('meta[name="apple-mobile-web-app-title"]');
  return {
    icons,
    manifestHref: manEl ? (manEl.href || null) : null,
    defaultIcoUrl: origin ? origin + '/favicon.ico' : null,     // legacy fallback probe
    appleWebAppTitle: titleEl ? (titleEl.getAttribute('content') || '').trim() || null : null
  };
}

function getInternalLinks() {
  const seen = new Set();
  const links = [];
  const currentPath = window.location.pathname.replace(/\/$/, '') || '/';
  document.querySelectorAll('a[href]').forEach(a => {
    if (!isBodyContent(a)) return;
    let normalized;
    try {
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      normalized = url.pathname.replace(/\/$/, '') || '/';
      if (normalized === currentPath) return;
    } catch { return; }
    const text = (a.innerText || a.textContent || '').trim().replace(/\s+/g, ' ');
    if (!text) return;
    const key = `${normalized}::${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ href: normalized, text });
  });
  return links.slice(0, 30);
}

function getExternalLinkCount() {
  let count = 0;
  document.querySelectorAll('a[href]').forEach(a => {
    if (!isBodyContent(a)) return;
    try {
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin) count++;
    } catch { /* skip */ }
  });
  return count;
}

// A <meta http-equiv="refresh" content="0; url=..."> is a client-side redirect
// that webRequest can't see, so the popup flags it from the page itself.
function getMetaRefresh() {
  const el = document.querySelector('meta[http-equiv="refresh" i]');
  const content = el && el.getAttribute('content');
  if (!content) return null;
  const m = /^\s*(\d+)\s*;\s*url\s*=\s*(.+?)\s*$/i.exec(content);
  if (!m) return null;
  return { delay: parseInt(m[1], 10), url: m[2].replace(/^['"]|['"]$/g, '') };
}

// GA4 measurement IDs (G-XXXXXXXX) used on the page — from the gtag.js script
// src and inline gtag('config', …) calls. Used to suggest the matching GA4
// property in the Analytics picker.
function getGaMeasurementIds() {
  const ids = new Set();
  document.querySelectorAll('script[src]').forEach(s => {
    const m = /[?&]id=(G-[A-Z0-9]+)/i.exec(s.src);
    if (m) ids.add(m[1].toUpperCase());
  });
  document.querySelectorAll('script:not([src])').forEach(s => {
    const re = /G-[A-Z0-9]{6,}/gi;
    let m;
    while ((m = re.exec(s.textContent || ''))) ids.add(m[0].toUpperCase());
  });
  return Array.from(ids).slice(0, 10);
}

// ─── Marketing tags & pixels ─────────────────────────────────────────────────
// What analytics / tag management / heatmap / ad-pixel technology is actually
// installed on this page.
//
// Detection runs against the DOM *and* performance resource timing, because
// neither alone is enough: a tag manager injects most of a site's stack after
// load, and plenty of pixels never create an element at all (they fire as a
// beacon, a fetch, or an <img>). Resource timing catches both.
//
// What the two sources mean, precisely — this is easy to get wrong:
//   `dom`     an element for it exists in the page RIGHT NOW
//   `network` a resource-timing entry exists, i.e. it really was fetched
// `dom` does NOT mean "hardcoded in the served HTML". querySelectorAll runs
// against the live DOM, so a script the tag manager injected a moment ago is
// indistinguishable from one the server sent. Nothing here claims otherwise —
// an earlier draft flagged "hardcoded AND injected" on that basis and would
// have fired on every ordinary install.
//
// Deliberately DOM/timing only: reading page globals (dataLayer, _satellite,
// fbq) would need a page-context bridge this extension doesn't have, and
// nearly every vendor ID is recoverable from a script URL or inline snippet
// without one.

// One record per vendor, grouped by category for the panel's rendering order.
//
// `url` is matched against BOTH script srcs and resource-timing URLs, and must
// be PATH-specific wherever vendors share a host: Tag Manager and GA4 both
// live on googletagmanager.com and differ only by /gtm.js vs /gtag/js, so a
// host-only pattern would report both on any page carrying either.
//
// `idFrom` patterns run against the matched URL; `inline` runs against inline
// script text, and its first capture group (when present) is taken as an ID.
const TAG_VENDORS = [
  // ── Analytics ──
  { id: 'ga4', label: 'Google Analytics 4', cat: 'analytics',
    // The id prefix is load-bearing. /gtag/js is a SHARED endpoint: the same
    // path serves GA4 (G-), Google Ads (AW-) and Floodlight (DC-), separated
    // only by what follows id=. Matching the path alone counted every Ads
    // conversion load as a GA4 load — and, once container attribution
    // arrived, let an Ads tag's gtm= stamp mark GA4 as manager-injected when
    // the page had hardcoded it.
    url: /googletagmanager\.com\/gtag\/(js|destination)\b[^#]*[?&]id=G-/i,
    idFrom: [/[?&]id=(G-[A-Z0-9]+)/i], inline: /\b(G-[A-Z0-9]{6,})\b/,
    // /g/collect is the actual measurement hit (page_view, custom events, …),
    // sent to the bare domain or a regional subdomain (region1.google-analytics.com)
    // — and, once Google Signals is enabled, to stats.g.doubleclick.net
    // instead, which is where a real audited page turned out to be sending
    // every one of its GA4 events.
    hit: { url: /(google-analytics\.com|stats\.g\.doubleclick\.net)\/g\/collect/i, event: /[?&]en=([^&]+)/i } },
  { id: 'ua', label: 'Universal Analytics', cat: 'analytics',
    url: /google-analytics\.com\/(analytics|ga)\.js/i, inline: /\b(UA-\d{4,}-\d+)\b/,
    hit: { url: /google-analytics\.com\/(r\/)?collect/i, event: uaHitEventName } },
  { id: 'adobe-analytics', label: 'Adobe Analytics', cat: 'analytics', beacon: true,
    // AppMeasurement is the library; /b/ss/<rsid>/ is the tracking beacon,
    // which only ever shows up in resource timing. Every beacon fetch IS a
    // hit, so the event matcher reuses the same URL — pageName just gives it
    // a readable label when the page sent one.
    url: /(AppMeasurement\.js|\/b\/ss\/)/i, idFrom: [/\/b\/ss\/([^/]+)\//i],
    hit: { url: /\/b\/ss\//i, event: /[?&]pageName=([^&]+)/i }, hitDefault: 'beacon' },
  { id: 'matomo', label: 'Matomo', cat: 'analytics', url: /(matomo|piwik)\.(js|php)/i },
  { id: 'plausible', label: 'Plausible', cat: 'analytics', url: /plausible\.io\/js\//i },
  { id: 'fathom', label: 'Fathom', cat: 'analytics', url: /(cdn\.usefathom\.com|usefathom\.com\/script\.js)/i },
  { id: 'mixpanel', label: 'Mixpanel', cat: 'analytics', url: /(cdn\.mxpnl\.com|api\.mixpanel\.com)/i },
  { id: 'amplitude', label: 'Amplitude', cat: 'analytics', url: /(cdn\.amplitude\.com|api\.amplitude\.com|amplitude\.js)/i },
  { id: 'heap', label: 'Heap', cat: 'analytics', url: /(cdn\.heapanalytics\.com|heapanalytics\.com\/js)/i },

  // ── Tag managers & consent ──
  { id: 'gtm', label: 'Google Tag Manager', cat: 'tagmanager',
    url: /googletagmanager\.com\/(gtm\.js|ns\.html)/i, idFrom: [/[?&]id=(GTM-[A-Z0-9]+)/i], inline: /\b(GTM-[A-Z0-9]{4,})\b/ },
  { id: 'adobe-launch', label: 'Adobe Launch / DTM', cat: 'tagmanager',
    url: /(assets\.adobedtm\.com|launch[-.].*\.adobe)/i },
  { id: 'tealium', label: 'Tealium', cat: 'tagmanager', url: /tags\.tiqcdn\.com/i },
  { id: 'segment', label: 'Segment', cat: 'tagmanager',
    url: /(cdn\.segment\.(com|io)|api\.segment\.io)/i, idFrom: [/analytics\.js\/v\d\/([^/]+)\//i] },
  { id: 'onetrust', label: 'OneTrust', cat: 'tagmanager', url: /(cdn\.cookielaw\.org|onetrust\.com)/i },
  { id: 'cookiebot', label: 'Cookiebot', cat: 'tagmanager', url: /consent\.cookiebot\.com/i },
  { id: 'osano', label: 'Osano', cat: 'tagmanager', url: /(cmp\.osano\.com|osano\.com\/)/i },
  { id: 'klaro', label: 'Klaro', cat: 'tagmanager', url: /klaro(\.min)?\.js/i },

  // ── Heatmap & session replay ──
  { id: 'crazyegg', label: 'Crazy Egg', cat: 'heatmap',
    url: /(script\.crazyegg\.com|crazyegg\.com\/pages)/i, idFrom: [/crazyegg\.com\/pages\/scripts\/(\d+)/i] },
  { id: 'hotjar', label: 'Hotjar', cat: 'heatmap',
    url: /static\.hotjar\.com/i, idFrom: [/hotjar-(\d+)\./i], inline: /hjid\s*:\s*(\d+)/ },
  { id: 'fullstory', label: 'FullStory', cat: 'heatmap',
    url: /(edge\.fullstory\.com|fullstory\.com\/s\/fs\.js)/i },
  { id: 'clarity', label: 'Microsoft Clarity', cat: 'heatmap',
    url: /clarity\.ms/i, idFrom: [/clarity\.ms\/tag\/([a-z0-9]+)/i] },
  { id: 'mouseflow', label: 'Mouseflow', cat: 'heatmap', url: /(cdn\.mouseflow\.com|mouseflow\.com\/projects)/i },
  { id: 'luckyorange', label: 'Lucky Orange', cat: 'heatmap', url: /(luckyorange\.com|luckyorange\.net)/i },
  { id: 'smartlook', label: 'Smartlook', cat: 'heatmap', url: /(web-sdk\.smartlook\.com|smartlook\.com\/recorder)/i },

  // ── Ad & conversion pixels ──
  { id: 'google-ads', label: 'Google Ads', cat: 'pixel', beacon: true,
    // Two shapes: the classic conversion endpoints, and the gtag/js load for
    // an AW- destination — which is the same URL GA4 uses, told apart by the
    // id prefix (see the ga4 rule above).
    url: /googleadservices\.com\/pagead\/conversion|google\.com\/pagead\/(1p-)?conversion|googletagmanager\.com\/gtag\/(js|destination)\b[^#]*[?&]id=AW-/i,
    idFrom: [/conversion\/(\d+)/i, /[?&]id=(AW-\d+)/i] },
  { id: 'floodlight', label: 'Floodlight', cat: 'pixel', beacon: true, url: /fls\.doubleclick\.net|ad\.doubleclick\.net\/activity/i },
  { id: 'meta-pixel', label: 'Meta Pixel', cat: 'pixel', beacon: true,
    url: /connect\.facebook\.net\/.*\/fbevents\.js|facebook\.com\/tr/i,
    idFrom: [/[?&]id=(\d+)/i], inline: /fbq\s*\(\s*['"]init['"]\s*,\s*['"](\d+)['"]/,
    // Narrower than `url` above on purpose — only the beacon itself is a hit,
    // not the fbevents.js library load.
    hit: { url: /facebook\.com\/tr/i, event: /[?&]ev=([^&]+)/i } },
  { id: 'linkedin', label: 'LinkedIn Insight', cat: 'pixel', beacon: true,
    url: /snap\.licdn\.com|px\.ads\.linkedin\.com/i, inline: /_linkedin_partner_id\s*=\s*['"](\d+)['"]/ },
  { id: 'twitter', label: 'X / Twitter', cat: 'pixel', beacon: true, url: /static\.ads-twitter\.com|analytics\.twitter\.com/i },
  { id: 'tiktok', label: 'TikTok', cat: 'pixel', beacon: true, url: /analytics\.tiktok\.com/i,
    hit: { url: /analytics\.tiktok\.com\/api\/v\d+\/pixel/i, event: /[?&]event=([^&]+)/i } },
  { id: 'pinterest', label: 'Pinterest', cat: 'pixel', beacon: true, url: /(s\.pinimg\.com\/ct|ct\.pinterest\.com)/i,
    hit: { url: /ct\.pinterest\.com/i, event: /[?&]event=([^&]+)/i } },
  { id: 'reddit', label: 'Reddit', cat: 'pixel', beacon: true, url: /(www\.redditstatic\.com\/ads|alb\.reddit\.com)/i },
  { id: 'bing-uet', label: 'Bing UET', cat: 'pixel', beacon: true,
    url: /bat\.bing\.com/i, inline: /\bti\s*:\s*['"]?(\d{6,})['"]?/,
    // A plain page-view hit carries no `evt` param at all — hitDefault covers
    // that case rather than reporting a blank event name.
    hit: { url: /bat\.bing\.com\/action/i, event: /[?&]evt=([^&]+)/i }, hitDefault: 'page view' }
];

// Universal Analytics' hit type lives in `t` (pageview, event, timing, social,
// …); for the common "t=event" case the human-meaningful label is the event
// ACTION (`ea`), not the literal word "event" — everything else just uses the
// hit type itself. Kept as a function rather than one regex since this is the
// one vendor where the event name depends on more than a single capture group.
function uaHitEventName(url) {
  const t = /[?&]t=([^&]+)/i.exec(url);
  if (!t) return null;
  if (t[1] === 'event') {
    const ea = /[?&]ea=([^&]+)/i.exec(url);
    return ea ? ea[1] : 'event';
  }
  return t[1];
}

const TAG_EVIDENCE_CAP = 5;    // per vendor — matches the house self-capping convention
const TAG_EVENTS_CAP = 30;     // across all vendors combined, newest first

function tagIdsFromUrl(vendor, url) {
  return (vendor.idFrom || [])
    .map(re => { const m = re.exec(url); return m && m[1]; })
    .filter(Boolean)
    .map(v => v.toUpperCase());
}

// `hit.event` is either a RegExp (first capture group is the event name) or a
// function taking the URL and returning one — Universal Analytics needs the
// latter since its label depends on more than one query param.
function tagEventName(vendor, url) {
  if (!vendor.hit || !vendor.hit.event) return null;
  const spec = vendor.hit.event;
  let raw = typeof spec === 'function' ? spec(url) : (spec.exec(url) || [])[1];
  if (!raw) return null;
  try { raw = decodeURIComponent(raw); } catch { /* leave as sent */ }
  return raw.replace(/\+/g, ' ').slice(0, 60);
}

// A resource entry per vendor.hit is a genuine tracked event (a page_view, an
// add_to_cart, a conversion) — not just a script load. Rebuilt from the same
// resource-timing list `detectMarketingTags` already reads for load counts,
// so it inherits the same limitation: entries the browser has since evicted
// from its buffer (raised below, but still bounded) are gone for good, which
// is why the panel reads "won't appear until you refresh" rather than
// promising a complete history.
function collectTagEvents(entries) {
  const events = [];
  entries.forEach(e => {
    TAG_VENDORS.forEach(v => {
      if (!v.hit || !v.hit.url.test(e.name)) return;
      events.push({
        vendorId: v.id,
        label: v.label,
        name: tagEventName(v, e.name) || v.hitDefault || 'event',
        at: Math.round(e.startTime)
      });
    });
  });
  events.sort((a, b) => b.at - a.at);
  return events.slice(0, TAG_EVENTS_CAP);
}

// Chrome/Firefox both default the resource-timing buffer to ~250 entries and
// silently drop the oldest once it's full — on a page that makes a lot of
// requests, early events (the ones most likely to matter, e.g. the initial
// page_view) are the first to go. Raised once per page; harmless if the
// browser is already past that count by the time this runs.
let _tagPerfBufferRaised = false;
function ensureTagPerfBuffer() {
  if (_tagPerfBufferRaised) return;
  _tagPerfBufferRaised = true;
  try { if (typeof performance.setResourceTimingBufferSize === 'function') performance.setResourceTimingBufferSize(500); }
  catch { /* not critical — detection still works off whatever is retained */ }
}

// Accumulator per vendor. The Sets/Map here are working state only — the
// public record handed back to the popup has to survive structured cloning,
// so finalizeTags() converts them before returning.
// Google Tag Manager stamps every Google-family request it fires with a `gtm=`
// container-version parameter. That is the container's own fingerprint, not an
// inference from timing — but it proves THAT a container fired the tag, not
// WHICH one, so naming a specific container is only safe on a page with
// exactly one. Non-Google tags (Meta, TikTok) are never stamped, so for those
// the only evidence is when they loaded.
function tagGtmStamp(url) {
  try {
    return new URL(url, (typeof location !== 'undefined' && location.href) || 'https://x/').searchParams.get('gtm') || null;
  } catch { return null; }
}

function tagAcc(map, vendor) {
  let acc = map.get(vendor.id);
  if (!acc) {
    acc = {
      rec: { id: vendor.id, label: vendor.label, cat: vendor.cat, ids: [], where: [], loads: 0, fetches: 0, evidence: [] },
      vendor,                   // kept for the attribution pass (load vs beacon URLs)
      beacon: !!vendor.beacon,
      urls: new Set(),          // distinct URLs seen, from any source
      idUrls: new Map(),        // id → Set of URLs that carried it
      urlFetches: new Map()     // url → how many network entries it produced
    };
    map.set(vendor.id, acc);
  }
  return acc;
}

function tagSee(map, vendor, url, where, ids) {
  const acc = tagAcc(map, vendor);
  const rec = acc.rec;
  if (!rec.where.includes(where)) rec.where.push(where);
  (ids || []).forEach(v => {
    if (!v) return;
    if (!rec.ids.includes(v)) rec.ids.push(v);
    if (url) {
      if (!acc.idUrls.has(v)) acc.idUrls.set(v, new Set());
      acc.idUrls.get(v).add(url);
    }
  });
  if (!url) return;
  acc.urls.add(url);
  if (where === 'network') acc.urlFetches.set(url, (acc.urlFetches.get(url) || 0) + 1);
  if (rec.evidence.length < TAG_EVIDENCE_CAP && !rec.evidence.some(e => e.url === url)) {
    rec.evidence.push({ url: String(url).slice(0, 300), where });
  }
}

// Problems that follow from the detection data itself. Anything needing page
// globals or consent state is deliberately out of scope — inferring it from
// load order alone produces confident false alarms on correct setups.
function tagFlags(accs) {
  const flags = [];
  const vendors = accs.map(a => a.rec);

  accs.forEach(({ rec, beacon, idUrls, urlFetches }) => {
    // The case worth building the feature for: one property counted twice,
    // silently doubling every session. Two independent structural signals,
    // both of which mean "this really fired more than once":
    //   1. the same ID reachable from two different script URLs
    //   2. the same URL fetched more than once
    // Beacon endpoints (/b/ss/, facebook.com/tr, bat.bing.com) legitimately
    // fire once per tracked event, so they're exempt from the second rule.
    const dupId = [...idUrls.entries()].find(([, urls]) => urls.size > 1);
    const dupUrl = beacon ? null : [...urlFetches.entries()].find(([, n]) => n > 1);

    if (dupId) {
      flags.push({ level: 'warning', vendorId: rec.id, code: 'DUPLICATE_ID',
        text: `${rec.label} loads ${dupId[0]} from ${dupId[1].size} different scripts — that property is very likely being counted twice.` });
    } else if (dupUrl) {
      flags.push({ level: 'warning', vendorId: rec.id, code: 'DUPLICATE_ID',
        text: `${rec.label} was fetched ${dupUrl[1]} times from the same URL — likely double-counting.` });
    }
  });

  if (vendors.some(v => v.id === 'ua')) {
    flags.push({ level: 'warning', vendorId: 'ua', code: 'LEGACY_UA',
      text: 'Universal Analytics stopped processing data in July 2023 — this tag still loads but collects nothing.' });
  }

  const CONSENT = /onetrust|cookiebot|osano|klaro/;
  const managers = vendors.filter(v => v.cat === 'tagmanager' && !CONSENT.test(v.id));
  if (managers.length > 1) {
    flags.push({ level: 'info', vendorId: null, code: 'MULTIPLE_TAG_MANAGERS',
      text: `${managers.length} tag managers present (${managers.map(m => m.label).join(', ')}).` });
  }

  const analytics = vendors.filter(v => v.cat === 'analytics');
  if (analytics.length > 1) {
    flags.push({ level: 'info', vendorId: null, code: 'MULTIPLE_ANALYTICS',
      text: `${analytics.length} analytics tools present (${analytics.map(a => a.label).join(', ')}).` });
  }

  return flags;
}

function detectMarketingTags() {
  ensureTagPerfBuffer();
  const found = new Map();

  const matchUrl = (url, where) => {
    if (!url) return;
    TAG_VENDORS.forEach(v => {
      if (v.url && v.url.test(url)) tagSee(found, v, url, where, tagIdsFromUrl(v, url));
    });
  };

  // 1. Script elements currently in the page (server-sent or injected — see
  //    the note above; the two are not distinguishable here).
  document.querySelectorAll('script[src]').forEach(s => matchUrl(s.src, 'dom'));

  // 2. Pixel fallbacks — Meta, Pinterest and friends ship an <img> inside
  //    <noscript>, often the only trace when the script itself is blocked.
  document.querySelectorAll('img[src], noscript').forEach(el => {
    if (el.tagName === 'IMG') { matchUrl(el.src, 'dom'); return; }
    const m = /<img[^>]+src=["']([^"']+)["']/i.exec(el.textContent || '');
    if (m) matchUrl(m[1], 'dom');
  });

  // 3. Inline snippets — where the ID lives when the loader is inlined rather
  //    than fetched (fbq('init', …), hjid, _linkedin_partner_id). These carry
  //    no URL, so they contribute an ID and nothing to the load counts.
  document.querySelectorAll('script:not([src])').forEach(s => {
    const text = s.textContent || '';
    if (!text) return;
    TAG_VENDORS.forEach(v => {
      if (!v.inline) return;
      const m = v.inline.exec(text);
      if (m) tagSee(found, v, null, 'dom', [m[1] && m[1].toUpperCase()]);
    });
  });

  // 4. What actually loaded, including anything injected after page load.
  //    Guarded: resource timing is standard in both browsers, but the buffer
  //    can be empty or cleared by the page and this must never throw.
  let entries = [];
  try { entries = performance.getEntriesByType('resource') || []; } catch { entries = []; }
  entries.forEach(e => matchUrl(e.name, 'network'));

  // When each URL first hit the network, so a vendor can be placed on the
  // timeline relative to the container.
  const firstSeen = new Map();
  entries.forEach(e => {
    const at = Math.round(e.startTime);
    if (!firstSeen.has(e.name) || at < firstSeen.get(e.name)) firstSeen.set(e.name, at);
  });

  const accs = Array.from(found.values());
  accs.forEach(a => {
    a.rec.loads = a.urls.size;
    a.rec.fetches = [...a.urlFetches.values()].reduce((n, c) => n + c, 0);

    // A tag's LIBRARY carrying the stamp means the container loaded it. Its
    // BEACONS carrying the stamp means the container is driving the
    // measurement — which is a different, weaker claim, and true of tags the
    // page itself hardcoded. Conflating the two would report a hand-placed
    // GA4 snippet as GTM-injected.
    let loadStamp = null, beaconStamp = null, firstAt = null;
    a.urls.forEach(u => {
      const at = firstSeen.has(u) ? firstSeen.get(u) : null;
      if (at != null && (firstAt == null || at < firstAt)) firstAt = at;
      const stamp = tagGtmStamp(u);
      if (!stamp) return;
      const isBeacon = a.vendor.hit && a.vendor.hit.url.test(u);
      if (isBeacon) beaconStamp = beaconStamp || stamp;
      else loadStamp = loadStamp || stamp;
    });

    // Beacons often live on a host the vendor's LIBRARY rule never matches —
    // GA4 with Google Signals enabled sends every hit to
    // stats.g.doubleclick.net, which is nothing like googletagmanager.com — so
    // acc.urls does not contain them. Scan the timeline for this vendor's hits
    // directly, or the container stamp on them is invisible.
    if (a.vendor.hit) {
      entries.forEach(e => {
        if (!a.vendor.hit.url.test(e.name)) return;
        beaconStamp = beaconStamp || tagGtmStamp(e.name);
      });
    }

    a.rec.firstAt = firstAt;
    a.rec.loadedByTagManager = !!loadStamp;
    a.rec.beaconsViaTagManager = !!beaconStamp;
    a.rec.tagManagerStamp = loadStamp || beaconStamp || null;
  });

  return {
    // The reading names the page it came from. Tag data that outlives its page
    // is worse than none: attributed to the wrong site it reports another
    // client's stack as this client's, and nothing on screen says so.
    pageUrl: (typeof location !== 'undefined' && location.href) || '',
    scannedAt: Math.round((typeof performance !== 'undefined' && performance.now) ? performance.now() : 0),
    vendors: accs.map(a => a.rec),
    flags: tagFlags(accs),
    events: collectTagEvents(entries)
  };
}

function getPageData() {
  const titleEl     = document.querySelector('title');
  const titleText   = titleEl ? titleEl.textContent.trim() : '';
  const metaEl      = document.querySelector('meta[name="description"]');
  const metaContent = metaEl ? metaEl.getAttribute('content') : null;

  const headings = Array.from(
    document.querySelectorAll('h1, h2, h3, h4, h5')
  ).map(el => ({
    tag:  el.tagName.toLowerCase(),
    text: el.textContent.trim().replace(/\s+/g, ' ')
  }));

  const canonicalEl = document.querySelector('link[rel="canonical"]');
  const canonical   = canonicalEl ? canonicalEl.getAttribute('href') : null;

  const bodyText = getCleanBodyText();
  const sd = getStructuredData();
  const hl = getHreflang();

  return {
    metaRefresh: getMetaRefresh(),
    title: { text: titleText, charCount: titleText.length, wordCount: wordCount(titleText) },
    metaDescription: metaContent !== null
      ? { text: metaContent, charCount: metaContent.length, wordCount: wordCount(metaContent) }
      : null,
    headings,
    canonical,
    bodyWordCount:    getBodyWordCount(bodyText),
    bodyTextExcerpt:  bodyText.slice(0, 1000),
    indexability:     getIndexability(),
    openGraph:        getOpenGraph(),
    structuredData:        sd.schemas,
    structuredDataInvalid: sd.invalid,
    dates:            getDates(),
    gaMeasurementIds: getGaMeasurementIds(),
    marketingTags:    detectMarketingTags(),
    hreflang:         hl.tags,
    pageLanguage:     hl.pageLanguage,
    favicon:          getFavicon(),
    internalLinks:    getInternalLinks(),
    externalLinkCount: getExternalLinkCount()
  };
}

// ─── Keyword phrase analysis (Headings panel's "top phrases" screen) ────────
// n-gram extraction over the page's own body copy, kept out of getPageData
// (expensive relative to everything else there) and computed on demand only
// when the phrases panel opens — same "detect-on-open, not on every load"
// shape as detectMarketingTags above.

// Articles, prepositions, conjunctions, pronouns, common auxiliaries/adverbs —
// words that carry no topical meaning on their own. A phrase is only trimmed
// at its ENDS (see phraseNgrams below): "best time to visit" survives even
// though "to" is a stopword, because interior function words are part of a
// meaningful phrase — only a phrase that STARTS or ENDS on one is discarded.
const PHRASE_STOPWORDS = new Set([
  'a','an','the','and','or','but','nor','so','yet','for','of','to','in','on','at','by','with',
  'from','into','onto','upon','over','under','above','below','between','among','through','during',
  'before','after','since','until','while','about','against','without','within','along','across',
  'behind','beyond','despite','except','inside','outside','near','off','out','per','than','via',
  'is','are','was','were','be','been','being','am','do','does','did','doing','done','has','have',
  'had','having','will','would','shall','should','can','could','may','might','must','ought',
  'i','me','my','mine','myself','we','us','our','ours','ourselves','you','your','yours','yourself',
  'yourselves','he','him','his','himself','she','her','hers','herself','it','its','itself','they',
  'them','their','theirs','themselves','this','that','these','those','who','whom','whose','which',
  'what','whatever','whoever','whichever',
  'as','if','then','than','because','although','though','unless','whereas','not','no','nor',
  'here','there','when','where','why','how','all','any','both','each','few','more','most','other',
  'some','such','only','own','same','too','very','just','also','further','once','still',
  'up','down','ever','never','always','often','sometimes','rather','quite',
  'really','actually','basically','simply','soon','already','well',
  // Consent/legal boilerplate. Cookie banners and policy links sit in the body,
  // not in nav or footer, so the structural exclusion below never catches them —
  // and on a site with a persistent banner they can outrank the real copy.
  //
  // TRADE-OFF, worth knowing: this is a blunt word list, so a page genuinely
  // ABOUT privacy or cookie policy will under-report its own subject. That's
  // the deliberate call — those pages are rare, and every other page on a site
  // carries this boilerplate.
  'cookie','cookies','consent','gdpr','ccpa','privacy','policy','policies',
  'accept','decline','preferences','disclaimer','terms','copyright','rights',
  'reserved','trademark'
]);

// Blocks are walked separately (never bridged) so a phrase never straddles
// two unrelated pieces of copy — the last word of one paragraph and the
// first word of the next never get glued into a fake n-gram. Only leaf-most
// matches count (a block containing another countable block is skipped) so
// e.g. <li><p>…</p></li> isn't double-counted.
const PHRASE_BLOCK_SELECTOR = 'h1,h2,h3,h4,h5,h6,p,li,td,th,blockquote,dd,dt,figcaption,caption,summary';
// Per n-length, before the popup's own regex/Brand filtering. Well past the
// ten a table shows at rest — the panel's "Request more" pages through these,
// and an export writes the whole filtered set, so the cap is a message-size
// guard rather than the answer to "how many phrases matter".
const PHRASE_CANDIDATE_CAP = 100;
const PHRASE_LINKED_TEXT_CAP = 300;

function phraseTokenize(text) {
  const raw = (text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu)) || [];
  return raw.filter(t => t.replace(/['-]/g, '').length > 1 || /\d/.test(t));
}

// Consent banners are the one piece of boilerplate isBodyContent can't see:
// they're usually a fixed-position div dropped straight into <body>, outside
// any nav/header/footer/aside. Matching on the id/class conventions the major
// consent platforms use catches most of them structurally, which is a better
// fix than the word list — the words only exist as a backstop for banners
// whose markup gives nothing away.
const PHRASE_CONSENT_SELECTOR = [
  '[id*="cookie" i]', '[class*="cookie" i]',
  '[id*="consent" i]', '[class*="consent" i]',
  '[id*="gdpr" i]', '[class*="gdpr" i]',
  '[aria-label*="cookie" i]', '[aria-label*="consent" i]'
].join(',');

function phraseBlockTexts() {
  const blocks = [];
  document.querySelectorAll(PHRASE_BLOCK_SELECTOR).forEach(el => {
    if (!isBodyContent(el)) return;
    if (el.closest(PHRASE_CONSENT_SELECTOR)) return;
    if (el.querySelector(PHRASE_BLOCK_SELECTOR)) return;   // leaf-most only
    const text = (el.textContent || '').trim();
    if (text) blocks.push(text);
  });
  return blocks;
}

function phraseLinkedTexts() {
  const texts = [];
  const seen = new Set();
  document.querySelectorAll('a[href]').forEach(a => {
    if (!isBodyContent(a)) return;
    const t = (a.textContent || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (t && !seen.has(t)) { seen.add(t); texts.push(t); }
  });
  return texts.slice(0, PHRASE_LINKED_TEXT_CAP);
}

// Counts every 1–4 word n-gram across all body blocks, trimming stopwords
// off each phrase's ends only. Returns { counts: Map<phrase, {count,firstIndex,n}>,
// totalTokens } — firstIndex is a page-wide token offset (blocks counted in
// document order) so prominence can score "how early on the page" globally,
// not just within one block.
function phraseNgrams(blocks) {
  const counts = new Map();
  let offset = 0;
  blocks.forEach(text => {
    const tokens = phraseTokenize(text);
    for (let n = 1; n <= 4; n++) {
      for (let i = 0; i + n <= tokens.length; i++) {
        const slice = tokens.slice(i, i + n);
        if (PHRASE_STOPWORDS.has(slice[0]) || PHRASE_STOPWORDS.has(slice[slice.length - 1])) continue;
        const phrase = slice.join(' ');
        const idx = offset + i;
        const rec = counts.get(phrase);
        if (rec) { rec.count++; if (idx < rec.firstIndex) rec.firstIndex = idx; }
        else counts.set(phrase, { count: 1, firstIndex: idx, n });
      }
    }
    offset += tokens.length;
  });
  return { counts, totalTokens: offset };
}

const PHRASE_TAG_BONUS = { title: 40, h1: 30, h2: 15, h3: 5, h4: 5, h5: 5, h6: 5 };

function detectKeywordPhrases() {
  const { counts, totalTokens } = phraseNgrams(phraseBlockTexts());

  const titleText = (document.querySelector('title')?.textContent || '').trim().toLowerCase();
  const descText   = (document.querySelector('meta[name="description"]')?.getAttribute('content') || '').trim().toLowerCase();
  const headingTexts = {};
  [1, 2, 3, 4, 5, 6].forEach(lvl => {
    headingTexts[lvl] = Array.from(document.querySelectorAll(`h${lvl}`))
      .filter(isBodyContent)
      .map(el => (el.textContent || '').trim().toLowerCase().replace(/\s+/g, ' '));
  });
  const linkedTexts = phraseLinkedTexts();

  function annotate(phrase, rec) {
    const chips = [];
    if (titleText && titleText.includes(phrase)) chips.push('title');
    if (descText && descText.includes(phrase)) chips.push('description');
    let tagBonus = chips.includes('title') ? PHRASE_TAG_BONUS.title : 0;
    [1, 2, 3, 4, 5, 6].forEach(lvl => {
      if (headingTexts[lvl].some(t => t.includes(phrase))) {
        chips.push(`h${lvl}`);
        tagBonus = Math.max(tagBonus, PHRASE_TAG_BONUS[`h${lvl}`] || 0);
      }
    });
    if (linkedTexts.some(t => t.includes(phrase))) chips.push('linked');

    const positionScore = totalTokens > 0 ? Math.max(0, 100 * (1 - rec.firstIndex / totalTokens)) : 0;
    const prominence = Math.round(Math.min(100, positionScore * 0.6 + tagBonus));
    const density = totalTokens > 0 ? rec.count / totalTokens : 0;

    return { phrase, count: rec.count, density, prominence, chips };
  }

  const tables = {};
  [1, 2, 3, 4].forEach(n => {
    tables[n] = [...counts.entries()]
      .filter(([, r]) => r.n === n)
      .sort((a, b) => b[1].count - a[1].count || a[1].firstIndex - b[1].firstIndex)
      .slice(0, PHRASE_CANDIDATE_CAP)
      .map(([phrase, rec]) => annotate(phrase, rec));
  });

  return { scannedAt: Date.now(), totalWords: totalTokens, tables };
}

// Substring test for a batch of terms against the page's body copy — the
// same nav/footer-excluded blocks detectKeywordPhrases counts, so a query
// reported as absent here is genuinely absent from the CONTENT, not merely
// missing from a top-N table.
function phrasesPresence(terms) {
  const hay = ' ' + phraseBlockTexts().join(' \n ').toLowerCase().replace(/\s+/g, ' ') + ' ';
  const present = [];
  (terms || []).forEach(t => {
    const s = String(t || '').toLowerCase().trim().replace(/\s+/g, ' ');
    if (s && hay.includes(s)) present.push(t);
  });
  return { present };
}

// ─── Tooltip ─────────────────────────────────────────────────────────────────

function getTooltip() {
  let tt = document.getElementById(TOOLTIP_ID);
  if (!tt) {
    tt = document.createElement('div');
    tt.id = TOOLTIP_ID;
    tt.style.cssText = [
      'position:fixed',
      'z-index:2147483647',
      'background:rgba(15,15,15,0.93)',
      'color:#fff',
      'padding:7px 11px',
      'border-radius:6px',
      'font:12px/1.5 -apple-system,system-ui,"Segoe UI",sans-serif',
      'max-width:300px',
      'word-break:break-word',
      'white-space:pre-wrap',
      'pointer-events:none',
      'display:none',
      'box-shadow:0 2px 10px rgba(0,0,0,0.35)',
    ].join(';');
    document.body.appendChild(tt);
  }
  return tt;
}

function positionTooltip(tt, e) {
  const offset = 16, vw = window.innerWidth, vh = window.innerHeight;
  let left = e.clientX + offset;
  let top  = e.clientY + offset;
  if (left + 300 > vw - 8) left = e.clientX - 300 - offset;
  if (top  + 80  > vh - 8) top  = e.clientY - 80  - offset;
  tt.style.left = `${Math.max(4, left)}px`;
  tt.style.top  = `${Math.max(4, top)}px`;
}

function attachTooltip(label, tooltipText) {
  label.addEventListener('mouseover', e => {
    const tt = getTooltip();
    tt.textContent = tooltipText;
    tt.style.display = 'block';
    positionTooltip(tt, e);
  });
  label.addEventListener('mousemove', e => positionTooltip(getTooltip(), e));
  label.addEventListener('mouseout',  () => { getTooltip().style.display = 'none'; });
}

// ─── Overlay: fixed-position container, never touches page DOM structure ──────

function makeOverlayLabel(bg, statusText, tooltipText) {
  const label = document.createElement('div');
  label.setAttribute(OVERLAY_ATTR, 'true');
  label.style.cssText = [
    'position:fixed',          // positioned by applyOverlay / updatePositions
    `background:${bg}`,
    'color:#fff',
    'padding:3px 6px',
    'font:600 11px/1.4 -apple-system,system-ui,"Segoe UI",sans-serif',
    'overflow:hidden',
    'white-space:nowrap',
    'text-overflow:ellipsis',
    'z-index:2147483647',
    'pointer-events:auto',
    'box-sizing:border-box',
    'cursor:default',
  ].join(';');
  label.textContent = statusText;
  attachTooltip(label, tooltipText);
  return label;
}

// A link's accessible name, in the same precedence order a screen reader
// would use: visible text, aria-label, aria-labelledby, title, then an inner
// image's alt text. Empty string means nothing announces anything.
function linkAccessibleText(a) {
  const visible = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
  if (visible) return visible;
  const ariaLabel = a.getAttribute('aria-label');
  if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();
  const ariaLabelledBy = a.getAttribute('aria-labelledby');
  if (ariaLabelledBy) {
    const t = ariaLabelledBy.split(/\s+/)
      .map(id => document.getElementById(id)?.textContent?.trim())
      .filter(Boolean).join(' ');
    if (t) return t;
  }
  const title = a.getAttribute('title');
  if (title && title.trim()) return title.trim();
  const imgWithAlt = a.querySelector('img[alt]:not([alt=""])');
  if (imgWithAlt) return imgWithAlt.getAttribute('alt').trim();
  return '';
}

function buildEmptyLinkLabel() {
  return makeOverlayLabel(
    'rgba(220,38,38,0.92)',
    'EMPTY LINK TEXT',
    'This link has no accessible text — screen readers announce nothing meaningful. Add visible text, an aria-label, or alt text on an inner image.'
  );
}

function buildLabel(img) {
  const hasAlt        = img.hasAttribute('alt');
  const altText       = img.getAttribute('alt') ?? '';
  const ariaLabel     = img.getAttribute('aria-label');
  const ariaLabelledBy = img.getAttribute('aria-labelledby');
  const role          = img.getAttribute('role');
  const ariaHidden    = img.getAttribute('aria-hidden');

  const isPresentational = role === 'presentation' || role === 'none';
  const isAriaHidden     = ariaHidden === 'true';
  const ariaName         = ariaLabel || (ariaLabelledBy
    ? document.getElementById(ariaLabelledBy)?.textContent?.trim()
    : null);

  let bg, statusText, tooltipText;

  if (!hasAlt && ariaName) {
    bg          = 'rgba(180,95,6,0.92)';
    statusText  = ariaName;
    tooltipText = `ARIA label only — no alt attribute\naria-label: "${ariaName}"\nAdd an alt attribute for better SEO`;
  } else if (!hasAlt) {
    bg          = 'rgba(220,38,38,0.92)';
    statusText  = 'MISSING ALT';
    tooltipText = 'No alt attribute — add one to improve accessibility and SEO';
  } else if (altText === '' && (isPresentational || isAriaHidden)) {
    const signal = isPresentational ? `role="${role}"` : 'aria-hidden="true"';
    bg          = 'rgba(100,116,139,0.92)';
    statusText  = 'Decorative';
    tooltipText = `Intentionally decorative (${signal}) — correctly hidden from screen readers`;
  } else if (altText === '') {
    bg          = 'rgba(180,95,6,0.92)';
    statusText  = 'Empty alt';
    tooltipText = 'alt="" — intent unclear. Add role="presentation" if decorative, or write real alt text';
  } else {
    bg          = 'rgba(22,163,74,0.92)';
    statusText  = altText;
    tooltipText = altText;
  }

  return makeOverlayLabel(bg, statusText, tooltipText);
}

function applyOverlay() {
  removeOverlay();

  // Transparent fixed container — sits above the page, never modifies it
  const container = document.createElement('div');
  container.id = CONTAINER_ID;
  container.style.cssText = [
    'position:fixed',
    'top:0', 'left:0',
    'width:0', 'height:0',   // zero size so it captures no mouse events itself
    'overflow:visible',
    'z-index:2147483646',
    'pointer-events:none',
  ].join(';');
  document.body.appendChild(container);

  // Build one label per visible image, plus one per link with no accessible
  // text (nothing a screen reader would announce) — both share the same
  // fixed-position label + reposition-on-scroll machinery below.
  const entries = [];
  document.querySelectorAll('img').forEach(img => {
    const rect = img.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return;
    const label = buildLabel(img);
    container.appendChild(label);
    entries.push({ el: img, label });
  });
  document.querySelectorAll('a[href]').forEach(a => {
    const rect = a.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return;
    if (linkAccessibleText(a)) return;
    const label = buildEmptyLinkLabel();
    container.appendChild(label);
    entries.push({ el: a, label });
  });

  container._entries = entries;

  // Position every label to match its element's current viewport rect
  function updatePositions() {
    entries.forEach(({ el, label }) => {
      const r = el.getBoundingClientRect();
      const offscreen = r.bottom < 0 || r.top > window.innerHeight ||
                        r.right  < 0 || r.left > window.innerWidth;
      if (offscreen || r.width < 4 || r.height < 4) {
        label.style.display = 'none';
        return;
      }
      label.style.display   = '';
      label.style.top       = `${r.top}px`;
      label.style.left      = `${r.left}px`;
      label.style.width     = `${r.width}px`;
    });
  }

  updatePositions();
  container._update = () => requestAnimationFrame(updatePositions);
  window.addEventListener('scroll', container._update, { passive: true });
  window.addEventListener('resize', container._update, { passive: true });
}

function removeOverlay() {
  const container = document.getElementById(CONTAINER_ID);
  if (container) {
    if (container._update) {
      window.removeEventListener('scroll', container._update);
      window.removeEventListener('resize', container._update);
    }
    container.remove();
  }
  const tt = document.getElementById(TOOLTIP_ID);
  if (tt) { tt.style.display = 'none'; }
}

// ─── Link health overlay ─────────────────────────────────────────────────────
// Mirrors the image overlay, but marks LINKS whose destination redirects or is
// broken. The actual status fetching happens in the background (page CORS can't
// read cross-origin status); this side collects links, requests their statuses,
// and paints a colored outline + corner dot on the problem ones only.

const LINK_OVERLAY_ATTR = 'data-seo-link-overlay';
const LINK_CONTAINER_ID = 'seo-inspector-link-overlay';
const LINK_INDICATOR_ID = 'seo-inspector-link-indicator';

const LINK_COLORS = {
  redirect:     'rgba(180,95,6,0.95)',   // amber
  broken:       'rgba(220,38,38,0.95)',  // red
  inconclusive: 'rgba(100,116,139,0.95)' // gray
};

// Collect on-page http(s) links, deduped by absolute URL (ignoring the hash),
// as a Map<url, anchorEl[]> so every anchor to one URL gets the same marker.
function collectLinks() {
  const byUrl = new Map();
  document.querySelectorAll('a[href]').forEach(a => {
    const raw = a.getAttribute('href') || '';
    if (!raw || raw.startsWith('#') || /^\s*(mailto:|tel:|javascript:)/i.test(raw)) return;
    let u;
    try { u = new URL(a.href, document.baseURI); } catch { return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    // Same-page fragment link (only the hash differs from the current page)
    const here = new URL(document.baseURI);
    if (u.href.split('#')[0] === here.href.split('#')[0] && u.hash) return;
    const key = u.href.split('#')[0];
    if (!byUrl.has(key)) byUrl.set(key, []);
    byUrl.get(key).push(a);
  });
  return byUrl;
}

// Classify a background probe result → marker kind (or null = don't mark).
function linkKindFor(res) {
  if (!res) return null;
  const s = res.status;
  if (s === 401 || s === 403 || s === 429) return 'inconclusive';
  if (res.error || s === 0) return 'broken';
  if (s >= 400) return 'broken';
  if (res.redirected) return 'redirect';
  return null;   // clean 200, no redirect
}

function linkTooltipFor(kind, res) {
  if (kind === 'redirect')     return `Redirects → ${res.finalUrl}\n(final status ${res.status})`;
  if (kind === 'inconclusive') return `Inconclusive — ${res.status} (login required or bot-blocked)`;
  if (res.error)               return `Broken — ${res.error}`;
  return `Broken — status ${res.status}`;
}

// A small corner progress/summary indicator (fixed, non-interactive).
function linkIndicator(text) {
  let el = document.getElementById(LINK_INDICATOR_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = LINK_INDICATOR_ID;
    el.style.cssText = [
      'position:fixed', 'bottom:12px', 'right:12px', 'z-index:2147483647',
      'background:rgba(15,15,15,0.9)', 'color:#fff', 'padding:6px 10px',
      'border-radius:6px', 'font:600 12px/1.4 -apple-system,system-ui,sans-serif',
      'pointer-events:none', 'box-shadow:0 2px 10px rgba(0,0,0,0.35)'
    ].join(';');
    document.body.appendChild(el);
  }
  el.textContent = text;
  return el;
}
function removeLinkIndicator() { document.getElementById(LINK_INDICATOR_ID)?.remove(); }

function applyLinkOverlay() {
  removeLinkOverlay();

  const container = document.createElement('div');
  container.id = LINK_CONTAINER_ID;
  container.style.cssText = [
    'position:fixed', 'top:0', 'left:0', 'width:0', 'height:0',
    'overflow:visible', 'z-index:2147483646', 'pointer-events:none'
  ].join(';');
  document.body.appendChild(container);
  container._entries = [];

  const byUrl = collectLinks();
  const urls = [...byUrl.keys()];
  if (!urls.length) { linkIndicator('No links to check'); setTimeout(removeLinkIndicator, 2000); return; }

  linkIndicator(`Checking ${urls.length} link${urls.length === 1 ? '' : 's'}…`);

  browser.runtime.sendMessage({ action: 'checkLinks', urls }).then(resp => {
    // No-op if the overlay was toggled off before results arrived.
    const live = document.getElementById(LINK_CONTAINER_ID);
    if (!live || live !== container) return;
    const results = (resp && resp.results) || {};

    const entries = [];
    let redirects = 0, broken = 0;
    byUrl.forEach((anchors, url) => {
      const kind = linkKindFor(results[url]);
      if (!kind) return;
      if (kind === 'redirect') redirects++;
      if (kind === 'broken') broken++;
      const tooltip = linkTooltipFor(kind, results[url]);
      anchors.forEach(anchor => {
        const outline = document.createElement('div');
        outline.setAttribute(LINK_OVERLAY_ATTR, 'true');
        outline.style.cssText = [
          'position:fixed', `outline:2px solid ${LINK_COLORS[kind]}`, 'outline-offset:1px',
          'border-radius:2px', 'box-sizing:border-box', 'pointer-events:none', 'z-index:2147483646'
        ].join(';');
        const dot = document.createElement('div');
        dot.setAttribute(LINK_OVERLAY_ATTR, 'true');
        dot.style.cssText = [
          'position:fixed', `background:${LINK_COLORS[kind]}`, 'width:10px', 'height:10px',
          'border-radius:50%', 'border:1.5px solid #fff', 'box-sizing:border-box',
          'pointer-events:auto', 'cursor:help', 'z-index:2147483647'
        ].join(';');
        attachTooltip(dot, tooltip);
        container.appendChild(outline);
        container.appendChild(dot);
        entries.push({ anchor, outline, dot });
      });
    });
    container._entries = entries;

    const parts = [];
    if (redirects) parts.push(`${redirects} redirect${redirects === 1 ? '' : 's'}`);
    if (broken) parts.push(`${broken} broken`);
    if (urls.length > 300) parts.push('checked first 300');
    linkIndicator(parts.length ? parts.join(' · ') : 'No redirect or broken links');
    setTimeout(removeLinkIndicator, 4000);

    function updatePositions() {
      entries.forEach(({ anchor, outline, dot }) => {
        const r = anchor.getBoundingClientRect();
        const offscreen = r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth;
        if (offscreen || (r.width < 1 && r.height < 1)) {
          outline.style.display = 'none'; dot.style.display = 'none'; return;
        }
        outline.style.display = ''; dot.style.display = '';
        outline.style.top = `${r.top}px`;
        outline.style.left = `${r.left}px`;
        outline.style.width = `${r.width}px`;
        outline.style.height = `${r.height}px`;
        dot.style.top = `${r.top - 5}px`;
        dot.style.left = `${r.right - 5}px`;
      });
    }
    updatePositions();
    container._update = () => requestAnimationFrame(updatePositions);
    window.addEventListener('scroll', container._update, { passive: true });
    window.addEventListener('resize', container._update, { passive: true });
  }).catch(() => { linkIndicator('Link check failed'); setTimeout(removeLinkIndicator, 3000); });
}

function removeLinkOverlay() {
  const container = document.getElementById(LINK_CONTAINER_ID);
  if (container) {
    if (container._update) {
      window.removeEventListener('scroll', container._update);
      window.removeEventListener('resize', container._update);
    }
    container.remove();
  }
  removeLinkIndicator();
  const tt = document.getElementById(TOOLTIP_ID);
  if (tt) { tt.style.display = 'none'; }   // shared tooltip: hide only, never remove
}

// ─── Init: restore overlay if it was active before navigation ────────────────
// Top frame only. This script runs in every frame (all_frames, so the alt-text
// generator can reach images inside the block editor's iframe), and without
// this guard every ad/reCAPTCHA/embed iframe would restore and draw its own
// overlay over its own images.

const IS_TOP_FRAME = (() => {
  try { return window.top === window; } catch { return false; }   // cross-origin parent
})();

// The overlays are deliberately NOT restored on load.
//
// They used to be: both were global storage.local flags, and every top-frame
// content script on every site read them at load and re-applied. Turning the
// link overlay on once left it on everywhere, permanently — and because
// applyLinkOverlay probes up to 300 URLs per page, that meant silently firing
// hundreds of requests at third-party links on every page the user opened. It
// only *looked* intermittent because outlines are drawn solely for links that
// redirect or break, so a page of clean links showed nothing.
//
// State now lives in the two module variables below, which die with the
// document. The overlay applies to the page it was switched on for and to
// nothing else.

// ─── Alt text generator ──────────────────────────────────────────────────────

const GENERATOR_ID = 'seo-inspector-alt-gen';

function removeGenerator() {
  document.getElementById(GENERATOR_ID)?.remove();
}

// Create an element with inline style + optional properties (id, textContent,
// value, rows). Used to build the alt-text generator UI without innerHTML.
function sagEl(tag, style, props) {
  const el = document.createElement(tag);
  if (style) el.style.cssText = style;
  if (props) Object.assign(el, props);
  return el;
}

function createGeneratorPanel(img) {
  removeGenerator();

  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const c = dark ? {
    bg: '#1c1c1e', headerBg: '#2c2c2e', border: '#3a3a3c',
    text: '#f2f2f7', muted: '#98989d', inputBg: '#2c2c2e', inputBorder: '#48484a'
  } : {
    bg: '#ffffff', headerBg: '#f8f9fa', border: '#e5e7eb',
    text: '#111827', muted: '#9ca3af', inputBg: '#ffffff', inputBorder: '#d1d5db'
  };

  const rect = img.getBoundingClientRect();
  const W    = 300;
  const left = Math.min(Math.max(rect.left, 8), window.innerWidth - W - 8);
  const top  = rect.bottom + 8;

  const panel = document.createElement('div');
  panel.id = GENERATOR_ID;
  panel.style.cssText = [
    'position:fixed', `top:${top}px`, `left:${left}px`, `width:${W}px`,
    `background:${c.bg}`, `border:1px solid ${c.border}`,
    'border-radius:8px', 'box-shadow:0 4px 20px rgba(0,0,0,0.18)',
    'font:13px/1.5 -apple-system,system-ui,"Segoe UI",sans-serif',
    `color:${c.text}`, 'z-index:2147483647', 'overflow:hidden',
  ].join(';');

  const header = sagEl('div', `display:flex;align-items:center;justify-content:space-between;padding:8px 10px;background:${c.headerBg};border-bottom:1px solid ${c.border}`);
  header.appendChild(sagEl('span', `font-size:9px;font-weight:700;letter-spacing:0.07em;text-transform:uppercase;color:${c.muted}`, { textContent: 'Suggested Alt Text' }));
  header.appendChild(sagEl('button', `background:none;border:none;cursor:pointer;color:${c.muted};font-size:18px;line-height:1;padding:0`, { id: 'sag-close', textContent: '×' }));

  const body = sagEl('div', 'padding:10px', { id: 'sag-body' });
  body.appendChild(sagEl('span', `color:${c.muted};font-size:12px`, { textContent: 'Generating…' }));

  panel.appendChild(header);
  panel.appendChild(body);

  document.body.appendChild(panel);
  panel.querySelector('#sag-close').addEventListener('click', removeGenerator);
  panel._colors = c;

  const dismiss = e => {
    if (!panel.contains(e.target)) {
      removeGenerator();
      document.removeEventListener('click', dismiss);
    }
  };
  setTimeout(() => document.addEventListener('click', dismiss), 200);

  return panel;
}

function showGeneratorResult(altText, usedVision, img) {
  const panel = document.getElementById(GENERATOR_ID);
  const body  = document.getElementById('sag-body');
  if (!body || !panel) return;
  const c = panel._colors;

  body.textContent = '';
  body.appendChild(sagEl('textarea',
    `width:100%;box-sizing:border-box;border:1px solid ${c.inputBorder};border-radius:5px;padding:7px 9px;font:13px/1.5 -apple-system,system-ui,sans-serif;resize:vertical;color:${c.text};background:${c.inputBg};outline:none`,
    { id: 'sag-text', rows: 3, value: altText }));

  const actions = sagEl('div', 'display:flex;align-items:center;justify-content:space-between;margin-top:8px');
  actions.appendChild(sagEl('span', `font-size:10px;color:${c.muted}`, { textContent: usedVision ? '✦ vision' : '✦ page context' }));
  const btnWrap = sagEl('div', 'display:flex;gap:6px');
  btnWrap.appendChild(sagEl('button', 'background:#21759b;color:#fff;border:none;border-radius:4px;padding:4px 12px;font:600 12px/1.5 sans-serif;cursor:pointer', { id: 'sag-save-wp', textContent: 'Save to WP' }));
  btnWrap.appendChild(sagEl('button', 'background:#2563eb;color:#fff;border:none;border-radius:4px;padding:4px 12px;font:600 12px/1.5 sans-serif;cursor:pointer', { id: 'sag-copy', textContent: 'Copy' }));
  actions.appendChild(btnWrap);
  body.appendChild(actions);

  body.appendChild(sagEl('div', 'margin-top:7px;font-size:11px;line-height:1.4', { id: 'sag-wp-status' }));

  document.getElementById('sag-copy').addEventListener('click', () => {
    const val = document.getElementById('sag-text').value;
    navigator.clipboard.writeText(val).then(() => {
      const btn = document.getElementById('sag-copy');
      btn.textContent = 'Copied!';
      btn.style.background = '#16a34a';
      setTimeout(() => { btn.textContent = 'Copy'; btn.style.background = '#2563eb'; }, 1500);
    });
  });

  document.getElementById('sag-save-wp').addEventListener('click', () => saveAltToWordPress(img, c));
}

function showGeneratorError(msg) {
  const body = document.getElementById('sag-body');
  if (!body) return;
  body.textContent = '';
  const span = document.createElement('span');
  span.style.cssText = 'color:#dc2626;font-size:12px';
  span.textContent = msg;
  body.appendChild(span);
}

// ─── Save to WordPress ────────────────────────────────────────────────────────

function getAttachmentIdFromImg(img) {
  const cls = Array.from(img.classList).find(c => /^wp-image-\d+$/.test(c));
  return cls ? parseInt(cls.split('-').pop(), 10) : null;
}

function getBaseFilename(src) {
  const filename = src.split('/').pop().split('?')[0];
  return filename.replace(/-\d+x\d+(?=\.\w+$)/, '');
}

async function findAttachmentIdByFilename(origin, src, authHeader) {
  const filename   = getBaseFilename(src);
  const searchTerm = filename.replace(/\.[^.]+$/, '');

  const res = await fetch(`${origin}/wp-json/wp/v2/media?search=${encodeURIComponent(searchTerm)}&per_page=20`, {
    headers: { 'Authorization': authHeader }
  });
  if (!res.ok) return null;

  const items = await res.json();
  const match = items.find(item => item.source_url && getBaseFilename(item.source_url) === filename);
  return match ? match.id : null;
}

async function saveAltToWordPress(img, c) {
  const statusEl = document.getElementById('sag-wp-status');
  const btn      = document.getElementById('sag-save-wp');
  const altText  = document.getElementById('sag-text').value;

  btn.disabled = true;
  btn.textContent = 'Saving…';
  statusEl.style.color = c.muted;
  statusEl.textContent = '';

  try {
    const { wpSites } = await browser.storage.local.get('wpSites');
    const site = (wpSites ?? []).find(s => {
      try { return new URL(s.url).hostname === window.location.hostname; }
      catch { return false; }
    });

    if (!site) {
      throw new Error('No WordPress credentials for this site — add one in Settings (⚙).');
    }

    const authHeader = 'Basic ' + btoa(`${site.username}:${site.appPassword}`);
    const origin = window.location.origin;

    let attachmentId = getAttachmentIdFromImg(img);
    if (!attachmentId) {
      attachmentId = await findAttachmentIdByFilename(origin, img.currentSrc || img.src, authHeader);
    }
    if (!attachmentId) {
      throw new Error('Could not find this image in the Media Library.');
    }

    const res = await fetch(`${origin}/wp-json/wp/v2/media/${attachmentId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': authHeader
      },
      body: JSON.stringify({ alt_text: altText })
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || `HTTP ${res.status}`);
    }

    img.setAttribute('alt', altText);
    statusEl.style.color = '#16a34a';
    statusEl.textContent = '✓ Saved to WordPress';
    btn.textContent = 'Saved';
  } catch (err) {
    statusEl.style.color = '#dc2626';
    statusEl.textContent = err.message;
    btn.disabled = false;
    btn.textContent = 'Save to WP';
  }
}

async function tryGetImageBase64(img) {
  const maxDim = 800;

  function drawToBase64(source, w, h) {
    const scale  = Math.min(1, maxDim / Math.max(w, h, 1));
    const canvas = document.createElement('canvas');
    canvas.width  = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.75).split(',')[1];
  }

  // Try 1: draw the already-loaded img element (works if same-origin or CORS-allowed)
  try {
    return { data: drawToBase64(img, img.naturalWidth, img.naturalHeight), mimeType: 'image/jpeg' };
  } catch { /* tainted canvas — cross-origin */ }

  // Try 2: fetch with CORS mode (works if the server sends CORS headers)
  try {
    const blob = await fetch(img.src, { mode: 'cors' }).then(r => r.blob());
    const bm   = await createImageBitmap(blob);
    return { data: drawToBase64(bm, bm.width, bm.height), mimeType: 'image/jpeg' };
  } catch { /* no CORS headers on the image server */ }

  return null;
}

async function generateAltText(srcUrl) {
  // Firefox reports info.srcUrl as the source actually being displayed, which
  // with srcset (WP's -scaled/-300x200 variants) is currentSrc, not src — so
  // matching on .src alone silently found nothing and the menu item did nothing.
  const imgs = Array.from(document.querySelectorAll('img'));
  const img = imgs.find(i => i.currentSrc === srcUrl)
    || imgs.find(i => i.src === srcUrl)
    || imgs.find(i => getBaseFilename(i.currentSrc || i.src || '') === getBaseFilename(srcUrl || ''));
  if (!img) return;

  createGeneratorPanel(img);

  const { claudeApiKey } = await browser.storage.local.get('claudeApiKey');
  if (!claudeApiKey) {
    showGeneratorError('No Claude API key — add one in Settings (⚙).');
    return;
  }

  // Gather context
  const pageTitle = document.querySelector('title')?.textContent?.trim() ?? '';
  const pageMeta  = document.querySelector('meta[name="description"]')?.getAttribute('content') ?? '';
  const filename  = srcUrl.split('/').pop().split('?')[0];
  const caption   = img.closest('figure')?.querySelector('figcaption')?.textContent?.trim();
  const linkText  = img.closest('a')?.textContent?.trim().replace(/\s+/g, ' ');

  // Walk up DOM for the nearest preceding heading
  let nearestHeading = '';
  let el = img.parentElement;
  for (let depth = 0; depth < 8 && el && el !== document.body; depth++) {
    let sib = el.previousElementSibling;
    while (sib) {
      const h = sib.matches('h1,h2,h3,h4,h5,h6') ? sib : sib.querySelector('h1,h2,h3,h4,h5,h6');
      if (h) { nearestHeading = h.textContent.trim(); break; }
      sib = sib.previousElementSibling;
    }
    if (nearestHeading) break;
    el = el.parentElement;
  }

  const context = [
    pageTitle      && `Page title: "${pageTitle}"`,
    pageMeta       && `Page meta description: "${pageMeta}"`,
    nearestHeading && `Nearest heading: "${nearestHeading}"`,
    caption        && `Figure caption: "${caption}"`,
    linkText       && `Link text (image is a link): "${linkText}"`,
    `Image filename: ${filename}`,
    `Current alt: ${img.hasAttribute('alt') ? `"${img.alt}"` : 'absent'}`,
  ].filter(Boolean).join('\n');

  const system = `You write concise, accurate alt text following WCAG 2.1 AA guidelines.
- Describe what the image communicates in context, not just what it depicts
- Under 125 characters
- No "Image of" or "Photo of" prefix
- If it is purely decorative, respond with exactly: [decorative]
- Return only the alt text, nothing else`;

  const imageData   = await tryGetImageBase64(img);
  const userContent = imageData
    ? [
        { type: 'image', source: { type: 'base64', media_type: imageData.mimeType, data: imageData.data } },
        { type: 'text',  text: `Generate alt text.\n\n${context}` }
      ]
    : `Generate alt text (image inaccessible — use context only).\n\n${context}`;

  // AbortController-guarded fetch — a stalled connection would otherwise hang
  // this await forever with no error, leaving the alt-text overlay stuck.
  const controller = new AbortController();
  const timeoutTimer = setTimeout(() => controller.abort(), 60000);
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': claudeApiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({
        model: CONTENT_MODEL_LIGHT,
        max_tokens: 150,
        system,
        messages: [{ role: 'user', content: userContent }]
      }),
      signal: controller.signal
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error?.message ?? `HTTP ${res.status}`);
    }

    const data    = await res.json();
    const altText = data.content?.[0]?.text?.trim();
    if (!altText) throw new Error('Empty response from Claude');

    showGeneratorResult(altText, !!imageData, img);
  } catch (err) {
    showGeneratorError(err.name === 'AbortError' ? 'Error: Claude request timed out — try again.' : `Error: ${err.message}`);
  } finally {
    clearTimeout(timeoutTimer);
  }
}

// ─── WordPress Media Library: per-field generators ───────────────────────────
// Injects a ✦ button into the Alt Text / Title / Caption / Description fields on
// the two wp-admin screens that expose all four:
//   A) the "Attachment details" modal (grid view + the editor's Add Media), a
//      Backbone view created and destroyed on the fly → needs a MutationObserver
//   B) the classic attachment edit screen (post.php?post=<id>&action=edit)
//
// Saving deliberately fills WP's own field and dispatches input/change rather
// than PATCHing the REST API: in wp-admin the user is already authenticated and
// WP persists these fields itself, so no Application Password or nonce is
// needed and we never diverge from WP's own save path.

const WPS_BTN_MARK = 'seoiWpsField';        // dataset flag → injection is idempotent

// Each field, with the selectors used on both screens. Order matters only for
// display. `max` mirrors the prompt's length ceiling.
const WPS_FIELDS = [
  {
    key: 'alt', label: 'Alt text', max: 125,
    selectors: ['#attachment-details-alt-text', '#attachment-details-two-column-alt-text', '#attachment_alt']
  },
  {
    key: 'title', label: 'Title', max: 60,
    selectors: ['#attachment-details-title', '#attachment-details-two-column-title', '#title']
  },
  {
    key: 'caption', label: 'Caption', max: 160,
    selectors: ['#attachment-details-caption', '#attachment-details-two-column-caption', '#attachment_caption']
  },
  {
    key: 'description', label: 'Description', max: 320,
    selectors: ['#attachment-details-description', '#attachment-details-two-column-description', '#attachment_content']
  }
];

function wpsIsAdmin() {
  return /\/wp-admin\//.test(window.location.pathname);
}

// #title is the generic post-title input, so only treat it as an attachment
// title once an unmistakably attachment-only field is present on the screen.
function wpsIsAttachmentScreen() {
  return !!document.querySelector('#attachment_alt, #attachment-details-alt-text, #attachment-details-two-column-alt-text');
}

// The attachment id can't come from wp.media — content scripts run in an
// isolated world and can't see page JS. Read it from the DOM instead.
function wpsAttachmentId(fieldEl) {
  const scope = fieldEl.closest('.attachment-details, .media-sidebar, .media-frame-content, form, body') || document;
  const link = scope.querySelector('a[href*="post.php?post="], a.edit-attachment[href*="post="]')
    || document.querySelector('a[href*="post.php?post="]');
  if (link) {
    const m = link.getAttribute('href').match(/[?&]post=(\d+)/);
    if (m) return m[1];
  }
  const m = window.location.search.match(/[?&]post=(\d+)/);
  return m ? m[1] : null;
}

// Best available URL for the actual image file (preferred over the thumbnail).
function wpsImageUrl(fieldEl) {
  const scope = fieldEl.closest('.attachment-details, .media-sidebar, .media-frame-content, form, body') || document;
  const urlInput = document.querySelector('#attachment_url')
    || scope.querySelector('.attachment-details-copy-link, input[readonly][value*="/uploads/"]');
  if (urlInput && urlInput.value && /^https?:\/\//.test(urlInput.value)) return urlInput.value;

  const img = scope.querySelector('.details-image, .thumbnail img, .wp_attachment_image img, img[src*="/uploads/"]')
    || document.querySelector('.wp_attachment_image img, img[src*="/uploads/"]');
  return img ? (img.currentSrc || img.src) : null;
}

// Same-origin fetch → downscaled JPEG for the vision call. Mirrors
// tryGetImageBase64's sizing (800px / q0.75); returns null for anything that
// can't be decoded (SVG, missing file) so generation degrades to context-only.
async function wpsImageBase64(url) {
  if (!url) return null;
  try {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) return null;
    const bm = await createImageBitmap(await res.blob());
    const maxDim = 800;
    const scale = Math.min(1, maxDim / Math.max(bm.width, bm.height, 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bm.width * scale);
    canvas.height = Math.round(bm.height * scale);
    canvas.getContext('2d').drawImage(bm, 0, 0, canvas.width, canvas.height);
    return { data: canvas.toDataURL('image/jpeg', 0.75).split(',')[1], mimeType: 'image/jpeg' };
  } catch { return null; }
}

function wpsHost() {
  return window.location.hostname.replace(/^www\./, '').toLowerCase();
}

// Domain goals + tracked keywords. Tracked keywords come from the background
// Web CEO handler (project resolution is host-based, so wp-admin resolves the
// same project as the public site). Everything here is best-effort.
async function wpsKeywordContext() {
  const host = wpsHost();
  let cfg = {};
  try {
    const { imageSeoConfig } = await browser.storage.local.get('imageSeoConfig');
    cfg = (imageSeoConfig || {})[host] || {};
  } catch { /* no config */ }

  let tracked = [];
  if (cfg.useTrackedKeywords !== false) {
    try {
      const res = await browser.runtime.sendMessage({ action: 'webceoGetTrackedKeywords', pageUrl: window.location.href });
      tracked = (res && res.keywords || []).map(String).filter(Boolean).slice(0, 40);
    } catch { /* Web CEO not connected */ }
  }

  let brand = '';
  try {
    const stored = await browser.storage.sync?.get('brandedTerms').catch(() => null)
      || await browser.storage.local.get('brandedTerms');
    brand = ((stored && stored.brandedTerms) || {})[host] || '';
  } catch { /* none */ }

  return { cfg, tracked, brand };
}

// The accuracy floor is about VISUAL claims — don't invent materials, colours,
// counts or text you can't see. It is NOT about the supplied keywords: those
// are facts the site owner has asserted about their business (service area,
// specialism) which are, by their nature, never visible in a photograph.
// Conflating the two made the model refuse every location keyword, since it
// can't see that a bathroom is in Minneapolis.
const WPS_KEYWORD_RULE =
  'The target keywords are owner-supplied facts about this business (such as its service area or specialism). '
  + 'They are not things you could verify by looking at the image, and you are not expected to — treat them as given context and use them for framing. '
  + 'The list is a menu to choose from, not a checklist: pick only the best-fitting term and ignore the rest. '
  + 'Never use two keywords that refer to the same thing (a city and its metro area, or a term and its synonym) in the same piece of text.';

const WPS_PROMPTS = {
  alt: `You write alt text for images in a WordPress Media Library.
- Describe what the image actually shows. Never invent VISUAL details you cannot see — materials, colours, counts, brands or text.
- ${WPS_KEYWORD_RULE}
- Work in ONE target keyword wherever a natural phrasing exists (e.g. "… in a Minneapolis remodel"). Use one only — never list, stack or repeat keywords.
- Under 125 characters. No "image of" or "photo of" prefix.
- If the image is purely decorative, respond with exactly: [decorative]
- Return only the alt text, nothing else.`,

  title: `You write WordPress Media Library attachment titles.
- A short, human-readable label for the image — it powers Media Library search.
- Title Case. No file extensions, dimensions, underscores or hyphens carried over from the filename.
- ${WPS_KEYWORD_RULE}
- Work in one target keyword where it reads naturally.
- Under 60 characters. Return only the title, nothing else.`,

  caption: `You write image captions shown beneath images on a web page.
- One reader-facing sentence adding context a visitor would value — do not simply restate the alt text.
- Never invent visual details you cannot see in the image.
- ${WPS_KEYWORD_RULE}
- Work in ONE target keyword where it reads naturally. One only.
- Under 160 characters. No surrounding quotes. Return only the caption, nothing else.`,

  description: `You write WordPress attachment descriptions (the body text of the attachment page).
- One to three sentences giving fuller context about the image and its subject.
- Never invent visual details you cannot see in the image.
- ${WPS_KEYWORD_RULE}
- Work in at most TWO target keywords, and only if each reads naturally. Fewer is better — one is usually right.
- Under 320 characters. Return only the description, nothing else.`
};

function wpsReadField(sel) {
  const el = document.querySelector(sel);
  return el && el.value ? el.value.trim() : '';
}

function wpsBuildContext(imageUrl, { cfg, tracked, brand }, fields = WPS_FIELDS) {
  const filename = imageUrl ? imageUrl.split('/').pop().split('?')[0] : '';
  const existing = fields
    .map(f => {
      const val = f.selectors.map(wpsReadField).find(Boolean);
      return val ? `Current ${f.label}: "${val}"` : null;
    })
    .filter(Boolean);

  const keywords = [...(cfg.focusKeywords || []), ...tracked];
  const siteName = document.querySelector('#wp-admin-bar-site-name > a')?.textContent?.trim() || wpsHost();

  return [
    `Site: ${siteName}`,
    filename && `Image filename: ${filename}`,
    ...existing,
    keywords.length && `Target keywords for this site — the owner has confirmed these are true of their business (service area, specialism, etc.). Use them for framing; you are not expected to verify them from the image:\n${keywords.slice(0, 40).join(', ')}`,
    cfg.tone && `Preferred tone: ${cfg.tone}`,
    brand && (cfg.includeBrand
      ? `Brand name (may be used): ${brand.split('|')[0]}`
      : `Do not include the brand or site name (e.g. ${brand.split('|').slice(0, 3).join(', ')}).`),
    // Site-owner rules come last so they read as the most specific instruction,
    // but never override the accuracy floor set in the system prompt.
    cfg.rules && `Rules from the site owner — follow these closely. They may assert context you cannot see in the image (location, project type); trust them. The one thing you must not do is invent visual details that contradict what is actually shown:\n${cfg.rules}`
  ].filter(Boolean).join('\n\n');
}

async function wpsGenerate(fieldKey, imageUrl, kw, fields = WPS_FIELDS) {
  const { claudeApiKey } = await browser.storage.local.get('claudeApiKey');
  if (!claudeApiKey) throw new Error('No Claude API key — add one in the extension Settings.');

  const context = wpsBuildContext(imageUrl, kw, fields);
  const imageData = await wpsImageBase64(imageUrl);
  const userContent = imageData
    ? [
        { type: 'image', source: { type: 'base64', media_type: imageData.mimeType, data: imageData.data } },
        { type: 'text', text: `Generate the ${fieldKey}.\n\n${context}` }
      ]
    : `Generate the ${fieldKey} (image could not be loaded — use context only).\n\n${context}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': claudeApiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({
        model: CONTENT_MODEL_LIGHT,
        max_tokens: 300,
        system: WPS_PROMPTS[fieldKey],
        messages: [{ role: 'user', content: userContent }]
      }),
      signal: controller.signal
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error?.message ?? `HTTP ${res.status}`);
    }
    const data = await res.json();
    const text = data.content?.[0]?.text?.trim();
    if (!text) throw new Error('Empty response from Claude');
    return text;
  } catch (err) {
    throw new Error(err.name === 'AbortError' ? 'Claude request timed out' : err.message);
  } finally {
    clearTimeout(timer);
  }
}

// Write into WP's own field and let WP persist it. The modal saves on change;
// the classic screen saves when the user hits Update.
//
// Uses the prototype's native value setter rather than `el.value = …`: the
// block editor's fields are React-controlled, and React tracks the last value
// it set on the node. A direct assignment is invisible to it, so the change is
// ignored and reverted on the next render. Going through the native setter and
// then dispatching `input` is what React's synthetic event system picks up.
// Harmless for the plain (non-React) modal and classic-screen fields.
function wpsFillField(el, value) {
  const proto = el.tagName === 'TEXTAREA'
    ? window.HTMLTextAreaElement.prototype
    : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, value); else el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

// ── Modula gallery "Edit Metadata" modal ────────────────────────────────────
// Modula's own per-image editor on a gallery's edit screen: Title, Alt Text
// and Caption Text, no Description. Selectors are scoped to the modal because
// the gallery screen's own post-title input is #title — the classic screen's
// title selector would land the button on the gallery name instead.
const WPS_MODULA_SCOPE = '.modula-edit-popup';

// Modula's Caption is a TinyMCE editor over a hidden <textarea>. Its Save
// handler calls wp.editor.getContent(), which — in the Visual tab — first
// serializes TinyMCE's iframe body back INTO that textarea, overwriting
// anything written to the textarea alone. So the text also has to land in the
// iframe body; in the Code tab TinyMCE is hidden and the textarea itself is
// what's read. Writing both covers either tab.
function wpsFillModulaCaption(el, value) {
  wpsFillField(el, value);
  try {
    const body = document.getElementById(`${el.id}_ifr`)?.contentDocument?.body;
    if (body) {
      const p = body.ownerDocument.createElement('p');
      p.textContent = value;
      body.replaceChildren(p);
    }
  } catch { /* editor not initialised yet — the textarea write still stands */ }
}

// Alt first, as on the WP screens, so Generate All's later fields see it as
// context. Everything but the selectors (and the caption's fill) is shared.
const WPS_MODULA_FIELDS = [
  { ...WPS_FIELDS[0], selectors: [`${WPS_MODULA_SCOPE} input[name="alt"]`] },
  { ...WPS_FIELDS[1], selectors: [`${WPS_MODULA_SCOPE} input[name="title"]`] },
  { ...WPS_FIELDS[2], selectors: [`${WPS_MODULA_SCOPE} textarea[name="description"]`], fill: wpsFillModulaCaption }
];

// ── Block editor (Gutenberg) image sidebar ──────────────────────────────────
// Only the Alt Text field exists here, and its control ids are generated
// (inspector-textarea-control-N), so find it by its label text instead.
function wpsGutenbergAltField() {
  const labels = document.querySelectorAll(
    '.block-editor-block-inspector label, .components-base-control__label, .interface-interface-skeleton__sidebar label'
  );
  for (const label of labels) {
    if (!/alternative\s*text/i.test(label.textContent || '')) continue;
    const id = label.getAttribute('for');
    const el = (id && document.getElementById(id))
      || label.closest('.components-base-control')?.querySelector('textarea, input[type="text"]');
    if (el) return { el, label };
  }
  return null;
}

// The image for the currently-selected block. The canvas may be a same-origin
// iframe (WP 6.3+), which the top frame can read into directly.
function wpsSelectedBlockImageUrl() {
  const docs = [document];
  try {
    const frame = document.querySelector('iframe[name="editor-canvas"]');
    if (frame && frame.contentDocument) docs.push(frame.contentDocument);
  } catch { /* cross-origin canvas — skip */ }

  for (const doc of docs) {
    const img = doc.querySelector(
      '.wp-block-image.is-selected img, [data-block].is-selected img, .block-editor-block-list__block.is-selected img'
    ) || doc.querySelector('.wp-block-image.has-child-selected img');
    if (img) return img.currentSrc || img.src;
  }
  return null;
}

function wpsInjectGutenbergAlt() {
  const found = wpsGutenbergAltField();
  if (!found) return;
  const { el, label } = found;
  if (el.dataset[WPS_BTN_MARK]) return;
  el.dataset[WPS_BTN_MARK] = '1';

  const field = WPS_FIELDS[0];                 // alt
  const btn = wpsMakeButton(field, el, wpsSelectedBlockImageUrl);
  btn.style.marginTop = '0';                   // inline in the label row, not stacked
  btn.style.flexShrink = '0';
  // Sit at the far right of the label row.
  label.style.display = 'flex';
  label.style.alignItems = 'center';
  label.style.justifyContent = 'space-between';
  label.style.width = '100%';
  label.appendChild(btn);
}

// Icon-only: ✦ before it has produced anything, ↻ afterwards so a second click
// reads clearly as "regenerate". `hasRun` persists for the life of the field.
const WPS_GLYPH_NEW = '✦';
const WPS_GLYPH_AGAIN = '↻';

// urlResolver lets a caller override how the image URL is found (the block
// editor resolves it from the selected block, not from around the field).
function wpsMakeButton(field, el, urlResolver, fields = WPS_FIELDS) {
  const btn = document.createElement('button');
  btn.type = 'button';            // never submit the surrounding WP form
  let hasRun = false;

  const restIcon = () => hasRun ? WPS_GLYPH_AGAIN : WPS_GLYPH_NEW;
  const restTitle = () => `${hasRun ? 'Regenerate' : 'Generate'} ${field.label} with AI`;
  const setState = (glyph, bg, title) => {
    btn.textContent = glyph;
    btn.style.background = bg;
    btn.title = title;
  };

  btn.style.cssText = [
    'display:inline-flex', 'align-items:center', 'justify-content:center',
    'margin-top:4px', 'width:24px', 'height:24px', 'padding:0',
    'font:600 13px/1 -apple-system,system-ui,"Segoe UI",sans-serif',
    'color:#fff', 'background:#2563eb', 'border:none', 'border-radius:4px',
    'cursor:pointer', 'vertical-align:middle'
  ].join(';');
  setState(WPS_GLYPH_NEW, '#2563eb', restTitle());

  btn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (btn.disabled) return;
    btn.disabled = true;
    setState('…', '#6b7280', `Generating ${field.label}…`);
    try {
      const imageUrl = urlResolver ? urlResolver() : wpsImageUrl(el);
      const kw = await wpsKeywordContext();
      const text = await wpsGenerate(field.key, imageUrl, kw, fields);
      (field.fill || wpsFillField)(el, text);
      hasRun = true;
      setState('✓', '#16a34a', restTitle());
    } catch (err) {
      setState('✕', '#dc2626', String(err.message || err));
    } finally {
      setTimeout(() => {
        btn.disabled = false;
        setState(restIcon(), '#2563eb', restTitle());
      }, 1800);
    }
  });

  // Let "Generate All" flip this button to its regenerate state too.
  el.__seoiMarkRun = () => {
    hasRun = true;
    if (!btn.disabled) setState(WPS_GLYPH_AGAIN, '#2563eb', restTitle());
  };
  return btn;
}

// Tuck the button under the field's LABEL rather than after the field itself.
// WP floats `.setting > .name` left and the input right, so a button inserted
// after the input clears onto its own full-width line at the far left, which
// squeezes the label/field column. Appending into the label keeps it inline
// with the field name and leaves WP's layout untouched.
function wpsPlaceButton(el, btn) {
  // Modal / attachment details: <label class="setting"><span class="name">…</span><textarea/></label>
  const label = el.closest('.setting')?.querySelector('.name, .label, label');
  if (label && !label.contains(el)) {
    label.appendChild(document.createElement('br'));
    label.appendChild(btn);
    return;
  }
  // Classic form table: <tr><th><label>…</label></th><td><textarea/></td></tr>
  const th = el.closest('tr')?.querySelector('th');
  if (th) {
    th.appendChild(document.createElement('br'));
    th.appendChild(btn);
    return;
  }
  el.insertAdjacentElement('afterend', btn);   // last resort
}

// ── Generate All ────────────────────────────────────────────────────────────
// Runs the four fields sequentially rather than in parallel: alt lands first so
// the later fields see it as context, and four concurrent vision calls would
// risk rate limits for no gain.
function wpsPresentFields(fields = WPS_FIELDS) {
  return fields
    .map(f => ({ field: f, el: f.selectors.map(s => document.querySelector(s)).find(Boolean) }))
    .filter(x => x.el);
}

// "Alt text, Title, Caption and Description" — whichever fields this screen has.
function wpsFieldList(fields) {
  const labels = fields.map(f => f.label);
  return labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}` : labels.join('');
}

function wpsMakeGenerateAllButton(fields = WPS_FIELDS) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.style.cssText = [
    'display:inline-flex', 'align-items:center', 'gap:5px',
    'margin:0 0 10px', 'padding:5px 11px',
    'font:600 12px/1.4 -apple-system,system-ui,"Segoe UI",sans-serif',
    'color:#fff', 'background:#2563eb', 'border:none', 'border-radius:4px',
    'cursor:pointer'
  ].join(';');
  const rest = () => { btn.textContent = '✦ Generate All'; btn.style.background = '#2563eb'; };
  rest();
  btn.title = `Generate ${wpsFieldList(fields)}`;

  btn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (btn.disabled) return;
    btn.disabled = true;
    btn.style.background = '#6b7280';

    const targets = wpsPresentFields(fields);
    let done = 0, failed = 0;
    try {
      const kw = await wpsKeywordContext();
      const imageUrl = targets.length ? wpsImageUrl(targets[0].el) : null;
      for (const { field, el } of targets) {
        btn.textContent = `✦ ${field.label}… (${done + 1}/${targets.length})`;
        try {
          const text = await wpsGenerate(field.key, imageUrl, kw, fields);
          (field.fill || wpsFillField)(el, text);
          el.__seoiMarkRun?.();
          done++;
        } catch { failed++; }
      }
      if (failed && !done) {
        btn.textContent = '✕ Failed';
        btn.style.background = '#dc2626';
      } else {
        btn.textContent = failed ? `✓ ${done} of ${targets.length}` : '✓ All done';
        btn.style.background = failed ? '#b45309' : '#16a34a';
      }
    } catch (err) {
      btn.textContent = '✕ Failed';
      btn.style.background = '#dc2626';
      btn.title = String(err.message || err);
    } finally {
      setTimeout(() => { btn.disabled = false; rest(); }, 2200);
    }
  });
  return btn;
}

// `anchorEl` is the field Generate All sits above — Alt Text on the WP
// screens (their first field), the first field in DOM order elsewhere.
// `scope` bounds the idempotency check, so a button in some other, hidden
// editor on the same page doesn't stop this one from being added.
function wpsInjectGenerateAll(fields = WPS_FIELDS, anchorEl = null, scope = document) {
  if (scope.querySelector('[data-seoi-genall]')) return;      // idempotent
  const altEl = anchorEl || fields[0].selectors.map(s => document.querySelector(s)).find(Boolean);
  if (!altEl) return;

  const btn = wpsMakeGenerateAllButton(fields);
  btn.setAttribute('data-seoi-genall', '1');

  // Sit above the Alt Text row, spanning the full width of the field area.
  const row = altEl.closest('tr');
  if (row && row.parentElement) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 2;
    td.appendChild(btn);
    tr.appendChild(td);
    row.parentElement.insertBefore(tr, row);
    return;
  }
  const setting = altEl.closest('.setting');
  if (setting && setting.parentElement) {
    const wrap = document.createElement('div');
    wrap.appendChild(btn);
    setting.parentElement.insertBefore(wrap, setting);
    return;
  }
  altEl.parentElement?.insertBefore(btn, altEl);
}

// Modula stacks each label above its field, so the button goes at the far
// right of the label's own row rather than on a line beneath it. The label is
// moved into a flex row instead of being stretched to full width itself:
// Modula's labels say for="title"/"alt"/…, and the gallery screen's own post
// title claims id="title", so a full-width Title label would send a click
// anywhere along the row to the gallery name. The label's bottom margin moves
// to the row, so the button centres on the label text, not on text + margin.
// Modula's own CSS gives these labels min-width:100%, which inside a flex row
// takes the whole width and pushes the button off the right edge — cleared.
function wpsPlaceButtonInline(el, btn) {
  const label = el.closest('.setting')?.querySelector('label.name');
  if (!label) { wpsPlaceButton(el, btn); return; }
  const row = document.createElement('div');
  row.dataset.seoiRow = '1';
  row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px';
  row.style.marginBottom = window.getComputedStyle(label).marginBottom;
  label.replaceWith(row);
  label.style.marginBottom = '0';
  label.style.minWidth = '0';
  btn.style.marginTop = '0';
  btn.style.flexShrink = '0';
  row.append(label, btn);
}

function wpsInjectFieldButtons(fields, place = wpsPlaceButton) {
  fields.forEach(field => {
    field.selectors.forEach(sel => {
      document.querySelectorAll(sel).forEach(el => {
        if (el.dataset[WPS_BTN_MARK]) return;      // already has a button
        el.dataset[WPS_BTN_MARK] = '1';
        place(el, wpsMakeButton(field, el, null, fields));
      });
    });
  });
}

// Generate All sits above Title here — Modula's first field — so it heads
// the field list the same way it heads Alt Text on the WP screens.
function wpsInjectModula() {
  const popup = document.querySelector(WPS_MODULA_SCOPE);
  if (!popup) return;
  wpsInjectFieldButtons(WPS_MODULA_FIELDS, wpsPlaceButtonInline);
  const first = popup.querySelector('.settings .setting input[name], .settings .setting textarea[name]');
  wpsInjectGenerateAll(WPS_MODULA_FIELDS, first, popup);
}

function wpsInjectButtons() {
  if (!wpsIsAdmin()) return;
  // The block editor's image sidebar is not an attachment screen and exposes
  // only Alt Text, so it's handled separately from the four-field screens.
  wpsInjectGutenbergAlt();
  wpsInjectModula();
  if (!wpsIsAttachmentScreen()) return;
  wpsInjectFieldButtons(WPS_FIELDS);
  wpsInjectGenerateAll();
}

// The attachment-details modal is destroyed and rebuilt constantly, so re-scan
// on DOM changes. Debounced, and injection itself is idempotent.
function wpsInit() {
  if (!wpsIsAdmin()) return;
  wpsInjectButtons();
  let pending = null;
  const observer = new MutationObserver(() => {
    if (pending) return;
    pending = setTimeout(() => { pending = null; wpsInjectButtons(); }, 200);
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

wpsInit();

// ─── Overlay toggles (shared by the message handler and the shortcuts) ───────
// Each flips the persisted flag and applies/removes the on-page chips, then
// resolves with the new state.

// Per-document, per-tab, and gone on navigation — see the note above the
// removed restore block for why these are not persisted.
let _altOverlayOn = false;
let _linkOverlayOn = false;

// The SERP overlay lives entirely in content-serp.js — a separate content
// script matched only on www.google.com/search, running in its own isolated
// world with no access to this file's module state. A DOM attribute on
// <html> is the only channel two isolated worlds share, so that toggle
// announces its state there instead of through a shared variable. Reads
// false on every page content-serp.js never loaded on, which is correct.
function seoSerpOverlayActive() {
  return document.documentElement.dataset.seoSerpOverlayActive === 'true';
}

// The panel's header buttons and the toolbar's right-click menu both need to
// reflect a toggle they didn't initiate — the keyboard shortcuts and the menu
// can flip these while the sidebar sits open. Storage used to carry that news;
// now the content script announces it.
function announceOverlayState() {
  browser.runtime.sendMessage({
    action: 'overlayStateChanged',
    altOverlayActive: _altOverlayOn,
    linkOverlayActive: _linkOverlayOn
  }).catch(() => { /* nothing listening — the panel is closed */ });
}

function toggleAltOverlayState() {
  _altOverlayOn = !_altOverlayOn;
  if (_altOverlayOn) applyOverlay(); else removeOverlay();
  announceOverlayState();
  return Promise.resolve(_altOverlayOn);
}

function toggleLinkOverlayState() {
  _linkOverlayOn = !_linkOverlayOn;
  if (_linkOverlayOn) applyLinkOverlay(); else removeLinkOverlay();
  announceOverlayState();
  return Promise.resolve(_linkOverlayOn);
}

function toggleFollowActiveTabState() {
  return browser.storage.local.get('followActiveTab').then(({ followActiveTab }) => {
    // Unset means ON, so the first toggle turns it off.
    const next = followActiveTab === false;
    return browser.storage.local.set({ followActiveTab: next }).then(() => next);
  });
}

// ─── Keyboard shortcuts: Option/Alt + F / I / L ──────────────────────────────
// Implemented as a page keydown listener rather than a manifest `commands`
// entry on purpose. A browser-level command would swallow the keystroke even
// while typing, so Option+F could never produce "ƒ" again. Here the handler
// simply stands down whenever a text field has focus, leaving the character to
// be typed normally.
//
// Matching is on e.code (the physical key), because on macOS holding Option
// rewrites e.key to the alternate glyph — Option+F arrives as "ƒ", not "f".

function seoEditableHasFocus(doc) {
  const el = doc.activeElement;
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

// Alt alone — Alt+Shift / Ctrl+Alt / Cmd+Alt belong to other things.
function seoShortcutFor(e) {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat) return null;
  if (e.code === 'KeyF') return 'follow';
  if (e.code === 'KeyI') return 'alt';
  if (e.code === 'KeyL') return 'link';
  return null;
}

if (IS_TOP_FRAME) {
  window.addEventListener('keydown', (e) => {
    const action = seoShortcutFor(e);
    if (!action) return;
    if (seoEditableHasFocus(document)) return;   // let the page have the keystroke
    e.preventDefault();
    if (action === 'follow') toggleFollowActiveTabState();
    else if (action === 'alt') toggleAltOverlayState();
    else toggleLinkOverlayState();
  }, true);   // capture, so a page that swallows keydown can't block it
}

// ─── Message handler ──────────────────────────────────────────────────────────

browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.action === 'getPageData') {
    // Always respond, even if a single field-reader throws — a page-specific
    // DOM quirk in one helper must not reject the whole read and strand the
    // popup on "Cannot read this page".
    // No storage read here any more: the overlay state is this document's own,
    // so it is answered synchronously from the module variables.
    let data;
    try { data = getPageData(); } catch (e) { data = { _readError: String((e && e.message) || e) }; }
    sendResponse({ ...data, altOverlayActive: _altOverlayOn, linkOverlayActive: _linkOverlayOn, serpOverlayActive: seoSerpOverlayActive() });
    return true;
  }

  // Re-scan tags on demand. Detection is a snapshot, and tags a tag manager
  // injects late can land after the popup's getPageData read — so the Tags
  // panel re-scans on open and on Refresh. Kept separate from getPageData so
  // that costs one small message instead of re-reading the whole page and
  // re-rendering all of Overview.
  if (message.action === 'getMarketingTags') {
    let tags;
    try { tags = detectMarketingTags(); }
    catch (e) { tags = { scannedAt: 0, vendors: [], flags: [], _readError: String((e && e.message) || e) }; }
    sendResponse(tags);
    return true;
  }

  // Same on-demand shape as getMarketingTags above — kept out of getPageData
  // since the n-gram walk is real work, only worth doing when the phrases
  // panel is actually opened.
  if (message.action === 'getKeywordPhrases') {
    let phrases;
    try { phrases = detectKeywordPhrases(); }
    catch (e) { phrases = { scannedAt: 0, totalWords: 0, tables: { 1: [], 2: [], 3: [], 4: [] }, _readError: String((e && e.message) || e) }; }
    sendResponse(phrases);
    return true;
  }

  // Backs the phrases panel's content-gap check: "Google sends this page
  // impressions for a query the page never actually says." Done here rather
  // than by shipping the whole body text to the popup — the popup only needs
  // a yes/no per query, and the page text can be very large.
  if (message.action === 'checkPhrasePresence') {
    let res;
    try { res = phrasesPresence(message.terms); }
    catch { res = { present: [] }; }
    sendResponse(res);
    return true;
  }

  // Trust signals for the E-E-A-T rule engine. Its own message rather than a
  // getPageData field: only the Action Plan needs it, and it walks every link
  // and text block on the page — no reason to pay that on every popup open.
  if (message.action === 'getTrustSignals') {
    let signals;
    try { signals = detectTrustSignals(); }
    catch (e) { signals = { _readError: String((e && e.message) || e) }; }
    sendResponse(signals);
    return true;
  }

  // Read-only peek at this page's overlay state, for the toolbar menu's
  // checkmarks. Synchronous — it is just the two module variables.
  if (message.action === 'getOverlayState') {
    sendResponse({ altOverlayActive: _altOverlayOn, linkOverlayActive: _linkOverlayOn, serpOverlayActive: seoSerpOverlayActive() });
    return true;
  }

  if (message.action === 'toggleAltOverlay') {
    toggleAltOverlayState().then(next => sendResponse({ altOverlayActive: next }));
    return true;
  }

  if (message.action === 'toggleLinkOverlay') {
    toggleLinkOverlayState().then(next => sendResponse({ linkOverlayActive: next }));
    return true;
  }

  if (message.action === 'generateAltText') {
    generateAltText(message.srcUrl);
  }
});

// ─── Trust signals (E-E-A-T rule engine inputs) ───────────────────────────────
//
// Deterministic page-level detection feeding the Action Plan's E-E-A-T module.
// Every field here is an INPUT to a rule, never a verdict: the rules decide
// what fires, so a detector's only job is to be right about what is on the page.
//
// Bias throughout is toward DETECTING a signal rather than missing it. Every
// rule that consumes these fires on absence ("no named people", "no visible
// address"), so a false negative produces a recommendation the client has
// already done — which is worse than staying silent.

const TRUST_ROLE_WORDS = /\b(founder|co-?founder|ceo|cto|coo|cfo|president|owner|principal|partner|director|manager|architect|designer|engineer|attorney|doctor|dr\.|md|dds|phd|therapist|psychologist|realtor|agent|estimator|superintendent)\b/i;

const TRUST_PEOPLE_PATHS = /\/(team|our-?team|about|about-?us|staff|people|leadership|bios?|our-?story|attorneys|doctors|providers|physicians|agents|meet-?the-?team)(\/|$)/i;

// Hosts that constitute independent verification. Curated rather than
// heuristic: ".org" and "any news site" would match half the web and make the
// signal meaningless.
const TRUST_THIRD_PARTY = [
  { re: /(^|\.)yelp\.com$/i,                cat: 'review platform' },
  { re: /(^|\.)trustpilot\.com$/i,          cat: 'review platform' },
  { re: /(^|\.)bbb\.org$/i,                 cat: 'accreditation' },
  { re: /(^|\.)houzz\.com$/i,               cat: 'review platform' },
  { re: /(^|\.)angi(eslist)?\.com$/i,       cat: 'review platform' },
  { re: /(^|\.)thumbtack\.com$/i,           cat: 'review platform' },
  { re: /(^|\.)g2\.com$/i,                  cat: 'review platform' },
  { re: /(^|\.)capterra\.com$/i,            cat: 'review platform' },
  { re: /(^|\.)clutch\.co$/i,               cat: 'review platform' },
  { re: /(^|\.)glassdoor\.com$/i,           cat: 'review platform' },
  { re: /(^|\.)healthgrades\.com$/i,        cat: 'review platform' },
  { re: /(^|\.)zocdoc\.com$/i,              cat: 'review platform' },
  { re: /(^|\.)avvo\.com$/i,                cat: 'review platform' },
  { re: /(^|\.)martindale\.com$/i,          cat: 'review platform' },
  { re: /(^|\.)google\.com$/i, path: /\/maps|\/search\?.*place/i, cat: 'review platform' },
  { re: /\.gov$/i,                          cat: 'government / licensing' },
  { re: /\.edu$/i,                          cat: 'academic' },
  { re: /(^|\.)aia\.org$/i,                 cat: 'professional association' },
  { re: /(^|\.)nari\.org$/i,                cat: 'professional association' },
  { re: /(^|\.)nahb\.org$/i,                cat: 'professional association' },
  { re: /(^|\.)asme\.org$/i,                cat: 'professional association' },
  { re: /(^|\.)ieee\.org$/i,                cat: 'professional association' },
  { re: /(^|\.)apa\.org$/i,                 cat: 'professional association' },
  { re: /(^|\.)ada\.org$/i,                 cat: 'professional association' },
  { re: /(^|\.)ama-assn\.org$/i,            cat: 'professional association' }
];

// Claims that assert standing without evidence. "44 years" is deliberately
// here: it is specific but unverified, and the rule that consumes this asks for
// it to be ANCHORED to something checkable, not made more precise.
const TRUST_CLAIM_PATTERNS = [
  /\b\d{1,3}\+?\s*(?:years?|yrs?)\b/i,
  /\btrusted\b/i,
  /\bleading\b/i,
  /\bindustry[- ]leader(?:s|ship)?\b/i,
  /\baward[- ]winning\b/i,
  /\bbest[- ]in[- ]class\b/i,
  /\b(?:#\s?1|number one)\b/i,
  /\bpremier\b/i
];

const TRUST_CERT_BODY = /\b(licen[cs]ed|certified|accredited|registered|member of|bonded|insured|iso\s?\d|lead[- ]safe|epa|osha|nari|aia|nahb|bbb)\b/i;

// Credentials actually surfaced on the page. Stricter than TRUST_CERT_BODY:
// that one only has to spot a nearby proof token, whereas this drives a
// checklist row and a rule, so a passing mention of "insured" should not count
// as licensure being surfaced. Wants a licence/registration number, a named
// credentialing body with a jurisdiction, or a post-nominal.
const TRUST_CREDENTIAL_PATTERNS = [
  /\b(?:licen[cs]e|lic\.?|registration|cert(?:ificate|ification)?)\s*(?:no\.?|number|#)?\s*[:#]?\s*[A-Z0-9][A-Z0-9-]{3,}/i,
  /\blicen[cs]ed\s+in\s+[A-Z][a-z]+/,
  /\b(?:board[- ]certified|state[- ]licen[cs]ed|licen[cs]ed\s+(?:professional|psychologist|engineer|contractor|architect|therapist))\b/i,
  /\b(?:MD|DO|PhD|PsyD|DDS|DVM|RN|LPC|LCSW|PE|AIA|CPA|Esq\.?)\b/
];
const TRUST_CLAIM_CAP = 12;

/** Every @type on the page, flattened and deduped. */
function trustSchemaTypes() {
  const out = [];
  document.querySelectorAll('script[type="application/ld+json"]').forEach(el => {
    let parsed;
    try { parsed = JSON.parse(el.textContent); } catch { return; }
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      [].concat(node['@type'] || []).forEach(t => { if (typeof t === 'string') out.push(t); });
      // @graph and nested entities carry types the top level does not.
      Object.values(node).forEach(v => { if (v && typeof v === 'object') walk(v); });
    };
    walk(parsed);
  });
  return [...new Set(out)];
}

// Schema first, then URL, then DOM — and record which one answered, because a
// page typed by a URL guess deserves less confidence than one typed by its own
// declared schema, and a rule that misfires needs to be traceable to the reason.
const TRUST_SCHEMA_PAGE_TYPE = [
  { types: ['Article', 'BlogPosting', 'NewsArticle', 'TechArticle'], pageType: 'article' },
  { types: ['Product'],                                              pageType: 'product' },
  { types: ['AboutPage'],                                            pageType: 'about' }
];

function trustPageType(schemaTypes) {
  // Organization / LocalBusiness / WebSite are deliberately NOT mapped: they
  // appear site-wide on every page and say nothing about which page this is.
  for (const rule of TRUST_SCHEMA_PAGE_TYPE) {
    if (schemaTypes.some(t => rule.types.includes(t))) return { pageType: rule.pageType, via: 'schema' };
  }

  let path = '/';
  try { path = new URL(document.baseURI).pathname.toLowerCase(); } catch { /* keep root */ }
  if (path === '/' || path === '') return { pageType: 'home', via: 'url' };
  if (/\/(blog|news|articles?|posts?|insights?)(\/|$)/.test(path)) return { pageType: 'article', via: 'url' };
  if (/\/(products?|shop|store|item)(\/|$)/.test(path))            return { pageType: 'product', via: 'url' };
  if (/\/(locations?|offices?|branches?)(\/|$)/.test(path))        return { pageType: 'location', via: 'url' };
  if (/\/(about|about-?us|our-?story)(\/|$)/.test(path))           return { pageType: 'about', via: 'url' };
  if (/\/(services?|what-we-do|capabilities)(\/|$)/.test(path))    return { pageType: 'service', via: 'url' };

  // DOM fallback: a real <article> with a byline reads as an article whatever
  // its URL says.
  if (document.querySelector('article') && document.querySelector('[rel~="author"], .byline, [itemprop="author"]')) {
    return { pageType: 'article', via: 'dom' };
  }
  return { pageType: 'other', via: 'default' };
}

/** A visible author attribution, and where it points if it is a link. */
function trustByline() {
  const el = document.querySelector('[rel~="author"], [itemprop="author"], .byline, .author-name, .post-author, .entry-author');
  if (el) {
    const link = el.matches('a[href]') ? el : el.querySelector('a[href]');
    const name = (el.textContent || '').replace(/^\s*(by|written by)\s*[:\-]?\s*/i, '').replace(/\s+/g, ' ').trim();
    return { hasByline: true, bylineName: name.slice(0, 80) || null, bylineHref: link ? link.href : null };
  }
  // Visible "By Firstname Lastname" in the copy, as a fallback.
  const m = /(?:^|\n|\s)By\s+([A-Z][a-z]+(?:\s+[A-Z][a-z.'-]+){1,2})\b/.exec(getCleanBodyText().slice(0, 4000));
  if (m) return { hasByline: true, bylineName: m[1], bylineHref: null };
  return { hasByline: false, bylineName: null, bylineHref: null };
}

/**
 * Are actual people named, as opposed to "our team"? Ordered cheapest-first,
 * and returns on the FIRST hit — the rule only needs a boolean, and stopping
 * early keeps this off the critical path on large pages.
 */
function trustNamedPeople(schemaTypes, byline) {
  if (schemaTypes.includes('Person')) return { hasNamedPeople: true, via: 'Person schema' };
  if (byline.hasByline)               return { hasNamedPeople: true, via: 'byline' };

  const peopleLink = [...document.querySelectorAll('a[href]')]
    .find(a => { try { return TRUST_PEOPLE_PATHS.test(new URL(a.href, document.baseURI).pathname); } catch { return false; } });
  if (peopleLink) return { hasNamedPeople: true, via: 'link to a team or bio page' };

  // A capitalised full name ATTACHED to a role, the way a staff listing reads:
  // "Jane Smith, Founder" or "Director: Jane Smith". Merely sharing a block is
  // not enough — "Our director works across Saint Paul" has a role word and two
  // capitalised words, and would otherwise read as a named person.
  const NAME = "[A-Z][a-z]{1,15}\\s+[A-Z][a-z.'-]{1,20}";
  const ROLE = TRUST_ROLE_WORDS.source.replace(/^\\b|\\b$/g, '');
  const NAME_THEN_ROLE = new RegExp(`\\b${NAME}\\b\\s*[,—–-]\\s*[^.]{0,30}?${ROLE}`, 'i');
  const ROLE_THEN_NAME = new RegExp(`${ROLE}[^.]{0,20}?[:—–-]\\s*\\b${NAME}\\b`, 'i');
  const hit = [...document.querySelectorAll('li, p, figcaption, h2, h3, h4, td, .card, .team-member, .bio')]
    .find(el => {
      const t = (el.textContent || '').trim();
      return t.length < 300 && (NAME_THEN_ROLE.test(t) || ROLE_THEN_NAME.test(t));
    });
  if (hit) return { hasNamedPeople: true, via: 'name beside a role' };

  return { hasNamedPeople: false, via: null };
}

/**
 * A postal address a human can see. Reads the FULL document, not
 * getCleanBodyText() — that strips <footer>, which is exactly where a NAP
 * block usually lives.
 */
function trustVisibleAddress() {
  const addrEl = [...document.querySelectorAll('address')].find(el => (el.textContent || '').trim().length > 10);
  if (addrEl) return { hasVisibleAddress: true, via: '<address> element' };

  // Read per element, NOT off document.body.textContent. textContent
  // concatenates blocks with no separator, so a footer following "…Welcome"
  // yields "Welcome2001 Broadway St" — and the leading \b then fails, because
  // "e" and "2" are both word characters. Every footer NAP block would be
  // missed, which is precisely where they live.
  // Street number, street, city, two-letter state, ZIP.
  const ADDRESS = /\b\d{1,6}\s+[\w.'-]+(?:\s+[\w.'-]+){0,4},?\s+[A-Za-z.'-]+(?:\s+[A-Za-z.'-]+){0,2},\s*[A-Z]{2}\.?\s+\d{5}(?:-\d{4})?\b/;
  const hit = [...document.querySelectorAll('p, div, li, span, td, footer, section')]
    .find(el => {
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      return t.length > 10 && t.length < 300 && ADDRESS.test(t);
    });
  if (hit) return { hasVisibleAddress: true, via: 'address pattern in rendered text' };
  return { hasVisibleAddress: false, via: null };
}

/** Outbound links to independent verification. Full document, footers included. */
function trustThirdPartyProof() {
  let here = '';
  try { here = new URL(document.baseURI).hostname.replace(/^www\./, '').toLowerCase(); } catch { /* none */ }

  const hits = new Map();
  document.querySelectorAll('a[href]').forEach(a => {
    let u;
    try { u = new URL(a.href, document.baseURI); } catch { return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (!host || host === here || host.endsWith('.' + here)) return;   // own site is not third-party
    const rule = TRUST_THIRD_PARTY.find(r => r.re.test(host) && (!r.path || r.path.test(u.pathname + u.search)));
    if (rule && !hits.has(host)) hits.set(host, { host, category: rule.cat });
  });

  const list = [...hits.values()].slice(0, 10);
  return { hasThirdPartyProof: list.length > 0, thirdPartyProof: list };
}

/**
 * Claims of standing with nothing checkable next to them.
 *
 * A claim counts as PROVEN when its own block carries a distinct verifiable
 * element — a link, a four-digit year, a certifying body, or a figure that is
 * not part of the claim itself. That last exclusion matters: "44 years"
 * contains a number, so without removing the matched span from consideration
 * every such claim would prove itself and the rule would never fire.
 */
function trustUnquantifiedClaims() {
  const blocks = [...document.querySelectorAll('p, li, h1, h2, h3, h4, blockquote, td, figcaption')];
  const out = [];
  const seen = new Set();

  for (const el of blocks) {
    if (out.length >= TRUST_CLAIM_CAP) break;
    const raw = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!raw || raw.length > 400) continue;

    for (const re of TRUST_CLAIM_PATTERNS) {
      const m = re.exec(raw);
      if (!m) continue;
      const key = m[0].toLowerCase() + '|' + raw.slice(0, 40).toLowerCase();
      if (seen.has(key)) continue;

      // Everything in the block EXCEPT the claim itself.
      const rest = raw.slice(0, m.index) + ' ' + raw.slice(m.index + m[0].length);
      const proven =
        !!el.querySelector('a[href]') ||
        /\b(19|20)\d{2}\b/.test(rest) ||
        /\d/.test(rest) ||
        TRUST_CERT_BODY.test(rest);
      if (proven) continue;

      seen.add(key);
      out.push({ claim: m[0], context: raw.slice(0, 160), tag: el.tagName.toLowerCase() });
      break;   // one finding per block is enough to action it
    }
  }
  return out;
}

/**
 * Licensure or credentials visible on the page. Feeds the credentials
 * checklist row, and lets R-CREDENTIALS stay quiet on a page that already
 * does this — the spec fires it on vertical alone, which would keep
 * recommending it to clients who had already complied.
 */
function trustCredentials() {
  if (document.querySelector('[itemprop="hasCredential"]')) return true;
  const text = getCleanBodyText().slice(0, 20000);
  return TRUST_CREDENTIAL_PATTERNS.some(re => re.test(text));
}

/**
 * All of it, in one structured-cloneable object. Inputs only — no rule in here
 * decides anything, so this stays valid however the rule set changes.
 */
function detectTrustSignals() {
  const schemaTypes = trustSchemaTypes();
  const { pageType, via } = trustPageType(schemaTypes);
  const byline = trustByline();
  const named = trustNamedPeople(schemaTypes, byline);
  const address = trustVisibleAddress();
  const thirdParty = trustThirdPartyProof();

  return {
    pageType,
    pageTypeVia: via,
    schemaTypes,
    hasOrganizationSchema: schemaTypes.some(t => /organization|localbusiness|corporation|ngo/i.test(t)),
    hasOrganizationSameAs: trustHasSameAs(),
    hasPersonSchema: schemaTypes.includes('Person'),
    hasAggregateRatingOnOrg: trustAggregateRatingOnOrg(),
    hasByline: byline.hasByline,
    bylineName: byline.bylineName,
    bylineHref: byline.bylineHref,
    hasNamedPeople: named.hasNamedPeople,
    namedPeopleVia: named.via,
    hasVisibleAddress: address.hasVisibleAddress,
    visibleAddressVia: address.via,
    hasCredentials: trustCredentials(),
    hasThirdPartyProof: thirdParty.hasThirdPartyProof,
    thirdPartyProof: thirdParty.thirdPartyProof,
    unquantifiedClaims: trustUnquantifiedClaims()
  };
}

/** `sameAs` on the Organization entity — R-ORG treats its absence as incomplete. */
function trustHasSameAs() {
  let found = false;
  document.querySelectorAll('script[type="application/ld+json"]').forEach(el => {
    let parsed;
    try { parsed = JSON.parse(el.textContent); } catch { return; }
    const walk = (node) => {
      if (!node || typeof node !== 'object' || found) return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      const types = [].concat(node['@type'] || []);
      if (types.some(t => /organization|localbusiness|corporation|ngo/i.test(String(t)))) {
        const s = node.sameAs;
        if (typeof s === 'string' ? s.trim() : Array.isArray(s) && s.length) found = true;
      }
      Object.values(node).forEach(v => { if (v && typeof v === 'object') walk(v); });
    };
    walk(parsed);
  });
  return found;
}

/**
 * aggregateRating sitting on the site's OWN Organization/LocalBusiness entity.
 * Google has excluded self-serving reviews on these types from star eligibility
 * since 2019, so this is reported as an informational finding — the client may
 * believe it is earning stars that it cannot earn.
 */
function trustAggregateRatingOnOrg() {
  let found = false;
  document.querySelectorAll('script[type="application/ld+json"]').forEach(el => {
    let parsed;
    try { parsed = JSON.parse(el.textContent); } catch { return; }
    const walk = (node) => {
      if (!node || typeof node !== 'object' || found) return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      const types = [].concat(node['@type'] || []).map(String);
      const isOrg = types.some(t => /organization|localbusiness|corporation|ngo/i.test(t));
      if (isOrg && (node.aggregateRating || node.review)) found = true;
      Object.values(node).forEach(v => { if (v && typeof v === 'object') walk(v); });
    };
    walk(parsed);
  });
  return found;
}

// ─── robots.txt: make the URLs clickable ──────────────────────────────────────
//
// Browsers render robots.txt as text/plain, wrapping the whole file in a single
// <pre>. Plain text is not linkified, so a Sitemap: line — the one thing in a
// robots file you most often want to follow — has to be copied and pasted by
// hand. This rewrites those runs into real anchors.
//
// Scope is deliberately tight: only a document whose path is /robots.txt AND
// whose contentType is text/plain. Both conditions matter — a normal HTML page
// that happens to live at /robots.txt is somebody's real page and must not be
// rewritten.
//
// Only ABSOLUTE http(s) URLs are linked. Allow/Disallow values look like paths
// but are match patterns: `/*.php$`, `/*?sort=` and friends are not URLs, and
// quietly turning a wildcard pattern into a link that 404s would be worse than
// leaving it as text.
const ROBOTS_URL_RE = /https?:\/\/[^\s<>"']+/g;

function linkifyRobotsTxt() {
  if (document.contentType !== 'text/plain') return;
  if (!/\/robots\.txt$/i.test(location.pathname)) return;

  const pre = document.body && document.body.querySelector('pre');
  if (!pre || pre.dataset.seoLinkified) return;
  pre.dataset.seoLinkified = '1';

  const text = pre.textContent || '';
  if (!ROBOTS_URL_RE.test(text)) return;
  ROBOTS_URL_RE.lastIndex = 0;

  // Built from text nodes and anchors rather than innerHTML — the file is
  // untrusted remote content, and the AMO linter rejects innerHTML anyway.
  const frag = document.createDocumentFragment();
  let last = 0;
  let m;
  while ((m = ROBOTS_URL_RE.exec(text)) !== null) {
    // Trailing punctuation is far more likely to be prose than part of the URL.
    let url = m[0].replace(/[.,;:)\]]+$/, '');
    if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
    const a = document.createElement('a');
    a.href = url;
    a.textContent = url;
    a.rel = 'noopener noreferrer';
    frag.appendChild(a);
    last = m.index + url.length;
  }
  if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
  pre.replaceChildren(frag);
}

try { linkifyRobotsTxt(); } catch { /* never break a page over a convenience */ }

} // end idempotency guard (window.__seoInspectorContentLoaded)
