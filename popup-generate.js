// ─── Generate title/meta with Claude ────────────────────────────────────────

const GEN_FIELD_LABELS = { title: 'title tag', meta: 'meta description' };
const genSuggestions = { title: '', meta: '' };

// Bumped to abandon a run in progress (dismissed, or the page data changed).
// A run can make several calls, so it needs a way to be stopped. Keyed by
// field, plus the og:/twitter: keys, which are added on first use.
const genRunIds = { title: 0, meta: 0 };

// Spending guard, not a quality bar. With the exact miss fed back each time, a
// reachable range is normally hit in the first few calls. Only something like
// a client rule that can't fit the range should ever get this far.
const GEN_MAX_ATTEMPTS = 25;

// Reduce a reply to the text that will be copied, so the count we check is the
// count the user gets. Models sometimes add wrapping quotes or a line break.
function cleanGenText(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  const quoted = text.match(/^"([^"]*)"$/) || text.match(/^\u201c([^\u201c\u201d]*)\u201d$/);
  return quoted ? quoted[1].trim() : text;
}

// Ask Claude for text until it lands inside ranges.min–ranges.max, and return
// only text that does. min is optional: the social fields only have a maximum,
// and theirs is fixed rather than set in Settings. Returns null if the run was
// cancelled. Models can't count characters reliably, so each retry states the
// measured length and how far off it was. Only the latest miss is sent back,
// to keep retries cheap.
async function generateWithinRange({ claudeApiKey, system, context, fieldLabel, ranges, isCancelled, onAttempt }) {
  const { min = 0, max } = ranges;
  const lengthRule = min ? `${min}-${max} characters` : `${max} characters or fewer`;
  if (min > max) {
    throw new Error(`The ${fieldLabel} range in Settings has a minimum (${min}) above its maximum (${max}).`);
  }

  let messages = [{ role: 'user', content: context }];
  for (let attempt = 1; attempt <= GEN_MAX_ATTEMPTS; attempt++) {
    onAttempt(attempt);
    const data = await claudeFetch({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': claudeApiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({ model: MODEL_LIGHT, max_tokens: 200, system, messages })
    });
    if (isCancelled()) return null;

    const text = cleanGenText(claudeText(data));
    const len = text.length;
    if (len && len >= min && len <= max) return text;

    messages = [{ role: 'user', content: context }];
    // The API rejects an empty assistant turn, so an empty reply just restarts.
    if (len) {
      const miss = len > max
        ? `${len - max} over the ${max}-character maximum. Shorten it by cutting or replacing words`
        : `${min - len} under the ${min}-character minimum. Expand it with specific detail from the page`;
      messages.push(
        { role: 'assistant', content: text },
        { role: 'user', content: `That is ${len} characters, ${miss}, and keep it a complete, natural phrase. It must be ${lengthRule}, including spaces. Return only the ${fieldLabel} text.` }
      );
    }
  }
  throw new Error(`No ${fieldLabel} met the length limit (${lengthRule}) after ${GEN_MAX_ATTEMPTS} attempts. ${min ? 'Try again, or widen the range in Settings (⚙).' : 'Try again.'}`);
}

// Client-level content-generation settings (Settings → Clients → Focus
// Keywords / Image SEO) apply the same way to every "Generate with Claude"
// text field — Title, Meta, OG, Twitter — as they already do to the WP Media
// Library image generators (content.js's wpsKeywordContext/wpsBuildContext),
// so tone, rules, keyword targeting, and brand-name policy stay consistent
// everywhere rather than being an image-only concept.
async function loadClientContentContext(host, pageUrl) {
  const { imageSeoConfig } = await browser.storage.local.get('imageSeoConfig');
  const cfg = ((imageSeoConfig || {})[host]) || {};

  let tracked = [];
  if (cfg.useTrackedKeywords !== false) {
    try {
      const res = await sendMessageWithTimeout({ action: 'webceoGetTrackedKeywords', pageUrl });
      tracked = ((res && res.keywords) || []).map(String).filter(Boolean).slice(0, 40);
    } catch { /* Web CEO not connected — best-effort */ }
  }

  return {
    keywords: [...(cfg.focusKeywords || []), ...tracked],
    tone: (cfg.tone || '').trim(),
    rules: (cfg.rules || '').trim(),
    includeBrand: !!cfg.includeBrand
  };
}

