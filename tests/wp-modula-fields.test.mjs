// Tests the ✦ per-field generators and Generate All inside Modula's "Edit
// Metadata" modal on a gallery edit screen. Uses content.js's real WordPress
// Media Library section, sliced between its own banner comments and run
// against the real modal markup (tests/fixtures/wp/modula-edit-metadata.html).
//
// The Claude call is stubbed at fetch. Everything around it is the shipped
// code: button placement, scoping, Generate All, and the caption fill. The
// caption fill matters most. Modula's Save reads the caption back out of
// TinyMCE, so text written only to the hidden <textarea> would be lost.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { ROOT } from './helpers.mjs';

const START = '// ─── WordPress Media Library: per-field generators';
const END = '// ─── Overlay toggles';

const src = await readFile(path.join(ROOT, 'content.js'), 'utf8');
const from = src.indexOf(START);
const to = src.indexOf(END);

test('the WordPress field generators are still where the test expects them', () => {
  assert.ok(from !== -1, `could not find "${START}" in content.js — update this test's slice markers`);
  assert.ok(to > from, `could not find "${END}" after the generators`);
});

const source = src.slice(from, to);
const fixture = await readFile(path.join(ROOT, 'tests', 'fixtures', 'wp', 'modula-edit-metadata.html'), 'utf8');

/** Loads the real generator section against the Modula modal. */
function load() {
  const dom = new JSDOM(fixture, { url: 'https://www.trehus.biz/wp-admin/post.php?post=5986&action=edit' });
  const { window } = dom;
  const calls = [];
  const browser = {
    storage: { local: { get: async () => ({ claudeApiKey: 'test-key' }) }, sync: undefined },
    runtime: { sendMessage: async () => ({ keywords: [] }) }
  };
  // Answers every Claude call with text naming the field it was asked for,
  // so each fill can be traced back to its own request.
  const fetch = async (url, opts) => {
    if (!String(url).includes('api.anthropic.com')) return { ok: false };
    const body = JSON.parse(opts.body);
    const content = body.messages[0].content;
    const prompt = typeof content === 'string' ? content : content.find(c => c.type === 'text').text;
    const field = prompt.match(/^Generate the (\w+)/)[1];
    calls.push({ field, prompt });
    return { ok: true, json: async () => ({ content: [{ text: `Generated ${field}` }] }) };
  };
  const mod = new Function(
    'document', 'window', 'browser', 'fetch', 'Event', 'MutationObserver', 'CONTENT_MODEL_LIGHT',
    `${source}; return { wpsInjectButtons, wpsFillModulaCaption, WPS_MODULA_FIELDS };`
  )(window.document, window, browser, fetch, window.Event, window.MutationObserver, 'test-model');
  return { ...mod, window, doc: window.document, calls };
}

const popup = (doc) => doc.querySelector('.modula-edit-popup');
const field = (doc, sel) => popup(doc).querySelector(sel);
const buttonFor = (doc, sel) => field(doc, sel).closest('.setting').querySelector('[data-seoi-row] > button');
const settle = () => new Promise(r => setTimeout(r, 20));

describe('Modula Edit Metadata: per-field buttons', () => {
  test('Title, Alt Text and Caption Text each get a ✦ button', () => {
    const { doc } = load();
    for (const sel of ['input[name="title"]', 'input[name="alt"]', 'textarea[name="description"]']) {
      const btn = buttonFor(doc, sel);
      assert.ok(btn, `no button for ${sel}`);
      assert.equal(btn.textContent, '✦');
      assert.equal(btn.type, 'button', 'a submit-type button would submit the gallery form');
    }
  });

  test('each button shares its label\'s row, at the far right, not on a line below it', () => {
    const { doc } = load();
    for (const sel of ['input[name="title"]', 'input[name="alt"]', 'textarea[name="description"]']) {
      const btn = buttonFor(doc, sel);
      const row = btn.parentElement;
      const label = field(doc, sel).closest('.setting').querySelector('label.name');
      assert.equal(label.parentElement, row, `${sel}: label and button are not in the same row`);
      assert.deepEqual([...row.children], [label, btn], `${sel}: expected exactly [label, button], in that order`);
      assert.equal(row.style.display, 'flex');
      assert.equal(row.style.justifyContent, 'space-between');
      assert.equal(row.querySelector('br'), null, `${sel}: a <br> would push the button below the label`);
    }
  });

  test('the label keeps its own width, so its for="title" never covers the whole row', () => {
    // Modula's Title label is for="title", and the gallery screen's own post
    // title is id="title" — a stretched label would focus the gallery name.
    const { doc } = load();
    const label = field(doc, 'input[name="title"]').closest('.setting').querySelector('label.name');
    assert.equal(label.style.width, '');
    assert.notEqual(label.style.display, 'flex');
  });

  test("Modula's min-width:100% on the label is cleared, or the button is pushed off the row", () => {
    // jsdom does no layout, so this pins the override itself. Measured live
    // against Modula's real stylesheet: without it, the label filled the row
    // and the button's right edge sat past the field's.
    const { doc } = load();
    for (const sel of ['input[name="title"]', 'input[name="alt"]', 'textarea[name="description"]']) {
      const label = field(doc, sel).closest('.setting').querySelector('label.name');
      assert.match(label.style.minWidth, /^0(px)?$/, sel);
    }
  });

  test('the row sits directly above the field, where the label was', () => {
    const { doc } = load();
    const titleSetting = field(doc, 'input[name="title"]').closest('.setting');
    assert.equal(titleSetting.firstElementChild, buttonFor(doc, 'input[name="title"]').parentElement);
    assert.equal(titleSetting.firstElementChild.nextElementSibling, field(doc, 'input[name="title"]'));
  });

  test('the fields Modula has no generator for get nothing', () => {
    const { doc } = load();
    for (const sel of ['input[name="link"]', 'input[name="hide_title"]']) {
      assert.equal(field(doc, sel).closest('.setting').querySelector('button:not(.left):not(.right)'), null, sel);
    }
  });

  test("the gallery's own post title (#title, outside the modal) never gets a button", () => {
    const { doc } = load();
    assert.equal(doc.querySelector('#titlediv button'), null);
    assert.equal(doc.getElementById('title').dataset.seoiWpsField, undefined);
  });

  test('re-scanning (the MutationObserver path) never doubles anything up', () => {
    const { doc, wpsInjectButtons } = load();
    wpsInjectButtons();
    wpsInjectButtons();
    assert.equal(popup(doc).querySelectorAll('[data-seoi-genall]').length, 1);
    assert.equal(popup(doc).querySelectorAll('[data-seoi-row]').length, 3);
    assert.equal(popup(doc).querySelectorAll('[data-seoi-row] > button').length, 3);
  });
});

