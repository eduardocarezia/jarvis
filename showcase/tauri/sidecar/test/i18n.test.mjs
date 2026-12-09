// Shared i18n engine (showcase/jarvis/i18n.js), sidecar i18n helper (i18n.mjs), PT-BR Live defaults
// (livebrain.mjs, livecall.mjs), live uiLang switching across panel/onboarding/overlay, and local control.sock IPC.
// Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { DEFAULT_UI_LANG, UI_LANGS, classicLangLine, setUiLang, sidecarT, uiLangOf } from '../i18n.mjs';
import { answerTurn, openNote, opener, showcaseBeats, stripNote, tourBeats, wantsSkip } from '../intro.mjs';
import { createLiveBrain, liveGuidance } from '../livebrain.mjs';
import { createLiveCall, liveErrorText } from '../livecall.mjs';
import { isEloquenceVoice } from '../macosvoice.mjs';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const BROWSER_I18N = fileURLToPath(new URL('../../../jarvis/i18n.js', import.meta.url));

// ---------- 1. Browser showcase/jarvis/i18n.js ----------
{
  const src = fs.readFileSync(BROWSER_I18N, 'utf8');
  const store = new Map();
  const makeEl = (attrs = {}) => {
    const map = new Map(Object.entries(attrs));
    return {
      textContent: '',
      innerHTML: '',
      getAttribute: (k) => (map.has(k) ? map.get(k) : null),
      setAttribute: (k, v) => { map.set(k, String(v)); },
    };
  };
  const els = {
    text: makeEl({ 'data-i18n': 'nav.permissions' }),
    html: makeEl({ 'data-i18n-html': 'ob.find.afterIcon' }),
    ph: makeEl({ 'data-i18n-placeholder': 'ob.chat.placeholder' }),
    aria: makeEl({ 'data-i18n-aria': 'panel.quitAria' }),
    title: makeEl({ 'data-i18n-title': 'nav.secondbrain' }),
  };
  const doc = {
    documentElement: { lang: 'en' },
    querySelectorAll(sel) {
      if (sel === '[data-i18n]') return [els.text];
      if (sel === '[data-i18n-html]') return [els.html];
      if (sel === '[data-i18n-placeholder]') return [els.ph];
      if (sel === '[data-i18n-aria]') return [els.aria];
      if (sel === '[data-i18n-title]') return [els.title];
      return [];
    },
  };
  const ctx = {
    window: {},
    globalThis: {},
    document: doc,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
  };
  vm.runInNewContext(src, ctx);
  const I = ctx.window.JarvisI18n;
  assert.ok(I, 'window.JarvisI18n is exposed');
  assert.equal(I.DEFAULT_LANG, 'pt-BR');
  assert.equal(I.getLang(), 'pt-BR', 'defaults to pt-BR');
  assert.equal(doc.documentElement.lang, 'pt-BR');
  assert.deepEqual(JSON.parse(JSON.stringify(I.LANG_OPTIONS)), [
    { id: 'pt-BR', label: 'Português (Brasil)', short: 'PT-BR' },
    { id: 'en', label: 'English', short: 'EN' },
  ]);

  // Key parity & non-empty values between pt-BR and en.
  const enKeys = Object.keys(I.DICT.en).sort();
  const ptKeys = Object.keys(I.DICT['pt-BR']).sort();
  assert.deepEqual(ptKeys, enKeys, 'pt-BR and en dictionaries have identical key sets');
  for (const k of enKeys) {
    assert.ok(typeof I.DICT.en[k] === 'string' && I.DICT.en[k].length > 0, `en.${k} non-empty`);
    assert.ok(typeof I.DICT['pt-BR'][k] === 'string' && I.DICT['pt-BR'][k].length > 0, `pt-BR.${k} non-empty`);
  }

  // normalizeLang
  assert.equal(I.normalizeLang('pt-BR'), 'pt-BR');
  assert.equal(I.normalizeLang('pt'), 'pt-BR');
  assert.equal(I.normalizeLang('en'), 'en');
  assert.equal(I.normalizeLang('en-US'), 'en');
  assert.equal(I.normalizeLang('unknown'), 'pt-BR');

  // t() and tr() in pt-BR
  assert.equal(I.t('nav.permissions'), 'Permissões');
  assert.equal(I.t('home.usageMany', { requests: 4, tokens: '1.2k' }), 'Hoje: 4 pedidos · 1.2k tokens');
  assert.equal(I.tr('Allow'), 'Permitir');
  assert.equal(I.tr("Don't allow"), 'Não permitir');
  assert.equal(I.tr('Live · Listening… tap ⌃⌥ or Esc to hang up'), 'Live · Ouvindo… toque em ⌃⌥ ou Esc para encerrar');
  assert.equal(I.tr('Connected · v1.5.24 · 20 models'), 'Conectado · v1.5.24 · 20 modelos');
  assert.equal(I.tr('Forgot 3 things.'), 'Esqueci 3 coisas.');
  assert.equal(I.tr('3 working'), '3 trabalhando');
  assert.equal(I.tr('2 of 4'), '2 de 4');
  assert.equal(I.tr('Reading notes.md'), 'Lendo notes.md');

  // applyDom in pt-BR
  I.applyDom(doc);
  assert.equal(els.text.textContent, 'Permissões');
  assert.equal(els.ph.getAttribute('placeholder'), 'Digite sua resposta…');
  assert.equal(els.aria.getAttribute('aria-label'), 'Sair do Jarvis');
  assert.equal(els.title.getAttribute('title'), 'Segundo cérebro');

  // onChange + switch to en + applyDom
  const seen = [];
  const off = I.onChange((l) => seen.push(l));
  assert.equal(I.setLang('en'), 'en');
  assert.equal(I.getLang(), 'en');
  assert.equal(doc.documentElement.lang, 'en');
  assert.equal(store.get('jarvis.uiLang'), 'en');
  assert.deepEqual(seen, ['en']);
  assert.equal(I.t('nav.permissions'), 'Permissions');
  assert.equal(I.tr('Live · Listening… tap ⌃⌥ or Esc to hang up'), 'Live · Listening… tap ⌃⌥ or Esc to hang up');
  I.applyDom(doc);
  assert.equal(els.text.textContent, 'Permissions');
  assert.equal(els.aria.getAttribute('aria-label'), 'Quit Jarvis');
  off();
  I.setLang('pt-BR');
  assert.deepEqual(seen, ['en'], 'unsubscribed listener does not fire');
}

