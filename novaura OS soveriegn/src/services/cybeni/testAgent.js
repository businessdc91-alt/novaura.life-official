// testAgent.js — Acceptance tests that run inside the Cybeni preview.
//
// Tests are plain JSON steps that act the way a person would: find things by
// their label, placeholder, button text or title, click, type, press keys, then
// check what is on screen. The architect writes them from the requirements
// before any code exists, the developer builds against them, and the preview
// runs them after every build, so "approved" means "it actually works".
//
// The agent below is injected into the preview page (its own origin, isolated
// from the OS) as source text, so it must stay self-contained: no imports and
// no references to anything outside the function.
//
// Step reference (the architect is told the same):
//   {"do":"click","target":"Add"}                  click a button, link or element
//   {"do":"type","target":"New task","text":"Milk"} replace an input's value
//   {"do":"press","key":"Enter","target":"New task"} key press (target optional)
//   {"do":"select","target":"Category","value":"Food"}
//   {"do":"wait","ms":500}                         up to 5000 ms
//   {"do":"expect_text","text":"Milk"}             visible somewhere on the page
//   {"do":"expect_no_text","text":"Milk"}
//   {"do":"expect_match","pattern":"Total: \\$?\\d+"} regular expression on page text
//   {"do":"expect_element","target":"h1","text":"Hello"} element exists (optionally with text)
//   {"do":"expect_value","target":"Result","text":"42"} an input's value contains text
//   {"do":"expect_count","target":".card","count":3} (or "min": 1)
//   {"do":"expect_canvas"}                         a canvas has been drawn on
// A target is matched against aria-label, placeholder, label text, title, name,
// button/link text and then any element text; a target starting with # . [ or
// a tag name like "h1" or "canvas" is used as a CSS selector first.

export const STEP_TYPES = ['click', 'type', 'press', 'select', 'wait', 'expect_text', 'expect_no_text', 'expect_match', 'expect_element', 'expect_value', 'expect_count', 'expect_canvas'];

/** JSON schema for a test list (used for structured output). */
export const TESTS_SCHEMA = {
  type: 'object',
  properties: {
    requirements: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, text: { type: 'string' } },
        required: ['id', 'text'],
        additionalProperties: false,
      },
    },
    tests: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          requirement: { type: 'string' },
          name: { type: 'string' },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                do: { type: 'string', enum: STEP_TYPES },
                target: { type: 'string' },
                text: { type: 'string' },
                key: { type: 'string' },
                value: { type: 'string' },
                pattern: { type: 'string' },
                ms: { type: 'number' },
                count: { type: 'number' },
                min: { type: 'number' },
              },
              required: ['do'],
              additionalProperties: false,
            },
          },
        },
        required: ['id', 'name', 'steps'],
        additionalProperties: false,
      },
    },
  },
  required: ['requirements', 'tests'],
  additionalProperties: false,
};

// The fields each step uses; anything else a model adds is dropped.
const STEP_FIELDS = {
  click: ['target'], type: ['target', 'text'], press: ['key', 'target'], select: ['target', 'value'], wait: ['ms'],
  expect_text: ['text'], expect_no_text: ['text'], expect_match: ['pattern'], expect_element: ['target', 'text'],
  expect_value: ['target', 'text'], expect_count: ['target', 'count', 'min'], expect_canvas: [],
};
const NUMERIC = new Set(['ms', 'count', 'min']);
const present = (v) => v !== undefined && v !== null && String(v).trim() !== '';

/** A cleaned step, or null when it could never mean anything (blank text, no target, bad pattern). */
function cleanStep(s) {
  if (!s || !STEP_TYPES.includes(s.do)) return null;
  const step = { do: s.do };
  for (const k of STEP_FIELDS[s.do]) {
    if (NUMERIC.has(k)) { if (present(s[k]) && Number.isFinite(Number(s[k]))) step[k] = Number(s[k]); }
    else if (k === 'text' && s.do === 'type' && s[k] !== undefined && s[k] !== null) step[k] = String(s[k]).slice(0, 300);
    else if (present(s[k])) step[k] = String(s[k]).slice(0, 300);
  }
  const needs = { click: ['target'], type: ['target'], select: ['target', 'value'], expect_text: ['text'], expect_no_text: ['text'], expect_match: ['pattern'], expect_element: ['target'], expect_value: ['target'], expect_count: ['target'] }[s.do] || [];
  if (needs.some(k => step[k] === undefined)) return null;
  if (step.pattern) { try { new RegExp(step.pattern); } catch { return null; } }
  return step;
}

/** Clean up a model-written test list: meaningful steps only, sane limits, unique ids. */
export function normalizeTests(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.tests) ? raw.tests : [];
  const out = [];
  const seen = new Set();
  for (const [i, t] of list.entries()) {
    if (!t || typeof t !== 'object' || !Array.isArray(t.steps)) continue;
    const steps = t.steps.map(cleanStep).filter(Boolean).slice(0, 30);
    // A test that checks nothing cannot tell a working app from a broken one.
    if (!steps.some(s => s.do.startsWith('expect_'))) continue;
    let id = String(t.id || `T${i + 1}`).slice(0, 12);
    while (seen.has(id)) id += "'";
    seen.add(id);
    out.push({ id, requirement: t.requirement ? String(t.requirement).slice(0, 12) : '', name: String(t.name || id).slice(0, 120), steps });
  }
  return out.slice(0, 25);
}

