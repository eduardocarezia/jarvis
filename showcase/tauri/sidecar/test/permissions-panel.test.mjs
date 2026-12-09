// Permissions page (panel/index.html + panel/panel.js) and sidecar/Rust wiring tests.
// Exercises the real panel DOM in linkedom across macOS Tauri IPC, browser preview, and non-macOS modes. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

const ROOT = new URL('../../../panel/', import.meta.url);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function mountPanel({ search = '', platform = 'MacIntel', tauriInvoke = null } = {}) {
  const html = fs.readFileSync(new URL('index.html', ROOT), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
  const w = parseHTML(html);
  const noop = new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : noop), apply: () => noop, construct: () => noop });
  const logs = [];
  const storage = new Map();
  const page = {
    matchMedia: () => ({ matches: true, addEventListener() {} }), innerWidth: 560, innerHeight: 560, devicePixelRatio: 1, Jarvis: noop,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, performance, Date, Math, JSON, Promise, Map, Set, setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams,
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    location: { search }, navigator: { platform, userAgent: platform },
    console: { log: (...a) => logs.push(a.map(String).join(' ')), info() {}, warn() {}, error() {}, debug() {} },
    fetch: () => Promise.resolve({ json: () => ({ updates: [] }) }), CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') },
    getComputedStyle: () => ({ rowGap: '0', getPropertyValue: () => '' }),
    document: w.document,
  };
  if (tauriInvoke) page.__TAURI__ = { core: { invoke: tauriInvoke } };
  for (const k of ['Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'Node', 'HTMLElement']) if (k in w.window) page[k] = w.window[k];
  page.window = page; page.self = page; page.globalThis = page;
  const listeners = new Map();
  page.addEventListener = (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); };
  page.removeEventListener = () => {};
  w.window.HTMLCanvasElement.prototype.getContext = () => noop;
  w.window.HTMLElement.prototype.focus = function () {};
  w.window.HTMLElement.prototype.getClientRects = () => [];
  w.window.HTMLElement.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, width: 10, height: 10, right: 10, bottom: 10 });
  w.window.HTMLElement.prototype.animate = () => ({ finished: Promise.resolve(), cancel() {} });
  const ctx = vm.createContext(page);
  vm.runInContext(fs.readFileSync(new URL('../jarvis/i18n.js', ROOT), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(new URL('panel.js', ROOT), 'utf8'), ctx);
  return { page, doc: w.document, logs, listeners };
}

