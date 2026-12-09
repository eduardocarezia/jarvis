// The panel's pages: every sidebar button has its pane and its render function, the About page is gone (nothing
// links to it, and an old request for it opens Home), and the Second brain page is there. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';

const read = (p) => fs.readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const html = read('../../../panel/index.html'), js = read('../../../panel/panel.js');
const navPages = [...html.matchAll(/data-page="([a-z]+)"/g)].map((x) => x[1]);
const panes = [...html.matchAll(/id="pane-([a-z]+)"/g)].map((x) => x[1]);
const PANES = js.match(/const PANES = \{([^}]+)\}/)[1].split(',').map((x) => x.trim().split(':')[0].trim()).filter(Boolean);
assert.deepEqual(navPages, panes, 'a pane per sidebar button, in order');
assert.deepEqual(PANES, navPages, 'a render function per page, in order');
assert.ok(navPages.includes('permissions') && /function permissionsPage\(\)/.test(js), 'the Permissions page');
assert.match(html, />Permissions</);
assert.ok(navPages.includes('secondbrain') && /function secondBrainPage\(\)/.test(js), 'the Second brain page');
assert.match(html, />Second brain</);

// About: no button, pane, render code or link left.
assert.ok(!navPages.includes('about') && !/nav-about|pane-about/.test(html));
assert.ok(!/aboutPage|function maker|const KEN\b|show\('about'/.test(js), 'no About render code');
for (const f of ['../sidekick.mjs', '../../src-tauri/src/main.rs', '../../../jarvis/host.js', '../../../onboarding/onboarding.js']) {
  let t = ''; try { t = read(f); } catch { continue; }
  assert.ok(!/openPanel\('about'\)|tab: 'about'|"about"\)|page=about/.test(t), `${f} opens no About page`);
}
// Its help links moved to General, and the manual says so.
assert.match(js, /group\('Help', null, null,[^]*Save diagnostics/);
const { aboutJarvis } = await import('../about.mjs');
const man = aboutJarvis({ name: 'R', looks: ['A', 'B'], mac: true, linux: false, snap: true, pointer: true, voice: true, hotkeys: true, wake: true });
assert.ok(!/and About \(|in About/.test(man), 'the manual has no About page');
assert.match(man, /Permissions \(/);
assert.match(man, /Second brain \(/);

// A request for a page that's gone (an old 'about') falls back to Home instead of throwing: run show()'s guard.
const guard = js.match(/if \(!PANES\[name\]\) name = [^;]+;/)[0];
const show = vm.runInNewContext(`(name) => { ${guard} return name; }`, { PANES: Object.fromEntries(PANES.map((k) => [k, 1])) });
assert.equal(show('about'), 'home');
assert.equal(show('settings'), 'model');
assert.equal(show('permissions'), 'permissions');
assert.equal(show('secondbrain'), 'secondbrain');

// ---------- i18n wiring & key completeness across Panel, Onboarding, and Desktop Overlay ----------
const i18nSrc = read('../../../jarvis/i18n.js');
const obHtml = read('../../../onboarding/index.html');
const deskHtml = read('../../../desktop.html');

assert.match(html, /<html lang="pt-BR">/, 'panel defaults to pt-BR');
assert.match(html, /<script src="\.\.\/jarvis\/i18n\.js"><\/script>/, 'panel loads i18n.js');
assert.match(html, /id="side-lang"/, 'panel has sidebar language switcher');
assert.match(obHtml, /<html lang="pt-BR">/, 'onboarding defaults to pt-BR');
assert.match(obHtml, /<script src="\.\.\/jarvis\/i18n\.js"><\/script>/, 'onboarding loads i18n.js');
assert.match(obHtml, /id="ob-lang"/, 'onboarding has top-bar language switcher');
assert.match(deskHtml, /<html lang="pt-BR">/, 'desktop overlay defaults to pt-BR');
assert.match(deskHtml, /<script src="jarvis\/i18n\.js"><\/script>/, 'desktop overlay loads i18n.js');

// Verify every data-i18n* attribute in panel & onboarding resolves to a real key in BOTH pt-BR and en.
{
  const w = { document: { documentElement: { lang: '' } } };
  vm.runInNewContext(i18nSrc, { window: w, globalThis: w, document: w.document, Object, Array, Map, Set, RegExp, String, Number });
  const dictPt = w.JarvisI18n.DICT['pt-BR'];
  const dictEn = w.JarvisI18n.DICT.en;
  assert.deepEqual(Object.keys(dictPt).sort(), Object.keys(dictEn).sort(), 'i18n.js has 100% pt-BR/en key parity');
  for (const [label, src] of [['panel/index.html', html], ['onboarding/index.html', obHtml]]) {
    const keys = [...src.matchAll(/data-i18n(?:-(?:html|placeholder|aria|title))?="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(keys.length > 0, `${label} has data-i18n attributes`);
    for (const k of keys) {
      assert.ok(Object.prototype.hasOwnProperty.call(dictPt, k), `${label}: missing pt-BR key "${k}"`);
      assert.ok(Object.prototype.hasOwnProperty.call(dictEn, k), `${label}: missing en key "${k}"`);
    }
  }
  // Verify every static t('...') key in all frontend JS files exists in BOTH pt-BR and en.
  for (const rel of [
    '../../../panel/panel.js', '../../../onboarding/onboarding.js',
    '../../../jarvis/host.js', '../../../jarvis/agent.js', '../../../jarvis/agent-home.js',
    '../../../jarvis/agent-panel.js', '../../../jarvis/agent-cards.js', '../../../jarvis/notch.js', '../../../jarvis/ask-bar.js',
  ]) {
    const src = read(rel);
    for (const m of src.matchAll(/\bt\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
      const k = m[1];
      assert.ok(Object.prototype.hasOwnProperty.call(dictPt, k), `${rel}: missing pt-BR key "${k}"`);
      assert.ok(Object.prototype.hasOwnProperty.call(dictEn, k), `${rel}: missing en key "${k}"`);
    }
  }
}

// Live Panel i18n test (default pt-BR, live switch to en via sidebar & back via General, plus preview mode).
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
function mountPanelWithI18n({ search = '', tauriInvoke = null } = {}) {
  const cleanHtml = html.replace(/<script[\s\S]*?<\/script>/g, '');
  const w = parseHTML(cleanHtml);
  const noop = new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : noop), apply: () => noop, construct: () => noop });
  const storage = new Map();
  const page = {
    matchMedia: () => ({ matches: true, addEventListener() {} }), innerWidth: 640, innerHeight: 600, devicePixelRatio: 1, Jarvis: noop,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, performance, Date, Math, JSON, Promise, Map, Set, setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams,
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    location: { search }, navigator: { platform: 'MacIntel', userAgent: 'Macintosh' },
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    fetch: () => Promise.resolve({ json: () => ({ updates: [] }) }), CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') },
    getComputedStyle: () => ({ rowGap: '0', getPropertyValue: () => '' }),
    document: w.document,
  };
  if (tauriInvoke) page.__TAURI__ = { core: { invoke: tauriInvoke } };
  for (const k of ['Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'Node', 'HTMLElement']) if (k in w.window) page[k] = w.window[k];
  page.window = page; page.self = page; page.globalThis = page;
  page.addEventListener = () => {}; page.removeEventListener = () => {};
  w.window.HTMLCanvasElement.prototype.getContext = () => noop;
  w.window.HTMLElement.prototype.focus = function () {};
  w.window.HTMLElement.prototype.getClientRects = () => [];
  w.window.HTMLElement.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, width: 10, height: 10, right: 10, bottom: 10 });
  w.window.HTMLElement.prototype.animate = () => ({ finished: Promise.resolve(), cancel() {} });
  const ctx = vm.createContext(page);
  vm.runInContext(i18nSrc, ctx);
  vm.runInContext(js, ctx);
  return { page, doc: w.document };
}

{
  const sent = [];
  const invoke = async (cmd, args = {}) => {
    if (cmd === 'sidecar_send') sent.push(JSON.parse(JSON.stringify(args.msg)));
    if (cmd === 'perm_status') return { type: 'perms', mic: 'granted', speech: 'granted', speechNeeded: false, screen: 'granted', accessibility: 'granted' };
    if (cmd === 'screen_check') return { ok: true, seen: true };
    return null;
  };
  const { page, doc } = mountPanelWithI18n({ tauriInvoke: invoke });
  const $ = (q) => doc.querySelector(q);
  const click = (sel) => { const el = $(sel); assert.ok(el, `missing ${sel}`); el.dispatchEvent(new page.Event('click', { bubbles: true })); };
  page.__panel({
    kind: 'state',
    state: {
      version: '0.2.12', os: 'mac', uiLang: 'pt-BR', status: { state: 'ready', text: 'Ready' }, busy: false, canNew: true,
      model: { provider: 'gemini', id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', providerLabel: 'Gemini' },
      providers: [{ id: 'gemini', label: 'Gemini', on: true, method: 'key', key: true, keySaved: true, models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', levels: [] }] }],
      localServers: [], loggingIn: null, recent: [], usage: null, facts: [], commitments: [], jobs: [], skills: [], connections: [],
      name: 'JARVIS', look: 'jarvis', looks: [['jarvis', 'JARVIS']], size: 'default', sizes: [['default', 'Default']],
      replies: 'text', tts: 'fish', fishKey: false, geminiKey: false, voice: null,
      subagents: { on: true, delegate: 'ask', antigravity: { ok: true, version: '1.5.24', models: [] }, codex: { ok: false, reason: 'Codex CLI not found.' }, crew: [] },
      hybrid: { on: false, jobs: [], active: '' }, fallbacks: { on: false, slots: ['', ''], limited: [], using: '' },
      efforts: { default: '' }, sound: true, actions: false, skipAllow: false, login: { on: true },
      filePerms: { Desktop: 'granted', Documents: 'granted', Downloads: 'granted' }, filesAsked: true,
      update: { available: null, installing: false, checking: false, result: null }, intro: false,
    },
  });
  await tick(10);

  // Default pt-BR sidebar labels
  const expectedPtNav = {
    home: 'Início', memory: 'Memória', abilities: 'Habilidades', model: 'Modelo', appearance: 'Aparência',
    speaking: 'Fala', listening: 'Escuta', shortcuts: 'Atalhos', general: 'Geral', permissions: 'Permissões',
    secondbrain: 'Segundo cérebro', whatsnew: 'Novidades',
  };
  for (const [id, label] of Object.entries(expectedPtNav)) {
    assert.equal($(`#nav-${id} [data-i18n]`).textContent, label, `pt-BR nav.${id}`);
  }
  assert.equal($('#head-quit .no').textContent, 'Sair', 'pt-BR quit button');
  assert.equal($('#head-quit .yes').textContent, 'Confirmar', 'pt-BR quit confirm button');

  // General page has Idioma selector at the top
  click('#nav-general');
  await tick(10);
  assert.match($('#pane-general').textContent, /Idioma/);
  assert.match($('#pane-general').textContent, /Português \(Brasil\)/);
  assert.ok($('[data-k="uilang:pt-BR"]') && $('[data-k="uilang:en"]'), 'General page renders language radios');

  // Model & Abilities sub-tabs in pt-BR
  click('#nav-model');
  assert.match($('#pane-model').textContent, /Padrão/);
  assert.match($('#pane-model').textContent, /Híbrido/);
  assert.match($('#pane-model').textContent, /Subagentes/);
  assert.match($('#pane-model').textContent, /Backups/);
  assert.match($('#pane-model').textContent, /Contas/);
  click('#nav-abilities');
  assert.match($('#pane-abilities').textContent, /Skills/);
  assert.match($('#pane-abilities').textContent, /Integrações/);
  assert.match($('#pane-abilities').textContent, /Rotinas/);

  // Live switch to English via sidebar pill
  click('#nav-general');
  sent.length = 0;
  click('#side-lang [data-lang="en"]');
  await tick(10);
  assert.equal(page.JarvisI18n.getLang(), 'en');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'uilang:en'), 'sidebar EN pill sends uilang:en');
  assert.equal($('#nav-home [data-i18n]').textContent, 'Home');
  assert.equal($('#nav-permissions [data-i18n]').textContent, 'Permissions');
  assert.equal($('#nav-secondbrain [data-i18n]').textContent, 'Second brain');
  assert.equal($('#head-quit .no').textContent, 'Quit');
  assert.equal($('#head-quit .yes').textContent, 'Confirm');
  assert.match($('#pane-general').textContent, /Language/);

  // Live switch back to pt-BR via General selector
  sent.length = 0;
  click('[data-k="uilang:pt-BR"]');
  await tick(10);
  assert.equal(page.JarvisI18n.getLang(), 'pt-BR');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'uilang:pt-BR'), 'General PT-BR option sends uilang:pt-BR');
  assert.equal($('#nav-home [data-i18n]').textContent, 'Início');
  assert.equal($('#nav-permissions [data-i18n]').textContent, 'Permissões');
  page.__panelShut('icon');
}

// Browser preview mode: defaults to pt-BR, honours ?lang=en, and switches live without Tauri.
{
  const pPt = mountPanelWithI18n({ search: '?tab=general' });
  await tick(25);
  assert.equal(pPt.page.JarvisI18n.getLang(), 'pt-BR', 'preview defaults to pt-BR');
  assert.equal(pPt.doc.querySelector('#nav-general [data-i18n]').textContent, 'Geral');
  pPt.doc.querySelector('#side-lang [data-lang="en"]').dispatchEvent(new pPt.page.Event('click', { bubbles: true }));
  await tick(10);
  assert.equal(pPt.page.JarvisI18n.getLang(), 'en', 'preview switches live to en');
  assert.equal(pPt.doc.querySelector('#nav-general [data-i18n]').textContent, 'General');
  pPt.page.__panelShut('icon');

  const pEn = mountPanelWithI18n({ search: '?tab=general&lang=en' });
  await tick(25);
  assert.equal(pEn.page.JarvisI18n.getLang(), 'en', 'preview honours ?lang=en');
  assert.equal(pEn.doc.querySelector('#nav-permissions [data-i18n]').textContent, 'Permissions');
  pEn.page.__panelShut('icon');

  // Preview Speaking Live mode: defaults to Half duplex (sem corte) first & active and switches live via liveduplex:on / liveduplex:off.
  const pLive = mountPanelWithI18n({ search: '?tab=speaking&voicemode=live' });
  await tick(25);
  const prevDuplexBtns = [...pLive.doc.querySelector('[data-k="liveduplex:on"]').parentElement.querySelectorAll('[data-k^="liveduplex:"]')];
  assert.deepEqual(prevDuplexBtns.map((b) => b.getAttribute('data-k')), ['liveduplex:off', 'liveduplex:on'], 'preview puts Half duplex first, Full duplex second');
  assert.equal(pLive.doc.querySelector('[data-k="liveduplex:off"]').getAttribute('aria-checked'), 'true', 'preview defaults Half duplex (no cut-in) active');
  assert.equal(pLive.doc.querySelector('[data-k="liveduplex:on"]').getAttribute('aria-checked'), 'false', 'preview defaults Full duplex (interruptible) inactive');
  pLive.doc.querySelector('[data-k="liveduplex:on"]').dispatchEvent(new pLive.page.Event('click', { bubbles: true }));
  await tick(100);
  assert.equal(pLive.doc.querySelector('[data-k="liveduplex:on"]').getAttribute('aria-checked'), 'true', 'preview handles liveduplex:on');
  assert.equal(pLive.doc.querySelector('[data-k="liveduplex:off"]').getAttribute('aria-checked'), 'false');
  pLive.doc.querySelector('[data-k="liveduplex:off"]').dispatchEvent(new pLive.page.Event('click', { bubbles: true }));
  await tick(100);
  assert.equal(pLive.doc.querySelector('[data-k="liveduplex:off"]').getAttribute('aria-checked'), 'true', 'preview handles liveduplex:off');
  assert.equal(pLive.doc.querySelector('[data-k="liveduplex:on"]').getAttribute('aria-checked'), 'false');
  pLive.page.__panelShut('icon');

  const pLiveFull = mountPanelWithI18n({ search: '?tab=speaking&voicemode=live&duplex=1' });
  await tick(25);
  assert.equal(pLiveFull.doc.querySelector('[data-k="liveduplex:on"]').getAttribute('aria-checked'), 'true', 'preview honours ?duplex=1');
  assert.equal(pLiveFull.doc.querySelector('[data-k="liveduplex:off"]').getAttribute('aria-checked'), 'false');
  pLiveFull.page.__panelShut('icon');
}

// Onboarding live language toggle (starts in pt-BR, switches to en via #ob-lang and sends ob_uilang).
{
  const cleanOb = obHtml.replace(/<script[\s\S]*?<\/script>/g, '');
  const w = parseHTML(cleanOb);
  const noop = new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : noop), apply: () => noop, construct: () => noop });
  const sent = [];
  const storage = new Map();
  const page = {
    matchMedia: () => ({ matches: true, addEventListener() {} }), innerWidth: 800, innerHeight: 600, devicePixelRatio: 1, Jarvis: noop,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, performance, Date, Math, JSON, Promise, Map, Set, setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams,
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    location: { search: '' }, navigator: { platform: 'MacIntel', userAgent: 'Macintosh' },
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    __TAURI__: { core: { invoke: async (cmd, args) => { if (cmd === 'sidecar_send') sent.push(JSON.parse(JSON.stringify(args.msg))); return null; } } },
    document: w.document,
  };
  for (const k of ['Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'Node', 'HTMLElement', 'getComputedStyle']) if (k in w.window) page[k] = w.window[k];
  page.window = page; page.self = page; page.globalThis = page;
  page.addEventListener = () => {}; page.removeEventListener = () => {};
  w.window.HTMLCanvasElement.prototype.getContext = () => noop;
  w.window.HTMLElement.prototype.focus = function () {};
  w.window.HTMLElement.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, width: 10, height: 10, right: 10, bottom: 10 });
  const ctx = vm.createContext(page);
  vm.runInContext(i18nSrc, ctx);
  vm.runInContext(read('../../../onboarding/onboarding.js'), ctx);
  page.__onboard({
    kind: 'state', platform: 'darwin', step: 0, uiLang: 'pt-BR', sound: true, look: 'jarvis', size: 'default',
    voice: true, actions: false, login: true, filesAsked: true, replies: 'text', voiceMode: 'classic',
    tts: 'fish', geminiKey: false, geminiVoice: 'Kore', liveVoice: 'Kore', geminiVoices: [],
    keys: { talk: ['control', 'option'], write: ['option', 'command'], summon: 'Control+Alt+KeyS', snap: 'Control+Alt+KeyA' },
    connected: null, voiceModel: null, brain: { root: null, desktop: '/Users/sam/Desktop/Sam OS' }, oauth: [], apikey: [],
  });
  await tick(10);
  assert.equal(w.document.getElementById('h-0').textContent, 'Oi, eu sou o JARVIS.');
  assert.equal(w.document.getElementById('next').textContent, 'Vamos lá');
  w.document.querySelector('#ob-lang [data-lang="en"]').dispatchEvent(new page.Event('click', { bubbles: true }));
  await tick(10);
  assert.equal(page.JarvisI18n.getLang(), 'en');
  assert.ok(sent.some((m) => m.type === 'ob_uilang' && m.lang === 'en'), 'onboarding sends ob_uilang');
  assert.equal(w.document.getElementById('h-0').textContent, "Hi, I'm JARVIS.");
  assert.equal(w.document.getElementById('next').textContent, "Let's go");
  // Sidecar pushing a language switch via state (e.g. changed from Panel) updates step-name and nav buttons live!
  page.__onboard({
    kind: 'state', platform: 'darwin', step: 0, uiLang: 'pt-BR', sound: true, look: 'jarvis', size: 'default',
    voice: true, actions: false, login: true, filesAsked: true, replies: 'text', voiceMode: 'classic',
    tts: 'fish', geminiKey: false, geminiVoice: 'Kore', liveVoice: 'Kore', geminiVoices: [],
    keys: { talk: ['control', 'option'], write: ['option', 'command'], summon: 'Control+Alt+KeyS', snap: 'Control+Alt+KeyA' },
    connected: null, voiceModel: null, brain: { root: null, desktop: '/Users/sam/Desktop/Sam OS' }, oauth: [], apikey: [],
  });
  await tick(10);
  assert.equal(page.JarvisI18n.getLang(), 'pt-BR', 'state push switches onboarding back to pt-BR');
  assert.equal(w.document.getElementById('h-0').textContent, 'Oi, eu sou o JARVIS.');
  assert.equal(w.document.getElementById('next').textContent, 'Vamos lá', 'state push updates #next label');
  assert.match(w.document.getElementById('step-name').textContent, /^Etapa 1 de \d+: Boas-vindas$/, 'state push updates #step-name');
}

