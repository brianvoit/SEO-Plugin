// Tests that the Title Tag and Meta Description generators only ever show text
// inside the character range from Settings, retrying until they get some.
// Runs the real section of popup-generate.js against the real popup.html, with
// only the Claude round trip stubbed.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { ROOT } from './helpers.mjs';

const src = await readFile(path.join(ROOT, 'popup-generate.js'), 'utf8');
const html = await readFile(path.join(ROOT, 'popup.html'), 'utf8');
const END = '// ─── Generate OG / Twitter text fields';
const COPY = `document.querySelectorAll('[id$="-gen-copy"]')`;

test('the generator section is still where the test expects it', () => {
  assert.ok(src.indexOf(END) > 0, `could not find "${END}"`);
  assert.ok(src.indexOf(COPY) > src.indexOf(END), 'could not find the copy/dismiss handlers');
});

const source = src.slice(0, src.indexOf(END)) + src.slice(src.indexOf(COPY));
const chars = (n) => 'a'.repeat(n);

/** `reply(n, body)` answers the nth Claude call. */
function load(reply, ranges = { title: { min: 30, target: 55, max: 70 }, meta: { min: 70, target: 155, max: 160 } }) {
  const { window } = new JSDOM(html);
  const doc = window.document;
  const calls = [];
  const shown = [];
  const copied = [];
  const deps = {
    document: doc,
    browser: { storage: { local: { get: async () => ({ claudeApiKey: 'test-key' }) } } },
    pageData: { title: { text: 'Old' }, metaDescription: { text: 'Old meta' }, headings: [], bodyTextExcerpt: 'Body' },
    getActiveTab: async () => ({ url: 'https://example.com/' }),
    sendMessageWithTimeout: async () => ({ keywords: [] }),
    charRanges: ranges,
    allBrandedTerms: {},
    OG_INTENT_GUIDANCE: {}, OG_SENTIMENT_GUIDANCE: {},
    MODEL_LIGHT: 'test-model',
    claudeFetch: async (opts) => {
      const body = JSON.parse(opts.body);
      calls.push(body);
      for (const f of ['title', 'meta']) shown.push(doc.getElementById(`${f}-gen-text`).textContent);
      return reply(calls.length, body);
    },
    claudeText: (text) => text,
    countColorClass: () => 'is-count-green',
    copyToClipboard: async (t) => { copied.push(t); },
    flashCopyBtn: () => {}
  };
  const mod = new Function(...Object.keys(deps), `${source}; return { generateField, clearGenResults, GEN_MAX_ATTEMPTS };`)(...Object.values(deps));
  const el = (id) => doc.getElementById(id);
  return { ...mod, el, calls, shown, copied };
}

describe('title and meta generators only return text that fits', () => {
  for (const [field, min, max] of [['title', 30, 70], ['meta', 70, 160]]) {
    test(`${field}: both ends of the range are accepted first time`, async () => {
      for (const n of [min, max]) {
        const g = load(() => chars(n));
        await g.generateField(field);
        assert.equal(g.calls.length, 1);
        assert.equal(g.el(`${field}-gen-text`).textContent, chars(n));
        assert.equal(g.el(`${field}-gen-meta`).textContent, `${n} chars`);
      }
    });

    test(`${field}: one character outside either end is retried and never shown`, async () => {
      const replies = [chars(max + 1), chars(min - 1), chars(min + 5)];
      const g = load((n) => replies[n - 1]);
      await g.generateField(field);
      assert.equal(g.calls.length, 3);
      assert.equal(g.el(`${field}-gen-text`).textContent, replies[2]);
      assert.ok(!g.shown.includes(replies[0]) && !g.shown.includes(replies[1]));
    });
  }

  test('ranges customised in Settings are the ones enforced', async () => {
    const g = load((n) => chars(n === 1 ? 55 : 48), { title: { min: 45, target: 48, max: 50 } });
    await g.generateField('title');
    assert.equal(g.calls.length, 2);
    assert.equal(g.el('title-gen-text').textContent, chars(48));
  });

  test('a retry tells Claude the measured length and sends only the latest miss', async () => {
    const replies = [chars(90), chars(80), chars(60)];
    const g = load((n) => replies[n - 1]);
    await g.generateField('title');
    const last = g.calls[2].messages;
    assert.deepEqual(last.map(m => m.role), ['user', 'assistant', 'user']);
    assert.equal(last[1].content, chars(80));
    assert.match(last[2].content, /80 characters, 10 over the 70-character maximum/);
  });

  test('wrapping quotes do not count and are not shown', async () => {
    const g = load(() => `"${chars(70)}"\n`);
    await g.generateField('title');
    assert.equal(g.calls.length, 1);
    assert.equal(g.el('title-gen-text').textContent, chars(70));
  });

  test('an empty reply is retried without an empty assistant turn', async () => {
    const g = load((n) => n === 1 ? '' : chars(60));
    await g.generateField('title');
    assert.equal(g.calls[1].messages.length, 1);
    assert.equal(g.el('title-gen-text').textContent, chars(60));
  });

  test('if nothing ever fits it stops with an error, not a bad suggestion', async () => {
    const g = load(() => chars(200));
    await g.generateField('title');
    assert.equal(g.calls.length, g.GEN_MAX_ATTEMPTS);
    assert.ok(g.el('title-gen-result').classList.contains('is-error'));
    assert.match(g.el('title-gen-text').textContent, /No title tag fit 30-70 characters/);
    g.el('title-gen-copy').click();
    assert.deepEqual(g.copied, []);
    assert.equal(g.el('btn-generate-title').disabled, false);
  });

  test('an impossible range is reported without calling Claude', async () => {
    const g = load(() => chars(60), { title: { min: 80, target: 55, max: 70 } });
    await g.generateField('title');
    assert.equal(g.calls.length, 0);
    assert.match(g.el('title-gen-text').textContent, /minimum \(80\) above its maximum \(70\)/);
  });

  test('Dismiss, or a page refresh, stops the retries', async () => {
    for (const stop of [g => g.el('title-gen-dismiss').click(), g => g.clearGenResults()]) {
      const g = load((n) => { if (n === 2) stop(g); return chars(200); });
      await g.generateField('title');
      assert.equal(g.calls.length, 2);
      assert.ok(g.el('title-gen-result').classList.contains('hidden'));
      assert.equal(g.el('btn-generate-title').disabled, false);
    }
  });
});