export function normalizeRequirements(raw) {
  const list = Array.isArray(raw?.requirements) ? raw.requirements : Array.isArray(raw) ? raw : [];
  return list
    .filter(r => r && r.text)
    .slice(0, 40)
    .map((r, i) => ({ id: String(r.id || `R${i + 1}`).slice(0, 12), text: String(r.text).slice(0, 400) }));
}

/** One line per step, for prompts and failure reports. */
export function describeStep(s) {
  const parts = [s.do];
  if (s.target) parts.push(`target "${s.target}"`);
  if (s.text !== undefined) parts.push(`text "${s.text}"`);
  if (s.key) parts.push(`key ${s.key}`);
  if (s.value !== undefined) parts.push(`value "${s.value}"`);
  if (s.pattern) parts.push(`pattern /${s.pattern}/`);
  if (s.count !== undefined) parts.push(`count ${s.count}`);
  if (s.min !== undefined) parts.push(`min ${s.min}`);
  if (s.ms !== undefined) parts.push(`${s.ms} ms`);
  return parts.join(' ');
}

// ── The in-page agent ───────────────────────────────────────────────────────

function cybeniTestAgent() {
  var w = window;
  var doc = document;
  var norm = function (s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase(); };
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var frame = function () {
    return new Promise(function (r) {
      var done = false;
      var timer;
      var finish = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        r();
      };
      timer = setTimeout(finish, 50);
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(function () {
          if (done) return;
          requestAnimationFrame(finish);
        });
      } else {
        finish();
      }
    });
  };
  var settle = function () { return sleep(60).then(frame); };

  function visible(el) {
    if (!el || !el.getClientRects || !el.getClientRects().length) return false;
    var st = w.getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) !== 0;
  }
  function pageText() {
    var t = doc.body ? doc.body.innerText : '';
    var vals = [];
    doc.querySelectorAll('input, textarea, select').forEach(function (el) {
      if (el.type !== 'password' && el.value) vals.push(el.value);
    });
    return norm(t + ' ' + vals.join(' '));
  }
  function labelText(el) {
    var out = [];
    if (el.id) {
      var l = doc.querySelector('label[for="' + (w.CSS && CSS.escape ? CSS.escape(el.id) : el.id) + '"]');
      if (l) out.push(l.innerText);
    }
    var wrap = el.closest && el.closest('label');
    if (wrap) out.push(wrap.innerText);
    var by = el.getAttribute && el.getAttribute('aria-labelledby');
    if (by) by.split(/\s+/).forEach(function (id) { var n = doc.getElementById(id); if (n) out.push(n.innerText); });
    return out.map(norm);
  }
  function names(el) {
    var n = [];
    ['aria-label', 'placeholder', 'title', 'name', 'alt', 'data-testid', 'id', 'value'].forEach(function (a) {
      var v = el.getAttribute && el.getAttribute(a);
      if (v && !(a === 'value' && /^(text|email|number|search|password|tel|url)?$/.test(el.type || '') && el.tagName === 'INPUT')) n.push(norm(v));
    });
    return n.concat(labelText(el));
  }
  var INTERACTIVE = 'button, a, input, textarea, select, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="menuitem"], [role="option"], [contenteditable="true"], summary, label, [onclick], [tabindex]';
  // "#id", ".class", "[attr]", or a lowercase element name ("strong", "li.item", "h1"):
  // a capitalised word ("Search", "Title") is a label, even if an element shares its name.
  var looksLikeSelector = function (t) {
    if (/^[#.[]/.test(t)) return true;
    var m = /^([a-z][a-z0-9]*)([\s.#[:>].*)?$/.exec(t);
    return Boolean(m) && !(doc.createElement(m[1]) instanceof HTMLUnknownElement);
  };

  // Generic control words: "checkbox", "the first checkbox", "slider", "dropdown".
  var CONTROL_WORDS = { checkbox: 'input[type="checkbox"], [role="checkbox"]', 'check box': 'input[type="checkbox"], [role="checkbox"]', radio: 'input[type="radio"], [role="radio"]', 'radio button': 'input[type="radio"], [role="radio"]', slider: 'input[type="range"], [role="slider"]', dropdown: 'select, [role="combobox"]', textbox: 'input:not([type]), input[type="text"], textarea', 'text field': 'input:not([type]), input[type="text"], textarea' };

  function find(target, opts) {
    opts = opts || {};
    var t = String(target || '').trim();
    if (!t) return null;
    var word = t.toLowerCase().replace(/^(the |a |an )?(first )?/, '');
    if (CONTROL_WORDS[word]) {
      var controls = [].slice.call(doc.querySelectorAll(CONTROL_WORDS[word])).filter(visible);
      if (controls.length) return controls[0];
    }
    if (looksLikeSelector(t)) {
      try {
        var all = [].slice.call(doc.querySelectorAll(t)).filter(visible);
        if (all.length) return all[0];
      } catch { /* not a selector after all */ }
    }
    var want = norm(t);
    var candidates = [].slice.call(doc.querySelectorAll(opts.field ? 'input, textarea, select, [contenteditable="true"]' : INTERACTIVE)).filter(visible);
    var exact = null, partial = null, textExact = null, textPartial = null;
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      var ns = names(el);
      if (!exact && ns.indexOf(want) >= 0) exact = el;
      if (!partial && ns.some(function (n) { return n && n.indexOf(want) >= 0; })) partial = el;
      if (!opts.field) {
        var txt = norm(el.innerText || el.textContent);
        if (!textExact && txt === want) textExact = el;
        if (!textPartial && txt && txt.indexOf(want) >= 0 && txt.length < want.length + 40) textPartial = el;
      }
    }
    var hit = exact || textExact || partial || textPartial;
    if (hit) return hit;
    if (opts.field) {
      // A field named by nearby text ("Amount" next to an input).
      var labels = [].slice.call(doc.querySelectorAll('label, span, div, p, td, th')).filter(function (n) { return visible(n) && norm(n.innerText) === want; });
      for (var j = 0; j < labels.length; j++) {
        var near = labels[j].parentElement && labels[j].parentElement.querySelector('input, textarea, select');
        if (near && visible(near)) return near;
      }
      return null;
    }
    // Any visible element whose own text matches (cards, cells, list items).
    var any = [].slice.call(doc.body.querySelectorAll('*')).filter(function (n) {
      return visible(n) && norm(n.innerText) === want;
    });
    if (any.length) return any[any.length - 1];
    return null;
  }

  function describeTargets() {
    var out = [];
    [].slice.call(doc.querySelectorAll('button, a, input, textarea, select, [role="button"]')).filter(visible).slice(0, 25).forEach(function (el) {
      var tag = el.tagName.toLowerCase();
      var label = el.getAttribute('aria-label') || el.getAttribute('placeholder') || (el.innerText || '').trim().slice(0, 30) || el.getAttribute('title') || el.getAttribute('name') || '';
      out.push(tag + (label ? ' "' + label.replace(/\s+/g, ' ') + '"' : ''));
    });
    return out.join(', ');
  }

  function setValue(el, value) {
    if (el.isContentEditable) {
      el.focus();
      el.textContent = value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
      return;
    }
    var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    el.focus();
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function key(el, name) {
    var codes = { Enter: 13, Escape: 27, Tab: 9, Space: 32, ' ': 32, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Backspace: 8, Delete: 46 };
    var k = name === 'Space' ? ' ' : name;
    var init = { key: k, code: name.length === 1 ? 'Key' + name.toUpperCase() : name, keyCode: codes[name] || (name.length === 1 ? name.toUpperCase().charCodeAt(0) : 0), which: codes[name] || 0, bubbles: true, cancelable: true };
    var target = el || doc.activeElement || doc.body;
    var down = new KeyboardEvent('keydown', init);
    var allowed = target.dispatchEvent(down);
    if (k === 'Enter' || name.length === 1) target.dispatchEvent(new KeyboardEvent('keypress', init));
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    // Browsers submit a form on Enter in a text field; synthetic events do not, so do it here.
    if (allowed && k === 'Enter' && target.form && /^(INPUT)$/.test(target.tagName)) {
      if (target.form.requestSubmit) target.form.requestSubmit(); else target.form.submit();
    }
  }

  function click(el) {
    if (el.disabled) throw new Error('"' + (el.innerText || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 40) + '" is disabled');
    if (el.scrollIntoView) el.scrollIntoView({ block: 'center' });
    var r = el.getBoundingClientRect();
    var opts = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach(function (type) {
      var E = type.indexOf('pointer') === 0 && w.PointerEvent ? PointerEvent : MouseEvent;
      el.dispatchEvent(new E(type, opts));
    });
    el.click();
  }

  function canvasDrawn() {
    var canvases = [].slice.call(doc.querySelectorAll('canvas')).filter(visible);
    for (var i = 0; i < canvases.length; i++) {
      var c = canvases[i];
      try {
        var ctx = c.getContext('2d');
        if (!ctx) return true; // a WebGL canvas: assume drawn if present and sized
        var data = ctx.getImageData(0, 0, c.width, c.height).data;
        var first = data[0] + ',' + data[1] + ',' + data[2] + ',' + data[3];
        var step = Math.max(4, Math.floor(data.length / 4 / 4000) * 4);
        for (var p = 0; p < data.length; p += step) {
          if (data[p] + ',' + data[p + 1] + ',' + data[p + 2] + ',' + data[p + 3] !== first) return true;
        }
      } catch { return true; }
    }
    return false;
  }

  // Poll an expectation: UI updates land a little after the event that caused them.
  function until(check, timeout) {
    var end = Date.now() + (timeout || 2500);
    return new Promise(function (resolve) {
      (function loop() {
        var r;
        try { r = check(); } catch (e) { r = { ok: false, why: e.message }; }
        if (r.ok || Date.now() > end) return resolve(r);
        setTimeout(loop, 100);
      })();
    });
  }

  async function step(s) {
    var d = s.do;
    if (d === 'wait') { await sleep(Math.min(5000, Math.max(0, Number(s.ms) || 300))); return; }
    if (d === 'click' || d === 'type' || d === 'select' || (d === 'press' && s.target)) {
      var field = d === 'type' || d === 'select';
      var seen = null;
      // A control can be briefly disabled (a roll animation, a pending save), so wait for it to be usable.
      var found = await until(function () { var el = find(s.target, { field: field }); seen = el || seen; return el && !el.disabled ? { ok: true, el: el } : { ok: false }; }, 4000);
      if (!found.ok && seen) found = { ok: true, el: seen };
      if (!found.ok) throw new Error('No ' + (field ? 'field' : 'element') + ' matching "' + s.target + '". On screen: ' + describeTargets());
      var el = found.el;
      if (d === 'click') click(el);
      else if (d === 'type') setValue(el, String(s.text == null ? '' : s.text));
      else if (d === 'select') {
        var want = norm(s.value);
        var opt = [].slice.call(el.options || []).find(function (o) { return norm(o.value) === want || norm(o.text) === want; });
        if (!opt) throw new Error('"' + s.target + '" has no option "' + s.value + '"');
        setValue(el, opt.value);
      } else { el.focus(); key(el, String(s.key || 'Enter')); }
      await settle();
      return;
    }
    if (d === 'press') { key(null, String(s.key || 'Enter')); await settle(); return; }
    var r;
    if (d === 'expect_text') r = await until(function () { return { ok: pageText().indexOf(norm(s.text)) >= 0, why: 'the text "' + s.text + '" is not on the page' }; });
    else if (d === 'expect_no_text') r = await until(function () { return { ok: pageText().indexOf(norm(s.text)) < 0, why: 'the text "' + s.text + '" is still on the page' }; });
    else if (d === 'expect_match') {
      var re;
      try { re = new RegExp(s.pattern, 'i'); } catch { throw new Error('Invalid pattern /' + s.pattern + '/'); }
      r = await until(function () { return { ok: re.test((doc.body.innerText || '').replace(/\s+/g, ' ')), why: 'nothing on the page matches /' + s.pattern + '/' }; });
    } else if (d === 'expect_element') {
      r = await until(function () {
        var el = find(s.target);
        if (!el) return { ok: false };
        return { ok: s.text == null || norm(el.innerText || el.value).indexOf(norm(s.text)) >= 0 };
      });
    } else if (d === 'expect_value') {
      r = await until(function () {
        var el = find(s.target, { field: true }) || find(s.target);
        if (!el) return { ok: false, why: 'no field "' + s.target + '"' };
        var v = 'value' in el && el.tagName !== 'BUTTON' ? el.value : el.innerText;
        return { ok: norm(v).indexOf(norm(s.text)) >= 0, why: 'value is "' + String(v).slice(0, 60) + '"' };
      });
    } else if (d === 'expect_count') {
      r = await until(function () {
        var n;
        try { n = [].slice.call(doc.querySelectorAll(s.target)).filter(visible).length; } catch { n = -1; }
        if (n < 0) {
          var want = norm(s.target);
          n = [].slice.call(doc.body.querySelectorAll('*')).filter(function (el) { return visible(el) && norm(el.innerText) === want; }).length;
        }
        var ok = s.count != null ? n === Number(s.count) : n >= Number(s.min == null ? 1 : s.min);
        return { ok: ok, why: 'found ' + n };
      });
    } else if (d === 'expect_canvas') r = await until(function () { return { ok: canvasDrawn(), why: 'no canvas has anything drawn on it' }; }, 3000);
    else throw new Error('Unknown step "' + d + '"');
    if (!r.ok) {
      var seen = (doc.body.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300);
      throw new Error((r.why ? r.why + '. ' : '') + 'Page shows: "' + seen + '"');
    }
  }

  async function runTests(tests) {
    var results = [];
    for (var i = 0; i < tests.length; i++) {
      var t = tests[i];
      var res = { id: t.id, requirement: t.requirement || '', name: t.name, passed: true, failedStep: -1, message: '' };
      var errors = [];
      var onErr = function (e) { errors.push(String(e.message || e.reason || e)); };
      w.addEventListener('error', onErr);
      w.addEventListener('unhandledrejection', onErr);
      try {
        for (var j = 0; j < t.steps.length; j++) {
          res.failedStep = j;
          await step(t.steps[j]);
          if (errors.length) throw new Error('The app threw an error: ' + errors[0]);
        }
        res.failedStep = -1;
      } catch (e) {
        res.passed = false;
        res.message = String(e && e.message || e).slice(0, 600);
      }
      w.removeEventListener('error', onErr);
      w.removeEventListener('unhandledrejection', onErr);
      results.push(res);
    }
    return results;
  }

  function selectorOf(el) {
    if (!el || !el.tagName) return '';
    var s = el.tagName.toLowerCase();
    if (el.id) return s + '#' + el.id;
    var cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '';
    return cls ? s + '.' + cls : s;
  }

  function visualAudit() {
    var issues = [];
    if (!doc.body) return issues;
    try {
      var seenKinds = {};
      var addIssue = function (kind, message, el) {
        var key = kind + ':' + (message || '').slice(0, 60);
        if (seenKinds[key] || issues.length >= 12) return;
        seenKinds[key] = true;
        issues.push({ kind: kind, message: message, selector: selectorOf(el) });
      };

      // 1. Viewport horizontal overflow
      if (w.innerWidth > 0 && doc.documentElement && doc.documentElement.scrollWidth > w.innerWidth + 12) {
        addIssue('horizontal-overflow', 'Page overflows horizontally (' + doc.documentElement.scrollWidth + 'px > ' + w.innerWidth + 'px).', doc.documentElement);
      }

      // 2. Broken visible text literals ([object Object], NaN)
      var walker = doc.createTreeWalker ? doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, null) : null;
      if (walker) {
        var node;
        while ((node = walker.nextNode())) {
          var p = node.parentElement;
          if (!p || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(p.tagName) || p.id === '__cybeni_inspect_box' || !visible(p)) continue;
          var txt = String(node.nodeValue || '');
          if (txt.indexOf('[object Object]') >= 0) {
            addIssue('literal-object-render', 'Rendered "[object Object]" inside ' + selectorOf(p) + ' — render a string or field instead of an object.', p);
          } else if (/(^|\s)NaN(\s|$)/.test(txt)) {
            addIssue('literal-nan-render', 'Rendered "NaN" inside ' + selectorOf(p) + ' — check arithmetic or missing numeric fallbacks.', p);
          }
        }
      }

      // 3. Broken images
      var imgs = doc.querySelectorAll('img');
      for (var i = 0; i < imgs.length; i++) {
        var img = imgs[i];
        var src = img.getAttribute('src');
        if (src && img.complete && img.naturalWidth === 0) {
          addIssue('broken-image', 'Image failed to load: ' + String(src).slice(0, 80), img);
        }
      }

      // 4. Collapsed primary container
      var root = doc.getElementById('root') || doc.getElementById('app') || doc.querySelector('main');
      if (root && root.children.length > 0 && root.getBoundingClientRect) {
        var rr = root.getBoundingClientRect();
        if (rr.height === 0 && !(root.innerText || '').trim()) {
          addIssue('collapsed-container', 'Primary container ' + selectorOf(root) + ' has children but collapsed to 0px height.', root);
        }
      }

      // 5. Unlabelled visible buttons
      var btns = [].slice.call(doc.querySelectorAll('button')).filter(visible).slice(0, 40);
      for (var b = 0; b < btns.length; b++) {
        var btn = btns[b];
        var lbl = (btn.innerText || '').trim() || btn.getAttribute('aria-label') || btn.getAttribute('title');
        if (!lbl) {
          addIssue('unlabelled-button', 'Interactive button ' + selectorOf(btn) + ' has no text label, title, or aria-label.', btn);
          break;
        }
      }

      // 6. Overlapping interactive controls
      var ctrls = [].slice.call(doc.querySelectorAll('button, input:not([type="hidden"]), select')).filter(visible).slice(0, 30);
      for (var x = 0; x < ctrls.length; x++) {
        var aEl = ctrls[x];
        var ra = aEl.getBoundingClientRect();
        if (ra.width < 8 || ra.height < 8) continue;
        for (var y = x + 1; y < ctrls.length; y++) {
          var bEl = ctrls[y];
          if (aEl.contains(bEl) || bEl.contains(aEl)) continue;
          var rb = bEl.getBoundingClientRect();
          if (rb.width < 8 || rb.height < 8) continue;
          var ox = Math.max(0, Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left));
          var oy = Math.max(0, Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top));
          var inter = ox * oy;
          var minArea = Math.min(ra.width * ra.height, rb.width * rb.height);
          if (minArea > 0 && inter > minArea * 0.45) {
            addIssue('overlapping-controls', 'Controls ' + selectorOf(aEl) + ' and ' + selectorOf(bEl) + ' overlap significantly.', aEl);
            break;
          }
        }
      }
    } catch { /* never break app tests during visual audit */ }
    return issues;
  }

  // Interactive point-and-click visual element inspector
  var inspectMode = false;
  var inspectBox = null;
  var inspectTag = null;
  function ensureInspectOverlay() {
    if (inspectBox) return;
    inspectBox = doc.createElement('div');
    inspectBox.id = '__cybeni_inspect_box';
    inspectBox.style.cssText = 'position:fixed;pointer-events:none;border:2px solid #22d3ee;background:rgba(34,211,238,0.14);border-radius:4px;z-index:2147483646;display:none;';
    inspectTag = doc.createElement('div');
    inspectTag.style.cssText = 'position:absolute;top:-20px;left:-2px;background:#0891b2;color:#fff;font:600 10px/16px ui-monospace,monospace;padding:1px 6px;border-radius:3px;white-space:nowrap;box-shadow:0 2px 6px rgba(0,0,0,0.4);';
    inspectBox.appendChild(inspectTag);
    if (doc.body) doc.body.appendChild(inspectBox);
  }
  function setInspectMode(on) {
    inspectMode = Boolean(on);
    if (!inspectMode && inspectBox) inspectBox.style.display = 'none';
    if (doc.body) doc.body.style.cursor = inspectMode ? 'crosshair' : '';
  }
  doc.addEventListener('mousemove', function (e) {
    if (!inspectMode) return;
    ensureInspectOverlay();
    if (inspectBox) inspectBox.style.display = 'none';
    var target = doc.elementFromPoint(e.clientX, e.clientY);
    if (!target || target === doc.documentElement || target === doc.body) return;
    var r = target.getBoundingClientRect();
    if (!r || !r.width || !r.height) return;
    inspectBox.style.left = r.left + 'px';
    inspectBox.style.top = r.top + 'px';
    inspectBox.style.width = r.width + 'px';
    inspectBox.style.height = r.height + 'px';
    inspectBox.style.display = 'block';
    inspectTag.textContent = selectorOf(target);
  }, true);
  function reactComponentOf(el) {
    try {
      var cur = el;
      while (cur) {
        var keys = Object.keys(cur);
        for (var i = 0; i < keys.length; i++) {
          if (keys[i].indexOf('__reactFiber$') === 0) {
            var fiber = cur[keys[i]];
            while (fiber) {
              if (typeof fiber.type === 'function') {
                return fiber.type.displayName || fiber.type.name || '';
              }
              fiber = fiber.return;
            }
          }
        }
        cur = cur.parentElement;
      }
    } catch { /* ignore fiber read errors */ }
    return '';
  }
  doc.addEventListener('click', function (e) {
    if (!inspectMode) return;
    e.preventDefault();
    e.stopPropagation();
    if (inspectBox) inspectBox.style.display = 'none';
    var target = doc.elementFromPoint(e.clientX, e.clientY) || e.target;
    if (!target) return;
    var hintNode = target.closest ? target.closest('[data-cy-file]') : null;
    var compName = reactComponentOf(target);
    var r = target.getBoundingClientRect ? target.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    var payload = {
      tag: target.tagName ? target.tagName.toLowerCase() : 'div',
      id: target.id || '',
      classes: typeof target.className === 'string' ? target.className.trim() : '',
      text: String(target.innerText || target.value || '').trim().replace(/\s+/g, ' ').slice(0, 120),
      placeholder: target.getAttribute ? (target.getAttribute('placeholder') || '') : '',
      ariaLabel: target.getAttribute ? (target.getAttribute('aria-label') || '') : '',
      selector: selectorOf(target),
      component: compName,
      fileHint: hintNode ? hintNode.getAttribute('data-cy-file') : (compName ? compName + '.jsx' : ''),
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
    };
    if (!e.shiftKey) setInspectMode(false);
    w.parent.postMessage({ __cybeni: true, type: 'element-picked', element: payload }, '*');
  }, true);
  doc.addEventListener('keydown', function (e) {
    if (inspectMode && e.key === 'Escape') {
      setInspectMode(false);
      w.parent.postMessage({ __cybeni: true, type: 'inspect-cancelled' }, '*');
    }
  }, true);

  async function runCornerAudit(cfg) {
    cfg = cfg || {};
    var maxInputs = Math.min(20, Math.max(0, Number(cfg.maxInputs != null ? cfg.maxInputs : 8)));
    var maxClicks = Math.min(24, Math.max(0, Number(cfg.maxClicks != null ? cfg.maxClicks : 12)));
    var settleWait = Math.min(1000, Math.max(20, Number(cfg.settleMs != null ? cfg.settleMs : 80)));
    var DESTRUCTIVE_RE = /delete|remove|wipe|reset|destroy|logout|sign\s*out|purchase|pay|buy|charge|clear|erase|purge|drop|refund|transfer|checkout|submit|publish|deploy|confirm|archive|trash/i;
    var SENSITIVE_INPUT_RE = /password|passphrase|secret|token|api.?key/i;

    var runtimeErrors = [];
    var consoleErrors = [];
    var seenErr = {};
    var pushErr = function (msg, isConsole) {
      var s = String(msg || 'Unknown runtime error').slice(0, 400);
      if (isConsole && consoleErrors.indexOf(s) < 0 && consoleErrors.length < 25) {
        consoleErrors.push(s);
      }
      if (!seenErr[s] && runtimeErrors.length < 25) {
        seenErr[s] = true;
        runtimeErrors.push(s);
      }
    };
    var onErr = function (e) { pushErr(e && (e.message || (e.error && e.error.message) || e.reason) || 'Runtime error', false); };
    var origConsoleErr = console.error;
    var origAlert = w.alert;
    var origConfirm = w.confirm;
    var origPrompt = w.prompt;
    console.error = function () {
      var args = [].slice.call(arguments);
      pushErr(args.map(function (a) { return typeof a === 'string' ? a : String(a); }).join(' '), true);
      try { origConsoleErr.apply(console, args); } catch { /* ignore */ }
    };
    w.alert = function () {};
    w.confirm = function () { return false; };
    w.prompt = function () { return null; };
    w.addEventListener('error', onErr);
    w.addEventListener('unhandledrejection', onErr);

    var controlLabel = function (el) {
      if (!el) return '';
      return [
        el.innerText || el.textContent || '',
        el.getAttribute ? (el.getAttribute('aria-label') || '') : '',
        el.getAttribute ? (el.getAttribute('title') || '') : '',
        el.getAttribute ? (el.getAttribute('placeholder') || '') : '',
        el.getAttribute ? (el.getAttribute('name') || '') : '',
        el.id || ''
      ].join(' ').replace(/\s+/g, ' ').trim();
    };

    var sampleValueFor = function (el) {
      var t = String(el.type || 'text').toLowerCase();
      if (t === 'email') return 'audit@novaura.local';
      if (t === 'url') return 'https://example.nova';
      if (t === 'tel') return '5550100';
      if (t === 'date') return '2026-11-27';
      if (t === 'number' || t === 'range') {
        var min = Number(el.getAttribute('min'));
        var max = Number(el.getAttribute('max'));
        var v = Number.isFinite(min) ? min + 1 : 5;
        if (Number.isFinite(max) && v > max) v = max;
        return String(v);
      }
      return 'Audit check';
    };

    var inspectDom = function () {
      var root = doc.getElementById('root') || doc.getElementById('app') || doc.querySelector('main');
      var visibleText = (doc.body && doc.body.innerText || '').trim();
      var rootEmpty = root
        ? (root.childElementCount === 0 && !visibleText)
        : (!doc.body || (doc.body.childElementCount <= 1 && !visibleText));

      var brokenImages = [];
      var imgs = doc.querySelectorAll('img');
      for (var i = 0; i < imgs.length; i++) {
        var img = imgs[i];
        var src = img.getAttribute('src');
        if (src && img.complete && img.naturalWidth === 0) {
          brokenImages.push({ selector: selectorOf(img), src: String(src).slice(0, 120) });
        }
      }

      var scrollW = doc.documentElement ? doc.documentElement.scrollWidth : 0;
      var innerW = w.innerWidth || 0;
      var overflow = innerW > 0 && scrollW > innerW + 2;

      var deadLinks = [];
      var links = [].slice.call(doc.querySelectorAll('a')).filter(visible);
      for (var l = 0; l < links.length; l++) {
        var a = links[l];
        var rawHref = String(a.getAttribute('href') || '').trim();
        if (!rawHref || rawHref === '#' || rawHref.toLowerCase().indexOf('javascript:') === 0) {
          deadLinks.push({ selector: selectorOf(a), href: rawHref, text: String(a.innerText || '').trim().slice(0, 40) });
        }
      }

      var unlabeledButtons = [];
      var btns = [].slice.call(doc.querySelectorAll('button, [role="button"]')).filter(visible);
      for (var b = 0; b < btns.length; b++) {
        var btn = btns[b];
        var lbl = (btn.innerText || '').trim() || btn.getAttribute('aria-label') || btn.getAttribute('title');
        if (!lbl) {
          unlabeledButtons.push({ selector: selectorOf(btn) });
        }
      }

      var allControls = [].slice.call(doc.querySelectorAll('button, a, input, select, textarea, [role="tab"], [role="button"], form')).filter(visible);

      return {
        rootEmpty: rootEmpty,
        overflow: overflow,
        scrollWidth: scrollW,
        innerWidth: innerW,
        brokenImages: brokenImages.slice(0, 20),
        deadLinks: deadLinks.slice(0, 20),
        unlabeledButtons: unlabeledButtons.slice(0, 20),
        controlsDiscovered: allControls.length,
        textLength: visibleText.length,
        textSample: visibleText.slice(0, 200),
      };
    };

    var inputsFilled = 0;
    var buttonsClicked = 0;
    var skippedDestructive = 0;

    try {
      // Phase 1: Safe form input crawl
      var fields = [].slice.call(doc.querySelectorAll('input, select, textarea')).filter(function (el) {
        if (!visible(el) || el.disabled || el.readOnly) return false;
        if (el.tagName === 'INPUT') {
          var t = String(el.type || 'text').toLowerCase();
          if (/^(password|hidden|file|submit|button|reset|checkbox|radio)$/.test(t)) return false;
        }
        return !SENSITIVE_INPUT_RE.test(controlLabel(el));
      });
      for (var fi = 0; fi < fields.length && inputsFilled < maxInputs; fi++) {
        var fieldEl = fields[fi];
        try {
          if (fieldEl.tagName === 'SELECT') {
            var opts = [].slice.call(fieldEl.options || []).filter(function (o) { return !o.disabled; });
            if (opts.length > 0) {
              var pickOpt = opts.length > 1 ? opts[1] : opts[0];
              setValue(fieldEl, pickOpt.value);
              inputsFilled++;
            }
          } else {
            setValue(fieldEl, sampleValueFor(fieldEl));
            inputsFilled++;
          }
          await sleep(Math.min(60, settleWait));
        } catch (errFill) {
          pushErr(errFill && errFill.message ? errFill.message : errFill);
        }
      }

      // Phase 2: Safe interactive button/tab crawl
      var clickCandidates = [].slice.call(doc.querySelectorAll('button, [role="tab"], [role="button"], a[href^="#"]')).filter(visible);
      var clickedEls = [];
      for (var ci = 0; ci < clickCandidates.length && buttonsClicked < maxClicks; ci++) {
        var target = clickCandidates[ci];
        if (!target || !target.isConnected || !visible(target) || target.disabled) continue;
        if (target.getAttribute && target.getAttribute('aria-disabled') === 'true') continue;
        if (clickedEls.indexOf(target) >= 0) continue;
        var visibleBtnLbl = ((target.innerText || '').trim() || (target.getAttribute && (target.getAttribute('aria-label') || target.getAttribute('title'))) || '').trim();
        if (!visibleBtnLbl && (target.tagName === 'BUTTON' || (target.getAttribute && target.getAttribute('role') === 'button'))) {
          continue;
        }
        var lbl = controlLabel(target);
        if (!lbl || DESTRUCTIVE_RE.test(lbl)) {
          if (lbl && DESTRUCTIVE_RE.test(lbl)) skippedDestructive++;
          continue;
        }
        if (target.tagName === 'A') {
          var href = String(target.getAttribute('href') || '');
          if (href.toLowerCase().indexOf('javascript:') === 0) continue;
        }
        try {
          clickedEls.push(target);
          click(target);
          buttonsClicked++;
          await sleep(settleWait);
          await frame();
        } catch (errClick) {
          pushErr(errClick && errClick.message ? errClick.message : errClick);
        }
      }

      await settle();
      var health = inspectDom();
      var vIssues = visualAudit();
      var issues = [];
      if (health.rootEmpty) {
        issues.push({ kind: 'root-empty', message: 'Root container rendered empty.', selector: '#root' });
      }
      if (health.overflow) {
        issues.push({ kind: 'horizontal-overflow', message: 'Horizontal overflow (' + health.scrollWidth + 'px > ' + health.innerWidth + 'px).', selector: 'html' });
      }
      for (var bi = 0; bi < health.brokenImages.length; bi++) {
        issues.push({ kind: 'broken-image', message: 'Broken image: ' + health.brokenImages[bi].src, selector: health.brokenImages[bi].selector });
      }
      for (var di = 0; di < health.deadLinks.length; di++) {
        issues.push({ kind: 'dead-link', message: 'Dead link href="' + health.deadLinks[di].href + '"', selector: health.deadLinks[di].selector });
      }
      for (var ui = 0; ui < health.unlabeledButtons.length; ui++) {
        issues.push({ kind: 'unlabeled-button', message: 'Unlabeled interactive button', selector: health.unlabeledButtons[ui].selector });
      }
      for (var vi = 0; vi < vIssues.length; vi++) {
        issues.push(vIssues[vi]);
      }

      return {
        rootEmpty: health.rootEmpty,
        overflow: health.overflow,
        scrollWidth: health.scrollWidth,
        innerWidth: health.innerWidth,
        brokenImages: health.brokenImages,
        deadLinks: health.deadLinks,
        unlabeledButtons: health.unlabeledButtons,
        issues: issues,
        controlsDiscovered: health.controlsDiscovered,
        testedControlsCount: inputsFilled + buttonsClicked,
        inputsFilled: inputsFilled,
        buttonsClicked: buttonsClicked,
        skippedDestructive: skippedDestructive,
        runtimeErrors: runtimeErrors,
        consoleErrors: consoleErrors,
        visualIssues: vIssues,
        textLength: health.textLength,
        textSample: health.textSample,
        viewport: { width: w.innerWidth || 0, height: w.innerHeight || 0 },
      };
    } finally {
      console.error = origConsoleErr;
      w.alert = origAlert;
      w.confirm = origConfirm;
      w.prompt = origPrompt;
      w.removeEventListener('error', onErr);
      w.removeEventListener('unhandledrejection', onErr);
    }
  }

  w.__cybeniVisualAudit = visualAudit;
  w.__cybeniRunTests = runTests;
  w.__cybeniRunCornerAudit = runCornerAudit;
  w.addEventListener('message', function (e) {
    if (e.source !== w.parent || !e.data) return;
    if (e.data.__cybeniInspect !== undefined) {
      setInspectMode(e.data.__cybeniInspect);
      return;
    }
    if (e.data.__cybeniAudit) {
      w.parent.postMessage({ __cybeni: true, type: 'visual-audit', visualIssues: visualAudit() }, '*');
      return;
    }
    if (e.data.__cybeniAuditCrawl) {
      runCornerAudit(typeof e.data.__cybeniAuditCrawl === 'object' ? e.data.__cybeniAuditCrawl : {}).then(function (report) {
        if (w.__cybeniRestoreStorage) w.__cybeniRestoreStorage();
        w.parent.postMessage({ __cybeni: true, type: 'audit-results', report: report }, '*');
      }).catch(function (err) {
        if (w.__cybeniRestoreStorage) w.__cybeniRestoreStorage();
        var msg = String(err && err.message || err);
        w.parent.postMessage({
          __cybeni: true,
          type: 'audit-results',
          report: {
            rootEmpty: true,
            overflow: false,
            brokenImages: [],
            deadLinks: [],
            unlabeledButtons: [],
            issues: [{ kind: 'crawl-exception', message: msg }],
            testedControlsCount: 0,
            runtimeErrors: [msg],
            consoleErrors: [],
            visualIssues: []
          }
        }, '*');
      });
      return;
    }
    if (!e.data.__cybeniTests) return;
    runTests(e.data.tests || []).then(function (results) {
      var audit = visualAudit();
      if (w.__cybeniRestoreStorage) w.__cybeniRestoreStorage();
      w.parent.postMessage({ __cybeni: true, type: 'test-results', results: results, visualIssues: audit }, '*');
    }).catch(function (err) {
      if (w.__cybeniRestoreStorage) w.__cybeniRestoreStorage();
      var msg = String(err && err.message || err);
      w.parent.postMessage({
        __cybeni: true,
        type: 'test-results',
        results: [{ name: 'test-runner-exception', passed: false, error: msg }],
        visualIssues: []
      }, '*');
    });
  });
}