function sampleState(overrides = {}) {
  return {
    version: '0.2.12', os: 'mac', status: { state: 'ready', text: 'Ready' }, busy: false, canNew: true,
    model: { provider: 'gemini', id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', providerLabel: 'Gemini' },
    providers: [{ id: 'gemini', label: 'Gemini', on: true, method: 'key', key: true, keySaved: true, models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', levels: [] }] }],
    localServers: [], loggingIn: null, recent: [], usage: null, facts: [], commitments: [], jobs: [], skills: [], connections: [],
    name: 'JARVIS', look: 'jarvis', looks: [['jarvis', 'JARVIS']], size: 'default', sizes: [['default', 'Default']],
    replies: 'text', tts: 'fish', fishKey: false, geminiKey: false, voice: null,
    subagents: {
      on: true, delegate: 'ask',
      antigravity: { ok: true, version: '1.5.24', models: [{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }, { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' }] },
      codex: { ok: false, reason: 'Codex CLI not found.' },
      crew: [],
    },
    hybrid: { on: false, jobs: [], active: '' }, fallbacks: { on: false, slots: ['', ''], limited: [], using: '' },
    efforts: { default: '' }, sound: true, actions: false, skipAllow: false, login: { on: true },
    filePerms: { Desktop: 'unknown', Documents: 'unknown', Downloads: 'unknown' }, filesAsked: false,
    update: { available: null, installing: false, checking: false, result: null }, intro: false,
    ...overrides,
  };
}

// ---------- 1. macOS Tauri IPC flow ----------
{
  const calls = [];
  const sys = { mic: 'unknown', speech: 'granted', speechNeeded: false, screen: 'unknown', accessibility: 'unknown' };
  let screenSeen = false;
  const invoke = async (cmd, args = {}) => {
    calls.push({ cmd, args });
    if (cmd === 'perm_status') return { type: 'perms', ...sys };
    if (cmd === 'perm_request') {
      if (args.kind === 'mic') sys.mic = 'granted';
      return { type: 'perms', ...sys };
    }
    if (cmd === 'perm_reset') {
      if (args.kind === 'screen' || args.kind === 'accessibility') sys[args.kind] = 'unknown';
      return { ok: true, service: args.kind === 'screen' ? 'ScreenCapture' : 'Accessibility', stderr: '', status: 0 };
    }
    if (cmd === 'screen_check') return { ok: true, seen: screenSeen };
    return null;
  };
  const { page, doc } = mountPanel({ tauriInvoke: invoke });
  const $ = (q) => doc.querySelector(q);
  const click = (sel) => {
    const el = $(sel);
    assert.ok(el, `missing element ${sel}`);
    el.dispatchEvent(new page.Event('click', { bubbles: true }));
  };

  let st = sampleState();
  page.__panel({ kind: 'state', state: st });
  await tick(10);

  // Open Permissions page via sidebar button.
  click('#nav-permissions');
  await tick(20);
  assert.equal($('#pane-permissions').hidden, false, 'Permissions pane is visible');
  assert.ok(calls.some((c) => c.cmd === 'perm_status'), 'opening Permissions polls perm_status');

  // Verify all macOS System Permissions rows + Actions & Antigravity + Footer are rendered in default pt-BR.
  for (const id of ['mic', 'screen', 'accessibility', 'files', 'allfiles', 'antigravity']) {
    assert.ok($(`[data-perm="${id}"]`), `renders ${id} row`);
  }
  assert.match($('#pane-permissions').textContent, /Permissões do sistema/, 'default pt-BR heading');
  assert.match($('[data-perm-hint="tcc"]').textContent, /Clique em Resetar.*botão −/, 'macOS stale-TCC hint shown in pt-BR');
  assert.equal($('[data-k="perm-reset-screen"]').textContent, 'Resetar', 'Screen row shows Resetar button when not granted');
  assert.equal($('[data-k="perm-reset-accessibility"]').textContent, 'Resetar', 'Accessibility row shows Resetar button when not granted');
  assert.match($('[data-perm="antigravity"]').textContent, /Conectado · v1\.5\.24 · 2 modelos/, 'default pt-BR Antigravity status');
  assert.ok($('[data-k="perm-actions"]'), 'renders Allow file edits and commands switch');
  assert.equal($('[data-k="perm-skipallow"]'), null, 'Skip Allow prompts hidden while actions is off');
  assert.ok($('[data-k="perm-refresh"]') && $('[data-k="perm-restart"]') && $('[data-k="perm-setup"]') && $('[data-k="perm-relaunch"]'), 'footer shortcuts including Redo onboarding present');
  assert.equal($('[data-k="perm-restart"]').textContent, 'Refazer onboarding', 'Permissions footer shows Refazer onboarding in pt-BR');

  // Microphone Allow -> invokes perm_request('mic') and updates to Permitido (pt-BR).
  calls.length = 0;
  click('[data-k="perm-allow-mic"]');
  await tick(20);
  assert.ok(calls.some((c) => c.cmd === 'perm_request' && c.args.kind === 'mic'), 'Allow mic invokes perm_request(mic)');
  assert.match($('[data-perm="mic"]').textContent, /Permitido/);

  // Screen recording Allow -> invokes perm_request('screen'), open_settings('Privacy_ScreenCapture'), perm_guide('screen', lang: 'pt-BR').
  calls.length = 0;
  click('[data-k="perm-allow-screen"]');
  await tick(20);
  assert.ok(calls.some((c) => c.cmd === 'perm_request' && c.args.kind === 'screen'), 'Allow screen invokes perm_request(screen)');
  assert.ok(calls.some((c) => c.cmd === 'open_settings' && c.args.pane === 'Privacy_ScreenCapture'), 'Allow screen opens Screen Recording settings');
  assert.ok(calls.some((c) => c.cmd === 'perm_guide' && c.args.kind === 'screen' && c.args.lang === 'pt-BR'), 'Allow screen starts drag guide with lang pt-BR');

  // Screen recording Reset -> invokes perm_reset('screen'), open_settings, perm_guide('screen', lang: 'pt-BR'), and perm_status.
  calls.length = 0;
  click('[data-k="perm-reset-screen"]');
  await tick(25);
  assert.ok(calls.some((c) => c.cmd === 'perm_reset' && c.args.kind === 'screen'), 'Reset screen invokes perm_reset(screen)');
  assert.ok(calls.some((c) => c.cmd === 'open_settings' && c.args.pane === 'Privacy_ScreenCapture'), 'Reset screen opens Screen Recording settings');
  assert.ok(calls.some((c) => c.cmd === 'perm_guide' && c.args.kind === 'screen' && c.args.lang === 'pt-BR'), 'Reset screen launches pt-BR drag guide');
  assert.ok(calls.some((c) => c.cmd === 'perm_status'), 'Reset screen refreshes perm_status');

  // Immediate blur right after opening Settings keeps drag guide alive; navigating away tears it down!
  calls.length = 0;
  page.__panelShut('blur');
  assert.ok(!calls.some((c) => c.cmd === 'perm_guide' && c.args.kind === null), 'immediate blur after opening Settings keeps drag guide alive');
  page.__panelOpen();
  click('#nav-general');
  await tick(10);
  assert.ok(calls.some((c) => c.cmd === 'perm_guide' && c.args.kind === null), 'navigating away stops perm_guide');

  // Back to Permissions: Control apps Allow -> perm_request('accessibility') + open_settings + perm_guide('accessibility', lang: 'pt-BR').
  click('#nav-permissions');
  await tick(20);
  calls.length = 0;
  click('[data-k="perm-allow-accessibility"]');
  await tick(20);
  assert.ok(calls.some((c) => c.cmd === 'perm_request' && c.args.kind === 'accessibility'), 'Allow accessibility invokes perm_request');
  assert.ok(calls.some((c) => c.cmd === 'open_settings' && c.args.pane === 'Privacy_Accessibility'), 'Allow accessibility opens Accessibility settings');
  assert.ok(calls.some((c) => c.cmd === 'perm_guide' && c.args.kind === 'accessibility' && c.args.lang === 'pt-BR'), 'Allow accessibility starts drag guide with lang pt-BR');

  // Control apps Reset -> invokes perm_reset('accessibility') + open_settings + perm_guide + perm_status.
  calls.length = 0;
  click('[data-k="perm-reset-accessibility"]');
  await tick(25);
  assert.ok(calls.some((c) => c.cmd === 'perm_reset' && c.args.kind === 'accessibility'), 'Reset accessibility invokes perm_reset(accessibility)');
  assert.ok(calls.some((c) => c.cmd === 'open_settings' && c.args.pane === 'Privacy_Accessibility'), 'Reset accessibility opens Accessibility settings');
  assert.ok(calls.some((c) => c.cmd === 'perm_guide' && c.args.kind === 'accessibility' && c.args.lang === 'pt-BR'), 'Reset accessibility starts pt-BR drag guide');
  assert.ok(calls.some((c) => c.cmd === 'perm_status'), 'Reset accessibility refreshes perm_status');

  // Explicit panel close (__panelShut with default/'icon') tears down perm_guide immediately.
  calls.length = 0;
  page.__panelShut('icon');
  assert.ok(calls.some((c) => c.cmd === 'perm_guide' && c.args.kind === null), 'explicit panel close stops perm_guide');
  page.__panelOpen();
  await tick(10);

  // Screen recording granted in macOS, but screen_check fails -> shows Precisa reabrir + Reabrir + Testar captura.
  sys.screen = 'granted';
  screenSeen = false;
  calls.length = 0;
  click('[data-k="perm-refresh"]');
  await tick(25);
  assert.ok(calls.some((c) => c.cmd === 'screen_check'), 'screen_check runs when screen is granted');
  assert.match($('[data-perm="screen"]').textContent, /Precisa reabrir/);
  assert.ok($('[data-k="perm-reopen-screen"]') && $('[data-k="perm-test-screen"]') && $('[data-k="perm-reset-screen"]'), 'shows Reopen, Reset, and Test capture when capture fails');
  assert.ok(calls.some((c) => c.cmd === 'sidecar_send' && c.args.msg?.id === 'agy:refresh'), 'footer Refresh refreshes agy');

  // Now screen_check succeeds -> clicking Test capture turns Screen recording Permitido and hides Reset.
  screenSeen = true;
  click('[data-k="perm-test-screen"]');
  await tick(20);
  assert.match($('[data-perm="screen"]').textContent, /Permitido/);
  assert.equal($('[data-k="perm-reset-screen"]'), null, 'Reset hidden once Screen recording is granted');

  // Your files Allow -> sends panel_files request and updates live on files message.
  calls.length = 0;
  click('[data-k="perm-allow-files"]');
  await tick(10);
  assert.ok(calls.some((c) => c.cmd === 'sidecar_send' && c.args.msg?.type === 'panel_files' && c.args.msg.request === true), 'Allow files sends panel_files request');
  page.__panel({ kind: 'files', status: { Desktop: 'granted', Documents: 'granted', Downloads: 'granted' }, asked: true });
  await tick(10);
  assert.match($('[data-perm="files"]').textContent, /Permitido/);

  // Full Disk Access -> open_settings('Privacy_AllFiles').
  calls.length = 0;
  click('[data-k="perm-open-allfiles"]');
  assert.ok(calls.some((c) => c.cmd === 'open_settings' && c.args.pane === 'Privacy_AllFiles'), 'Full Disk Access opens Privacy_AllFiles');

  // Actions toggle -> sends actions; when on, reveals Skip Allow prompts -> sends skipallow.
  calls.length = 0;
  click('[data-k="perm-actions"]');
  assert.ok(calls.some((c) => c.cmd === 'sidecar_send' && c.args.msg?.id === 'actions'), 'Actions toggle sends actions');
  st = sampleState({ actions: true, skipAllow: false, filePerms: { Desktop: 'granted', Documents: 'granted', Downloads: 'granted' }, filesAsked: true, subagents: { ...st.subagents, antigravity: { ok: false, reason: 'Antigravity is signed out. Run agy in a terminal to sign in.', models: [] } } });
  page.__panel({ kind: 'state', state: st });
  await tick(10);
  assert.ok($('[data-k="perm-skipallow"]'), 'Skip Allow prompts shown when actions is on');
  assert.match($('[data-perm="antigravity"]').textContent, /Antigravity desconectado/);

  // Live language switch to English while on Permissions page -> immediately translates statuses, buttons, and Antigravity reason!
  calls.length = 0;
  click('#side-lang [data-lang="en"]');
  await tick(15);
  assert.ok(calls.some((c) => c.cmd === 'sidecar_send' && c.args.msg?.id === 'uilang:en'), 'sidebar EN click sends uilang:en');
  assert.match($('#pane-permissions').textContent, /System permissions/, 'switches heading live to en');
  assert.match($('[data-perm-hint="tcc"]').textContent, /Click Reset.*− button/, 'switches stale-TCC hint live to en');
  assert.equal($('[data-k="perm-reset-accessibility"]').textContent, 'Reset', 'Accessibility Reset button switches live to en');
  calls.length = 0;
  click('[data-k="perm-set-accessibility"]');
  assert.ok(calls.some((c) => c.cmd === 'perm_guide' && c.args.kind === 'accessibility' && c.args.lang === 'en'), 'perm_guide forwards lang: en when UI is in English');
  assert.match($('[data-perm="mic"]').textContent, /Allowed/, 'switches Mic status live to en');
  assert.match($('[data-perm="screen"]').textContent, /Allowed/, 'switches Screen status live to en');
  assert.match($('[data-perm="files"]').textContent, /Allowed/, 'switches Files status live to en');
  assert.match($('[data-perm="antigravity"]').textContent, /Antigravity is signed out/, 'switches Antigravity status live to en');
  assert.equal($('[data-k="perm-restart"]').textContent, 'Redo onboarding', 'Permissions footer switches Redo onboarding live to en');

  // Switch back to pt-BR cleanly.
  calls.length = 0;
  click('#side-lang [data-lang="pt-BR"]');
  await tick(15);
  assert.ok(calls.some((c) => c.cmd === 'sidecar_send' && c.args.msg?.id === 'uilang:pt-BR'), 'sidebar PT-BR click sends uilang:pt-BR');
  assert.match($('#pane-permissions').textContent, /Permissões do sistema/, 'switches heading back to pt-BR');
  assert.match($('[data-perm="antigravity"]').textContent, /Antigravity desconectado/, 'switches Antigravity back to pt-BR');
  calls.length = 0;
  click('[data-k="perm-skipallow"]');
  click('[data-k="agy-refresh"]');
  click('[data-k="agy-login"]');
  assert.ok(calls.some((c) => c.cmd === 'sidecar_send' && c.args.msg?.id === 'skipallow'), 'Skip Allow sends skipallow');
  assert.ok(calls.some((c) => c.cmd === 'sidecar_send' && c.args.msg?.id === 'agy:refresh'), 'Refresh sends agy:refresh');
  assert.ok(calls.some((c) => c.cmd === 'sidecar_send' && c.args.msg?.id === 'agy:login'), 'Sign in sends agy:login');

  // Redo onboarding, Setup guide & Reopen Jarvis footer actions.
  calls.length = 0;
  click('[data-k="perm-restart"]');
  assert.ok(calls.some((c) => c.cmd === 'panel_hide'), 'Redo onboarding hides panel');
  assert.ok(calls.some((c) => c.cmd === 'sidecar_send' && c.args.msg?.id === 'setup:restart'), 'Redo onboarding sends setup:restart');

  calls.length = 0;
  click('[data-k="perm-setup"]');
  assert.ok(calls.some((c) => c.cmd === 'panel_hide'), 'Setup guide hides panel');
  assert.ok(calls.some((c) => c.cmd === 'sidecar_send' && c.args.msg?.id === 'setup'), 'Setup guide sends setup');

  calls.length = 0;
  click('[data-k="perm-relaunch"]');
  await tick(300);
  assert.ok(calls.some((c) => c.cmd === 'relaunch'), 'Reopen Jarvis invokes relaunch');

  page.__panelShut('icon');
}

// ---------- 2. Browser preview mode (?tab=permissions in default pt-BR and ?lang=en) ----------
{
  const { page, doc } = mountPanel({ search: '?tab=permissions', platform: 'MacIntel' });
  await tick(30);
  assert.equal(doc.querySelector('#pane-permissions').hidden, false, 'preview opens Permissions tab cleanly');
  assert.match(doc.querySelector('#pane-permissions').textContent, /Permissões do sistema/, 'preview defaults to pt-BR');
  assert.ok(doc.querySelector('[data-perm="mic"]'), 'preview renders Microphone');
  assert.ok(doc.querySelector('[data-perm="antigravity"]'), 'preview renders Antigravity');
  page.__panelShut('icon');

  const enPrev = mountPanel({ search: '?tab=permissions&lang=en', platform: 'MacIntel' });
  await tick(30);
  assert.equal(enPrev.doc.querySelector('#pane-permissions').hidden, false, 'preview (?lang=en) opens Permissions tab');
  assert.match(enPrev.doc.querySelector('#pane-permissions').textContent, /System permissions/, 'preview honours ?lang=en');
  assert.equal(enPrev.doc.querySelector('[data-k="perm-reset-screen"]').textContent, 'Reset', 'preview renders Reset button in EN');
  enPrev.page.__panelShut('icon');

  const livePrev = mountPanel({ search: '?tab=speaking&voicemode=live', platform: 'MacIntel' });
  await tick(30);
  assert.equal(livePrev.doc.querySelector('[data-k="liveduplex:off"]').getAttribute('aria-checked'), 'true', 'preview defaults Half duplex (no cut-in) active');
  assert.equal(livePrev.doc.querySelector('[data-k="liveduplex:on"]').getAttribute('aria-checked'), 'false', 'preview defaults Full duplex (interruptible) inactive');
  livePrev.page.__panelShut('icon');
}

// ---------- 3. Non-macOS graceful degradation (Windows & Linux) ----------
for (const osName of ['win', 'linux']) {
  const invoke = async (cmd) => (cmd === 'perm_status' ? { type: 'perms', mic: 'granted', input: true } : null);
  const { page, doc } = mountPanel({ platform: osName === 'win' ? 'Win32' : 'Linux', tauriInvoke: invoke });
  page.__panel({ kind: 'state', state: sampleState({ os: osName, filePerms: { Desktop: 'granted', Documents: 'granted', Downloads: 'granted' } }) });
  doc.querySelector('#nav-permissions').dispatchEvent(new page.Event('click'));
  await tick(20);
  assert.ok(doc.querySelector('[data-perm="mic"]'), `${osName} shows Microphone row`);
  assert.equal(doc.querySelector('[data-perm="screen"]'), null, `${osName} omits macOS-only Screen recording`);
  assert.equal(doc.querySelector('[data-k="perm-reset-screen"]'), null, `${osName} omits macOS-only Reset button`);
  assert.equal(doc.querySelector('[data-perm="allfiles"]'), null, `${osName} omits macOS-only Full Disk Access`);
  assert.equal(doc.querySelector('[data-perm-hint="tcc"]'), null, `${osName} omits macOS-only stale-TCC hint`);
  assert.ok(doc.querySelector('[data-perm="antigravity"]'), `${osName} still renders Antigravity row`);
  if (osName === 'win') assert.ok(doc.querySelector('[data-k="perm-set-mic"]'), 'Windows shows Microphone Settings link');
  // Non-macOS omits macOS built-in voice provider on Speaking page (Classic), and still renders Live provider options when in Live mode.
  doc.querySelector('#nav-speaking').dispatchEvent(new page.Event('click'));
  await tick(10);
  assert.equal(doc.querySelector('[data-k="tts:macos"]'), null, `${osName} hides macOS-only free voice provider`);
  page.__panel({ kind: 'state', state: sampleState({ os: osName, voiceMode: 'live', liveProvider: 'antigravity', liveAgyVoice: '', liveAgyVoices: ['Fola', 'Arlo'], filePerms: { Desktop: 'granted', Documents: 'granted', Downloads: 'granted' } }) });
  await tick(10);
  assert.ok(doc.querySelector('[data-k="liveprov:antigravity"]'), `${osName} renders Live Antigravity provider`);
  assert.ok(doc.querySelector('[data-k="liveduplex:on"]') && doc.querySelector('[data-k="liveduplex:off"]'), `${osName} renders Live conversation mode segmented picker`);
  assert.equal(doc.querySelector('[data-k="liveduplex:off"]').getAttribute('aria-checked'), 'true', `${osName} defaults Half duplex (no cut-in) active`);
  assert.equal(doc.querySelector('[data-k="liveduplex:on"]').getAttribute('aria-checked'), 'false', `${osName} defaults Full duplex (interruptible) inactive`);
  assert.equal(doc.querySelector('[data-k="addkey:gemini"]'), null, `${osName} omits Gemini key when Antigravity Local Live is active`);
  page.__panelShut('icon');
}

// ---------- 4. Sidecar & Rust static wiring checks ----------
{
  const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const rs = fs.readFileSync(new URL('../../src-tauri/src/main.rs', import.meta.url), 'utf8');
  assert.match(side, /filePerms: \{ \.\.\.filePerms \}/, 'panelState exposes filePerms');
  assert.match(side, /m\.type === 'panel_files'/, 'sidecar handles panel_files');
  assert.match(side, /id === 'agy:refresh'[\s\S]*refreshAgy\(\)/, 'sidecar handles agy:refresh via refreshAgy');
  assert.match(side, /id === 'agy:login'[\s\S]*launchAgyLogin\(\)/, 'sidecar handles agy:login via launchAgyLogin');
  assert.match(rs, /window\.__panelShut&&__panelShut\(\{why:\?\}\)/, 'main.rs passes hide reason to __panelShut');
}

console.log('permissions panel tests: passed');
process.exit(0);