async function generateField(field) {
  const btn     = document.getElementById(`btn-generate-${field}`);
  const result  = document.getElementById(`${field}-gen-result`);
  const textEl  = document.getElementById(`${field}-gen-text`);
  const metaEl  = document.getElementById(`${field}-gen-meta`);

  if (!pageData || btn.disabled) return;

  const runId = ++genRunIds[field];
  const isCancelled = () => genRunIds[field] !== runId;
  genSuggestions[field] = '';

  btn.disabled = true;
  btn.querySelector('.icon-generate').classList.add('hidden');
  btn.querySelector('.icon-spinner').classList.remove('hidden');
  result.classList.remove('hidden', 'is-error');
  textEl.textContent = 'Generating…';
  metaEl.textContent = '';
  metaEl.className = 'gen-result-meta';

  try {
    const { claudeApiKey } = await browser.storage.local.get('claudeApiKey');
    if (!claudeApiKey) throw new Error('No Claude API key — add one in Settings (⚙).');

    const tab = await getActiveTab();
    const ranges = charRanges[field];
    const fieldLabel = GEN_FIELD_LABELS[field];
    const pageUrl = pageData.canonical || tab.url;

    let host = '';
    try { host = new URL(pageUrl, tab.url).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
    const brandTerms = (allBrandedTerms[host] || '')
      .split('|')
      .map(s => s.trim())
      .filter(Boolean);

    // AI insights (intent + sentiment) from the per-URL cache
    const cacheKey = (tab.url || '').split('#')[0];
    const { aiInsightsCache } = await browser.storage.local.get('aiInsightsCache');
    const insights = (aiInsightsCache || {})[cacheKey] || null;

    // Top GSC keywords already loaded in the Search tab (best-effort)
    const topKeywords = (typeof _gscQueries !== 'undefined' ? _gscQueries : [])
      .slice(0, 5).map(q => q.query).filter(Boolean);

    // Client-level content settings — same ones the WP image generators use
    // (Settings → Clients → Focus Keywords / Image SEO).
    const clientCtx = await loadClientContentContext(host, pageUrl);

    const context = [
      `Page URL: ${pageUrl}`,
      `Current title tag: "${pageData.title.text}"`,
      pageData.metaDescription && `Current meta description: "${pageData.metaDescription.text}"`,
      topKeywords.length        && `Top search queries landing on this page: ${topKeywords.join(', ')}`,
      clientCtx.keywords.length && `Client-specified target keywords: ${clientCtx.keywords.join(', ')}`,
      insights?.intent          && `Detected search intent: ${insights.intent}`,
      insights?.sentiment       && `Detected page sentiment: ${insights.sentiment}`,
      pageData.headings.length  && `Headings:\n${pageData.headings.map(h => `${h.tag.toUpperCase()}: ${h.text}`).join('\n')}`,
      pageData.bodyTextExcerpt  && `Page content excerpt: "${pageData.bodyTextExcerpt}"`
    ].filter(Boolean).join('\n\n');

    const brandLine = clientCtx.includeBrand
      ? (brandTerms.length ? `The brand/site name (${brandTerms.join(', ')}) may be used if it fits naturally.` : '')
      : (brandTerms.length
        ? `Do not include the site name, brand name, or company name (e.g. ${brandTerms.join(', ')}).`
        : 'Do not include the site name or brand name.');

    const intentLine = insights?.intent && OG_INTENT_GUIDANCE[insights.intent]
      ? `\n- Search intent is ${insights.intent}: ${OG_INTENT_GUIDANCE[insights.intent]}`
      : '';
    const sentimentLine = insights?.sentiment && OG_SENTIMENT_GUIDANCE[insights.sentiment]
      ? `\n- Page sentiment is ${insights.sentiment}: ${OG_SENTIMENT_GUIDANCE[insights.sentiment]}`
      : '';
    const keywordLine = topKeywords.length
      ? `\n- Weave in 1–2 of the top search keywords where they fit naturally — do not keyword-stuff.`
      : '';
    const focusKeywordLine = clientCtx.keywords.length
      ? `\n- Prioritize the client-specified target keywords where they fit naturally (${clientCtx.keywords.join(', ')}) — don't force all of them in, natural phrasing wins over coverage.`
      : '';
    const toneLine = clientCtx.tone ? `\n- Preferred tone: ${clientCtx.tone}` : '';
    // Site-owner rules come last so they read as the most specific instruction.
    const rulesLine = clientCtx.rules
      ? `\n- Rules from the site owner — follow these closely: ${clientCtx.rules}`
      : '';

    const system = `You are an SEO copywriter. Write a single replacement ${fieldLabel} for the page described below.
- ${brandLine || 'Only mention the brand/site name if it genuinely fits.'}
- Be specific and relevant to the page's actual topic. Do not invent facts not supported by the page content.
- Target length: ${ranges.min}-${ranges.max} characters, ideally close to ${ranges.target} characters.
- Return only the ${fieldLabel} text, nothing else — no quotes, no labels, no explanation.${intentLine}${sentimentLine}${keywordLine}${focusKeywordLine}${toneLine}${rulesLine}`;

    if (isCancelled()) return;
    const suggestion = await generateWithinRange({
      claudeApiKey, system, context, fieldLabel, ranges, isCancelled,
      onAttempt: n => { textEl.textContent = n === 1 ? 'Generating…' : `Generating… (attempt ${n})`; }
    });
    if (suggestion === null) return;

    genSuggestions[field] = suggestion;
    textEl.textContent = suggestion;
    metaEl.textContent = `${suggestion.length} chars`;
    metaEl.className = 'gen-result-meta ' + countColorClass(suggestion.length, ranges);
  } catch (err) {
    if (isCancelled()) return;
    result.classList.add('is-error');
    textEl.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.querySelector('.icon-generate').classList.remove('hidden');
    btn.querySelector('.icon-spinner').classList.add('hidden');
  }
}

document.querySelectorAll('.gen-btn').forEach(btn => {
  btn.addEventListener('click', () => generateField(btn.dataset.field));
});

// Regenerate buttons (left of copy) ask for fresh text
document.querySelectorAll('[id$="-gen-regen"]').forEach(btn => {
  btn.addEventListener('click', () => generateField(btn.dataset.field));
});

// Clear any suggestions — called when the page data is refreshed, so stale
// AI text doesn't linger over freshly-read page metadata.
function clearGenResults() {
  Object.keys(genRunIds).forEach(key => { genRunIds[key]++; });
  ['title', 'meta'].forEach(field => {
    genSuggestions[field] = '';
    document.getElementById(`${field}-gen-result`).classList.add('hidden');
  });
  if (typeof resetAdCopy === 'function') resetAdCopy();
  if (typeof resetNegatives === 'function') resetNegatives();
  if (typeof resetAddKw === 'function') resetAddKw();
}

// ─── Generate OG / Twitter text fields ───────────────────────────────────────

const OG_GEN_CONFIG = {
  'og:title':            { maxChars: 60,  platform: 'Open Graph (Facebook, LinkedIn, Slack)', type: 'title' },
  'og:description':      { maxChars: 125, platform: 'Open Graph (Facebook, LinkedIn, Slack)', type: 'description' },
  'twitter:title':       { maxChars: 60,  platform: 'X (Twitter)',                             type: 'title' },
  'twitter:description': { maxChars: 125, platform: 'X (Twitter)',                             type: 'description' },
};

const OG_INTENT_GUIDANCE = {
  Informational:  'Frame it to clarify what the reader will learn — lead with the insight or answer they are seeking.',
  Navigational:   'Be direct and specific about exactly what they will find — clarity beats creativity here.',
  Commercial:     'Highlight the key differentiator or value proposition that helps someone make a decision.',
  Transactional:  'Lead with the outcome or benefit of acting — make the next step feel obvious and rewarding.',
};

const OG_SENTIMENT_GUIDANCE = {
  Positive: 'Match the confident, upbeat tone of the page.',
  Negative: 'Use an empathetic, reassuring tone — the reader may have a problem or concern.',
  Neutral:  'Keep the tone clear and factual.',
  Mixed:    'Balance the nuanced tone of the page — avoid being either too upbeat or too cautious.',
};

// CSS modifier suffix for each intent / sentiment value
const INSIGHT_CHIP_CLASS = {
  Informational:  'info',
  Commercial:     'commercial',
  Transactional:  'transactional',
  Navigational:   'navigational',
  Positive:       'positive',
  Negative:       'negative',
  Neutral:        'neutral',
  Mixed:          'mixed',
};

// Builds a <span> containing small intent + sentiment chips, or returns null
function buildInsightChips(insights) {
  if (!insights || (!insights.intent && !insights.sentiment)) return null;
  const wrap = document.createElement('span');
  wrap.className = 'og-insight-chips';
  const addChip = (label, key) => {
    const cls = INSIGHT_CHIP_CLASS[key] || 'neutral';
    const chip = document.createElement('span');
    chip.className = `og-insight-chip og-insight-chip--${cls}`;
    chip.textContent = label;
    chip.title = key;
    wrap.appendChild(chip);
  };
  if (insights.intent)    addChip(insights.intent,    insights.intent);
  if (insights.sentiment) addChip(insights.sentiment, insights.sentiment);
  return wrap;
}

function buildOGSystemPrompt(key, cfg, insights, brandTerms, clientCtx) {
  const brandLine = clientCtx.includeBrand
    ? (brandTerms.length ? `The brand/site name (${brandTerms.join(', ')}) may be used if it fits naturally.` : null)
    : (brandTerms.length
      ? `Do not include the brand name or site name (e.g. ${brandTerms.join(', ')}).`
      : 'Do not pad with the site name.');

  const lines = [
    `You are a social media copywriter. Write a single ${key} tag value for the page described below.`,
    `- Platform: ${cfg.platform}`,
    `- Maximum ${cfg.maxChars} characters — stay under this limit.`,
    brandLine && `- ${brandLine}`,
    `- Do not invent facts not found in the page content.`,
    `- Return only the text, no quotes, no labels, no explanation.`,
  ].filter(Boolean);

  if (insights?.intent && OG_INTENT_GUIDANCE[insights.intent]) {
    lines.push(`- Search intent is ${insights.intent}: ${OG_INTENT_GUIDANCE[insights.intent]}`);
  }
  if (insights?.sentiment && OG_SENTIMENT_GUIDANCE[insights.sentiment]) {
    lines.push(`- Page sentiment is ${insights.sentiment}: ${OG_SENTIMENT_GUIDANCE[insights.sentiment]}`);
  }

  if (cfg.type === 'title') {
    lines.push('- Write a compelling, specific share headline. Weave in the most relevant keyword from the top search queries if it fits naturally — do not force it.');
  } else {
    lines.push('- Write an engaging description that makes people want to click. Naturally include 1–2 top search keywords where they fit — do not keyword-stuff.');
  }

  if (clientCtx.keywords.length) {
    lines.push(`- Prioritize the client-specified target keywords where they fit naturally (${clientCtx.keywords.join(', ')}) — don't force all of them in, natural phrasing wins over coverage.`);
  }
  if (clientCtx.tone) lines.push(`- Preferred tone: ${clientCtx.tone}`);
  // Site-owner rules come last so they read as the most specific instruction.
  if (clientCtx.rules) lines.push(`- Rules from the site owner — follow these closely: ${clientCtx.rules}`);

  return lines.join('\n');
}

// Hides a social field's result, and stops its run if it is still retrying.
function makeOGDismissBtn(key, resultEl) {
  const btn = document.createElement('button');
  btn.className = 'gen-result-btn';
  labelIconButton(btn, 'Dismiss');
  btn.appendChild(svgFromString(
    '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">' +
    '<line x1="3" y1="3" x2="13" y2="13"/>' +
    '<line x1="13" y1="3" x2="3" y2="13"/>' +
    '</svg>'
  ));
  btn.addEventListener('click', () => {
    genRunIds[key]++;
    resultEl.classList.add('hidden');
  });
  return btn;
}

async function generateOGField(key, bodyEl, btn) {
  if (!pageData || btn.disabled) return;

  const cfg = OG_GEN_CONFIG[key];
  const resultEl = bodyEl.querySelector('.gen-result');
  if (!resultEl) return;

  // These rows are rebuilt on every page read, so a detached one is stale too.
  const runId = genRunIds[key] = (genRunIds[key] || 0) + 1;
  const isCancelled = () => genRunIds[key] !== runId || !resultEl.isConnected;

  btn.disabled = true;
  btn.querySelector('.icon-generate').classList.add('hidden');
  btn.querySelector('.icon-spinner').classList.remove('hidden');
  resultEl.classList.remove('hidden', 'is-error');
  resultEl.replaceChildren();

  const loadingEl = document.createElement('div');
  loadingEl.className = 'gen-result-text';
  loadingEl.textContent = 'Generating…';
  resultEl.appendChild(loadingEl);

  const loadingFooter = document.createElement('div');
  loadingFooter.className = 'gen-result-footer';
  loadingFooter.appendChild(document.createElement('span')); // keeps Dismiss on the right
  const loadingActions = document.createElement('div');
  loadingActions.className = 'gen-result-actions';
  loadingActions.appendChild(makeOGDismissBtn(key, resultEl));
  loadingFooter.appendChild(loadingActions);
  resultEl.appendChild(loadingFooter);

  try {
    const { claudeApiKey } = await browser.storage.local.get('claudeApiKey');
    if (!claudeApiKey) throw new Error('No Claude API key — add one in Settings (⚙).');

    const tab = await getActiveTab();
    const pageUrl = pageData.canonical || tab.url;

    // Brand terms for this host
    let host = '';
    try { host = new URL(pageUrl, tab.url).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
    const brandTerms = (allBrandedTerms[host] || '').split('|').map(s => s.trim()).filter(Boolean);

    // AI insights (intent + sentiment) from the per-URL cache
    const cacheKey = (tab.url || '').split('#')[0];
    const { aiInsightsCache } = await browser.storage.local.get('aiInsightsCache');
    const insights = (aiInsightsCache || {})[cacheKey] || null;

    // Top GSC keywords already loaded in the Search tab (best-effort — empty if not yet loaded)
    const topKeywords = (typeof _gscQueries !== 'undefined' ? _gscQueries : [])
      .slice(0, 5).map(q => q.query).filter(Boolean);

    // Client-level content settings — same ones the WP image generators use
    const clientCtx = await loadClientContentContext(host, pageUrl);

    const og = pageData.openGraph?.og || {};
    const tw = pageData.openGraph?.twitter || {};

    const context = [
      `Page URL: ${pageUrl}`,
      `Title tag: "${pageData.title?.text}"`,
      pageData.metaDescription?.text && `Meta description: "${pageData.metaDescription.text}"`,
      topKeywords.length            && `Top search queries landing on this page: ${topKeywords.join(', ')}`,
      clientCtx.keywords.length     && `Client-specified target keywords: ${clientCtx.keywords.join(', ')}`,
      insights?.intent              && `Detected search intent: ${insights.intent}`,
      insights?.sentiment           && `Detected page sentiment: ${insights.sentiment}`,
      og['og:title']                && `Current og:title: "${og['og:title']}"`,
      og['og:description']          && `Current og:description: "${og['og:description']}"`,
      tw['twitter:title']           && `Current twitter:title: "${tw['twitter:title']}"`,
      tw['twitter:description']     && `Current twitter:description: "${tw['twitter:description']}"`,
      pageData.headings?.length     && `Headings:\n${pageData.headings.map(h => `${h.tag.toUpperCase()}: ${h.text}`).join('\n')}`,
      pageData.bodyTextExcerpt      && `Page content excerpt: "${pageData.bodyTextExcerpt}"`
    ].filter(Boolean).join('\n\n');

    const system = buildOGSystemPrompt(key, cfg, insights, brandTerms, clientCtx);

    if (isCancelled()) return;
    const suggestion = await generateWithinRange({
      claudeApiKey, system, context, fieldLabel: key, ranges: { max: cfg.maxChars }, isCancelled,
      onAttempt: n => { loadingEl.textContent = n === 1 ? 'Generating…' : `Generating… (attempt ${n})`; }
    });
    if (suggestion === null) return;

    resultEl.replaceChildren();

    const labelEl = document.createElement('div');
    labelEl.className = 'gen-result-label';
    labelEl.appendChild(document.createTextNode(`SUGGESTED ${key.toUpperCase()} `));
    const chips = buildInsightChips(insights);
    if (chips) labelEl.appendChild(chips);

    const textEl = document.createElement('div');
    textEl.className = 'gen-result-text';
    textEl.textContent = suggestion;

    const footer = document.createElement('div');
    footer.className = 'gen-result-footer';

    const metaEl = document.createElement('span');
    metaEl.className = 'gen-result-meta is-count-green';
    metaEl.textContent = `${suggestion.length} chars`;

    const actions = document.createElement('div');
    actions.className = 'gen-result-actions';

    const regenBtn = document.createElement('button');
    regenBtn.className = 'gen-result-btn';
    regenBtn.title = 'Regenerate';
    regenBtn.appendChild(svgFromString(
      '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M13.5 8A5.5 5.5 0 1 1 8 2.5a5.5 5.5 0 0 1 3.9 1.6L13.5 5.6"/>' +
      '<polyline points="13.5 2 13.5 5.6 9.9 5.6"/>' +
      '</svg>'
    ));
    regenBtn.addEventListener('click', () => generateOGField(key, bodyEl, btn));

    const copyBtn = document.createElement('button');
    copyBtn.className = 'gen-result-btn';
    copyBtn.title = 'Copy suggestion';
    copyBtn.appendChild(svgFromString(
      '<svg class="icon-copy" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
      '<rect x="5" y="4" width="9" height="11" rx="1.5"/>' +
      '<path d="M3 12H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v1"/>' +
      '</svg>'
    ));
    copyBtn.appendChild(svgFromString(
      '<svg class="icon-check hidden" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<polyline points="2 8 6 12 14 4"/>' +
      '</svg>'
    ));
    copyBtn.addEventListener('click', async () => {
      await copyToClipboard(suggestion);
      flashCopyBtn(copyBtn);
    });

    actions.appendChild(regenBtn);
    actions.appendChild(copyBtn);
    actions.appendChild(makeOGDismissBtn(key, resultEl));
    footer.appendChild(metaEl);
    footer.appendChild(actions);

    resultEl.appendChild(labelEl);
    resultEl.appendChild(textEl);
    resultEl.appendChild(footer);

  } catch (err) {
    if (isCancelled()) return;
    resultEl.replaceChildren();
    resultEl.classList.add('is-error');
    const errEl = document.createElement('div');
    errEl.className = 'gen-result-text';
    errEl.textContent = err.message;
    resultEl.appendChild(errEl);
  } finally {
    if (isCancelled()) resultEl.classList.add('hidden');
    btn.disabled = false;
    btn.querySelector('.icon-generate').classList.remove('hidden');
    btn.querySelector('.icon-spinner').classList.add('hidden');
  }
}

// ─── Page insights: sentiment / intent / readability / audience ──────────────
// One Claude call returns all four labels; results are cached per URL for a
// day so browsing back and forth doesn't re-bill.

const AI_INSIGHT_LABELS = {
  sentiment:   ['Positive', 'Negative', 'Neutral', 'Mixed'],
  intent:      ['Informational', 'Navigational', 'Commercial', 'Transactional'],
  readability: ['Easy', 'Medium', 'Hard'],
  audience:    ['Technical', 'General']
};

const AI_INSIGHTS_TTL_MS = 24 * 60 * 60 * 1000;

const AI_SENTIMENT_CLASS   = { Positive: 'hint-green', Negative: 'hint-red', Mixed: 'hint-amber', Neutral: '' };
const AI_READABILITY_CLASS = { Easy: 'hint-green', Medium: 'hint-amber', Hard: 'hint-red' };
const AI_INTENT_CLASS      = { Informational: 'hint-info', Commercial: 'hint-commercial', Transactional: 'hint-green', Navigational: 'hint-amber' };

// Hover explainers for each AI-derived label (what the dimension represents)
const AI_HINTS = {
  sentiment:   'Sentiment — the overall emotional tone of the page text (Positive / Negative / Neutral / Mixed), judged by Claude from the page copy.',
  intent:      'Search intent — what a visitor is most likely trying to do here: Informational (learn), Navigational (find a specific site), Commercial (research a purchase), or Transactional (buy/act).',
  readability: 'Readability — how hard the text is to read (Easy / Medium / Hard). Audience — whether the writing targets a Technical or General reader.'
};

function setAiInsightFields(text, hint) {
  ['ai-sentiment', 'ai-intent', 'ai-readability'].forEach(id => {
    const el = document.getElementById(id);
    el.textContent = text;
    el.className = 'field-meta';
    el.title = hint || '';
  });
}

function renderAiInsights(v) {
  const sentimentEl = document.getElementById('ai-sentiment');
  sentimentEl.textContent = v.sentiment;
  sentimentEl.className = 'field-meta ' + (AI_SENTIMENT_CLASS[v.sentiment] || '');
  sentimentEl.title = AI_HINTS.sentiment;

  const intentEl = document.getElementById('ai-intent');
  intentEl.textContent = v.intent;
  intentEl.className = 'field-meta ' + (AI_INTENT_CLASS[v.intent] || '');
  intentEl.title = AI_HINTS.intent;

  // "Easy, General" — readability colored, audience plain
  const readEl = document.getElementById('ai-readability');
  readEl.replaceChildren();
  const read = document.createElement('span');
  read.className = AI_READABILITY_CLASS[v.readability] || '';
  read.textContent = v.readability;
  readEl.appendChild(read);
  readEl.appendChild(document.createTextNode(`, ${v.audience}`));
  readEl.title = AI_HINTS.readability;
}

// Accept the model's answer only if every label is from its allowed set
function normalizeAiInsights(raw) {
  const out = {};
  for (const [key, labels] of Object.entries(AI_INSIGHT_LABELS)) {
    const value = String(raw?.[key] ?? '').trim().toLowerCase();
    const match = labels.find(l => l.toLowerCase() === value);
    if (!match) return null;
    out[key] = match;
  }
  return out;
}

async function loadAiInsights(forceRefresh = false) {
  if (!pageData || !pageData.bodyTextExcerpt) {
    setAiInsightFields('—');
    return;
  }

  const { claudeApiKey } = await browser.storage.local.get('claudeApiKey');
  if (!claudeApiKey) {
    setAiInsightFields('—', 'Add a Claude API key in Settings to analyze the page');
    return;
  }

  const tab = await getActiveTab();
  const cacheKey = (tab.url || '').split('#')[0];

  const { aiInsightsCache } = await browser.storage.local.get('aiInsightsCache');
  const cache = aiInsightsCache || {};
  const cached = cache[cacheKey];
  if (!forceRefresh && cached && (Date.now() - cached.fetchedAt < AI_INSIGHTS_TTL_MS)) {
    renderAiInsights(cached);
    return;
  }

  setAiInsightFields('…');

  const system = `You analyze webpage content. Respond with ONLY a compact JSON object — no prose, no code fences — exactly of the form {"sentiment":"…","intent":"…","readability":"…","audience":"…"}.
- sentiment: the sentiment of the text — Positive, Negative, Neutral or Mixed
- intent: the search intent of the page — Informational, Navigational, Commercial or Transactional
- readability: rate the readability of the content — Easy, Medium, or Hard
- audience: is the content written for a Technical or General audience`;

  const content = [
    `Title: ${pageData.title.text}`,
    pageData.metaDescription && `Meta description: ${pageData.metaDescription.text}`,
    `Content: ${pageData.bodyTextExcerpt}`
  ].filter(Boolean).join('\n\n');

  try {
    const data = await claudeFetch({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': claudeApiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({
        model: MODEL_LIGHT,
        max_tokens: 120,
        system,
        messages: [{ role: 'user', content }]
      })
    });
    const text = claudeText(data).replace(/^```(?:json)?|```$/g, '').trim();
    const values = normalizeAiInsights(JSON.parse(text));
    if (!values) throw new Error('Unexpected labels in response');

    cache[cacheKey] = { ...values, fetchedAt: Date.now() };
    const keys = Object.keys(cache);
    if (keys.length > 20) {
      keys.sort((a, b) => cache[a].fetchedAt - cache[b].fetchedAt);
      keys.slice(0, keys.length - 20).forEach(k => delete cache[k]);
    }
    browser.storage.local.set({ aiInsightsCache: cache });

    renderAiInsights(values);
  } catch (err) {
    setAiInsightFields('—', `Analysis failed: ${err.message}`);
  }
}

document.querySelectorAll('[id$="-gen-copy"]').forEach(btn => {
  btn.addEventListener('click', async () => {
    const text = genSuggestions[btn.dataset.field];
    if (!text) return; // still generating, or the run failed
    await copyToClipboard(text);
    flashCopyBtn(btn);
  });
});

document.querySelectorAll('[id$="-gen-dismiss"]').forEach(btn => {
  btn.addEventListener('click', () => {
    genRunIds[btn.dataset.field]++; // also stops a run that is still retrying
    document.getElementById(`${btn.dataset.field}-gen-result`).classList.add('hidden');
  });
});