// Onboarding: Live + Antigravity Local ($0 API) on Steps 2 & 3, heading scroll/clipping fix, Classic Antigravity & free local macOS voice (pt-BR + en).
{
  const obCss = read('../../../onboarding/onboarding.css');
  assert.match(obCss, /\.step\s*\{[^}]*padding-top:\s*[4-9]px;/, 'onboarding.css gives .step top padding to avoid clipping headings');
  assert.match(obCss, /\nh1\s*\{[^}]*32px\/1\.1[2-9]/, 'onboarding.css h1 line-height >= 1.12 for Doto glyphs');

  const cleanOb = obHtml.replace(/<script[\s\S]*?<\/script>/g, '');
  const w = parseHTML(cleanOb);
  const noop = new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : noop), apply: () => noop, construct: () => noop });
  const sent = [];
  const invoked = [];
  const storage = new Map();
  const focusCalls = [];
  const obPerms = { type: 'perms', mic: 'granted', speech: 'granted', speechNeeded: false, screen: 'unknown', accessibility: 'unknown' };
  const page = {
    matchMedia: () => ({ matches: true, addEventListener() {} }), innerWidth: 800, innerHeight: 600, devicePixelRatio: 1, Jarvis: noop,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, performance, Date, Math, JSON, Promise, Map, Set, setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams,
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    location: { search: '' }, navigator: { platform: 'MacIntel', userAgent: 'Macintosh' },
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    __TAURI__: {
      core: {
        invoke: async (cmd, args) => {
          invoked.push({ cmd, args });
          if (cmd === 'sidecar_send') sent.push(JSON.parse(JSON.stringify(args.msg)));
          if (cmd === 'perm_status') return { ...obPerms };
          if (cmd === 'perm_request') return { ...obPerms };
          if (cmd === 'perm_reset') return { ok: true, service: args?.kind === 'screen' ? 'ScreenCapture' : 'Accessibility', stderr: '', status: 0 };
          return null;
        },
      },
    },
    document: w.document,
  };
  for (const k of ['Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'Node', 'HTMLElement', 'getComputedStyle']) if (k in w.window) page[k] = w.window[k];
  page.window = page; page.self = page; page.globalThis = page;
  page.addEventListener = () => {}; page.removeEventListener = () => {};
  w.window.HTMLCanvasElement.prototype.getContext = () => noop;
  w.window.HTMLElement.prototype.focus = function (opts) { focusCalls.push({ id: this.id || this.tagName, opts }); };
  w.window.HTMLElement.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, width: 10, height: 10, right: 10, bottom: 10 });
  Object.defineProperty(w.window.HTMLSelectElement.prototype, 'value', {
    configurable: true,
    get() { return (this.querySelector('option[selected]') ?? this.querySelector('option'))?.getAttribute('value') ?? ''; },
    set(v) { for (const o of this.querySelectorAll('option')) o.toggleAttribute('selected', o.getAttribute('value') === String(v)); },
  });
  const ctx = vm.createContext(page);
  vm.runInContext(i18nSrc, ctx);
  vm.runInContext(read('../../../onboarding/onboarding.js'), ctx);
  const $ = (id) => w.document.getElementById(id);
  const agyModels = [
    { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  ];
  const macVoices = [
    { id: 'Luciana', name: 'Luciana (pt-BR)', locale: 'pt_BR' },
    { id: 'Eddy (Português (Brasil))', name: 'Eddy (Português (Brasil))', locale: 'pt_BR' },
  ];
  const agyLiveVoices = ['Fola', 'Arlo', 'Cleo', 'Finn', 'Gero', 'Lora', 'Neno', 'Olin', 'Tari'];
  const baseOb = (over = {}) => ({
    kind: 'state', platform: 'darwin', step: 3, uiLang: 'pt-BR', sound: true, look: 'jarvis', size: 'default',
    voice: true, actions: false, login: true, filesAsked: true, replies: 'text', voiceMode: 'classic',
    liveProvider: 'antigravity', liveAgyVoice: '', liveAgyVoices: agyLiveVoices,
    provider: null, model: null, connected: null,
    antigravity: { ok: true, version: '1.5.24', defaultModel: 'gemini-4-carbon-medium', models: agyModels },
    tts: 'macos', voiceProvider: 'macos', fishKey: false, geminiKey: false, geminiVoice: 'Kore', liveVoice: 'Kore',
    geminiVoices: [{ id: 'Kore', style: 'Firm' }],
    macosVoice: { available: true, voice: 'Luciana', voices: macVoices },
    keys: { talk: ['control', 'option'], write: ['option', 'command'], summon: 'Control+Alt+KeyS', snap: 'Control+Alt+KeyA' },
    voiceModel: null, brain: { root: null, desktop: '/Users/sam/Desktop/Sam OS' },
    oauth: [{ id: 'anthropic', name: 'Claude', company: 'Anthropic', connected: false }, { id: 'openai', name: 'ChatGPT', company: 'OpenAI', connected: false }],
    apikey: [{ id: 'gemini', name: 'Gemini', connected: false, link: 'https://aistudio.google.com/apikey' }],
    ...over,
  });

  // 1) First visit to "Me dê um cérebro" with Antigravity ready and no AI connected defaults to Live + Antigravity Local ($0 API) ready in 1 click!
  page.__onboard(baseOb());
  await tick(10);
  const verBtns = [...$('ai-version').querySelectorAll('button')];
  assert.equal(verBtns[1].getAttribute('aria-checked'), 'true', 'defaults to Live when Antigravity is ready');
  assert.equal($('live-providers').hidden, false, 'Live shows Antigravity Local vs AI Studio API key choices');
  assert.equal($('live-prov-antigravity').getAttribute('aria-checked'), 'true', 'Antigravity Local selected by default');
  assert.match($('live-prov-antigravity').textContent, /Antigravity Local/);
  assert.match($('live-prov-antigravity').textContent, /\$0 API/);
  assert.match($('live-prov-antigravity').textContent, /Conectado ✓ · Gemini Live via terminal interativo \(agy v1\.5\.24\)/);
  assert.equal($('key-form').hidden, true, 'Gemini API key form hidden while Antigravity Local is selected');
  assert.equal($('next').disabled, false, 'Step 2 Continuar immediately enabled with ZERO API keys');

  // Clicking AI Studio API key reveals #key-form, sends ob_live_provider, focuses with preventScroll, and locks Continuar until key saved.
  sent.length = 0;
  focusCalls.length = 0;
  $('live-prov-apikey').onclick();
  await tick(10);
  assert.deepEqual(sent.at(-1), { type: 'ob_live_provider', provider: 'apikey' });
  assert.equal($('key-form').hidden, false, 'AI Studio choice opens Gemini API key input');
  assert.equal($('next').disabled, true, 'Continuar locked when AI Studio key chosen without key');
  assert.ok(focusCalls.some((f) => f.id === 'key-input' && f.opts?.preventScroll === true), 'key-input focuses with preventScroll: true');

  // Selecting Antigravity Local sends ob_live_antigravity, hides #key-form, and immediately unlocks Continuar.
  sent.length = 0;
  $('live-prov-antigravity').onclick();
  await tick(10);
  assert.deepEqual(sent.at(-1), { type: 'ob_live_antigravity' });
  assert.equal($('key-form').hidden, true, 'key-form hidden again on Antigravity Local');
  assert.equal($('next').disabled, false, 'Continuar enabled immediately');

  // 2) Advance to Step 3 ("Como devo responder?") in Live + Antigravity Local: zero API keys, Full-Duplex default (true) + Antigravity voice, scrollTop reset!
  $('step-voice').scrollTop = 24;
  page.__onboard(baseOb({
    voiceMode: 'live', liveProvider: 'antigravity', liveAgyVoice: '',
    provider: 'antigravity', model: 'gemini-4-carbon-medium', replies: 'voice',
    connected: { provider: 'Antigravity', providerId: 'antigravity', model: 'Gemini Live (agy)', modelId: 'gemini-4-carbon-medium' },
  }));
  $('next').dispatchEvent(new page.Event('click', { bubbles: true }));
  await tick(10);
  assert.equal($('step-voice').hidden, false, 'moved to step-voice');
  assert.equal($('step-voice').scrollTop, 0, 'step-voice scrollTop reset to 0 on entry (no heading clipping)');
  assert.equal($('replies').hidden, true, 'Live hides Text only / Voice + text cards');
  assert.equal($('fish-form').hidden, true, 'Live Antigravity shows zero API key form');
  assert.equal($('gvoice-row').hidden, true, 'Live Antigravity hides AI Studio voice row');
  assert.equal($('live-agy-box').hidden, false, 'Live Antigravity box visible');
  assert.match($('voice-lead').textContent, /agy \/voice live.*AI Ultra.*sem chave de API/i);
  assert.equal($('live-duplex-switch'), null, 'old ambiguous live-duplex-switch removed');
  assert.deepEqual([...$('live-audio-mode').children].map((b) => b.id), ['live-audio-speaker', 'live-audio-headphones'], 'Onboarding puts Half duplex first, Full duplex second');
  assert.equal($('live-audio-speaker').getAttribute('aria-checked'), 'true', 'Half duplex (no cut-in) defaults active');
  assert.equal($('live-audio-headphones').getAttribute('aria-checked'), 'false', 'Full duplex (interruptible) defaults inactive');
  assert.equal($('live-audio-headphones').textContent, 'Full duplex (interrompível)');
  assert.equal($('live-audio-speaker').textContent, 'Half duplex (sem corte)');
  assert.match($('live-agy-box').textContent, /Modo de conversa Live/);
  assert.match($('live-agy-box').textContent, /O Antigravity Live usa o microfone do macOS direto \(fora do RNNoise\)\. Use Half duplex nos alto-falantes para ruídos nunca cortarem o Jarvis, ou Full duplex com fones\./);
  assert.equal($('live-agy-voice-row').hidden, false, 'Antigravity voice dropdown visible');
  assert.equal($('live-agy-voice').value, '', 'defaults to Antigravity default');
  assert.match($('live-agy-voice').textContent, /Padrão do Antigravity/);
  assert.match($('live-agy-voice').textContent, /Fola/);
  assert.equal($('next').disabled, false, 'Step 3 Continuar immediately enabled with ZERO API keys');

  // Switch between Half duplex (no cut-in) and Full duplex (interruptible) via explicit 2-button picker & pick Antigravity voice via custom in-app pixel dropdown (ZERO native <select>!)
  assert.equal($('live-agy-voice-row').querySelector('select'), null, 'NO native <select> for Antigravity Gemini Live voice');
  assert.equal($('gvoice-row').querySelector('select'), null, 'NO native <select> for Gemini/macOS voice');
  sent.length = 0;
  $('live-audio-headphones').dispatchEvent(new page.Event('click', { bubbles: true }));
  assert.deepEqual(sent.at(-1), { type: 'ob_live_duplex', on: true });
  assert.equal($('live-audio-headphones').getAttribute('aria-checked'), 'true', 'Full duplex active after click');
  assert.equal($('live-audio-speaker').getAttribute('aria-checked'), 'false', 'Half duplex inactive after click');
  sent.length = 0;
  $('live-audio-speaker').dispatchEvent(new page.Event('click', { bubbles: true }));
  assert.deepEqual(sent.at(-1), { type: 'ob_live_duplex', on: false });
  assert.equal($('live-audio-speaker').getAttribute('aria-checked'), 'true', 'Half duplex active again after click');
  assert.equal($('live-audio-headphones').getAttribute('aria-checked'), 'false', 'Full duplex inactive again after click');

  // Open custom pixel dropdown, navigate via keyboard & close with Escape, then click Fola -> selects AND previews!
  const obAgyTrig = $('live-agy-voice-trigger');
  const obAgyList = $('live-agy-voice-list');
  assert.ok(obAgyTrig && obAgyList, 'renders custom pixel dropdown trigger & listbox');
  assert.equal(obAgyTrig.getAttribute('role'), 'combobox');
  assert.equal(obAgyList.getAttribute('role'), 'listbox');
  assert.equal(obAgyList.hidden, true, 'listbox starts closed');
  obAgyTrig.dispatchEvent(new page.Event('click', { bubbles: true }));
  assert.equal(obAgyTrig.getAttribute('aria-expanded'), 'true', 'trigger opens listbox');
  assert.equal(obAgyList.hidden, false, 'listbox opens in-app');
  const keyEvt = (key) => Object.assign(new page.Event('keydown', { bubbles: true, cancelable: true }), { key });
  obAgyTrig.dispatchEvent(keyEvt('ArrowDown'));
  obAgyTrig.dispatchEvent(keyEvt('Escape'));
  assert.equal(obAgyList.hidden, true, 'Escape closes custom dropdown');

  obAgyTrig.dispatchEvent(new page.Event('click', { bubbles: true }));
  const folaOpt = obAgyList.querySelector('[role="option"][data-val="Fola"]');
  assert.ok(folaOpt, 'listbox contains Fola option');
  folaOpt.dispatchEvent(new page.Event('click', { bubbles: true }));
  assert.equal(obAgyList.hidden, true, 'selecting option closes listbox');
  assert.equal($('live-agy-voice').value, 'Fola', 'host .value tracks selected voice');
  assert.ok(sent.some((m) => m.type === 'ob_live_agy_voice' && m.voice === 'Fola'), 'selecting Fola sends ob_live_agy_voice');
  assert.ok(sent.some((m) => m.type === 'ob_preview_voice' && m.provider === 'antigravity' && m.voice === 'Fola'), 'clicking Fola immediately triggers ob_preview_voice');

  // Play/Stop preview button & live voice_preview state events (loading -> playing -> done).
  page.__onboard({ kind: 'voice_preview', provider: 'antigravity', voice: 'Fola', state: 'playing' });
  assert.match($('live-agy-voice-preview').textContent, /Parar/, 'preview button shows Stop while playing');
  assert.match($('live-agy-voice-trigger').textContent, /Reproduzindo/, 'trigger badge shows Reproduzindo');
  sent.length = 0;
  $('live-agy-voice-preview').dispatchEvent(new page.Event('click', { bubbles: true }));
  assert.ok(sent.some((m) => m.type === 'ob_preview_stop'), 'clicking Stop sends ob_preview_stop');
  page.__onboard({ kind: 'voice_preview', provider: 'antigravity', voice: 'Fola', state: 'done' });
  assert.match($('live-agy-voice-preview').textContent, /Ouvir preview/, 'preview button returns to Ouvir preview');

  // Switch Onboarding language to English on Step 3 Live Antigravity -> verifies EN strings.
  w.document.querySelector('#ob-lang [data-lang="en"]').dispatchEvent(new page.Event('click', { bubbles: true }));
  await tick(10);
  assert.match($('voice-lead').textContent, /local Antigravity \(agy \/voice live\).*AI Ultra.*no API key/i);
  assert.match($('live-agy-box').textContent, /Live conversation mode/);
  assert.equal($('live-audio-headphones').textContent, 'Full duplex (interruptible)');
  assert.equal($('live-audio-speaker').textContent, 'Half duplex (no cut-in)');
  assert.match($('live-agy-box').textContent, /Antigravity Live uses its own macOS microphone directly \(outside RNNoise\)\. Use Half duplex on speakers so noise never cuts off Jarvis, or Full duplex with headphones\./);
  assert.match($('live-agy-voice').textContent, /Antigravity default/);
  assert.match($('live-agy-voice-preview').textContent, /Play preview/);
  w.document.querySelector('#ob-lang [data-lang="pt-BR"]').dispatchEvent(new page.Event('click', { bubbles: true }));
  await tick(10);

  // Live AI Studio Gemini voices on Step 3: custom pixel dropdown (NO <select>), click-to-preview sends ob_livevoice + ob_preview_voice!
  page.__onboard(baseOb({
    voiceMode: 'live', liveProvider: 'apikey', geminiKey: true, liveVoice: 'Kore',
    geminiVoices: [{ id: 'Kore', style: 'Firm' }, { id: 'Puck', style: 'Upbeat' }],
  }));
  await tick(10);
  assert.equal($('gvoice-row').hidden, false, 'Live AI Studio shows custom Gemini voice dropdown');
  assert.equal($('gvoice-row').querySelector('select'), null, 'NO native <select> for Live Gemini API voice');
  sent.length = 0;
  $('gvoice-trigger').dispatchEvent(new page.Event('click', { bubbles: true }));
  $('gvoice-list').querySelector('[role="option"][data-val="Puck"]').dispatchEvent(new page.Event('click', { bubbles: true }));
  assert.ok(sent.some((m) => m.type === 'ob_livevoice' && m.voice === 'Puck'), 'Live AI Studio voice sends ob_livevoice');
  assert.ok(sent.some((m) => m.type === 'ob_preview_voice' && m.provider === 'gemini' && m.voice === 'Puck'), 'Live AI Studio voice click triggers ob_preview_voice');

  // 3) Go back to Step 2 and verify Classic tab + Antigravity Local + offline actions + Classic macOS free voice still work!
  $('back').dispatchEvent(new page.Event('click', { bubbles: true }));
  await tick(10);
  const verBtns2 = [...$('ai-version').querySelectorAll('button')];
  verBtns2[0].onclick();
  await tick(10);
  assert.equal($('providers').hidden, false, 'Classic providers visible');
  assert.equal($('providers').firstElementChild.id, 'prov-antigravity', 'Antigravity is the primary first card on Classic');
  assert.match($('prov-antigravity').textContent, /Gemini local · AI Ultra · \$0 API/);
  assert.equal($('agy-model-row').hidden, false, 'inline Gemini model selector visible');
  assert.equal($('agy-model').value, 'gemini-4-carbon-medium', 'defaults to antigravity.defaultModel');
  sent.length = 0;
  $('prov-antigravity').onclick();
  assert.deepEqual(sent.at(-1), { type: 'ob_antigravity', model: 'gemini-4-carbon-medium' });

  // Offline Antigravity shows reason + Sign in + Refresh actions.
  page.__onboard(baseOb({
    voiceMode: 'classic',
    antigravity: { ok: false, reason: 'Antigravity is signed out. Run agy in a terminal to sign in.', models: [], defaultModel: null },
  }));
  await tick(10);
  assert.equal($('agy-offline').hidden, false, 'offline Antigravity shows login/refresh actions');
  assert.match($('prov-antigravity').textContent, /Antigravity desconectado/);
  sent.length = 0;
  $('agy-login').dispatchEvent(new page.Event('click', { bubbles: true }));
  $('agy-refresh').dispatchEvent(new page.Event('click', { bubbles: true }));
  assert.ok(sent.some((m) => m.type === 'ob_agy_login'), 'Entrar no Antigravity sends ob_agy_login');
  assert.ok(sent.some((m) => m.type === 'ob_agy_refresh'), 'Atualizar sends ob_agy_refresh');

  // Advance to Step 3 in Classic mode with free local macOS voice active.
  page.__onboard(baseOb({
    voiceMode: 'classic', provider: 'antigravity', model: 'gemini-4-carbon-medium',
    connected: { provider: 'Antigravity', providerId: 'antigravity', model: 'Gemini 4 Carbon (Medium)', modelId: 'gemini-4-carbon-medium' },
    replies: 'voice', tts: 'macos', voiceProvider: 'macos',
  }));
  $('next').dispatchEvent(new page.Event('click', { bubbles: true }));
  await tick(10);
  assert.equal($('step-voice').hidden, false, 'moved to step-voice (classic)');
  assert.equal($('live-agy-box').hidden, true, 'Classic hides Live Antigravity box');
  assert.match($('tts').textContent, /macOS \(Grátis\)/, 'shows macOS (Grátis) provider option');
  assert.equal($('gvoice-row').hidden, false, 'shows macOS voice dropdown');
  assert.equal($('gvoice').value, 'Luciana', 'defaults to Luciana in pt-BR');
  assert.equal($('fish-form').hidden, true, 'zero API key field for macOS voice');
  assert.equal($('macos-note').hidden, false, 'shows free local macOS voice note');
  assert.match($('macos-note').textContent, /100% local e gratuita, sem chave de API/);
  assert.equal($('next').disabled, false, 'Continuar enabled for free macOS voice');

  sent.length = 0;
  $('gvoice-trigger').dispatchEvent(new page.Event('click', { bubbles: true }));
  $('gvoice-list').querySelector('[role="option"][data-val="Eddy (Português (Brasil))"]').dispatchEvent(new page.Event('click', { bubbles: true }));
  assert.deepEqual(sent.at(-1), { type: 'ob_macos_voice', voice: 'Eddy (Português (Brasil))' }, 'changing macOS voice via pixel dropdown sends ob_macos_voice');
  sent.length = 0;
  $('gvoice-preview').dispatchEvent(new page.Event('click', { bubbles: true }));
  assert.deepEqual(sent.at(-1), { type: 'ob_preview_voice', provider: 'macos', voice: 'Eddy (Português (Brasil))' }, 'Play preview button sends ob_preview_voice for macOS');

  // Live language switch to English updates macOS voice labels cleanly.
  w.document.querySelector('#ob-lang [data-lang="en"]').dispatchEvent(new page.Event('click', { bubbles: true }));
  await tick(10);
  assert.match($('tts').textContent, /macOS \(Free\)/);
  assert.match($('macos-note').textContent, /100% local and free, no API key/);

  // Footer "Open Settings" / "Abrir Configurações" link appears when a brain is configured and escapes onboarding cleanly.
  assert.equal($('open-settings').hidden, false, 'Open Settings link visible when a brain is configured');
  assert.equal($('open-settings').textContent, 'Open Settings');
  w.document.querySelector('#ob-lang [data-lang="pt-BR"]').dispatchEvent(new page.Event('click', { bubbles: true }));
  await tick(10);
  assert.equal($('open-settings').textContent, 'Abrir Configurações');

  // Step 1 (Permissions): stale-TCC hint, perm_request on screen/accessibility Allow, perm_guide with lang, and perm_reset button (pt-BR & en).
  $('back').dispatchEvent(new page.Event('click', { bubbles: true })); // -> step 3 (ai)
  $('back').dispatchEvent(new page.Event('click', { bubbles: true })); // -> step 2 (brain)
  $('back').dispatchEvent(new page.Event('click', { bubbles: true })); // -> step 1 (perms)
  await tick(15);
  assert.equal($('step-perms').hidden, false, 'on Permissions step');
  assert.equal($('perm-tcc-hint').hidden, false, 'macOS stale-TCC hint visible on Permissions step');
  assert.match($('perm-tcc-hint').textContent, /Clique em Resetar.*botão −/);

  const obScrReset = w.document.querySelector('[data-perm-reset="screen"]');
  const obAxReset = w.document.querySelector('[data-perm-reset="accessibility"]');
  assert.ok(obScrReset && obAxReset, 'onboarding renders Reset buttons for ungranted screen & accessibility');
  assert.equal(obScrReset.textContent, 'Resetar', 'onboarding Reset button shows Resetar in pt-BR');

  // Allow screen calls perm_request({ kind: 'screen' }) BEFORE open_settings & perm_guide({ kind: 'screen', lang: 'pt-BR' }).
  invoked.length = 0;
  w.document.querySelector('[data-perm-allow="screen"]').onclick();
  await tick(15);
  const reqIdx = invoked.findIndex((c) => c.cmd === 'perm_request' && c.args.kind === 'screen');
  const openIdx = invoked.findIndex((c) => c.cmd === 'open_settings' && c.args.pane === 'Privacy_ScreenCapture');
  const guideIdx = invoked.findIndex((c) => c.cmd === 'perm_guide' && c.args.kind === 'screen' && c.args.lang === 'pt-BR');
  assert.ok(reqIdx >= 0 && openIdx > reqIdx && guideIdx > reqIdx, 'onboarding Allow screen calls perm_request before open_settings & pt-BR perm_guide');

  // Allow accessibility calls perm_request({ kind: 'accessibility' }) + perm_guide({ kind: 'accessibility', lang: 'pt-BR' }).
  invoked.length = 0;
  w.document.querySelector('[data-perm-allow="accessibility"]').onclick();
  await tick(15);
  assert.ok(invoked.some((c) => c.cmd === 'perm_request' && c.args.kind === 'accessibility'), 'onboarding Allow accessibility invokes perm_request');
  assert.ok(invoked.some((c) => c.cmd === 'perm_guide' && c.args.kind === 'accessibility' && c.args.lang === 'pt-BR'), 'onboarding Allow accessibility passes lang pt-BR to perm_guide');

  // Clicking Reset on screen invokes perm_reset({ kind: 'screen' }), open_settings, perm_guide with lang, and perm_status.
  invoked.length = 0;
  w.document.querySelector('[data-perm-reset="screen"]').onclick();
  await tick(15);
  assert.ok(invoked.some((c) => c.cmd === 'perm_reset' && c.args.kind === 'screen'), 'onboarding Reset screen invokes perm_reset');
  assert.ok(invoked.some((c) => c.cmd === 'open_settings' && c.args.pane === 'Privacy_ScreenCapture'), 'onboarding Reset screen opens Settings');
  assert.ok(invoked.some((c) => c.cmd === 'perm_guide' && c.args.kind === 'screen' && c.args.lang === 'pt-BR'), 'onboarding Reset screen passes lang pt-BR to perm_guide');
  assert.ok(invoked.some((c) => c.cmd === 'perm_status'), 'onboarding Reset screen refreshes perm_status');

  // Switch onboarding to English on Permissions step -> verifies EN hint, Reset label, and perm_guide lang: 'en'.
  w.document.querySelector('#ob-lang [data-lang="en"]').dispatchEvent(new page.Event('click', { bubbles: true }));
  await tick(10);
  assert.match($('perm-tcc-hint').textContent, /Click Reset.*− button/);
  assert.equal(w.document.querySelector('[data-perm-reset="accessibility"]').textContent, 'Reset');
  invoked.length = 0;
  w.document.querySelector('[data-perm-reset="accessibility"]').onclick();
  await tick(15);
  assert.ok(invoked.some((c) => c.cmd === 'perm_reset' && c.args.kind === 'accessibility'), 'onboarding Reset accessibility invokes perm_reset');
  assert.ok(invoked.some((c) => c.cmd === 'perm_guide' && c.args.kind === 'accessibility' && c.args.lang === 'en'), 'onboarding Reset accessibility passes lang en to perm_guide');
  // Once accessibility is granted, its Reset button disappears cleanly.
  obPerms.accessibility = 'granted';
  w.document.querySelector('[data-perm-reset="accessibility"]').onclick();
  await tick(15);
  assert.equal(w.document.querySelector('[data-perm-reset="accessibility"]'), null, 'onboarding hides Reset button once accessibility is granted');
  w.document.querySelector('#ob-lang [data-lang="pt-BR"]').dispatchEvent(new page.Event('click', { bubbles: true }));
  await tick(10);

  sent.length = 0;
  invoked.length = 0;
  $('open-settings').dispatchEvent(new page.Event('click', { bubbles: true }));
  assert.ok(sent.some((m) => m.type === 'ob_done' && m.openPanel === true), 'Open Settings sends ob_done { openPanel: true }');
  assert.ok(invoked.some((c) => c.cmd === 'guide_close'), 'Open Settings closes onboarding via guide_close');

  // Redo onboarding ({ kind: 'reset', step: 0 }) jumps cleanly back to Step 0 with scrollTop = 0!
  $('step-welcome').scrollTop = 40;
  sent.length = 0;
  page.__onboard({ kind: 'reset', step: 0 });
  await tick(10);
  assert.equal($('step-welcome').hidden, false, 'reset jumps directly to Step 0 (Welcome)');
  assert.equal($('step-welcome').scrollTop, 0, 'reset restores scrollTop to 0');
  assert.ok(sent.some((m) => m.type === 'ob_step' && m.step === 0), 'reset reports ob_step: 0');
}