// ---------- 2. Sidecar i18n.mjs ----------
{
  assert.deepEqual(UI_LANGS, ['pt-BR', 'en']);
  assert.equal(DEFAULT_UI_LANG, 'pt-BR');
  assert.equal(uiLangOf({}), 'pt-BR');
  assert.equal(uiLangOf(null), 'pt-BR');
  assert.equal(uiLangOf({ uiLang: 'en' }), 'en');
  assert.equal(uiLangOf({ uiLang: 'pt-BR' }), 'pt-BR');
  assert.equal(uiLangOf({ uiLang: 'fr' }), 'pt-BR');

  const cfg = {};
  assert.equal(setUiLang(cfg, 'en'), true);
  assert.equal(cfg.uiLang, 'en');
  assert.equal(setUiLang(cfg, 'es'), false);
  assert.equal(cfg.uiLang, 'en');
  assert.equal(setUiLang(cfg, 'pt-BR'), true);
  assert.equal(cfg.uiLang, 'pt-BR');

  assert.equal(sidecarT('pt-BR', 'menu.openPanel'), 'Abrir Painel…');
  assert.equal(sidecarT('en', 'menu.openPanel'), 'Open Panel…');
  assert.equal(sidecarT('pt-BR', 'menu.liveStart'), 'Iniciar Gemini Live');
  assert.equal(sidecarT('pt-BR', 'menu.liveStop'), 'Encerrar Live');
  assert.equal(sidecarT('en', 'menu.liveStart'), 'Start Gemini Live');
  assert.equal(sidecarT('en', 'menu.liveStop'), 'End Live');
  assert.equal(sidecarT('pt-BR', 'say.sample'), 'É assim que eu falo.');
  assert.equal(sidecarT('en', 'say.sample'), 'This is how I sound.');
  assert.equal(sidecarT('pt-BR', 'menu.show', { name: 'JARVIS' }), 'Mostrar JARVIS');
  assert.match(classicLangLine('pt-BR', 'auto'), /Brazilian Portuguese/);
  assert.equal(classicLangLine('en', 'auto'), '');
  assert.equal(classicLangLine('pt-BR', 'en-US'), '');

  // intro.mjs PT-BR localization (while keeping English default)
  assert.match(opener('Eduardo', 'JARVIS', 'pt-BR'), /Oi Eduardo, eu sou o JARVIS!/);
  assert.match(openNote('Eduardo', 'JARVIS', 'pt-BR'), /português do Brasil/i);
  assert.match(answerTurn(1, 'Eduardo', 'Estou criando um app', 'pt-BR'), /português do Brasil/i);
  assert.equal(stripNote(answerTurn(1, 'Eduardo', 'Estou criando um app', 'pt-BR')), 'Estou criando um app');
  assert.equal(wantsSkip('pular por enquanto'), true);
  assert.equal(wantsSkip('Estou trabalhando num projeto'), false);
  const ptTour = tourBeats('Eduardo', 'JARVIS', 'Lançar o produto', { mac: true, lang: 'pt-BR' });
  assert.equal(ptTour.length, 4);
  assert.match(ptTour[0].say, /Beleza Eduardo, olha o que eu consigo fazer/);
  assert.equal(ptTour[3].marks[0].title, 'sua meta');
  const ptShow = showcaseBeats('Eduardo', 'JARVIS', { lang: 'pt-BR' });
  assert.equal(ptShow.length, 7);
  assert.match(ptShow[0].say, /pesquisar na web pra você/);
  assert.match(ptShow.at(-1).say, /Peça qualquer coisa pro JARVIS/);
}