export const TEST_AGENT_SOURCE = `(${cybeniTestAgent.toString()})();`;

// Runs first in a verification run: the app starts from empty storage, as a new
// user would see it, and the person's own preview data is put back afterwards.
export const STORAGE_ISOLATION_SOURCE = `(function(){
  if(!/[?&]cybeni-isolate=1/.test(location.search)&&window.name!=='__cybeni_isolate__')return;
  try{
    var snap=function(s){var o={};for(var i=0;i<s.length;i++){var k=s.key(i);o[k]=s.getItem(k);}return o;};
    var keep={l:snap(localStorage),s:snap(sessionStorage)};
    localStorage.clear();sessionStorage.clear();
    var done=false;
    window.__cybeniRestoreStorage=function(){
      if(done)return;done=true;
      try{localStorage.clear();sessionStorage.clear();
        Object.keys(keep.l).forEach(function(k){localStorage.setItem(k,keep.l[k]);});
        Object.keys(keep.s).forEach(function(k){sessionStorage.setItem(k,keep.s[k]);});}catch(e){}
    };
    window.addEventListener('pagehide',window.__cybeniRestoreStorage);
  }catch(e){}
})();`;

/** Summaries of failed tests, written for the developer who has to fix them. */
export function failureProblems(results, tests) {
  return results.filter(r => !r.passed).map(r => {
    const t = tests.find(x => x.id === r.id);
    const s = t?.steps[r.failedStep];
    return `Acceptance test ${r.id}${r.requirement ? ` (${r.requirement})` : ''} "${r.name}" failed at step ${r.failedStep + 1}${s ? ` (${describeStep(s)})` : ''}: ${r.message}`;
  });
}