// Panel: Model (Default + Accounts + no duplicate Antigravity optgroups in Subagents/Hybrid) & Speaking (macOS Free voice) in pt-BR and en.
{
  const sent = [];
  const invoked = [];
  const invoke = async (cmd, args = {}) => {
    invoked.push({ cmd, args });
    if (cmd === 'sidecar_send') sent.push(JSON.parse(JSON.stringify(args.msg)));
    return null;
  };
  const { page, doc } = mountPanelWithI18n({ tauriInvoke: invoke });
  const $ = (q) => doc.querySelector(q);
  const click = (sel) => { const el = $(sel); assert.ok(el, `missing ${sel}`); el.dispatchEvent(new page.Event('click', { bubbles: true })); };
  const agyModels = [
    { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)', levels: [] },
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', levels: [] },
  ];
  const macVoices = [
    { id: 'Luciana', name: 'Luciana (pt-BR)', locale: 'pt_BR' },
    { id: 'Samantha', name: 'Samantha (en-US)', locale: 'en_US' },
  ];
  const makeState = (over = {}) => ({
    version: '0.2.12', os: 'mac', uiLang: 'pt-BR', status: { state: 'ready', text: 'Ready' }, busy: false, canNew: true,
    provider: 'gemini',
    model: { provider: 'gemini', id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', providerLabel: 'Gemini' },
    antigravity: { ok: true, version: '1.5.24', defaultModel: 'gemini-4-carbon-medium', models: agyModels },
    providers: [
      { id: 'antigravity', label: 'Antigravity', on: true, method: 'cli', key: false, signedIn: true, keySaved: false, kinds: null, version: '1.5.24', reason: null, defaultModel: 'gemini-4-carbon-medium', models: agyModels },
      { id: 'gemini', label: 'Gemini', on: true, method: 'key', key: true, keySaved: true, models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', levels: [] }] },
    ],
    localServers: [], loggingIn: null, recent: [], usage: null, facts: [], commitments: [], jobs: [],
    skills: [
      { slug: 'swarm', name: 'swarm', description: 'Coordinate multiple agents on a shared board.', source: 'antigravity', readonly: true, readOnly: true },
      { slug: 'weekly-invoice', name: 'Weekly invoice', description: 'Friday invoice flow.', source: 'jarvis', readonly: false },
      { slug: 's3', name: 'Skill 3', description: 'Extra 3', source: 'antigravity', readonly: true, readOnly: true },
      { slug: 's4', name: 'Skill 4', description: 'Extra 4', source: 'antigravity', readonly: true, readOnly: true },
      { slug: 's5', name: 'Skill 5', description: 'Extra 5', source: 'antigravity', readonly: true, readOnly: true },
      { slug: 's6', name: 'Skill 6', description: 'Extra 6', source: 'antigravity', readonly: true, readOnly: true },
    ],
    antigravityContext: {
      enabled: true, syncedAt: new Date().toISOString(), syncing: false,
      stats: { projects: 8, skills: 116, mcps: 4, memories: 15, chats: 12, rulesChars: 1327 },
      projects: [{ name: 'jarvis-antigravity', path: '/Users/you/Apps/jarvis-antigravity', chats: 9 }],
      mcps: [{ name: 'context7', type: 'http', enabled: true, isSelf: false }, { name: 'jarvis', type: 'stdio', enabled: true, isSelf: true }],
    },
    connections: [{ name: 'linear', remote: true, where: 'https://mcp.linear.app/mcp', enabled: true, state: 'connected', toolCount: 5, error: null }],
    name: 'JARVIS', look: 'jarvis', looks: [['jarvis', 'JARVIS']], size: 'default', sizes: [['default', 'Default']],
    voiceMode: 'classic', liveProvider: 'antigravity', liveDuplex: true, liveAgyVoice: '', liveBuffer: 'ready',
    liveAgyVoices: ['Fola', 'Arlo', 'Cleo', 'Finn', 'Gero', 'Lora', 'Neno', 'Olin', 'Tari'],
    rnnoise: true, rnnoiseThreshold: 0.65, liveIdleSecs: 45, liveIdleChoices: [30, 45, 60, 120, 0],
    replies: 'voice', tts: 'macos', voiceProvider: 'macos', fishKey: false, geminiKey: false,
    geminiVoice: 'Kore', geminiVoices: [{ id: 'Kore', style: 'Firm' }, { id: 'Puck', style: 'Upbeat' }],
    macosVoice: { available: true, voice: 'Luciana', voices: macVoices },
    speaking: { provider: 'macos', replies: 'voice', macosAvailable: true, macosVoice: 'Luciana', macosVoices: macVoices },
    voice: { on: true, keys: '⌃⌥', ready: true, mac: true, lang: 'auto', langOnline: null, studioSpeak: 'short', mute: true, rnnoise: true, rnnoiseThreshold: 0.65, liveIdleSecs: 45, liveIdleChoices: [30, 45, 60, 120, 0], wakeQuestion: true, autoListen: false, listenEvery: false, listenSecs: 8, listenChoices: [3, 5, 8], mics: [{ id: 'BuiltIn', name: 'MacBook Pro Microphone' }], mic: '', micAuto: 'MacBook Pro Microphone', wake: true, wakeWord: true, wakeName: 'Jarvis', download: null },
    subagents: {
      on: true, delegate: 'ask',
      antigravity: { ok: true, version: '1.5.24', models: agyModels },
      codex: { ok: false, reason: 'Codex CLI not found.' },
      crew: [{ id: 'scout', label: 'Scout', hint: 'Web research.', value: '', via: '', uses: '' }],
    },
    hybrid: { on: true, jobs: [{ kind: 'agents', label: 'Background agents', value: '' }], active: '' },
    fallbacks: { on: false, slots: ['', ''], limited: [], using: '' },
    efforts: { default: '' }, sound: true, actions: false, skipAllow: false, login: { on: true },
    filePerms: { Desktop: 'granted', Documents: 'granted', Downloads: 'granted' }, filesAsked: true,
    selfImprove: { state: 'idle', running: false, phase: null, autoRestart: true, summary: null, summaryPt: null, summaryEn: null, lastError: null, pendingApply: false },
    update: { available: null, installing: false, checking: false, result: null }, intro: false,
    ...over,
  });

  page.__panel({ kind: 'state', state: makeState() });
  await tick(10);

  // Panel Home: no Live button in Classic mode; 1-click "Iniciar Live" / "Encerrar Live" in Live mode (pt-BR & en).
  assert.equal($('[data-k="live:toggle"]'), null, 'Home hides Start Live in Classic mode');
  page.__panel({ kind: 'state', state: makeState({ voiceMode: 'live', liveOpen: false }) });
  await tick(10);
  const liveBtn = $('[data-k="live:toggle"]');
  assert.ok(liveBtn, 'Home renders 1-click Start Live button in Live mode');
  assert.equal(liveBtn.textContent, 'Iniciar Live');
  assert.ok(liveBtn.className.includes('wide') && liveBtn.className.includes('primary'), 'Start Live is full-width primary action');
  sent.length = 0;
  invoked.length = 0;
  click('[data-k="live:toggle"]');
  assert.ok(invoked.some((c) => c.cmd === 'panel_hide'), 'Iniciar Live steps panel aside');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'live:toggle'), 'Iniciar Live sends menu live:toggle');

  page.__panel({ kind: 'state', state: makeState({ voiceMode: 'live', liveOpen: true }) });
  await tick(10);
  assert.equal($('[data-k="live:toggle"]').textContent, 'Encerrar Live');
  sent.length = 0;
  invoked.length = 0;
  click('[data-k="live:toggle"]');
  assert.ok(!invoked.some((c) => c.cmd === 'panel_hide'), 'Encerrar Live keeps panel open');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'live:toggle'), 'Encerrar Live sends menu live:toggle');

  page.__panel({ kind: 'state', state: makeState({ uiLang: 'en', voiceMode: 'live', liveOpen: false }) });
  await tick(10);
  assert.equal($('[data-k="live:toggle"]').textContent, 'Start Live');
  page.__panel({ kind: 'state', state: makeState({ uiLang: 'en', voiceMode: 'live', liveOpen: true }) });
  await tick(10);
  assert.equal($('[data-k="live:toggle"]').textContent, 'End Live');
  page.__panel({ kind: 'state', state: makeState() });
  await tick(10);

  // Model -> Default: Antigravity (Local · AI Ultra) optgroup with models.
  click('#nav-model');
  await tick(10);
  const modelSel = $('[data-k="model"]');
  assert.ok(modelSel, 'Model select rendered');
  const agyGroup = [...modelSel.querySelectorAll('optgroup')].find((g) => (g.label || g.getAttribute('label')) === 'Antigravity (Local · AI Ultra)');
  assert.ok(agyGroup, 'Modelo -> Padrão includes Antigravity (Local · AI Ultra) optgroup');
  const agyVals = [...agyGroup.querySelectorAll('option')].map((o) => o.value || o.getAttribute('value'));
  assert.ok(agyVals.includes('antigravity:gemini-4-carbon-medium'));
  assert.ok(agyVals.includes('antigravity:gemini-4-neon-high'));

  // No duplicate Antigravity optgroup in Hybrid -> Background agents or Subagents!
  click('#tab-hybrid');
  const heavyAgentsSel = $('[data-k="heavy_agents"]');
  assert.equal([...heavyAgentsSel.querySelectorAll('optgroup')].filter((g) => /Antigravity/i.test(g.label || g.getAttribute('label') || '')).length, 1, 'Hybrid agents has exactly one Antigravity optgroup');
  click('#tab-crew');
  const crewSel = $('[data-k="crew_scout"]');
  assert.equal([...crewSel.querySelectorAll('optgroup')].filter((g) => /Antigravity/i.test(g.label || g.getAttribute('label') || '')).length, 1, 'Subagents has exactly one Antigravity optgroup');

  // Model -> Accounts: local status + Refresh + Use as default.
  click('#tab-accounts');
  await tick(10);
  const agyAcct = $('[data-acct="antigravity"]');
  assert.ok(agyAcct, 'Accounts lists Antigravity local row');
  assert.match(agyAcct.textContent, /Conectado · v1\.5\.24 · 2 modelos · \$0 API/);
  sent.length = 0;
  click('[data-k="acct-agy-refresh"]');
  click('[data-k="provider:antigravity"]');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'agy:refresh'), 'Accounts Refresh sends agy:refresh');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'provider:antigravity'), 'Accounts Use as default sends provider:antigravity');

  // When Antigravity is the active default model, Default tab does not show false "doesn't think" effort notice.
  page.__panel({
    kind: 'state',
    state: makeState({
      provider: 'antigravity',
      model: { provider: 'antigravity', id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)', providerLabel: 'Antigravity' },
    }),
  });
  click('#tab-default');
  assert.equal($('.effort-none'), null, 'Antigravity model omits misleading effort-none text');

  // Speaking page: macOS (Grátis) selected, custom pixel voice dropdown (NO <select>!), note, zero API key form.
  click('#nav-speaking');
  await tick(10);
  assert.ok($('[data-k="tts:macos"]'), 'Speaking renders macOS voice provider radio');
  assert.match($('[data-k="tts:macos"]').textContent, /macOS \(Grátis\)/);
  assert.equal($('[data-k="tts:macos"]').getAttribute('aria-checked'), 'true');
  assert.equal($('#pane-speaking select'), null, 'NO native <select> in Speaking Classic macOS');
  assert.ok($('[data-k="macosvoice"]'), 'Speaking renders macOS custom voice dropdown trigger');
  assert.match($('#pane-speaking').textContent, /Voz nativa do macOS — 100% local e gratuita, sem chave de API\./);
  assert.equal($('[data-k="addkey:macos"]'), null, 'no API key row for macOS voice');

  // Speaking page: Live mode switches between Antigravity Local ($0 API) and AI Studio API Key + Connection buffer + Custom pixel dropdown + Click-to-Preview!
  // When liveDuplex is omitted (undefined), picker defaults to false (Half duplex no cut-in mode, first option).
  page.__panel({
    kind: 'state',
    state: makeState({ voiceMode: 'live', liveProvider: 'antigravity', liveDuplex: undefined, liveAgyVoice: '', liveBuffer: 'ready' }),
  });
  await tick(10);
  assert.equal($('#pane-speaking select'), null, 'NO native <select> in Speaking Live Antigravity');
  assert.ok($('[data-live-buffer="ready"]'), 'renders Connection buffer pill in Live mode');
  assert.match($('[data-live-buffer="ready"]').textContent, /Buffer de conexão/);
  assert.match($('[data-live-buffer="ready"]').textContent, /Pronto \(instantâneo\)/);
  assert.ok($('[data-audio-summary="speaking"]'), 'renders compact RNNoise & Silence summary in Speaking');
  assert.match($('[data-audio-summary="speaking"]').textContent, /RNNoise: Ativo \(Balanceado\)/);
  assert.match($('[data-audio-summary="speaking"]').textContent, /Silêncio: 45s/);
  assert.ok($('[data-k="liveprov:antigravity"]') && $('[data-k="liveprov:apikey"]'), 'Speaking Live shows Antigravity Local vs AI Studio API Key');
  assert.equal($('[data-k="liveprov:antigravity"]').getAttribute('aria-checked'), 'true');
  assert.match($('#pane-speaking').textContent, /Provedor Live/);
  assert.match($('#pane-speaking').textContent, /Conectado · v1\.5\.24 · Gemini Live no terminal interativo/);
  assert.match($('#pane-speaking').textContent, /Modo de conversa Live/);
  assert.match($('#pane-speaking').textContent, /O Antigravity Live usa o microfone do macOS direto \(fora do RNNoise\)\. Use Half duplex nos alto-falantes para ruídos nunca cortarem o Jarvis, ou Full duplex com fones\./);
  assert.equal($('[data-k="liveduplex"]'), null, 'old boolean liveduplex switch is gone');
  const panelDuplexBtns = [...$('[data-k="liveduplex:on"]').parentElement.querySelectorAll('[data-k^="liveduplex:"]')];
  assert.deepEqual(panelDuplexBtns.map((b) => b.getAttribute('data-k')), ['liveduplex:off', 'liveduplex:on'], 'Panel puts Half duplex first, Full duplex second');
  assert.equal($('[data-k="liveduplex:off"]').getAttribute('aria-checked'), 'true', 'Speaking defaults Half duplex (no cut-in) active');
  assert.equal($('[data-k="liveduplex:on"]').getAttribute('aria-checked'), 'false', 'Speaking defaults Full duplex (interruptible) inactive');
  assert.match($('[data-k="liveduplex:on"]').textContent, /Full duplex \(interrompível\)/);
  assert.match($('[data-k="liveduplex:off"]').textContent, /Half duplex \(sem corte\)/);
  assert.ok($('[data-k="liveagyvoice"]'), 'renders Antigravity custom voice dropdown trigger');
  assert.equal($('[data-k="liveagyvoice"]').getAttribute('role'), 'combobox');
  assert.match($('[data-k="liveagyvoice"]').textContent, /Padrão do Antigravity/);
  assert.equal($('[data-k="addkey:gemini"]'), null, 'no Gemini API key box when Antigravity Local is active');

  // Open custom pixel dropdown, test Escape (closes dropdown WITHOUT hiding panel!), then per-option preview, then select Fola -> sends BOTH liveagyvoice:Fola AND preview:agy:Fola!
  sent.length = 0;
  invoked.length = 0;
  click('[data-k="liveduplex:on"]');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'liveduplex:on'), 'Clicking Full duplex (interruptible) sends liveduplex:on');

  const panelAgyTrig = $('[data-k="liveagyvoice"]');
  const panelAgyList = $('#dd-list-liveagyvoice');
  assert.equal(panelAgyList.hidden, true, 'panel voice listbox starts hidden');
  click('[data-k="liveagyvoice"]');
  assert.equal(panelAgyList.hidden, false, 'panel voice listbox opens in-app');
  const keyEvt = (key) => Object.assign(new page.Event('keydown', { bubbles: true, cancelable: true }), { key });
  panelAgyTrig.dispatchEvent(keyEvt('Escape'));
  assert.equal(panelAgyList.hidden, true, 'Escape closes panel voice dropdown');
  assert.ok(!invoked.some((c) => c.cmd === 'panel_hide'), 'Escape on open voice dropdown does NOT hide panel');

  // Click-outside (pointerdown outside .dd-wrap) closes open dropdown cleanly!
  click('[data-k="liveagyvoice"]');
  assert.equal(panelAgyList.hidden, false, 'panel voice listbox reopens');
  doc.getElementById('nav-home').dispatchEvent(new page.Event('pointerdown', { bubbles: true }));
  assert.equal(panelAgyList.hidden, true, 'clicking outside closes panel voice dropdown');

  // Keyboard ArrowDown + Enter selects next voice (Fola) AND triggers click-to-preview!
  sent.length = 0;
  click('[data-k="liveagyvoice"]');
  panelAgyTrig.dispatchEvent(keyEvt('ArrowDown'));
  panelAgyTrig.dispatchEvent(keyEvt('Enter'));
  assert.equal(panelAgyList.hidden, true, 'Enter selects option and closes listbox');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'liveagyvoice:Fola'), 'ArrowDown+Enter sends liveagyvoice:Fola');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'preview:agy:Fola'), 'ArrowDown+Enter triggers preview:agy:Fola');

  click('[data-k="liveagyvoice"]');
  sent.length = 0;
  panelAgyList.querySelector('[data-preview-val="Cleo"]').dispatchEvent(new page.Event('click', { bubbles: true }));
  assert.equal(panelAgyList.hidden, false, 'per-option preview keeps listbox open');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'preview:agy:Cleo'), 'per-option preview sends preview:agy:Cleo');
  page.__panel({ kind: 'voice_preview', provider: 'antigravity', voice: 'Cleo', state: 'playing' });
  assert.match($('[data-k="preview:liveagyvoice"]').textContent, /Parar/, 'play button becomes Stop during playback');
  assert.match($('[data-k="liveagyvoice"]').textContent, /Reproduzindo/, 'trigger badge shows Reproduzindo');
  sent.length = 0;
  click('[data-k="preview:liveagyvoice"]');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'preview:stop'), 'clicking Stop sends preview:stop');

  sent.length = 0;
  panelAgyList.querySelector('[role="option"][data-val="Fola"]').dispatchEvent(new page.Event('click', { bubbles: true }));
  assert.equal(panelAgyList.hidden, true, 'selecting option closes listbox');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'liveagyvoice:Fola'), 'selecting Fola sends liveagyvoice:Fola');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'preview:agy:Fola'), 'selecting Fola triggers click-to-preview preview:agy:Fola');

  click('[data-k="liveprov:apikey"]');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'liveprov:apikey'), 'AI Studio pick sends liveprov:apikey');

  // When AI Studio API Key is active in Live mode, shows Gemini key row and custom pixel Gemini voices picker (NO <select>!).
  page.__panel({
    kind: 'state',
    state: makeState({ voiceMode: 'live', liveProvider: 'apikey', geminiKey: true, liveBuffer: 'warming' }),
  });
  await tick(10);
  assert.equal($('#pane-speaking select'), null, 'NO native <select> in Speaking Live AI Studio');
  assert.match($('[data-live-buffer="warming"]').textContent, /Aquecendo…/);
  assert.equal($('[data-k="liveprov:apikey"]').getAttribute('aria-checked'), 'true');
  assert.ok($('[data-k="addkey:gemini"]'), 'AI Studio Live shows Gemini key row');
  assert.ok($('[data-k="geminivoice"]'), 'AI Studio Live shows custom Gemini voices picker');
  assert.equal($('[data-k="liveduplex:off"]'), null, 'AI Studio Live hides Antigravity Live audio mode picker');
  assert.equal($('[data-k="liveduplex:on"]'), null, 'AI Studio Live hides Antigravity Live audio mode picker (headphones)');
  sent.length = 0;
  click('[data-k="geminivoice"]');
  $('#dd-list-geminivoice').querySelector('[role="option"][data-val="Puck"]').dispatchEvent(new page.Event('click', { bubbles: true }));
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'geminivoice:Puck'), 'Gemini dropdown sends geminivoice:Puck');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'preview:gemini:Puck'), 'Gemini dropdown click triggers preview:gemini:Puck');

  // Switch panel to English on Live Antigravity -> verifies EN strings & liveDuplex: false reflects Half duplex checked.
  page.__panel({
    kind: 'state',
    state: makeState({ uiLang: 'en', voiceMode: 'live', liveProvider: 'antigravity', liveDuplex: false, liveAgyVoice: '', liveBuffer: 'ready' }),
  });
  await tick(10);
  assert.match($('#pane-speaking').textContent, /Connection buffer/);
  assert.match($('#pane-speaking').textContent, /Ready \(instant\)/);
  assert.match($('#pane-speaking').textContent, /Live provider/);
  assert.match($('#pane-speaking').textContent, /Antigravity Local \(\$0 API\)/);
  assert.match($('#pane-speaking').textContent, /AI Studio API Key/);
  assert.match($('#pane-speaking').textContent, /Connected · v1\.5\.24 · Gemini Live in interactive terminal/);
  assert.match($('#pane-speaking').textContent, /Live conversation mode/);
  assert.match($('#pane-speaking').textContent, /Antigravity Live uses its own macOS microphone directly \(outside RNNoise\)\. Use Half duplex on speakers so noise never cuts off Jarvis, or Full duplex with headphones\./);
  assert.equal($('[data-k="liveduplex:on"]').getAttribute('aria-checked'), 'false', 'Full duplex inactive when liveDuplex is false');
  assert.equal($('[data-k="liveduplex:off"]').getAttribute('aria-checked'), 'true', 'Half duplex active when liveDuplex is false');
  assert.match($('[data-k="liveduplex:on"]').textContent, /Full duplex \(interruptible\)/);
  assert.match($('[data-k="liveduplex:off"]').textContent, /Half duplex \(no cut-in\)/);
  sent.length = 0;
  click('[data-k="liveduplex:on"]');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'liveduplex:on'), 'Clicking Full duplex (interruptible) sends liveduplex:on');
  assert.match($('[data-k="liveagyvoice"]').textContent, /Antigravity default/);
  assert.match($('[data-k="preview:liveagyvoice"]').textContent, /Play preview/);

  // Listening page: RNNoise Noise Filter toggle + sensitivity presets + Hands-free (Oi Jarvis, Auto-detect questions, Live idle auto-hangup) in pt-BR & en!
  page.__panel({ kind: 'state', state: makeState({ uiLang: 'pt-BR' }) });
  click('#nav-listening');
  await tick(10);
  assert.ok($('[data-k="rnnoise"]'), 'Listening -> Talking renders RNNoise toggle');
  assert.equal($('[data-k="rnnoise"]').getAttribute('aria-checked'), 'true');
  assert.match($('#pane-listening').textContent, /Filtro de ruído \(RNNoise\)/);
  assert.ok($('[data-k="rnnoisethresh:0.45"]') && $('[data-k="rnnoisethresh:0.65"]') && $('[data-k="rnnoisethresh:0.82"]'), 'RNNoise sensitivity presets rendered');
  assert.equal($('[data-k="rnnoisethresh:0.65"]').getAttribute('aria-checked'), 'true');
  sent.length = 0;
  click('[data-k="rnnoise"]');
  click('[data-k="rnnoisethresh:0.82"]');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'rnnoise'), 'RNNoise toggle sends rnnoise');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'rnnoisethresh:0.82'), 'Strong sensitivity sends rnnoisethresh:0.82');

  click('#tab-handsfree');
  await tick(10);
  assert.match($('#pane-listening').textContent, /Oi Jarvis/);
  assert.match($('#pane-listening').textContent, /Ei Jarvis/);
  assert.match($('#pane-listening').textContent, /Detectar perguntas automaticamente/);
  assert.match($('#pane-listening').textContent, /Encerrar Live por silêncio/);
  assert.ok($('[data-k="wakequestion"]'), 'renders Auto-detect questions toggle');
  assert.ok($('[data-k="liveidle:45"]') && $('[data-k="liveidle:0"]'), 'renders Live idle auto-hangup choices');
  assert.equal($('[data-k="liveidle:45"]').getAttribute('aria-checked'), 'true');
  sent.length = 0;
  click('[data-k="wakequestion"]');
  click('[data-k="liveidle:60"]');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'wakequestion'), 'Auto-detect questions toggle sends wakequestion');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'liveidle:60'), 'Live idle 60s sends liveidle:60');

  // English Listening labels
  page.__panel({ kind: 'state', state: makeState({ uiLang: 'en' }) });
  await tick(10);
  assert.match($('#pane-listening').textContent, /Auto-detect questions/);
  assert.match($('#pane-listening').textContent, /Auto-hang up Live on silence/);
  click('#tab-talking');
  assert.match($('#pane-listening').textContent, /Noise filter \(RNNoise\)/);
  assert.match($('#pane-listening').textContent, /Soft/);
  assert.match($('#pane-listening').textContent, /Balanced/);
  assert.match($('#pane-listening').textContent, /Strong/);

  // General page: dedicated prominent "Refazer onboarding" / "Redo onboarding" button (setup:restart)!
  page.__panel({ kind: 'state', state: makeState({ uiLang: 'pt-BR' }) });
  click('#nav-general');
  await tick(10);
  const restartBtn = $('[data-k="setup:restart"]');
  assert.ok(restartBtn && restartBtn.className.includes('btn'), 'General renders prominent .px.btn Redo onboarding button');
  assert.equal(restartBtn.textContent, 'Refazer onboarding');
  sent.length = 0;
  invoked.length = 0;
  click('[data-k="setup:restart"]');
  assert.ok(invoked.some((c) => c.cmd === 'panel_hide'), 'Refazer onboarding hides panel');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'setup:restart'), 'Refazer onboarding sends setup:restart');
  page.__panel({ kind: 'state', state: makeState({ uiLang: 'en' }) });
  assert.equal($('[data-k="setup:restart"]').textContent, 'Redo onboarding');

  // Abilities -> Skills: Antigravity Context card + read-only `swarm` skill with Antigravity badge (View yes, Remove NO!) + quick filter!
  page.__panel({ kind: 'state', state: makeState({ uiLang: 'pt-BR' }) });
  click('#nav-abilities');
  await tick(10);
  assert.ok($('[data-agy-context="card"]'), 'Skills tab renders Antigravity context card');
  assert.match($('[data-agy-context="stats"]').textContent, /116 skills · 12 chats · 15 memórias/);
  sent.length = 0;
  click('[data-k="skills-agy-ctx-toggle"]');
  click('[data-k="skills-agy-ctx-sync"]');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'agy:context_toggle'), 'Skills card toggle sends agy:context_toggle');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'agy:context_sync'), 'Skills card Sync sends agy:context_sync');
  const swarmRow = $('[data-skill="swarm"]');
  assert.ok(swarmRow, 'renders imported swarm skill');
  assert.ok(swarmRow.querySelector('.skill-badge.agy'), 'swarm skill displays Antigravity badge');
  assert.ok($('[data-k="skill:view:swarm"]'), 'swarm skill keeps View button');
  assert.equal($('[data-k="skill:forget:swarm"]'), null, 'read-only swarm skill hides Remove button');
  assert.ok($('[data-k="skill:forget:weekly-invoice"]'), 'user-learned skill keeps Remove button');
  const skillFilter = $('#find-skills');
  assert.ok(skillFilter, 'renders quick filter input when >5 skills');
  skillFilter.value = 'swarm';
  skillFilter.dispatchEvent(new page.Event('input', { bubbles: true }));
  assert.equal(doc.querySelectorAll('#skills-box li').length, 1, 'filtering for swarm narrows list to 1 match');

  // Abilities -> Integrations (renamed from Connections): Native Integrations (Antigravity live + Claude Code & Codex Em breve) + Other MCP connections!
  click('#tab-connections');
  await tick(10);
  assert.match($('#pane-abilities').textContent, /Integrações nativas/);
  assert.match($('[data-native-int="antigravity"]').textContent, /8 projetos · 116 skills · 4 MCPs · 12 chats · 15 memórias/);
  assert.match($('[data-native-int="antigravity"]').textContent, /jarvis-antigravity/);
  assert.match($('[data-native-int="antigravity"]').textContent, /context7/);
  assert.match($('[data-native-int="claude-code"]').textContent, /Em breve/);
  assert.match($('[data-native-int="codex"]').textContent, /Em breve/);
  assert.match($('#pane-abilities').textContent, /Outras conexões MCP/);
  sent.length = 0;
  click('[data-k="int-agy-import-mcps"]');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'agy:import_mcps'), 'Import MCPs button sends agy:import_mcps');

  // Self-Improvement card inside Abilities -> Integrations (pt-BR + en, idle / swarm / awaiting_restart / failed)
  const siCard = $('[data-self-improve="card"]');
  assert.ok(siCard, 'Integrations renders Self-Improvement card');
  assert.match(siCard.textContent, /Auto-melhoria/);
  assert.equal($('[data-self-improve="status"]').textContent, 'Pronto');
  assert.match(siCard.textContent, /Reiniciar automaticamente após testes verdes/);
  assert.equal($('[data-k="selfimprove:auto_restart"]').getAttribute('aria-checked'), 'true');
  assert.equal($('[data-k="selfimprove:apply"]'), null, 'idle hides Apply button');
  assert.equal($('[data-k="selfimprove:cancel"]'), null, 'idle hides Cancel button');
  sent.length = 0;
  click('[data-k="selfimprove:auto_restart"]');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'selfimprove:auto_restart'), 'Auto-restart toggle sends selfimprove:auto_restart');

  // Running state (swarm) shows busy LED + Cancel button
  page.__panel({
    kind: 'state',
    state: makeState({
      uiLang: 'pt-BR',
      selfImprove: { state: 'swarm', running: true, phase: 'swarm', autoRestart: true, summaryPt: null, summaryEn: null, lastError: null, pendingApply: false },
    }),
  });
  await tick(10);
  assert.equal($('[data-self-improve="status"]').textContent, 'Executando Swarm…');
  assert.ok($('[data-self-improve="card"] .led.busy'), 'running state renders busy LED');
  assert.ok($('[data-k="selfimprove:cancel"]'), 'running state shows Cancel button');
  sent.length = 0;
  click('[data-k="selfimprove:cancel"]');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'selfimprove:cancel'), 'Cancel button sends selfimprove:cancel');

  // awaiting_restart shows Apply and restart now button + summary line
  page.__panel({
    kind: 'state',
    state: makeState({
      uiLang: 'pt-BR',
      selfImprove: {
        state: 'awaiting_restart', running: false, phase: 'awaiting_restart', autoRestart: false,
        summaryPt: 'Novo ajuste de voz', summaryEn: 'New voice tuning', lastError: null, pendingApply: true,
      },
    }),
  });
  await tick(10);
  assert.equal($('[data-self-improve="status"]').textContent, 'Pronto para reiniciar');
  assert.equal($('[data-k="selfimprove:apply"]').textContent, 'Aplicar e reiniciar agora');
  assert.match($('[data-self-improve="summary"]').textContent, /Última atualização: Novo ajuste de voz/);
  sent.length = 0;
  click('[data-k="selfimprove:apply"]');
  assert.ok(sent.some((m) => m.type === 'menu' && m.id === 'selfimprove:apply'), 'Apply button sends selfimprove:apply');

  // Failed state in EN shows error line & EN labels
  page.__panel({
    kind: 'state',
    state: makeState({
      uiLang: 'en',
      selfImprove: {
        state: 'failed', running: false, phase: 'testing', autoRestart: true,
        summaryPt: null, summaryEn: null, lastError: 'sidecar test failed', pendingApply: false,
      },
    }),
  });
  await tick(10);
  assert.match($('[data-self-improve="card"]').textContent, /Self-Improvement/);
  assert.equal($('[data-self-improve="status"]').textContent, 'Failed');
  assert.match($('[data-self-improve="error"]').textContent, /Error: sidecar test failed/);
  page.__panel({ kind: 'state', state: makeState({ uiLang: 'pt-BR' }) });
  await tick(10);

  // Second brain page also displays Antigravity context card in pt-BR & en!
  click('#nav-secondbrain');
  await tick(10);
  assert.ok($('#pane-secondbrain [data-agy-context="card"]'), 'Second brain renders Antigravity context card');
  assert.match($('#pane-secondbrain [data-agy-context="stats"]').textContent, /116 skills · 12 chats · 15 memórias/);
  page.__panel({ kind: 'state', state: makeState({ uiLang: 'en' }) });
  assert.match($('#pane-secondbrain [data-agy-context="stats"]').textContent, /116 skills · 12 chats · 15 memories/);

  // Switch back to Classic + English -> verifies Classic macOS Free and Model -> Accounts EN labels.
  click('#nav-speaking');
  page.__panel({
    kind: 'state',
    state: makeState({ uiLang: 'en', voiceMode: 'classic', tts: 'macos', voiceProvider: 'macos' }),
  });
  await tick(10);
  assert.match($('[data-k="tts:macos"]').textContent, /macOS \(Free\)/);
  assert.match($('#pane-speaking').textContent, /Built-in macOS voice — 100% local and free, no API key\./);
  click('#nav-model');
  click('#tab-accounts');
  await tick(10);
  assert.match($('[data-acct="antigravity"]').textContent, /Connected · v1\.5\.24 · 2 models · \$0 API/);
  page.__panelShut('icon');
}