// ---------- 3. livebrain.mjs & livecall.mjs PT-BR support ----------
{
  assert.match(liveGuidance('en'), /If you're not sure, use English\./);
  assert.match(liveGuidance('pt-BR'), /Brazilian Portuguese/);

  const calls = [];
  const connect = async (params) => {
    const s = {
      params,
      sent: [],
      sendRealtimeInput: () => {},
      sendClientContent: () => {},
      sendToolResponse: () => {},
      close: () => {},
      drop: (e) => params.callbacks.onclose(e),
    };
    calls.push(s);
    return s;
  };
  let lang = 'pt-BR';
  const brain = createLiveBrain({ connect, emit: () => {}, key: 'k', tools: [], system: () => 'You are Jarvis.', defaultLang: () => lang });
  await brain.start();
  assert.match(calls[0].params.config.systemInstruction, /Brazilian Portuguese/, 'pt-BR default guidance sent to Gemini Live');
  brain.stop();
  lang = 'en';
  await brain.start();
  assert.match(calls[1].params.config.systemInstruction, /not sure, use English/, 'switching to en restores English fallback');
  brain.stop();

  assert.match(liveErrorText('key'), /Gemini key/, 'default liveErrorText stays English for compatibility');
  assert.match(liveErrorText('key', 'pt-BR'), /chave Gemini/, 'pt-BR liveErrorText translates cleanly');

  const uis = [], asks = [];
  const call = createLiveCall({
    makeBrain: async (emit) => createLiveBrain({ emit, connect, key: null, tools: [], system: () => 'You are Jarvis.', defaultLang: 'pt-BR' }),
    ui: (m) => uis.push(m),
    send: () => {},
    ask: async (opts) => { asks.push(opts); return null; },
    toClassic: () => {},
    uiLang: () => 'pt-BR',
  });
  await call.toggle();
  assert.equal(uis[0].hint, 'Live · Conectando…');
  assert.equal(asks.length, 1);
  assert.match(asks[0].placeholder, /chave Gemini/);
  assert.deepEqual(asks[0].choices, ['Mudar para o Clássico', 'Agora não']);
}

// ---------- 4. Live sidekick.mjs E2E: uiLang + control.sock IPC ----------
{
  // Use a short temp dir under /tmp so control.sock stays well under macOS's 104-byte sun_path limit.
  const tmpBase = fs.mkdtempSync(path.join('/tmp', 'j-i18n-'));
  const dataDir = path.join(tmpBase, 'd');
  const sockPath = path.join(dataDir, 'Jarvis', 'Data', 'control.sock');
  const settingsPath = path.join(dataDir, 'Jarvis', 'Data', 'settings.json');

  const env = { ...process.env, HOME: tmpBase, USERPROFILE: tmpBase, JARVIS_DATA_DIR: dataDir };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];

  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [], waiters = [];
  let buf = '', err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      out.push(m);
      for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
    }
  });
  const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
  const next = (pred, what, from = out.length, ms = 15000) => {
    const seen = out.slice(from).find(pred);
    if (seen) return Promise.resolve(seen);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`timed out waiting for ${what}\nstderr:\n${err.slice(-2000)}`)), ms);
      waiters.push({ pred, res: (m) => { clearTimeout(t); res(m); } });
    });
  };
  const until = async (fn, what, ms = 10000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 40)); }
    throw new Error(`timed out waiting for ${what}\nstderr:\n${err.slice(-2000)}`);
  };
  const rpc = (method, params = {}, id = 1) => new Promise((res, rej) => {
    const s = net.createConnection(sockPath);
    let rbuf = '';
    const timer = setTimeout(() => { s.destroy(); rej(new Error(`rpc timeout: ${method}`)); }, 5000);
    s.setEncoding('utf8');
    s.on('error', (e) => { clearTimeout(timer); rej(e); });
    s.on('connect', () => s.write(`${JSON.stringify({ id, method, params })}\n`));
    s.on('data', (chunk) => {
      rbuf += chunk;
      const idx = rbuf.indexOf('\n');
      if (idx >= 0) {
        clearTimeout(timer);
        const line = rbuf.slice(0, idx);
        s.end();
        try { res(JSON.parse(line)); } catch (e) { rej(e); }
      }
    });
  });

  try {
    // Wait for startup menu (PT-BR default) & control.sock ready.
    const firstMenu = await next((m) => m.type === 'menu', 'startup tray menu', 0);
    assert.ok(firstMenu.items.some((it) => it.id === 'panel' && it.label === 'Abrir Painel…'), 'startup tray menu is pt-BR');
    assert.ok(firstMenu.items.some((it) => it.id === 'quit' && it.label === 'Sair do Jarvis'), 'startup quit menu is pt-BR');

    // ui_ready sends { kind: 'lang', lang: 'pt-BR' } to overlay.
    let from = out.length;
    send({ type: 'ui_ready' });
    const langInit = await next((m) => m.type === 'ui' && m.msg?.kind === 'lang', 'ui_ready lang event', from);
    assert.equal(langInit.msg.lang, 'pt-BR');

    // panel_open reports uiLang: 'pt-BR'.
    from = out.length;
    send({ type: 'panel_open' });
    const p1 = await next((m) => m.type === 'panel' && m.msg?.kind === 'state', 'panel state pt-BR', from);
    assert.equal(p1.msg.state.uiLang, 'pt-BR');

    // ob_hello reports uiLang: 'pt-BR'.
    from = out.length;
    send({ type: 'ob_hello' });
    const ob1 = await next((m) => m.type === 'onboard' && m.msg?.kind === 'state', 'onboarding state pt-BR', from);
    assert.equal(ob1.msg.uiLang, 'pt-BR');

    // Menu action uilang:en switches live across overlay, panel, onboarding, tray menu, and settings.json.
    from = out.length;
    send({ type: 'menu', id: 'uilang:en' });
    const langEn = await next((m) => m.type === 'ui' && m.msg?.kind === 'lang' && m.msg.lang === 'en', 'overlay lang en', from);
    assert.equal(langEn.msg.lang, 'en');
    const p2 = await next((m) => m.type === 'panel' && m.msg?.kind === 'state' && m.msg.state.uiLang === 'en', 'panel state en', from);
    assert.equal(p2.msg.state.uiLang, 'en');
    const ob2 = await next((m) => m.type === 'onboard' && m.msg?.kind === 'state' && m.msg.uiLang === 'en', 'onboarding state en', from);
    assert.equal(ob2.msg.uiLang, 'en');
    const mEn = await next((m) => m.type === 'menu' && m.items?.some((it) => it.id === 'panel' && it.label === 'Open Panel…'), 'tray menu en', from);
    assert.ok(mEn.items.some((it) => it.id === 'quit' && it.label === 'Quit Jarvis'));
    await until(() => {
      try { return JSON.parse(fs.readFileSync(settingsPath, 'utf8')).uiLang === 'en'; } catch { return false; }
    }, 'settings.json uiLang persisted as en');

    // Onboarding ob_uilang switches back to pt-BR live.
    from = out.length;
    send({ type: 'ob_uilang', lang: 'pt-BR' });
    await next((m) => m.type === 'ui' && m.msg?.kind === 'lang' && m.msg.lang === 'pt-BR', 'overlay lang pt-BR', from);
    await next((m) => m.type === 'panel' && m.msg?.kind === 'state' && m.msg.state.uiLang === 'pt-BR', 'panel state pt-BR again', from);
    await next((m) => m.type === 'onboard' && m.msg?.kind === 'state' && m.msg.uiLang === 'pt-BR', 'onboarding state pt-BR again', from);

    // Tray menu exposes 1-click "Iniciar Gemini Live" (pt-BR) / "Start Gemini Live" (en) in Live mode.
    from = out.length;
    send({ type: 'menu', id: 'voicemode_live' });
    const liveMenuPt = await next((m) => m.type === 'menu' && m.items?.some((it) => it.id === 'live:toggle'), 'tray menu live:toggle pt-BR', from);
    assert.ok(liveMenuPt.items.some((it) => it.id === 'live:toggle' && it.label === 'Iniciar Gemini Live'), 'tray shows Iniciar Gemini Live in pt-BR');
    from = out.length;
    send({ type: 'menu', id: 'uilang:en' });
    const liveMenuEn = await next((m) => m.type === 'menu' && m.items?.some((it) => it.id === 'live:toggle' && it.label === 'Start Gemini Live'), 'tray menu live:toggle en', from);
    assert.ok(liveMenuEn.items.some((it) => it.id === 'live:toggle' && it.label === 'Start Gemini Live'), 'tray shows Start Gemini Live in en');
    // Switching Antigravity Live voice NEVER triggers local macOS speech / say bubble.
    from = out.length;
    send({ type: 'ob_live_agy_voice', voice: 'Cleo' });
    await next((m) => m.type === 'onboard' && m.msg?.kind === 'state' && m.msg.liveAgyVoice === 'Cleo', 'ob_live_agy_voice Cleo', from);
    assert.equal(out.slice(from).some((m) => (m.type === 'onboard' || m.type === 'ui') && (m.msg?.kind === 'speech' || m.msg?.kind === 'say')), false, 'selecting liveAgyVoice never speaks via local macOS TTS');

    // Back to Classic + pt-BR: macOS voice sample speaks Portuguese ("É assim que eu falo."), not English.
    from = out.length;
    send({ type: 'menu', id: 'uilang:pt-BR' });
    await next((m) => m.type === 'ui' && m.msg?.kind === 'lang' && m.msg.lang === 'pt-BR', 'back to pt-BR', from);
    send({ type: 'menu', id: 'voicemode_classic' });
    await next((m) => m.type === 'panel' && m.msg?.kind === 'state' && m.msg.state.voiceMode === 'classic', 'back to classic', from);
    if (process.platform === 'darwin') {
      from = out.length;
      send({ type: 'ob_tts', provider: 'macos' });
      const samplePt = await next((m) => m.type === 'onboard' && m.msg?.kind === 'say', 'pt-BR macOS voice sample', from);
      assert.match(samplePt.msg.text, /É assim que eu falo\./, 'pt-BR macOS voice sample speaks Portuguese');
    }

    // ob_done with openPanel: true finishes onboarding, persists setupVersion 2, and emits panel_show.
    from = out.length;
    send({ type: 'ob_done', openPanel: true });
    await next((m) => m.type === 'panel_show', 'panel_show after ob_done openPanel', from);
    await until(() => {
      try {
        const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        return saved.onboarded === true && saved.onboardStep === 0 && saved.setupVersion === 2;
      } catch { return false; }
    }, 'ob_done persisted onboarded & setupVersion');
    send({ type: 'ob_closed' });

    // control.sock exists with mode 0o600.
    await until(() => fs.existsSync(sockPath), 'control.sock created');
    const st = fs.statSync(sockPath);
    assert.equal(st.mode & 0o777, 0o600, 'control.sock has strict 0600 permissions');

    // status
    const rStatus = await rpc('status', {}, 'st-1');
    assert.equal(rStatus.id, 'st-1');
    assert.equal(rStatus.ok, true);
    assert.equal(rStatus.result.running, true);
    assert.equal(rStatus.result.uiLang, 'pt-BR');
    assert.equal(rStatus.result.voiceMode, 'classic');
    assert.equal(rStatus.result.liveOpen, false);
    assert.equal(rStatus.result.allowActions, false);
    assert.equal(rStatus.result.memoryCount, 0);
    assert.equal(rStatus.result.commitmentsCount, 0);
    assert.ok(Array.isArray(rStatus.result.antigravity?.models), 'status includes antigravity info');

    // speak
    from = out.length;
    const rSpeak = await rpc('speak', { text: 'Olá pelo control.sock!', mood: 'happy' }, 2);
    assert.deepEqual(rSpeak, { id: 2, ok: true, result: { spoken: true, delivered: true, via: 'classic' } });
    const said = await next((m) => m.type === 'ui' && m.msg?.kind === 'say' && m.msg.text === 'Olá pelo control.sock!', 'speak ui say', from);
    assert.equal(said.msg.mood, 'happy');

    // memory_add, memory_list, memory_forget (ambiguous + id + single query)
    const rAdd1 = await rpc('memory_add', { text: 'Prefere café sem açúcar' }, 3);
    assert.equal(rAdd1.ok, true);
    assert.equal(rAdd1.result.count, 1);
    const id1 = rAdd1.result.fact.id;

    const rAdd2 = await rpc('memory_add', { text: 'Prefere café coado' }, 4);
    assert.equal(rAdd2.ok, true);
    assert.equal(rAdd2.result.count, 2);

    const rList = await rpc('memory_list', {}, 5);
    assert.equal(rList.ok, true);
    assert.equal(rList.result.count, 2);

    const rAmb = await rpc('memory_forget', { query: 'café' }, 6);
    assert.equal(rAmb.ok, true);
    assert.equal(rAmb.result.ambiguous, true);
    assert.equal(rAmb.result.removed.length, 0);
    assert.equal(rAmb.result.matches.length, 2);

    const rDel1 = await rpc('memory_forget', { id: id1 }, 7);
    assert.equal(rDel1.ok, true);
    assert.equal(rDel1.result.forgotten.id, id1);
    assert.equal(rDel1.result.count, 1);

    const rDel2 = await rpc('memory_forget', { query: 'café' }, 8);
    assert.equal(rDel2.ok, true);
    assert.equal(rDel2.result.removed.length, 1);
    assert.equal(rDel2.result.count, 0);

    // commitments_add & commitments_list
    const rComAdd = await rpc('commitments_add', { text: 'Revisar PR do Jarvis', due: 'in 2h', repeat: 'daily' }, 9);
    assert.equal(rComAdd.ok, true);
    assert.equal(rComAdd.result.count, 1);
    assert.equal(rComAdd.result.commitment.repeat, 'daily');

    const rComList = await rpc('commitments_list', {}, 10);
    assert.equal(rComList.ok, true);
    assert.equal(rComList.result.count, 1);
    assert.ok(Array.isArray(rComList.result.today) && Array.isArray(rComList.result.later));

    // ask
    const rAsk = await rpc('ask', { prompt: 'Olá Jarvis' }, 11);
    assert.equal(rAsk.ok, true);
    assert.equal(rAsk.result.accepted, true);
    assert.equal(rAsk.result.via, 'classic');

    // unknown method & invalid JSON handled gracefully
    const rUnknown = await rpc('nonexistent_method', {}, 12);
    assert.equal(rUnknown.ok, false);
    assert.match(rUnknown.error, /Unknown method/);

    const rBadJson = await new Promise((res, rej) => {
      const s = net.createConnection(sockPath);
      let rbuf = '';
      s.setEncoding('utf8');
      s.on('error', rej);
      s.on('connect', () => s.write('{bad json\n'));
      s.on('data', (chunk) => {
        rbuf += chunk;
        const idx = rbuf.indexOf('\n');
        if (idx >= 0) { s.end(); res(JSON.parse(rbuf.slice(0, idx))); }
      });
    });
    assert.equal(rBadJson.ok, false);
    assert.match(rBadJson.error, /Invalid JSON/);
  } finally {
    child.stdin.end();
    await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    assert.equal(fs.existsSync(sockPath), false, 'control.sock cleaned up on exit');
    try { fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
}

// ---------- 5. Onboarding loop escape & Eloquence auto-upgrade on startup ----------
{
  const tmpBase = fs.mkdtempSync(path.join('/tmp', 'j-ob-esc-'));
  const dataDir = path.join(tmpBase, 'd');
  const jarvisData = path.join(dataDir, 'Jarvis', 'Data');
  fs.mkdirSync(jarvisData, { recursive: true });
  const settingsPath = path.join(jarvisData, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({
    uiLang: 'pt-BR',
    voiceMode: 'live',
    liveProvider: 'antigravity',
    provider: 'antigravity',
    tts: 'macos',
    macosVoice: 'Shelley (Português (Brasil))',
    onboarded: false,
    onboardStep: 7,
    setupVersion: 0,
  }));

  const env = { ...process.env, HOME: tmpBase, USERPROFILE: tmpBase, JARVIS_DATA_DIR: dataDir };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];

  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [], waiters = [];
  let buf = '', err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      out.push(m);
      for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
    }
  });
  const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
  const next = (pred, what, from = out.length, ms = 15000) => {
    const seen = out.slice(from).find(pred);
    if (seen) return Promise.resolve(seen);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`timed out waiting for ${what}\nstderr:\n${err.slice(-2000)}`)), ms);
      waiters.push({ pred, res: (m) => { clearTimeout(t); res(m); } });
    });
  };
  const until = async (fn, what, ms = 10000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 40)); }
    throw new Error(`timed out waiting for ${what}\nstderr:\n${err.slice(-2000)}`);
  };

  try {
    await next((m) => m.type === 'menu', 'startup menu', 0);
    if (process.platform === 'darwin') {
      await until(() => {
        try {
          const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
          return saved.macosVoice && !isEloquenceVoice(saved.macosVoice);
        } catch { return false; }
      }, 'saved Eloquence macosVoice auto-upgraded to natural voice');
    }
    // Closing onboarding when a brain is already configured marks onboarded: true & setupVersion: 2 without resetting onboardStep to 1.
    send({ type: 'ob_hello' });
    await next((m) => m.type === 'onboard' && m.msg?.kind === 'state', 'ob_hello state');
    send({ type: 'ob_closed' });
    await until(() => {
      try {
        const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        return saved.onboarded === true && saved.setupVersion === 2 && saved.onboardStep !== 1;
      } catch { return false; }
    }, 'ob_closed marks configured user onboarded without resetting onboardStep to 1');
  } finally {
    child.stdin.end();
    await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    try { fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
}

// ---------- 7. Reminders, ink.js cards, errors, limits & whatsnew PT-BR translations ----------
{
  const i18nSrc = fs.readFileSync(new URL('../../../jarvis/i18n.js', import.meta.url), 'utf8');
  const sb = { window: {}, globalThis: {}, localStorage: { getItem: () => null, setItem() {} } };
  sb.globalThis = sb;
  vm.runInNewContext(i18nSrc, sb);
  const { tr, setLang } = sb.window.JarvisI18n;
  setLang('pt-BR', { persist: false });

  assert.equal(tr('reminders'), 'lembretes');
  assert.equal(tr('Today'), 'Hoje');
  assert.equal(tr('Later'), 'Depois');
  assert.equal(tr('Nothing due today'), 'Nada para hoje');
  assert.equal(tr('Nothing on your list yet'), 'Sua lista ainda está vazia');
  assert.equal(tr('done'), 'feito');
  assert.equal(tr('late 14:00'), 'atrasado 14:00');
  assert.equal(tr('+3 more'), '+3 mais');
  assert.equal(tr('+ Add'), '+ Adicionar');
  assert.equal(tr('SOURCES'), 'FONTES');
  assert.equal(tr("Not quite: it's B."), 'Quase: é a B.');
  assert.equal(tr('See score'), 'Ver pontuação');
  assert.equal(tr('Copied to your clipboard'), 'Copiado para a área de transferência');
  assert.equal(tr('What about this?'), 'O que você quer saber sobre isso?');
  assert.equal(tr('I need Screen Recording permission for that.'), 'Preciso da permissão de Gravação de Tela para isso.');
  assert.equal(tr("Can't reach Gemini. Check your internet."), 'Não consegui acessar Gemini. Verifique sua internet.');
  assert.equal(tr('Higher is smarter but slower.'), 'Mais alto é mais inteligente, porém mais lento.');
  assert.equal(tr('Much slower: answers can take a minute.'), 'Bem mais lento: respostas podem levar um minuto.');

  // Every whatsnew.json item ships PT-BR titlePt and textPt alongside EN title/text.
  const wn = JSON.parse(fs.readFileSync(new URL('../../../panel/whatsnew.json', import.meta.url), 'utf8'));
  for (const u of wn.updates) {
    for (const it of u.items) {
      assert.ok(typeof it.titlePt === 'string' && it.titlePt.trim().length > 0, `whatsnew missing titlePt for "${it.title}"`);
      assert.ok(typeof it.textPt === 'string' && it.textPt.trim().length > 0, `whatsnew missing textPt for "${it.title}"`);
    }
  }
}

console.log('i18n tests: passed');