describe('Modula Edit Metadata: Generate All', () => {
  test('sits above the Title field, the first field in the list', () => {
    const { doc } = load();
    const genAll = popup(doc).querySelector('[data-seoi-genall]');
    assert.ok(genAll, 'no Generate All button');
    const titleSetting = field(doc, 'input[name="title"]').closest('.setting');
    assert.equal(genAll.parentElement.nextElementSibling, titleSetting);
    assert.match(genAll.textContent, /Generate All/);
  });

  test('its tooltip names only the three fields Modula has — no Description', () => {
    const { doc } = load();
    assert.equal(popup(doc).querySelector('[data-seoi-genall]').title, 'Generate Alt text, Title and Caption');
  });

  test('fills all three fields, alt first, and never touches the gallery title', async () => {
    const { doc, window, calls } = load();
    popup(doc).querySelector('[data-seoi-genall]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    for (let i = 0; i < 50 && calls.length < 3; i++) await settle();
    await settle();
    assert.deepEqual(calls.map(c => c.field), ['alt', 'title', 'caption']);
    assert.equal(field(doc, 'input[name="alt"]').value, 'Generated alt');
    assert.equal(field(doc, 'input[name="title"]').value, 'Generated title');
    assert.equal(field(doc, 'textarea[name="description"]').value, 'Generated caption');
    assert.equal(doc.getElementById('title').value, 'Project – Hopkins Saloon & Suite');
  });

  test("context for later fields is read from the modal, not the gallery's post title", async () => {
    const { doc, window, calls } = load();
    popup(doc).querySelector('[data-seoi-genall]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    for (let i = 0; i < 50 && calls.length < 3; i++) await settle();
    const titlePrompt = calls.find(c => c.field === 'title').prompt;
    assert.match(titlePrompt, /Current Alt text: "Generated alt"/);
    assert.doesNotMatch(titlePrompt, /Hopkins Saloon/);
  });
});

describe('Modula Edit Metadata: the caption lands where Save reads it', () => {
  test('a single ✦ click fills the hidden textarea AND the visible TinyMCE body', async () => {
    const { doc, window, calls } = load();
    buttonFor(doc, 'textarea[name="description"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    for (let i = 0; i < 50 && !calls.length; i++) await settle();
    await settle();
    assert.equal(field(doc, 'textarea[name="description"]').value, 'Generated caption');
    const body = doc.getElementById('modula_gallery_description_ifr').contentDocument.body;
    assert.equal(body.innerHTML, '<p>Generated caption</p>');
  });

  test('generated text is inserted as text, never parsed as markup into the editor', () => {
    const { doc, wpsFillModulaCaption } = load();
    const ta = field(doc, 'textarea[name="description"]');
    wpsFillModulaCaption(ta, 'A <b>bold</b> & risky caption');
    const body = doc.getElementById('modula_gallery_description_ifr').contentDocument.body;
    assert.equal(body.querySelector('b'), null);
    assert.equal(body.textContent, 'A <b>bold</b> & risky caption');
  });

  test('with no TinyMCE iframe (Code tab never initialised), the textarea still fills', () => {
    const { doc, wpsFillModulaCaption } = load();
    doc.getElementById('modula_gallery_description_ifr').remove();
    const ta = field(doc, 'textarea[name="description"]');
    wpsFillModulaCaption(ta, 'Plain caption');
    assert.equal(ta.value, 'Plain caption');
  });

  test('the textarea fill fires the change event Modula listens for', () => {
    const { doc, wpsFillModulaCaption } = load();
    const ta = field(doc, 'textarea[name="description"]');
    let changed = 0;
    popup(doc).addEventListener('change', (e) => { if (e.target === ta) changed++; });
    wpsFillModulaCaption(ta, 'x');
    assert.equal(changed, 1);
  });
});