// Desktop Overlay live { kind: 'lang', lang } reaction.
{
  const noop = () => {};
  const bubbles = [];
  const bubble = (kind, opts) => { const h = { kind, opts, close() {}, end() {}, append() {}, focus() {}, set() { return h; }, processing() { return h; }, open: true }; bubbles.push(h); return h; };
  const agent = { visible: true, pos: { x: 0, y: 0, r: 10 }, hide: noop, setAuto: noop, show: () => false, act: noop, working: noop, hush: noop, typing: () => false,
    listen: (o) => bubble('listen', o), prompt: (o) => bubble('prompt', o), say: (_, o) => bubble('say', o), think: () => bubble('think') };
  const attrs = {};
  const el = () => new Proxy({ style: {}, setAttribute: (k, v) => { attrs[k] = v; }, getAttribute: (k) => attrs[k] ?? '', addEventListener: noop, focus: noop, blur: noop }, { get: (t, k) => (k in t ? t[k] : noop) });
  const win = {
    __TAURI__: { core: { invoke: () => Promise.resolve(true) } },
    Jarvis: { ptr: () => false, tiles: [{ creature: { agent } }] },
  };
  const ctx = vm.createContext({
    window: win, globalThis: win, Jarvis: win.Jarvis, navigator: { platform: 'MacIntel' }, performance, Math, JSON, Promise, Set, Map, Array, Object, String, Number, RegExp, Date,
    document: { documentElement: { lang: 'pt-BR' }, createElement: el, addEventListener: noop, body: el(), hidden: false },
    addEventListener: noop, setTimeout: noop, clearTimeout: noop, clearInterval: noop, setInterval: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop }), requestAnimationFrame: noop, innerWidth: 1512, innerHeight: 982,
  });
  vm.runInContext(i18nSrc, ctx);
  vm.runInContext(read('../../../jarvis/host.js'), ctx);
  const host = win.__jarvisHost;
  host({ kind: 'live', state: 'connecting', hint: 'Live · Connecting…' });
  assert.equal(bubbles.at(-1).opts.placeholder, 'Live · Conectando…', 'overlay connecting hint defaults to pt-BR');
  host({ kind: 'live', state: 'listening', hint: 'Live · Listening…' });
  assert.equal(bubbles.at(-1).opts.placeholder, 'Live · Ouvindo…', 'overlay listening hint defaults to pt-BR');
  host({ kind: 'ask', id: 'a1', placeholder: 'Run this command?', choices: ['Allow', "Don't allow"] });
  assert.deepEqual(bubbles.at(-1).opts.choices, ['Permitir', 'Não permitir'], 'overlay translates Allow buttons in pt-BR');
  host({ kind: 'lang', lang: 'en' });
  assert.equal(win.JarvisI18n.getLang(), 'en', 'overlay handles { kind: "lang", lang }');
  host({ kind: 'ask', id: 'a2', placeholder: 'Run this command?', choices: ['Allow', "Don't allow"] });
  assert.deepEqual(bubbles.at(-1).opts.choices, ['Allow', "Don't allow"], 'overlay switches Allow buttons live to en');
  host({ kind: 'cancel_ask', id: 'a2' });
  host({ kind: 'live', state: 'connecting', hint: 'Live · Connecting…' });
  host({ kind: 'live', state: 'listening', hint: 'Live · Listening…' });
  assert.equal(bubbles.at(-1).opts.placeholder, 'Live · Listening…', 'overlay switches live hint to en');
}

console.log('panel pages tests: passed');
process.exit(0);
