// Setup guide: Welcome → Permissions → Connect AI → Replies → What I can do → Shortcuts → About you → Find me.
// The Sidekick lives on the left: it drops in on each step, points at what needs doing, cheers when
// something gets done and listens when you test your voice. Talks to the app through Tauri commands;
// opened in a plain browser it runs a simulated preview instead.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const I18N = () => window.JarvisI18n;
  const fmtFb = (s, vars) => (!vars ? String(s ?? '') : String(s ?? '').replace(/\{([a-zA-Z0-9_]+)\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m)));
  const t = (key, fallback, vars) => (I18N() ? I18N().t(key, vars) : fmtFb(fallback ?? key, vars));
  const tr = (s, vars) => (s == null ? '' : I18N() ? I18N().tr(s, vars) : fmtFb(s, vars));
  const uiLang = () => (I18N() ? I18N().getLang() : 'en');
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const invoke = window.__TAURI__?.core?.invoke ?? preview();
  const send = (msg) => invoke('sidecar_send', { msg }).catch(() => {});
  const sfx = (name, arg) => Jarvis.sfx?.play(name, arg);

  // ---------------------------------------------------------------- the Sidekick
  const canvas = $('jarvis'), ctx = canvas.getContext('2d'), quipEl = $('quip'), tailEl = $('quip-tail');
  const HOME = { x: 150, y: 330 };
  let W = innerWidth, H = innerHeight, dpr = 1, K = null, clock = 0, actUntil = 0, poseFn = null;
  const env = {
    w: W, h: H, dpr, t: 0, unit: 330, transparent: true, spawn: { ...HOME },
    safe: { left: 30, right: W - 290, top: 70, bottom: 50 },
    mouse: { x: 0, y: 0, inside: false, active: false }, sleepy: 0, reduced: reduced.matches,
  };
  const sidekick = Jarvis.ditherKit({
    id: 'guide', label: 'Guide', matrix: true, pixel: 1.3, glow: 0.55, speed: 80,
    pal: [[4, 16, 18], [14, 92, 96], [40, 196, 184], [120, 255, 226], [230, 255, 250]],
    // busy: no random acts; pose: whatever the current step wants, except while acting something out.
    // calm while a quip is up: the act keeps its gesture but drops its icon, which would sit on the bubble.
    plugin: (kit) => { K = kit; return { busy: () => true, calm: () => !!quipText && clock < quipUntil, pose: () => (clock < actUntil ? null : poseFn?.(clock) ?? null) }; },
  }).create(env);
  const m = sidekick.mover;
  sidekick.vanish(null, true);

  const POSE = {
    point: (dx, dy) => (t) => ({ arms: 1, tr: [dx, dy + Math.sin(t * 4) * 0.05], tl: [-0.85, 0.5], mouth: 'grin' }),
    think: () => (t) => ({ arms: 1, tl: [-0.08, 0.5 + Math.sin(t * 2) * 0.03], tr: [0.98, 0.34], mouth: Math.sin(t * 0.9) > 0.6 ? 'o' : 'flat', brow: 'raised' }),
    listen: () => (t) => ({ arms: 1, tr: [0.98 + Math.sin(t * 7) * 0.04 * voice.level, -0.42 - voice.level * 0.1], tl: [-0.62, 0.88], oy: -voice.level * 3, mouth: 'flat', brow: 'raised' }),
    wait: () => (t) => ({ arms: 0.7, tl: [-0.45, 0.95 + Math.sin(t * 2.2) * 0.03], tr: [0.45, 0.95 - Math.sin(t * 2.2) * 0.03], mouth: 'flat' }),
  };
  const ACT_SECS = { hype: 2.8, upset: 3.4, wave: 3.1, remind: 3.1, motivate: 3.1 };
  function act(name) {
    if (!K) return;
    K.startAct(name);
    actUntil = clock + (ACT_SECS[name] ?? 3) + (sidekick.hidden ? 0.8 : 0);
  }
  function moveTo(x, y) {
    y = clamp(y, 150, H - 100);
    m.anchor = { x, y, r: 6 };
    if (!sidekick.hidden) m.goTo(x, y);
  }
  // Swap in for a new step: leave the old spot with the step's exit, arrive with its entrance.
  const OUT = { materialize: 'crt', crt: 'materialize', drop: 'materialize' };
  let entering = 0;
  async function enter(variant, y = HOME.y) {
    const my = ++entering;
    y = clamp(y, 150, H - 100);
    m.anchor = { x: HOME.x, y, r: 6 };
    if (!sidekick.hidden && !reduced.matches) {
      sidekick.vanish(OUT[variant]);
      await wait(620);
      if (my !== entering) return;
    } else if (!sidekick.hidden) sidekick.vanish(null, true);
    sidekick.appear(reduced.matches ? 'crt' : variant, HOME.x, y);
  }

  // Short speech bubble above the head, typed out with the Sidekick's voice blips.
  let quipText = '', quipShown = 0, quipUntil = 0;
  function quip(text, secs = 2.4) {
    const out = tr(text);
    quipText = out; quipShown = 0; quipUntil = clock + secs + out.length * 0.035;
    quipEl.textContent = '';
    quipEl.classList.add('on');
    sfx('pop');
  }

  let last = performance.now();
  function frame(now) {
    const dt = Math.min(1 / 30, (now - last) / 1000);
    last = now; clock += dt; env.t += dt; env.reduced = reduced.matches;
    // Eyes follow the cursor; when it's outside the window, they rest on the panel instead of wandering.
    // While the drawing demo runs, they watch its cursor instead.
    if (!env.mouse.active) Object.assign(env.mouse, { ...(penDemo.eye ?? { x: 520, y: m.y - 20 }), inside: true, active: true, idle: true });
    sidekick.update(dt, env);
    if (env.mouse.idle) Object.assign(env.mouse, { active: false, idle: false });
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.save(); sidekick.draw(ctx, env); ctx.restore();
    if (quipText) {
      if (quipShown < quipText.length) {
        const before = Math.floor(quipShown);
        quipShown = Math.min(quipText.length, quipShown + dt * 42);
        const n = Math.floor(quipShown);
        if (n !== before) {
          quipEl.textContent = quipText.slice(0, n);
          if (n % 3 === 0 && /\w/.test(quipText[n - 1])) sfx('blip', 0.9 + Math.random() * 0.3);
        }
      }
      if (clock > quipUntil) { quipEl.classList.remove('on'); if (clock > quipUntil + 0.3) quipText = ''; }
      // Bubble sits just above the head; the stepped tail hangs from it, pointing at the Sidekick.
      const qx = clamp(m.x, 125, W - 125), qy = m.y - (K?.R ?? 50) * 1.45 - 6;
      quipEl.style.left = `${qx}px`; quipEl.style.top = `${qy}px`;
      tailEl.style.left = `${clamp(m.x, qx - 100, qx + 100)}px`; tailEl.style.top = `${qy - 0.5}px`;
    }
    voice.drawMeter(dt);
    penDemo.draw(dt);
    requestAnimationFrame(frame);
  }
  function resize() {
    W = innerWidth; H = innerHeight; dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    Object.assign(env, { w: W, h: H, dpr });
    env.safe.right = W - 290;
    sidekick.resize(env);
  }
  addEventListener('resize', resize);
  addEventListener('pointermove', (e) => { Object.assign(env.mouse, { x: e.clientX, y: e.clientY, inside: true, active: true }); }, { passive: true });
  document.addEventListener('mouseleave', () => { env.mouse.active = false; });
  resize();
  requestAnimationFrame(frame);

  // ---------------------------------------------------------------- shared bits
  let state = null, cur = -1;
  const led = (mode = 'on') => el('i', { className: `led ${mode}`, ariaHidden: 'true' });
  const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.filter((k) => k != null)); return n; };
  const okMark = (label) => el('span', { className: 'status' }, led(), tr(label));
  // An error row: the line as the app worded it and, when it has more to tell than fits (copy), a link that puts
  // the full error on the clipboard to send with a report. The link says how copying went.
  let copyLink = null;
  function showError(id, text, copy = false) {
    const e = $(id), msg = tr(text);
    const link = copy ? el('button', { className: 'link', type: 'button', textContent: t('general.copyDetails', 'Copy details'), onclick: () => { copyLink = link; send({ type: 'copy_problem' }); } }) : null;
    e.replaceChildren(el('span', { textContent: msg, title: msg }), ...(link ? [link] : []));
    e.removeAttribute('title'); e.hidden = false;
  }
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const CHEERS = ['Got it!', 'Nice!', 'Perfect.', 'Yes!'];
  const isMac = () => state?.platform === 'darwin';
  const isLinux = () => state?.platform === 'linux';
  // Wayland: no app may hold shortcuts, so these are the commands to bind in the desktop's settings (else null).
  const bind = () => state?.bind ?? null;
  const thisPC = () => tr(isLinux() ? 'this computer' : 'this PC');
  // Ask About an Area and circling while talking: macOS and Windows (the sidecar says which this computer has).
  const canSnap = () => state?.snap ?? isMac();
  const canCircle = () => state?.circle ?? isMac();
  const MODE = new URLSearchParams(location.search).get('mode');
  const at = (name) => STEPS[cur]?.name === name;

  // Keycaps for shortcuts: Apple's symbols and order on a Mac, the key names on Windows and Linux.
  const MAC_MOD = { control: '⌃', option: '⌥', shift: '⇧', command: '⌘' };
  const PC_MOD = { control: 'Ctrl', option: 'Alt', shift: 'Shift', command: 'Win' };
  const LINUX_MOD = { ...PC_MOD, command: 'Super' };
  const MOD = new Proxy({}, { get: (_, k) => (isMac() ? MAC_MOD : isLinux() ? LINUX_MOD : PC_MOD)[k] });
  const ORDER = ['control', 'option', 'shift', 'command'];
  const ACC_MOD = { Control: 'control', Alt: 'option', Shift: 'shift', Command: 'command' };
  const keyLabel = (code) => code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Arrow/, '') .replace('Backquote', '`').replace('Minus', '-').replace('Equal', '=').replace('BracketLeft', '[').replace('BracketRight', ']').replace('Backslash', '\\').replace('Semicolon', ';').replace('Quote', "'").replace('Comma', ',').replace('Period', '.').replace('Slash', '/');
  const capsFor = (mods, key) => [...[...mods].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)).map((x) => MOD[x]), ...(key ? [keyLabel(key)] : [])];
  const accelCaps = (accel) => { const parts = accel.split('+'); return capsFor(parts.slice(0, -1).map((p) => ACC_MOD[p]), parts.at(-1)); };
  const TRAY_SVG = '<svg class="trayicon" viewBox="0 0 36 36" aria-hidden="true" fill="currentColor"><rect x="30" y="3" width="2" height="2"/><rect x="27" y="6" width="2" height="2"/><rect x="30" y="6" width="2" height="2"/><rect x="33" y="6" width="2" height="2"/><rect x="30" y="9" width="2" height="2"/><rect x="6" y="12" width="2" height="2"/><rect x="9" y="12" width="2" height="2"/><rect x="12" y="12" width="2" height="2"/><rect x="15" y="12" width="2" height="2"/><rect x="3" y="15" width="2" height="2"/><rect x="6" y="15" width="2" height="2"/><rect x="9" y="15" width="2" height="2"/><rect x="12" y="15" width="2" height="2"/><rect x="15" y="15" width="2" height="2"/><rect x="18" y="15" width="2" height="2"/><rect x="0" y="18" width="2" height="2"/><rect x="3" y="18" width="2" height="2"/><rect x="9" y="18" width="2" height="2"/><rect x="12" y="18" width="2" height="2"/><rect x="18" y="18" width="2" height="2"/><rect x="21" y="18" width="2" height="2"/><rect x="0" y="21" width="2" height="2"/><rect x="3" y="21" width="2" height="2"/><rect x="9" y="21" width="2" height="2"/><rect x="12" y="21" width="2" height="2"/><rect x="18" y="21" width="2" height="2"/><rect x="21" y="21" width="2" height="2"/><rect x="0" y="24" width="2" height="2"/><rect x="3" y="24" width="2" height="2"/><rect x="6" y="24" width="2" height="2"/><rect x="9" y="24" width="2" height="2"/><rect x="12" y="24" width="2" height="2"/><rect x="15" y="24" width="2" height="2"/><rect x="18" y="24" width="2" height="2"/><rect x="21" y="24" width="2" height="2"/><rect x="3" y="27" width="2" height="2"/><rect x="6" y="27" width="2" height="2"/><rect x="9" y="27" width="2" height="2"/><rect x="12" y="27" width="2" height="2"/><rect x="15" y="27" width="2" height="2"/><rect x="18" y="27" width="2" height="2"/><rect x="6" y="30" width="2" height="2"/><rect x="9" y="30" width="2" height="2"/><rect x="12" y="30" width="2" height="2"/><rect x="15" y="30" width="2" height="2"/></svg>';
  const capsEl = (caps) => { const s = el('span', { className: 'caps' }); for (const c of caps) s.append(el('kbd', { className: 'px cap', textContent: c })); return s; };
  const fillCaps = (node, caps) => { node.replaceChildren(...caps.map((c) => el('kbd', { className: 'px cap', textContent: c }))); };

  // ---------------------------------------------------------------- step 1: permissions
  const perms = {
    sys: { mic: 'unknown', speech: 'granted', speechNeeded: false, screen: 'unknown', accessibility: 'unknown' },
    files: { Desktop: 'unknown', Documents: 'unknown', Downloads: 'unknown' },
    asked: {}, waiting: null, resetting: null, poll: null, since: 0, seen: new Set(), guiding: null,
    // Screen Recording only turns green after one test screenshot works: idle → checking → ok | failed.
    shot: 'idle',
    rows() {
      // Windows: nothing to grant, but voice needs its speech model (downloaded once) and an unblocked mic.
      if (!isMac()) {
        const vm = state?.voiceModel;
        if (!state?.voice || !vm) return [];
        const pt = uiLang() === 'pt-BR';
        return [
          { id: 'mic', title: t('perm.mic', 'Microphone'), desc: this.sys.input === false ? t('perm.micNoInput', 'No microphone found yet. Plug one in.') : t('perm.micDesc', 'So you can talk to me.'), pane: 'privacy-microphone' },
          { id: 'voice', title: tr('My voice'), desc: vm.status === 'error' ? tr(vm.error) : vm.status === 'downloading' ? (pt ? `Baixando ${vm.size}. Você pode continuar.` : `Downloading ${vm.size}. You can keep going.`) : vm.status === 'ready' ? (pt ? `A fala fica em ${thisPC()}.` : `Speech stays on ${thisPC()}.`) : (pt ? `Download único, ${vm.size}. A fala fica neste PC.` : `One-time download, ${vm.size}. Speech stays on this PC.`) },
        ];
      }
      return [
        { id: 'mic', title: t('perm.mic', 'Microphone'), desc: t('perm.micDesc', 'So you can talk to me.'), pane: 'Privacy_Microphone' },
        ...(this.sys.speechNeeded ? [{ id: 'speech', title: t('perm.speech', 'Speech recognition'), desc: t('perm.speechDesc', 'Turns your voice into text.'), pane: 'Privacy_SpeechRecognition' }] : []),
        { id: 'screen', title: t('perm.screen', 'Screen recording'), pane: 'Privacy_ScreenCapture', bad: this.shot === 'failed',
          desc: this.shot === 'failed' ? tr("Can't see yet. Reopen me.") : this.shot === 'checking' ? tr('Taking one test screenshot.') : tr('So I can see your screen.') },
        { id: 'accessibility', title: t('perm.accessibility', 'Control apps'), desc: tr('Fill in forms and click for you.'), pane: 'Privacy_Accessibility' },
        { id: 'files', title: t('perm.files', 'Your files'), desc: t('perm.filesDesc', 'Desktop, Documents, Downloads.'), pane: 'Privacy_FilesAndFolders' },
      ];
    },
    status(id) {
      if (id === 'files') {
        const v = Object.values(this.files);
        return v.every((s) => s === 'granted') ? 'granted' : v.some((s) => s === 'denied') ? 'denied' : 'unknown';
      }
      if (id === 'voice') return state?.voiceModel?.status === 'ready' ? 'granted' : 'unknown';
      if (id === 'screen' && this.sys.screen === 'granted') return this.shot === 'ok' ? 'granted' : 'unknown';
      return this.sys[id] ?? 'unknown';
    },
    // A voice download that's under way counts: it carries on after the guide closes.
    done() { return this.rows().every((r) => this.status(r.id) === 'granted' || (r.id === 'voice' && state.voiceModel.status === 'downloading')); },
    async allow(r) {
      if (r.id === 'voice') { send({ type: 'ob_voice_model' }); act('hype'); quip('Downloading! Keep going', 3); return; }
      this.waiting = r.id; this.asked[r.id] = true; this.render();
      poseFn = POSE.point(1.7, -0.1);
      if (r.id === 'files') { quip('Click OK when it asks!'); send({ type: 'ob_files', request: true }); return; }
      if (r.id === 'screen' || r.id === 'accessibility') {
        // Register Jarvis.app (com.erictech.jarvis) via macOS's native API (CGRequestScreenCaptureAccess /
        // AXIsProcessTrustedWithOptions) BEFORE opening System Settings + the floating drag guide.
        const res = await invoke('perm_request', { kind: r.id }).catch(() => null);
        this.apply(res);
        if (this.waiting === r.id) this.waiting = null;
        if (this.status(r.id) !== 'granted' && !(r.id === 'screen' && this.sys.screen === 'granted')) {
          this.openSettings(r);
          quip('Drag me into the list!', 5);
        }
        this.render();
        return;
      }
      quip('Click Allow when it asks!');
      const res = await invoke('perm_request', { kind: r.id });
      this.apply(res);
      if (this.waiting === r.id) this.waiting = null;
      this.render();
      // macOS hands focus back to whatever app was in front before its dialog, burying the guide.
      invoke('focus_guide').catch(() => {});
    },
    async reset(r) {
      if (!isMac() || (r.id !== 'screen' && r.id !== 'accessibility') || this.resetting === r.id) return;
      this.resetting = r.id;
      this.asked[r.id] = true;
      if (r.id === 'screen') this.shot = 'idle';
      this.render();
      poseFn = POSE.point(1.7, -0.1);
      try {
        await invoke('perm_reset', { kind: r.id }).catch(() => null);
        this.openSettings(r);
        quip('Reset! Enable Jarvis in Settings', 5);
        const st = await invoke('perm_status').catch(() => null);
        this.apply(st);
      } finally {
        if (this.resetting === r.id) this.resetting = null;
        this.render();
      }
    },
    // Drag-me-in panel under System Settings (macOS), for the pane that's being switched on.
    guide(kind) { this.guiding = kind; invoke('perm_guide', { kind, lang: uiLang() }).catch(() => {}); },
    unguide() { if (!this.guiding) return; this.guiding = null; invoke('perm_guide', { kind: null }).catch(() => {}); },
    openSettings(r) { invoke('open_settings', { pane: r.pane }); if (r.id === 'screen' || r.id === 'accessibility') this.guide(r.id); },
    apply(res) {
      if (!res || res.unsupported || res.error) return;
      for (const k of ['mic', 'speech', 'screen', 'accessibility']) if (res[k]) this.sys[k] = res[k];
      this.sys.speechNeeded = !!res.speechNeeded;
      if (typeof res.input === 'boolean') this.sys.input = res.input;
      this.checkShot();
    },
    async checkShot() {
      if (!isMac() || this.shot !== 'idle' || this.sys.screen !== 'granted') return;
      this.shot = 'checking'; this.render();
      const res = await invoke('screen_check').catch(() => null);
      this.shot = res?.seen || res?.unsupported ? 'ok' : 'failed';
      if (this.shot === 'failed' && at('perms')) { act('upset'); quip('Switch me on, then Reopen', 5); }
      this.render();
    },
    applyFiles(status) {
      this.files = { ...this.files, ...status };
      if (this.waiting === 'files') { this.waiting = null; invoke('focus_guide').catch(() => {}); }
    },
    render() {
      const list = $('perm-rows');
      const rows = this.rows();
      $('perm-lead').textContent = isMac() ? t('ob.perms.leadMac', 'Only used when you ask me something.') : rows.length ? t('ob.perms.leadOther', 'One download so I can hear you. Your voice never leaves {pc}.', { pc: thisPC() }) : t('ob.perms.leadNone', 'Nothing to allow here. Just one choice below.');
      const firstPending = rows.find((r) => this.status(r.id) !== 'granted');
      list.replaceChildren(...rows.map((r) => {
        const st = this.status(r.id);
        const canReset = isMac() && (r.id === 'screen' || r.id === 'accessibility');
        const mkReset = () => {
          const b = el('button', {
            className: 'px btn ghost',
            type: 'button',
            disabled: this.resetting === r.id,
            textContent: this.resetting === r.id ? t('perm.resetting', 'Resetting…') : t('perm.reset', 'Reset'),
            title: t('perm.resetTip', 'Clear stale macOS permission entry and request it again.'),
            onclick: () => this.reset(r),
          });
          b.setAttribute('data-perm-reset', r.id);
          b.setAttribute('aria-label', t('perm.resetAria', 'Reset macOS permission for {what}', { what: r.title }));
          return b;
        };
        let side;
        if (r.id === 'voice' && st === 'granted') side = okMark(t('status.ready', 'Ready'));
        else if (r.id === 'voice' && state.voiceModel.status === 'downloading') side = dlMeter(state.voiceModel);
        else if (r.id === 'voice') side = el('button', { className: `px btn ${state.voiceModel.status === 'error' ? 'ghost' : 'primary'}`, type: 'button', textContent: state.voiceModel.status === 'error' ? t('ob.perms.retry', 'Retry') : t('ob.perms.download', 'Download'), onclick: () => this.allow(r) });
        else if (r.id === 'screen' && this.shot === 'checking') side = el('span', { className: 'waiting', textContent: t('perm.checking', 'Checking…') });
        else if (this.resetting === r.id) side = el('span', { className: 'waiting', textContent: t('perm.resetting', 'Resetting…') });
        else if (r.id === 'screen' && this.shot === 'failed') side = el('span', { className: 'pair' },
          mkReset(),
          el('button', { className: 'px btn ghost', type: 'button', textContent: t('perm.reopen', 'Reopen'), onclick: () => { quip('Be right back!'); setTimeout(() => invoke('relaunch'), 400); } }),
          el('button', { className: 'px btn primary', type: 'button', textContent: t('ob.perms.tryAgain', 'Try again'), onclick: () => { this.shot = 'idle'; this.checkShot(); } }));
        else if (st === 'granted') side = okMark(this.asked[r.id] || !isMac() ? t('perm.granted', 'Allowed') : t('perm.alreadyGranted', 'Already allowed'));
        else if (this.waiting === r.id) side = el('span', { className: 'waiting', textContent: t('perm.waitingYou', 'Waiting for you…') });
        else if (r.id === 'screen' && this.asked.screen) side = el('span', { className: 'pair' },
          mkReset(),
          el('button', { className: 'px btn ghost', type: 'button', textContent: t('perm.settings', 'Settings'), onclick: () => { this.openSettings(r); quip('Switch on Jarvis'); } }),
          el('button', { className: 'px btn primary', type: 'button', textContent: t('perm.reopen', 'Reopen'), onclick: () => { quip('Be right back!'); setTimeout(() => invoke('relaunch'), 400); } }));
        else if (st === 'denied' || this.asked[r.id]) {
          const setBtn = el('button', { className: 'px btn ghost', type: 'button', textContent: t('perm.openSettings', 'Open Settings'), onclick: () => { this.openSettings(r); quip(isMac() ? 'Switch Jarvis on!' : 'Turn on desktop apps!', 4); } });
          side = canReset ? el('span', { className: 'pair' }, mkReset(), setBtn) : setBtn;
        }
        else if (!isMac()) side = el('span', { className: 'waiting', textContent: t('perm.checking', 'Checking…') });
        else {
          const allowBtn = el('button', { className: 'px btn primary', type: 'button', textContent: t('perm.allow', 'Allow'), onclick: () => this.allow(r) });
          allowBtn.setAttribute('data-perm-allow', r.id);
          side = canReset ? el('span', { className: 'pair' }, mkReset(), allowBtn) : allowBtn;
        }
        const li = el('li', { className: `px row${st === 'granted' ? ' granted' : r === firstPending ? ' focus' : ''}`, id: `perm-${r.id}` },
          el('div', {}, el('h2', { textContent: r.title }), el('p', { textContent: r.desc, title: r.desc, className: r.bad || (r.id === 'voice' && state.voiceModel.status === 'error') ? 'bad' : '' })), side);
        return li;
      }));
      // Not an OS permission, but the agent's other half: settle it here too.
      const sw = el('button', { className: 'px switch', type: 'button', role: 'switch' });
      sw.setAttribute('aria-checked', String(!!state?.actions));
      sw.setAttribute('aria-label', t('ob.perms.editTitle', 'Edit files and run commands'));
      sw.onclick = () => { const on = sw.getAttribute('aria-checked') !== 'true'; sw.setAttribute('aria-checked', String(on)); send({ type: 'set_actions', on }); if (on) { act('hype'); quip("I'll be careful!"); } };
      list.append(el('li', { className: 'px row' },
        el('div', {}, el('h2', { textContent: t('ob.perms.editTitle', 'Edit files and run commands') }), el('p', { textContent: t('ob.perms.editDesc', 'Off: I can look, never change.') })), sw));
      // Only an installed copy can start at login, so the row is hidden otherwise (login is null).
      if (state?.login != null) {
        const ls = el('button', { className: 'px switch', type: 'button', role: 'switch' });
        ls.setAttribute('aria-checked', String(!!state.login));
        ls.setAttribute('aria-label', t('ob.perms.loginTitle', 'Open at login'));
        ls.onclick = () => { const on = ls.getAttribute('aria-checked') !== 'true'; ls.setAttribute('aria-checked', String(on)); send({ type: 'set_login', on }); if (on) quip("See you every morning!"); };
        list.append(el('li', { className: 'px row' },
          el('div', {}, el('h2', { textContent: t('ob.perms.loginTitle', 'Open at login') }), el('p', { textContent: t('ob.perms.loginDesc', 'Start with your computer.') })), ls));
      }

      let tccHint = $('perm-tcc-hint');
      if (!tccHint && list.parentElement) {
        tccHint = el('p', { className: 'note', id: 'perm-tcc-hint' });
        list.parentElement.insertBefore(tccHint, list.nextSibling);
      }
      if (tccHint) {
        tccHint.hidden = !isMac();
        tccHint.textContent = t('perm.staleTccHint', 'Already enabled in Settings and still blocked? Click Reset (or remove Jarvis with the − button and add it again) and reopen the app.');
      }

      if (this.guiding && this.status(this.guiding) === 'granted') this.unguide();

      const screenStuck = isMac() && this.asked.screen && this.status('screen') !== 'granted';
      if (screenStuck && !this.hinted && this.waiting !== 'screen') { this.hinted = true; setTimeout(() => at('perms') && quip('Switched me on? Hit Reopen', 5), 6000); }

      // Cheer for anything that just turned green.
      for (const r of rows) {
        const g = this.status(r.id) === 'granted';
        if (g && !this.seen.has(r.id)) { this.seen.add(r.id); if (at('perms') && this.since && clock - this.since > 0.8) { act('hype'); quip(pick(CHEERS)); } }
      }
      if (at('perms')) {
        if (firstPending && this.waiting == null) { poseFn = POSE.point(1.7, -0.1); aim($(`perm-${firstPending.id}`)); }
        else if (!firstPending) { poseFn = null; moveTo(HOME.x, HOME.y); }
      }
      nav();
    },
    enter() {
      perms.since = clock;
      // Allow was tapped in an earlier run: the folders can be read (no prompt), so check them now.
      if (state?.filesAsked) perms.asked.files = true;
      for (const r of perms.rows()) if (perms.status(r.id) === 'granted') perms.seen.add(r.id);
      perms.render();
      // Hint after the first status check, so it matches what's actually left to allow.
      setTimeout(() => {
        if (!at('perms')) return;
        const left = perms.rows().filter((r) => perms.status(r.id) !== 'granted').length;
        if (!isMac()) quip(left === 0 ? 'Already sorted!' : perms.status('mic') === 'denied' ? 'Unblock the mic' : 'Grab my voice!');
        else quip(left === 0 ? 'Already sorted!' : left === 1 ? 'Just one to allow' : 'Tap Allow on each one');
      }, 900);
      const tick = async () => {
        perms.apply(await invoke('perm_status'));
        // Probe folders only after Allow was tapped (now or in an earlier run): the first read is the permission prompt.
        if (perms.asked.files) send({ type: 'ob_files', request: false });
        perms.render();
      };
      tick();
      perms.poll = setInterval(tick, 1500);
    },
    leave() { clearInterval(perms.poll); perms.poll = null; poseFn = null; perms.unguide(); },
    // Download progress updates the meter in place; rebuilding the rows would steal keyboard focus.
    progress() {
      const meter = document.querySelector('#perm-voice .dl');
      if (meter && state.voiceModel.status === 'downloading') fillMeter(meter, state.voiceModel);
      else this.render();
    },
  };
  // Download meter: ten LED segments like the step bar. The percentage is for sighted users; screen
  // readers get the progressbar value, so the live list isn't re-announced on every tick.
  const pctOf = (vm) => Math.min(100, Math.floor((vm.done / (vm.total || 1)) * 100));
  function fillMeter(meter, vm) {
    const pct = pctOf(vm);
    [...meter.children].forEach((seg, i) => seg.classList.toggle('on', i < Math.round(pct / 10)));
    meter.setAttribute('aria-valuenow', String(pct));
    meter.nextElementSibling.textContent = `${pct}%`;
  }
  function dlMeter(vm) {
    const meter = el('span', { className: 'dl', role: 'progressbar' }, ...Array.from({ length: 10 }, () => el('i')));
    meter.setAttribute('aria-label', 'Voice download');
    meter.setAttribute('aria-valuemin', '0'); meter.setAttribute('aria-valuemax', '100');
    const wrap = el('span', { className: 'dl-wrap' }, meter, el('span', { className: 'waiting dl-pct', ariaHidden: 'true' }));
    fillMeter(meter, vm);
    return wrap;
  }
  // Line the Sidekick up with a row so it points right at it.
  function aim(node) {
    if (!node) return;
    const r = node.getBoundingClientRect();
    moveTo(HOME.x, r.top + r.height / 2 + 6);
  }

  // ---------------------------------------------------------------- step 2: connect AI
  // First the version: Classic (type or talk, any brain) or Live (a Gemini Live call, so it needs a Gemini key). The pick
  // is saved as the voice mode (ob_voicemode). Live shows the Gemini key field straight away. Classic shows the sign-in
  // cards: Claude, ChatGPT, and Gemini, which has no sign-in, so its card opens the Gemini key field.
  // Sign-in cards, or (Use an API key instead) a card per key provider with a field for its key. A sign-in can
  // always be cancelled (click its card again) or swapped for another (click that one), and gives up after
  // 3 minutes, so a browser tab closed halfway never leaves it stuck on "Waiting".
  const LOGIN_MS = 3 * 60_000;
  const ai = {
    busy: null, loginId: null, status: '', timer: null, mode: 'signin', key: null, keyBusy: null,
    agyModel: null, agyBusy: false, liveProvPick: null,
    version: null, // 'classic' | 'live' once picked here; until then the saved voice mode
    ver: () => ai.version ?? (state?.voiceMode === 'live' ? 'live' : 'classic'),
    geminiKeyOn: () => !!state?.geminiKey || !!(state?.apikey ?? []).find((p) => p.id === 'gemini')?.connected,
    liveProv() {
      if (ai.liveProvPick) return ai.liveProvPick;
      if (!state?.antigravity) return 'apikey';
      if (state.liveProvider === 'antigravity' || state.liveProvider === 'apikey') return state.liveProvider;
      return state.antigravity.ok && !ai.geminiKeyOn() ? 'antigravity' : 'apikey';
    },
    liveAgyReady: () => ai.liveProv() === 'antigravity' && !!state?.antigravity?.ok,
    // Live speaks through local Antigravity ($0 API) or a Gemini API key (its own voice key or the AI's Gemini key).
    geminiOn: () => (ai.liveProv() === 'antigravity' ? !!state?.antigravity?.ok : ai.geminiKeyOn()),
    agyActive: () => !!(state?.antigravity?.ok && (state?.provider === 'antigravity' || state?.connected?.providerId === 'antigravity')),
    agyModels() {
      const list = state?.antigravity?.models ?? [];
      return [...list.filter((m) => /^gemini-/i.test(m.id)), ...list.filter((m) => !/^gemini-/i.test(m.id))];
    },
    ready: () => (ai.ver() === 'live' ? ai.geminiOn() : !!state?.connected),
    render() {
      const live = ai.ver() === 'live';
      if (live) ai.key = 'gemini';
      const ag = state?.antigravity ?? null, agOk = !!ag?.ok, agOn = ai.agyActive();
      const liveProv = ai.liveProv(), showLiveProviders = live && !!ag, liveAgy = showLiveProviders && liveProv === 'antigravity';
      const kept = $('ai-version').contains(document.activeElement); // a re-render keeps keyboard focus on the pick
      $('ai-version').replaceChildren(...[['classic', 'Classic', 'Type or talk, any AI you have'], ['live', 'Live', 'Talk out loud in real time, uses Gemini']].map(([id, name, sub]) => {
        const checked = ai.ver() === id;
        const b = el('button', { className: 'px prov', type: 'button', role: 'radio', tabIndex: checked ? 0 : -1 },
          el('span', { textContent: tr(name) }), led(checked ? 'on' : ''), el('small', { textContent: tr(sub) }));
        b.setAttribute('aria-checked', String(checked));
        b.onclick = () => ai.pickVersion(id);
        return b;
      }));
      if (kept) $('ai-version').querySelector('[aria-checked="true"]')?.focus({ preventScroll: true });
      $('ai-lead').textContent = live
        ? (liveAgy
          ? (agOk ? t('ob.ai.leadLiveAgy', 'Live mode uses your local Antigravity (agy /voice live) on your AI Ultra plan — no API key, $0 API cost.') : t('ob.ai.leadLiveAgyOffline', 'Sign in to your local Antigravity CLI to use Gemini Live with $0 API cost, or switch to an AI Studio API key.'))
          : (ai.geminiKeyOn() ? t('ob.ai.leadLiveOn', "Live talks through Gemini. Your Gemini key is connected, you're set.") : t('ob.ai.leadLiveOff', 'Paste your Google AI Studio API key to use Gemini Live directly (or choose Antigravity Local for $0 API).')))
        : ai.mode === 'key' ? t('ob.ai.leadKey', 'Pick where your key is from, then paste it.')
        : agOk ? t('ob.ai.leadAntigravity', 'Use your local Antigravity Gemini ($0 API cost) in one click, or sign in with another AI account.')
        : t('ob.ai.leadSignin', "Sign in with an AI account you have. Using GG Coder? You're already in.");
      const keptLive = $('live-providers').contains(document.activeElement);
      $('live-providers').hidden = !showLiveProviders;
      if (showLiveProviders) {
        const agySub = agOk
          ? (ag.version ? t('ob.ai.liveAgySubVer', 'Connected ✓ · Gemini Live via interactive terminal (agy v{version}) · AI Ultra plan · $0 API', { version: ag.version }) : t('ob.ai.liveAgySub', 'Connected ✓ · Gemini Live via interactive terminal (agy) · AI Ultra plan · $0 API'))
          : (ag.reason ? tr(ag.reason) : t('ob.ai.agyNotReady', 'Not connected'));
        const agyBtn = el('button', {
          className: `px prov live-prov${liveAgy && agOk ? ' on' : ''}${ai.agyBusy ? ' busy' : ''}`,
          type: 'button', role: 'radio', id: 'live-prov-antigravity', tabIndex: liveAgy ? 0 : -1,
        },
        el('span', { className: 'agy-head' },
          el('span', { textContent: t('ob.ai.liveAgyCardTitle', 'Antigravity Local') }),
          el('span', { className: 'agy-badge', textContent: t('ob.ai.liveAgyCardBadge', '$0 API') })),
        led(agOk ? 'on' : ai.agyBusy ? 'busy' : ''),
        el('small', { textContent: agySub }));
        agyBtn.setAttribute('aria-checked', String(liveAgy));
        agyBtn.onclick = () => ai.pickLiveProvider('antigravity');
        const keyOn = ai.geminiKeyOn(), keyBusy = ai.keyBusy === 'gemini';
        const keyBtn = el('button', {
          className: `px prov live-prov${!liveAgy && keyOn ? ' on' : ''}${keyBusy ? ' busy' : ''}`,
          type: 'button', role: 'radio', id: 'live-prov-apikey', tabIndex: !liveAgy ? 0 : -1,
        },
        el('span', { textContent: t('ob.ai.liveApiKeyCardTitle', 'AI Studio API key') }),
        led(keyOn ? 'on' : keyBusy ? 'busy' : ''),
        el('small', { textContent: keyBusy ? tr('Checking the key…') : keyOn ? t('model.connected', 'Connected') : t('ob.ai.liveApiKeySub', 'Google AI Studio · 30 Gemini voices') }));
        keyBtn.setAttribute('aria-checked', String(!liveAgy));
        keyBtn.onclick = () => ai.pickLiveProvider('apikey');
        $('live-providers').replaceChildren(agyBtn, keyBtn);
        if (keptLive) $('live-providers').querySelector('[aria-checked="true"]')?.focus({ preventScroll: true });
      }
      $('providers').hidden = live || ai.mode !== 'signin';
      $('key-providers').hidden = live || ai.mode !== 'key';
      $('key-toggle').hidden = live;
      $('key-toggle').textContent = ai.mode === 'key' ? t('ob.ai.useSignin', 'Sign in instead') : t('ob.ai.useKey', 'Use an API key instead');
      const gem = (state?.apikey ?? []).find((p) => p.id === 'gemini');
      $('providers').replaceChildren(
        ...(ag ? [ai.antigravityCard(ag)] : []),
        ...(state?.oauth ?? []).map((p) => {
          const busy = ai.busy === p.id;
          const b = el('button', { className: `px prov${p.connected ? ' on' : ''}${busy ? ' busy' : ''}`, type: 'button' },
            el('span', { textContent: p.name }), led(p.connected ? 'on' : busy ? 'busy' : ''),
            el('small', { textContent: busy ? ai.waitText() : p.connected ? t('model.connected', 'Connected') : p.company }));
          if (busy) b.setAttribute('aria-label', `${p.name}: ${ai.waitText()}`);
          b.onclick = () => (busy ? ai.cancel() : ai.login(p));
          return b;
        }),
        ...(gem ? [ai.geminiCard(gem)] : []),
      );
      const agModels = ai.agyModels();
      const showAgyModels = !live && ai.mode === 'signin' && agOk && agModels.length > 0;
      $('agy-model-row').hidden = !showAgyModels;
      if (showAgyModels) {
        const listSig = JSON.stringify(agModels);
        if ($('agy-model').dataset.list !== listSig) {
          $('agy-model').dataset.list = listSig;
          $('agy-model').replaceChildren(...agModels.map((m) => el('option', { value: m.id, textContent: m.name })));
        }
        const picked = (agOn && state?.model && agModels.some((m) => m.id === state.model))
          ? state.model
          : (ai.agyModel && agModels.some((m) => m.id === ai.agyModel))
            ? ai.agyModel
            : (ag.defaultModel && agModels.some((m) => m.id === ag.defaultModel))
              ? ag.defaultModel
              : agModels[0].id;
        ai.agyModel = picked;
        $('agy-model').value = picked;
      }
      $('agy-offline').hidden = !ag || agOk || !(live ? liveAgy : ai.mode === 'signin');
      $('key-providers').replaceChildren(...(state?.apikey ?? []).map((p) => {
        const busy = ai.keyBusy === p.id;
        // One line each, so fourteen fit with the key field under them: the light says Connected (and the field's label).
        const b = el('button', { className: `px prov${p.connected ? ' on' : ''}${busy ? ' busy' : ''}`, type: 'button', title: p.connected ? `${p.name}: ${t('model.connected', 'Connected')}` : '' },
          el('span', { textContent: p.name }), led(p.connected ? 'on' : busy ? 'busy' : ''));
        b.setAttribute('aria-label', `${p.name}${busy ? `, ${tr('Checking the key…')}` : p.connected ? `, ${t('model.connected', 'Connected')}` : ''}`);
        b.setAttribute('aria-pressed', String(ai.key === p.id));
        b.onclick = () => ai.pickKey(p);
        return b;
      }));
      const k = (state?.apikey ?? []).find((p) => p.id === ai.key);
      // The key field: Live's Gemini key (only when AI Studio key provider is picked), Classic's Gemini card, or API-key mode.
      $('key-form').hidden = !k || (live ? liveAgy : !(ai.mode === 'key' || ai.key === 'gemini'));
      if (k) {
        const on = k.connected || (k.id === 'gemini' && ai.geminiKeyOn());
        $('key-label').textContent = on ? tr(`${k.name} is connected. Paste a new key to replace it`) : tr(`Paste your ${k.name} API key`);
        $('key-link').hidden = !k.link;
        $('key-link').textContent = k.id === 'gemini' ? t('ob.ai.getFreeKey', 'Get a free key') : t('ob.ai.getKey', 'Get a key');
        $('key-link').setAttribute('aria-label', `${k.id === 'gemini' ? t('ob.ai.getFreeKey', 'Get a free key') : t('ob.ai.getKey', 'Get a key')} (${k.name})`);
        $('key-save').disabled = !!ai.keyBusy;
      }
      nav();
    },
    antigravityCard(ag) {
      const ok = !!ag.ok, active = ai.agyActive(), busy = ai.agyBusy;
      const sub = !ok
        ? (ag.reason ? tr(ag.reason) : t('ob.ai.agyNotReady', 'Not connected'))
        : active
          ? (ag.version ? `${t('ob.ai.agyUsingNow', 'Using now ✓')} · v${ag.version}` : t('ob.ai.agyUsingNow', 'Using now ✓'))
          : (ag.version ? t('ob.ai.agyConnectedVer', 'Connected · v{version}', { version: ag.version }) : t('model.connected', 'Connected'));
      const title = t('ob.ai.agyTitle', 'Antigravity');
      const tag = t('ob.ai.agyTag', 'Local Gemini · AI Ultra · $0 API');
      const b = el('button', { className: `px prov agy-card${active ? ' on' : ok ? ' ready' : ''}${busy ? ' busy' : ''}`, type: 'button', id: 'prov-antigravity' },
        el('span', { className: 'agy-head' }, el('span', { textContent: title }), el('span', { className: 'agy-badge', textContent: tag })),
        led(active || ok ? 'on' : busy ? 'busy' : ''),
        el('small', { textContent: sub }));
      b.setAttribute('aria-pressed', String(active));
      b.setAttribute('aria-label', `${title}, ${tag}, ${sub}`);
      b.onclick = () => (ok ? ai.selectAntigravity() : ai.loginAntigravity());
      return b;
    },
    selectAntigravity(model = null) {
      if (ai.busy) ai.stop();
      const ag = state?.antigravity;
      const pick = model || ai.agyModel || (ai.agyActive() ? state?.model : null) || ag?.defaultModel || ag?.models?.[0]?.id || null;
      ai.version = 'classic'; ai.mode = 'signin'; ai.key = null;
      if (pick) ai.agyModel = pick;
      ai.agyBusy = true;
      $('login-error').hidden = true;
      send({ type: 'ob_antigravity', ...(pick ? { model: pick } : {}) });
      ai.render();
    },
    loginAntigravity() {
      $('login-error').hidden = true;
      send({ type: 'ob_agy_login' });
      quip('Opened Terminal to sign in to Antigravity.', 3.5);
    },
    refreshAntigravity() {
      $('login-error').hidden = true;
      send({ type: 'ob_agy_refresh' });
      quip('Checking Antigravity…', 2.4);
    },
    pickLiveProvider(p) {
      if (ai.busy) ai.stop();
      ai.liveProvPick = p;
      $('login-error').hidden = true;
      if (p === 'antigravity') {
        if (state?.antigravity?.ok) {
          ai.agyBusy = true;
          state.voiceMode = 'live';
          state.liveProvider = 'antigravity';
          send({ type: 'ob_live_antigravity' });
        } else {
          if (state) state.liveProvider = 'antigravity';
          send({ type: 'ob_live_provider', provider: 'antigravity' });
        }
        ai.render();
      } else {
        ai.key = 'gemini';
        if (state) state.liveProvider = 'apikey';
        send({ type: 'ob_live_provider', provider: 'apikey' });
        ai.render();
        $('key-input').focus({ preventScroll: true });
      }
    },
    // Gemini on the sign-in row: no sign-in, so it opens (or closes) the Gemini key field.
    geminiCard(g) {
      const busy = ai.keyBusy === 'gemini', on = g.connected || ai.geminiKeyOn(), open = ai.key === 'gemini';
      const b = el('button', { className: `px prov${on ? ' on' : ''}${busy ? ' busy' : ''}`, type: 'button' },
        el('span', { textContent: 'Gemini' }), led(on ? 'on' : busy ? 'busy' : ''),
        el('small', { textContent: busy ? tr('Checking the key…') : on ? t('model.connected', 'Connected') : 'Google' }));
      b.setAttribute('aria-label', `Gemini, Google${busy ? `, ${tr('Checking the key…')}` : on ? `, ${t('model.connected', 'Connected')}` : ''}`);
      b.setAttribute('aria-controls', 'key-form');
      b.setAttribute('aria-expanded', String(open));
      b.onclick = () => {
        if (ai.busy) ai.stop();
        ai.key = open ? null : 'gemini'; $('login-error').hidden = true; ai.render();
        if (!open) $('key-input').focus({ preventScroll: true });
      };
      return b;
    },
    pickVersion(id) {
      if (ai.version === id) return;
      ai.version = id; ai.mode = 'signin'; ai.key = id === 'live' ? 'gemini' : null;
      $('login-error').hidden = true;
      send({ type: 'ob_voicemode', mode: id });
      if (id === 'live' && ai.liveProv() === 'antigravity' && state?.antigravity?.ok) {
        state.voiceMode = 'live';
        state.liveProvider = 'antigravity';
        send({ type: 'ob_live_antigravity' });
      }
      quip(id === 'live' ? 'Ooh, real-time talk!' : 'Classic it is', 2.4);
      ai.render();
    },
    // What the waiting card says: Claude's download progress, else how to get out of it.
    waitText() {
      const st = ai.status, pct = /(\d+)%/.exec(st)?.[1], mb = /(\d+) MB/.exec(st)?.[1];
      if (/^Downloading/.test(st)) return tr(pct ? `Downloading ${pct}%` : mb ? `Downloading ${mb} MB` : 'Downloading…');
      if (/^Checking/.test(st)) return tr('Checking download…');
      if (/^Unpacking/.test(st)) return tr('Unpacking…');
      return tr('Waiting… click to cancel');
    },
    login(p) {
      if (ai.busy) ai.stop();
      if (ai.key === 'gemini' && ai.mode === 'signin') ai.key = null; // the Gemini field closes for a sign-in
      ai.busy = p.id; ai.status = ''; ai.loginId = `g${Date.now().toString(36)}`;
      $('login-error').hidden = true; ai.render();
      poseFn = POSE.think();
      quip(p.id === 'anthropic' ? 'Claude takes a minute' : "Sign in there. I'll wait!", 3.2);
      send({ type: 'ob_login', provider: p.id, id: ai.loginId });
      ai.arm();
    },
    // The 3 minutes restart whenever there's progress (Claude's one-time download can take a while).
    arm() { clearTimeout(ai.timer); ai.timer = setTimeout(() => ai.cancel('Took too long. Try again?'), LOGIN_MS); },
    stop() {
      clearTimeout(ai.timer);
      if (ai.loginId) send({ type: 'ob_login_cancel', id: ai.loginId });
      ai.busy = null; ai.loginId = null; ai.status = ''; poseFn = null;
      askId = null; $('code-form').hidden = true;
    },
    cancel(why) {
      if (!ai.busy) return;
      ai.stop();
      if (why) { showError('login-error', why); quip('Hmm. Try again?'); }
      else quip('Okay, stopped.');
      ai.render();
    },
    pickKey(p) {
      ai.key = p.id; $('login-error').hidden = true; ai.render();
      $('key-input').focus({ preventScroll: true });
    },
    onLogin(msg) {
      if (msg.provider === 'antigravity') {
        ai.agyBusy = false;
        if (msg.phase === 'done') { act('hype'); quip(ai.ver() === 'live' ? 'Antigravity Live ready!' : 'Antigravity Gemini ready!'); $('login-error').hidden = true; }
        else if (msg.phase === 'error') { showError('login-error', msg.error || "That didn't work. Try again.", msg.copy); quip('Hmm. Try again?'); }
        ai.render();
        return;
      }
      // A key save has no id; a sign-in's messages carry the one this guide gave it. Older attempts are ignored.
      if (msg.id == null ? ai.keyBusy !== msg.provider : msg.id !== ai.loginId) return;
      if (msg.phase === 'browser') return;
      if (msg.phase === 'status') { ai.status = String(msg.text ?? ''); ai.arm(); ai.render(); return; }
      clearTimeout(ai.timer);
      ai.busy = null; ai.loginId = null; ai.status = ''; ai.keyBusy = null; poseFn = null;
      if (msg.phase === 'done') { act('hype'); quip('Ooh, a brain!'); $('code-form').hidden = true; }
      else { showError('login-error', msg.error || "That didn't work. Try again.", msg.copy); quip('Hmm. Try again?'); }
      ai.render();
    },
    next() {
      if (ai.ver() === 'live' && ai.liveProv() === 'antigravity' && state?.antigravity?.ok) {
        const already = state.voiceMode === 'live' && state.liveProvider === 'antigravity' && !!state.connected;
        if (!already) {
          state.voiceMode = 'live';
          state.liveProvider = 'antigravity';
          send({ type: 'ob_live_antigravity' });
        }
      }
      return false;
    },
    enter() {
      if (ai.version == null && state?.antigravity?.ok && !state?.connected && !ai.geminiKeyOn()) {
        ai.version = 'live';
        ai.liveProvPick = 'antigravity';
      }
      ai.render();
      setTimeout(() => at('ai') && quip(ai.ready() ? (ai.ver() === 'live' && ai.liveAgyReady() ? 'Antigravity Live ready!' : 'Already connected!') : state?.antigravity?.ok ? 'Antigravity Gemini ready!' : 'Classic or Live?'), 700);
      if (ai.ready()) setTimeout(() => at('ai') && act('hype'), 900);
      else poseFn = POSE.point(1.7, 0.05);
      aim($('ai-version'));
    },
    // A sign-in carries on after leaving the step; it's only cancelled by the card or the timeout.
    leave() { if (!ai.busy) poseFn = null; },
  };
  let askId = null;
  $('code-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('code-input').value.trim();
    if (!v || !askId) return;
    send({ type: 'answer', id: askId, text: v });
    askId = null; $('code-form').hidden = true; $('code-input').value = '';
  });
  for (const [id, type, line] of [['autolisten-switch', 'ob_autolisten', "I'll listen right after."], ['wake-switch', 'ob_wake', 'Just say hey!'], ['lite-switch', 'ob_lite', 'Light and quick!']]) {
    $(id).addEventListener('click', () => { const on = $(id).getAttribute('aria-checked') !== 'true'; $(id).setAttribute('aria-checked', String(on)); send({ type, on }); if (on) quip(line); });
  }
  $('key-toggle').addEventListener('click', () => {
    ai.mode = ai.mode === 'key' ? 'signin' : 'key';
    $('login-error').hidden = true;
    ai.render();
    $(ai.mode === 'key' ? 'key-providers' : 'providers').querySelector('button')?.focus({ preventScroll: true });
  });
  $('key-link').addEventListener('click', () => {
    const k = (state?.apikey ?? []).find((p) => p.id === ai.key);
    if (k?.link) { send({ type: 'open_link', url: k.link }); quip('Copy it, then paste here'); }
  });
  $('key-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const key = $('key-input').value.trim();
    if (!key || !ai.key) return $('key-input').focus({ preventScroll: true });
    ai.keyBusy = ai.key; ai.render();
    poseFn = POSE.think();
    send({ type: 'ob_apikey', provider: ai.key, key });
    $('key-input').value = '';
  });
  $('agy-model').addEventListener('change', () => {
    const v = $('agy-model').value;
    if (!v) return;
    ai.selectAntigravity(v);
  });
  $('agy-login').addEventListener('click', () => ai.loginAntigravity());
  $('agy-refresh').addEventListener('click', () => ai.refreshAntigravity());

  // ---------------------------------------------------------------- step 3: how replies come
  // Text only, or Voice + text (spoken with Fish Audio, Gemini or VoiceStudio). Fish Audio and Gemini need the user's
  // own key: picking one opens the field, and the key is checked before voice turns on. VoiceStudio runs on this
  // computer and needs no key, only to be open: its status shows instead, with Check again. With Gemini and
  // VoiceStudio there's also a voice to choose (Fish Audio's comes with the look).
  // link: where a key comes from. Gemini's is Google AI Studio's key page.
  // Ken's Fish Audio affiliate link (sign-up lands on their site; keys are under Developers). It's disclosed in
  // the UI: the #fish-link button in index.html reads "Get a free key (affiliate link)".
  const FISH_URL = 'https://fish.audio/?fpr=o3gtlu';
  const TTS = {
    macos: { name: 'macOS (Free)', nameKey: 'speaking.macosName', builtin: true, macOnly: true, noteKey: 'speaking.macosNote', note: 'Built-in macOS voice — 100% local and free, no API key.' },
    fish: { name: 'Fish Audio', link: FISH_URL, get: 'Get a free key (affiliate link)', note: 'Spoken replies are billed to your own Fish Audio account.', send: 'ob_fishkey' },
    gemini: { name: 'Gemini', link: 'https://aistudio.google.com/apikey', get: 'Get a free key', note: 'Spoken replies are billed to your own Google AI Studio account.', send: 'ob_geminikey' },
    voicestudio: { name: 'VoiceStudio', local: true },
  };
  const macosTtsAvailable = () => !!(state?.macosVoice?.available ?? isMac());
  // A row on this step coming or going: grows into its room and fades in, or the reverse, rather than popping.
  function showRow(n, on) {
    const going = n.classList.contains('vanish');
    if (on ? !n.hidden && !going : n.hidden || going) return;
    if (reduced.matches) { n.hidden = !on; return; }
    n.getAnimations().forEach((a) => a.cancel());
    n.hidden = false;
    const cs = getComputedStyle(n), full = { height: `${n.offsetHeight}px`, marginTop: cs.marginTop, marginBottom: cs.marginBottom };
    const shut = { height: '0px', marginTop: '0px', marginBottom: '0px' };
    n.classList.remove('appear', 'vanish'); void n.offsetWidth; n.classList.add(on ? 'appear' : 'vanish');
    n.style.overflow = 'hidden';
    n.animate(on ? [shut, full] : [full, shut], { duration: on ? 200 : 160, easing: 'cubic-bezier(.2, .8, .2, 1)' }).finished.then(() => {
      n.style.overflow = ''; n.classList.remove('appear', 'vanish');
      if (!on) n.hidden = true;
    }, () => {});
  }
  // ---------------------------------------------------------------- custom in-app pixel voice dropdown
  // Replaces native OS <select> for voice pickers (Gemini Live, Gemini API, macOS, VoiceStudio) with a
  // Jarvis pixel-framed listbox, smart viewport flip, keyboard navigation, and click-to-preview badges.
  const voiceDropdowns = new Set();
  let openVoiceDd = null;
  let voicePreview = { provider: null, voice: null, state: 'idle', error: null };
  let voicePreviewDoneTimer = 0;

  function closeAllVoiceDropdowns(returnFocus = false) {
    if (openVoiceDd) openVoiceDd.close(returnFocus);
  }
  function syncVoicePreviews() {
    for (const dd of voiceDropdowns) dd.syncPreview(voicePreview);
  }
  function triggerVoicePreview(provider, voice) {
    if (!provider) return;
    clearTimeout(voicePreviewDoneTimer);
    voicePreview = { provider, voice: String(voice ?? ''), state: 'loading', error: null };
    syncVoicePreviews();
    send({ type: 'ob_preview_voice', provider, voice: String(voice ?? '') });
  }
  function stopVoicePreview() {
    clearTimeout(voicePreviewDoneTimer);
    voicePreview = { provider: null, voice: null, state: 'idle', error: null };
    syncVoicePreviews();
    send({ type: 'ob_preview_stop' });
  }
  function onVoicePreview(msg) {
    clearTimeout(voicePreviewDoneTimer);
    voicePreview = {
      provider: msg.provider ?? voicePreview.provider,
      voice: msg.voice != null ? String(msg.voice) : voicePreview.voice,
      state: msg.state || 'idle',
      error: msg.error || null,
    };
    syncVoicePreviews();
    if (voicePreview.state === 'done') {
      voicePreviewDoneTimer = setTimeout(() => {
        if (voicePreview.state === 'done') {
          voicePreview = { provider: null, voice: null, state: 'idle', error: null };
          syncVoicePreviews();
        }
      }, 1500);
    } else if (voicePreview.state === 'error' && voicePreview.error) {
      quip(voicePreview.error, 3);
    }
  }

  function createVoiceDropdown(host, { id, onSelect, onPreview, onStopPreview }) {
    let options = [];
    let curValue = '';
    let curProvider = '';
    let previewable = false;
    let isOpen = false;
    let hiIdx = -1;
    let listSig = '';

    const wrap = el('div', { className: 'dd-wrap' });
    wrap.setAttribute('data-voice-dd', id);
    const bar = el('div', { className: 'dd-bar' });
    const trigger = el('button', { className: 'px dd-trigger', type: 'button', id: `${id}-trigger` });
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', `${id}-list`);
    const nameEl = el('span', { className: 'dd-name' });
    const styleEl = el('span', { className: 'dd-style' });
    const valBox = el('span', { className: 'dd-val' }, nameEl, styleEl);
    const badgeLed = el('i', { className: 'led' });
    badgeLed.setAttribute('aria-hidden', 'true');
    const badgeText = el('span');
    const badge = el('span', { className: 'dd-live-badge', hidden: true }, badgeLed, badgeText);
    const chev = el('span', { className: 'dd-chev' });
    chev.setAttribute('aria-hidden', 'true');
    trigger.append(valBox, badge, chev);

    const previewBtn = el('button', { className: 'px btn ghost dd-preview-btn', type: 'button', id: `${id}-preview`, hidden: true });
    bar.append(trigger, previewBtn);

    const menu = el('div', { className: 'px dd-menu', id: `${id}-list`, hidden: true });
    menu.setAttribute('role', 'listbox');
    const scrollBox = el('div', { className: 'dd-scroll' });
    menu.append(scrollBox);
    wrap.append(bar, menu);
    host.replaceChildren(wrap);

    const isActiveFor = (pv) => !!(pv && previewable && pv.provider && pv.provider === curProvider && (pv.state === 'loading' || pv.state === 'playing'));

    function syncTriggerLabel() {
      const picked = options.find((o) => o.value === curValue) ?? options[0] ?? null;
      nameEl.textContent = picked ? picked.label : t('voiceDd.selectVoice', 'Select a voice');
      styleEl.textContent = picked?.style || '';
      styleEl.hidden = !picked?.style;
      for (const optEl of scrollBox.children) {
        const on = optEl.getAttribute('data-val') === curValue;
        optEl.setAttribute('aria-selected', String(on));
        const dot = optEl.querySelector('.led');
        if (dot) dot.className = `led${on ? ' on' : ''}`;
      }
      syncPreviewBtn(voicePreview);
    }

    function syncPreviewBtn(pv) {
      previewBtn.hidden = !previewable || options.length === 0;
      if (previewBtn.hidden) {
        badge.hidden = true;
        return;
      }
      const sameProv = !!(pv && pv.provider === curProvider);
      const loading = sameProv && pv.state === 'loading';
      const playing = sameProv && pv.state === 'playing';
      const failed = sameProv && pv.state === 'error';
      const picked = options.find((o) => o.value === curValue) ?? options[0];
      const vLabel = picked?.label || curValue || t('voiceDd.defaultVoice', 'Default');
      if (loading || playing) {
        previewBtn.textContent = `■ ${t('voiceDd.stop', 'Stop')}`;
        previewBtn.classList.add('active');
        previewBtn.setAttribute('aria-label', t('voiceDd.stopAria', 'Stop voice preview'));
      } else {
        previewBtn.textContent = `▶ ${t('voiceDd.play', 'Play preview')}`;
        previewBtn.classList.remove('active');
        previewBtn.setAttribute('aria-label', t('voiceDd.previewAria', 'Play voice preview for {voice}', { voice: vLabel }));
      }
      if (loading) {
        badge.hidden = false; badge.className = 'dd-live-badge';
        badgeLed.className = 'led busy'; badgeText.textContent = t('voiceDd.loading', 'Loading…');
      } else if (playing) {
        badge.hidden = false; badge.className = 'dd-live-badge';
        badgeLed.className = 'led on'; badgeText.textContent = t('voiceDd.playing', 'Playing');
      } else if (failed) {
        badge.hidden = false; badge.className = 'dd-live-badge bad';
        badgeLed.className = 'led'; badgeText.textContent = t('voiceDd.error', 'Preview error');
      } else {
        badge.hidden = true;
      }
      for (const optEl of scrollBox.children) {
        const pBtn = optEl.querySelector('.dd-opt-play');
        if (!pBtn) continue;
        const ov = optEl.getAttribute('data-val') ?? '';
        const match = sameProv && String(pv.voice ?? '') === ov;
        pBtn.className = `dd-opt-play${match && loading ? ' loading' : match && playing ? ' playing' : ''}`;
        pBtn.textContent = match && (loading || playing) ? '■' : '▶';
      }
    }

    function positionMenu() {
      const r = trigger.getBoundingClientRect();
      const vw = innerWidth || 800, vh = innerHeight || 600, gut = 10;
      const w = Math.min(vw - gut * 2, Math.max(r.width || 220, 230));
      const left = Math.round(Math.min(Math.max(r.left, gut), vw - gut - w));
      const spaceBelow = vh - r.bottom - gut;
      const spaceAbove = r.top - gut;
      const flip = spaceBelow < 160 && spaceAbove > spaceBelow;
      const maxH = Math.min(230, Math.max(100, (flip ? spaceAbove : spaceBelow) - 12));
      scrollBox.style.maxHeight = `${maxH}px`;
      menu.style.width = `${Math.round(w)}px`;
      menu.style.left = `${left}px`;
      if (flip) {
        menu.style.top = '';
        menu.style.bottom = `${Math.max(gut, Math.round(vh - r.top + 4))}px`;
      } else {
        menu.style.bottom = '';
        menu.style.top = `${Math.round(r.bottom + 4)}px`;
      }
    }

    function setHighlight(idx) {
      if (!options.length) { hiIdx = -1; return; }
      hiIdx = ((idx % options.length) + options.length) % options.length;
      const kids = [...scrollBox.children];
      kids.forEach((n, i) => n.classList.toggle('hi', i === hiIdx));
      const activeOpt = kids[hiIdx];
      if (activeOpt) {
        trigger.setAttribute('aria-activedescendant', activeOpt.id);
        activeOpt.scrollIntoView?.({ block: 'nearest' });
      }
    }

    function selectIndex(idx) {
      const opt = options[idx];
      if (!opt) return;
      curValue = opt.value;
      syncTriggerLabel();
      close(true);
      onSelect?.(opt.value);
    }

    function open(startOffset = 0) {
      if (!options.length) return;
      if (openVoiceDd && openVoiceDd !== ctrl) openVoiceDd.close(false);
      isOpen = true;
      openVoiceDd = ctrl;
      wrap.setAttribute('data-dd-open', 'true');
      trigger.setAttribute('aria-expanded', 'true');
      menu.hidden = false;
      menu.classList.add('open');
      positionMenu();
      const selIdx = Math.max(0, options.findIndex((o) => o.value === curValue));
      setHighlight(startOffset ? selIdx + startOffset : selIdx);
    }

    function close(returnFocus = false) {
      if (!isOpen) return;
      isOpen = false;
      if (openVoiceDd === ctrl) openVoiceDd = null;
      wrap.removeAttribute('data-dd-open');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.removeAttribute('aria-activedescendant');
      menu.hidden = true;
      menu.classList.remove('open');
      if (returnFocus) trigger.focus({ preventScroll: true });
    }

    function handleKey(e) {
      if (e.key === 'ArrowDown') {
        e.preventDefault(); e.stopPropagation();
        if (!isOpen) open(0); else setHighlight(hiIdx + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault(); e.stopPropagation();
        if (!isOpen) open(0); else setHighlight(hiIdx - 1);
      } else if (e.key === 'Home' && isOpen) {
        e.preventDefault(); e.stopPropagation(); setHighlight(0);
      } else if (e.key === 'End' && isOpen) {
        e.preventDefault(); e.stopPropagation(); setHighlight(options.length - 1);
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault(); e.stopPropagation();
        if (!isOpen) open(0); else selectIndex(hiIdx >= 0 ? hiIdx : 0);
      } else if (e.key === 'Escape' && isOpen) {
        e.preventDefault(); e.stopPropagation(); close(true);
      } else if (e.key === 'Tab' && isOpen) {
        close(false);
      }
    }

    trigger.addEventListener('click', () => (isOpen ? close(false) : open(0)));
    trigger.addEventListener('keydown', handleKey);
    menu.addEventListener('keydown', handleKey);
    previewBtn.addEventListener('click', () => {
      if (isActiveFor(voicePreview)) onStopPreview?.();
      else onPreview?.(curValue);
    });

    function rebuildOptions() {
      scrollBox.replaceChildren(...options.map((opt, idx) => {
        const row = el('div', { className: 'dd-opt', id: `${id}-opt-${idx}`, tabIndex: -1 });
        row.setAttribute('role', 'option');
        row.setAttribute('data-val', opt.value);
        row.setAttribute('aria-selected', String(opt.value === curValue));
        const dot = el('span', { className: `led${opt.value === curValue ? ' on' : ''}` });
        dot.setAttribute('aria-hidden', 'true');
        const txt = el('span', { className: 'dd-opt-text' },
          el('span', { className: 'dd-opt-name', textContent: opt.label }),
          opt.style ? el('span', { className: 'dd-opt-style', textContent: opt.style }) : null);
        row.append(dot, txt);
        if (previewable) {
          const pBtn = el('button', { className: 'dd-opt-play', type: 'button', tabIndex: -1, textContent: '▶' });
          pBtn.setAttribute('data-preview-val', opt.value);
          pBtn.setAttribute('aria-label', t('voiceDd.previewAria', 'Play voice preview for {voice}', { voice: opt.label }));
          pBtn.title = t('voiceDd.play', 'Play preview');
          pBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (isActiveFor(voicePreview) && String(voicePreview.voice ?? '') === opt.value) onStopPreview?.();
            else onPreview?.(opt.value);
          });
          row.append(pBtn);
        }
        row.addEventListener('pointerenter', () => setHighlight(idx));
        row.addEventListener('click', () => selectIndex(idx));
        return row;
      }));
    }

    const ctrl = {
      root: wrap,
      trigger,
      menu,
      previewBtn,
      isOpen: () => isOpen,
      open,
      close,
      setValue(v) {
        curValue = String(v ?? '');
        syncTriggerLabel();
      },
      syncPreview(pv) {
        syncPreviewBtn(pv);
      },
      update({ options: nextOpts, value, ariaLabel, provider, previewable: canPreview }) {
        curProvider = provider || '';
        previewable = !!canPreview;
        wrap.setAttribute('data-provider', curProvider);
        if (ariaLabel) {
          trigger.setAttribute('aria-label', ariaLabel);
          menu.setAttribute('aria-label', ariaLabel);
        }
        const norm = (nextOpts ?? []).map((o) => ({ value: String(o.value ?? o.id ?? ''), label: String(o.label ?? o.name ?? o.id ?? ''), style: o.style ? String(o.style) : '' }));
        const sig = JSON.stringify({ norm, previewable, lang: uiLang() });
        if (sig !== listSig) {
          listSig = sig;
          options = norm;
          rebuildOptions();
        }
        if (value !== undefined) curValue = String(value ?? '');
        syncTriggerLabel();
        if (isOpen) positionMenu();
      },
    };
    Object.defineProperty(host, 'value', {
      configurable: true,
      get: () => curValue,
      set: (v) => { ctrl.setValue(v); },
    });
    voiceDropdowns.add(ctrl);
    return ctrl;
  }

  document.addEventListener('pointerdown', (e) => {
    if (openVoiceDd && !openVoiceDd.root.contains(e.target)) openVoiceDd.close(false);
  }, true);
  addEventListener('resize', () => closeAllVoiceDropdowns(false));
  for (const sec of document.querySelectorAll('.step')) {
    sec.addEventListener('scroll', () => closeAllVoiceDropdowns(false), { passive: true });
  }

  const gvoiceDd = createVoiceDropdown($('gvoice'), {
    id: 'gvoice',
    onSelect(v) {
      if (replies.live()) { state.liveVoice = v; send({ type: 'ob_livevoice', voice: v }); }
      else if (TTS[replies.tts()].builtin) { if (state.macosVoice) state.macosVoice.voice = v; send({ type: 'ob_macos_voice', voice: v }); }
      else if (TTS[replies.tts()].local) { if (state.studio) state.studio.voice = v === 'default' ? null : v; send({ type: 'ob_studiovoice', voice: v }); }
      else { state.geminiVoice = v; send({ type: 'ob_geminivoice', voice: v }); }
      if (replies.live() || (!TTS[replies.tts()].builtin && !TTS[replies.tts()].local)) {
        triggerVoicePreview('gemini', v);
      }
    },
    onPreview(v) {
      const prov = replies.live() ? 'gemini' : TTS[replies.tts()].builtin ? 'macos' : TTS[replies.tts()].local ? null : 'gemini';
      if (prov) triggerVoicePreview(prov, v);
    },
    onStopPreview: stopVoicePreview,
  });

  const liveAgyVoiceDd = createVoiceDropdown($('live-agy-voice'), {
    id: 'live-agy-voice',
    onSelect(v) {
      if (state) state.liveAgyVoice = v;
      send({ type: 'ob_live_agy_voice', voice: v });
      triggerVoicePreview('antigravity', v);
    },
    onPreview(v) { triggerVoicePreview('antigravity', v); },
    onStopPreview: stopVoicePreview,
  });

  const replies = {
    pick: null, prov: null, saving: false, changing: false, // prov: the service picked here, before its key is saved // changing: replacing a key that's already saved
    mode: () => replies.pick ?? (state?.replies === 'voice' ? 'voice' : 'text'),
    tts: () => {
      const p = replies.prov ?? (TTS[state?.tts] ? state.tts : (macosTtsAvailable() ? 'macos' : 'fish'));
      return p === 'macos' && !macosTtsAvailable() ? 'fish' : p;
    },
    // macOS built-in voice needs no key; VoiceStudio has no key and counts once picked and answering.
    hasKey: (p = replies.tts()) => (TTS[p]?.builtin ? macosTtsAvailable() : TTS[p]?.local ? state?.tts === p && !!state?.studio?.ok : !!state?.[`${p}Key`]),
    // Voice is on with the service shown here.
    on: () => state?.replies === 'voice' && replies.hasKey() && (state?.tts ?? 'fish') === replies.tts(),
    // Live (picked on the brain step) talks back itself in Gemini's voice: no Text or Voice pick, no service, no key
    // (Live already has its Gemini key), just which voice. It's saved as the Live voice (ob_livevoice).
    live: () => state?.voiceMode === 'live',
    ready: () => replies.live() || replies.mode() === 'text' || replies.on(),
    render() {
      if (replies.live()) return replies.renderLive();
      if ($('live-agy-box')) $('live-agy-box').hidden = true;
      $('voice-lead').textContent = t('ob.voice.leadClassic', 'Text shows in my bubbles. Voice also says it out loud. Change it any time in the Jarvis panel.');
      $('replies').hidden = false;
      const mode = replies.mode(), on = replies.on(), svc = TTS[replies.tts()], noKey = !!(svc.local || svc.builtin);
      const CARDS = [
        ['text', t('speaking.textOnly', 'Text only'), t('ob.voice.textSub', 'Answers in my bubbles')],
        ['voice', t('ob.voice.voicePlusText', 'Voice + text'), on ? t('ob.voice.voiceOn', 'Voice is on') : mode === 'voice' ? (svc.builtin ? t('ob.voice.macosReady', 'Free local macOS voice') : svc.local ? tr('Needs VoiceStudio open') : tr(`Needs a ${svc.name} key`)) : t('ob.voice.saidOutLoud', 'Said out loud too')],
      ];
      $('replies').replaceChildren(...CARDS.map(([id, name, sub]) => {
        const checked = mode === id;
        const b = el('button', { className: `px prov${id === 'voice' && on ? ' on' : ''}`, type: 'button', role: 'radio', tabIndex: checked ? 0 : -1 },
          el('span', { textContent: name }), led(checked ? 'on' : ''), el('small', { textContent: sub }));
        b.setAttribute('aria-checked', String(checked));
        b.onclick = () => replies.choose(id);
        return b;
      }));
      const saved = replies.hasKey();
      if (!saved || mode !== 'voice') replies.changing = false;
      showRow($('tts-row'), mode === 'voice');
      const ttsOpts = Object.entries(TTS)
        .filter(([, x]) => !x.macOnly || macosTtsAvailable())
        .map(([id, x]) => [id, x.nameKey ? t(x.nameKey, x.name) : x.name]);
      look.radios('tts', ttsOpts, replies.tts(), replies.provider);
      // VoiceStudio: ready (and its engine), or exactly why not.
      const vs = svc.local && state?.tts === replies.tts() ? state?.studio : null;
      showRow($('studio-row'), mode === 'voice' && !!svc.local);
      $('studio-status').textContent = !vs || vs.checking ? t('speaking.studioChecking', 'Checking VoiceStudio…')
        : vs.ok ? (vs.engine ? t('speaking.studioConnectedEngine', 'Connected · {engine}', { engine: vs.engine }) : t('speaking.studioConnected', 'Connected'))
        : (vs.message ? tr(vs.message) : t('speaking.studioUnavailable', "VoiceStudio isn't available."));
      $('studio-status').className = vs && !vs.checking && !vs.ok ? 'bad' : '';
      // The voices, once it can speak: macOS built-in voices, Gemini's ("Kore · Firm"), or the ones saved in VoiceStudio.
      const macVoices = (state?.macosVoice?.voices ?? []).map((v) => ({ value: v.id, label: v.name, style: v.locale ? v.locale.replace('_', '-') : '' }));
      const showVoiceRow = mode === 'voice' && (svc.builtin ? macVoices.length > 0 : (svc !== TTS.fish && saved));
      showRow($('gvoice-row'), showVoiceRow);
      const voices = svc.builtin ? macVoices
        : svc.local ? [{ value: 'default', label: t('speaking.engineDefault', 'Engine default') }, ...(vs?.voices ?? []).map((v) => ({ value: v.id, label: v.name }))]
        : (state?.geminiVoices ?? []).map((v) => ({ value: v.id, label: v.id, style: tr(v.style) }));
      const picked = svc.builtin ? (state?.macosVoice?.voice || macVoices[0]?.value || '') : svc.local ? (vs?.voice ?? 'default') : (state?.geminiVoice ?? '');
      gvoiceDd.update({
        options: voices,
        value: picked,
        ariaLabel: svc.builtin ? t('speaking.macosVoiceAria', 'macOS voice') : t('ob.voice.voice', 'Voice'),
        provider: svc.builtin ? 'macos' : svc.local ? 'voicestudio' : 'gemini',
        previewable: !svc.local,
      });
      if ($('macos-note')) {
        $('macos-note').textContent = t('speaking.macosNote', 'Built-in macOS voice — 100% local and free, no API key.');
        showRow($('macos-note'), mode === 'voice' && !!svc.builtin);
      }
      $('fish-link').textContent = tr(svc.get ?? '');
      $('fish-note').textContent = tr(svc.note ?? '');
      showRow($('fish-form'), mode === 'voice' && !noKey && (!saved || replies.changing));
      showRow($('fish-change'), saved && mode === 'voice' && !noKey);
      // Gemini can already be speaking with the key added for the AI in the step before.
      $('fish-change').textContent = replies.changing ? t('ob.voice.keepKey', 'Keep my current key') : replies.tts() === 'gemini' && state?.geminiShared ? t('ob.voice.usingShared', 'Using your Gemini AI key. Use a different one') : t('model.changeKey', 'Change key');
      const svcName = svc.nameKey ? t(svc.nameKey, svc.name) : svc.name;
      $('fish-label').textContent = replies.changing ? tr(`New ${svcName} API key`) : tr(`${svcName} API key`);
      $('fish-change').setAttribute('aria-expanded', String(replies.changing));
      $('fish-save').disabled = replies.saving;
      $('fish-save').textContent = replies.saving ? t('perm.checking', 'Checking…') : t('model.save', 'Save');
      // Talking hands-free (needs voice): open the mic for an answer, and wake on "Hey Jarvis" / "Oi Jarvis" where there's a wake word.
      if ($('wake-desc')) $('wake-desc').textContent = t('listening.wakeWordHint', 'Say “Hey {name}” to talk. Runs locally on your Mac ($0 API).', { name: 'Jarvis' });
      $('talk-rows').hidden = !state?.voice;
      $('wake-row').hidden = !(state?.wakeOk ?? isMac());
      $('autolisten-switch').setAttribute('aria-checked', String(!!state?.autoListen));
      $('wake-switch').setAttribute('aria-checked', String(!!state?.wakeWord));
      nav();
    },
    renderLive() {
      const agyLive = state?.liveProvider === 'antigravity';
      $('replies').hidden = true;
      for (const id of ['tts-row', 'studio-row', 'fish-form', 'fish-change']) showRow($(id), false);
      if ($('macos-note')) showRow($('macos-note'), false);
      $('fish-error').hidden = true;
      $('talk-rows').hidden = true; // Classic's mic options: a Live call keeps the mic open itself
      if (agyLive) {
        $('voice-lead').textContent = t('ob.voice.leadLiveAgy', 'Live mode runs directly through your local Antigravity (agy /voice live), using your AI Ultra plan with no API key.');
        showRow($('gvoice-row'), false);
        $('live-agy-box').hidden = false;
        const ag = state?.antigravity;
        $('live-agy-status').textContent = ag?.ok
          ? (ag.version ? t('ob.voice.liveAgyReadyVer', 'Interactive terminal (agy v{version}) · AI Ultra plan · $0 API', { version: ag.version }) : t('ob.voice.liveAgyReady', 'Interactive terminal (agy) · AI Ultra plan · $0 API'))
          : (ag?.reason ? tr(ag.reason) : t('ob.ai.agyNotReady', 'Not connected'));
        $('live-agy-status').className = `wrap${ag?.ok ? '' : ' bad'}`;
        $('live-agy-badge').replaceChildren(...(ag?.ok ? [led(), t('model.connected', 'Connected')] : []));
        const audioGroup = $('live-audio-mode');
        if ($('live-audio-h')) $('live-audio-h').textContent = t('speaking.liveAudioMode', 'Live conversation mode');
        if ($('live-audio-hint')) $('live-audio-hint').textContent = t('speaking.liveAudioModeHint', 'Antigravity Live uses its own macOS microphone directly (outside RNNoise). Use Half duplex on speakers so noise never cuts off Jarvis, or Full duplex with headphones.');
        if (audioGroup) {
          const keptAudio = audioGroup.contains(document.activeElement);
          const duplexOn = state?.liveDuplex === true;
          const audioOpts = [
            ['speaker', false, t('speaking.liveAudioSpeaker', 'Half duplex (no cut-in)')],
            ['headphones', true, t('speaking.liveAudioHeadphones', 'Full duplex (interruptible)')],
          ];
          audioGroup.replaceChildren(...audioOpts.map(([val, onFlag, label]) => {
            const checked = duplexOn === onFlag;
            const b = el('button', {
              className: 'px chord', type: 'button', role: 'radio', tabIndex: checked ? 0 : -1,
              id: `live-audio-${val}`,
            }, el('span', { className: 'px cap', textContent: label }));
            b.dataset.liveAudio = val;
            b.setAttribute('aria-checked', String(checked));
            b.onclick = () => {
              if ((state?.liveDuplex === true) === onFlag) return;
              if (state) state.liveDuplex = onFlag;
              send({ type: 'ob_live_duplex', on: onFlag });
              quip(onFlag ? 'Full duplex on!' : 'Half duplex on!');
              replies.renderLive();
            };
            return b;
          }));
          if (keptAudio) audioGroup.querySelector('[aria-checked="true"]')?.focus({ preventScroll: true });
        }
        const agyVoices = state?.liveAgyVoices ?? [];
        const showAgyVoices = agyVoices.length > 0;
        $('live-agy-voice-row').hidden = !showAgyVoices;
        if (showAgyVoices) {
          const opts = [{ value: '', label: t('speaking.liveAgyVoiceDefault', 'Antigravity default'), style: 'Gemini Live' }, ...agyVoices.map((v) => ({ value: v, label: v, style: 'Gemini Live' }))];
          liveAgyVoiceDd.update({
            options: opts,
            value: state?.liveAgyVoice ?? '',
            ariaLabel: t('speaking.liveAgyVoice', 'Antigravity voice'),
            provider: 'antigravity',
            previewable: true,
          });
        }
      } else {
        $('live-agy-box').hidden = true;
        $('voice-lead').textContent = t('ob.voice.leadLive', "In Live I talk back in real time with Gemini's voice. Pick the one you like.");
        showRow($('gvoice-row'), true);
        const voices = (state?.geminiVoices ?? []).map((v) => ({ value: v.id, label: v.id, style: tr(v.style) }));
        gvoiceDd.update({
          options: voices,
          value: state?.liveVoice ?? voices[0]?.value ?? '',
          ariaLabel: t('speaking.geminiVoiceAria', 'Gemini voice'),
          provider: 'gemini',
          previewable: true,
        });
        if (state?.liveVoice) $('gvoice').value = state.liveVoice;
      }
      nav();
    },
    choose(id) {
      if (replies.mode() === id && (id === 'text' || state?.replies === 'voice')) return;
      replies.pick = id; $('fish-error').hidden = true;
      const p = replies.tts(), svc = TTS[p];
      if (id === 'text') {
        if (state?.replies === id) quip('Text it is!');
        send({ type: 'ob_replies', mode: id });
      } else if (svc.builtin) {
        if (state?.tts !== p) send({ type: 'ob_tts', provider: p });
        else send({ type: 'ob_replies', mode: 'voice' });
        quip('Using free local macOS voice!');
      } else if (replies.hasKey() || svc.local) {
        if (state?.replies === id) quip('Voice it is!');
        send({ type: 'ob_replies', mode: id });
      }
      replies.render();
      if (id === 'voice' && !replies.hasKey() && !svc.local && !svc.builtin) { $('fish-input').focus({ preventScroll: true }); quip(`Got a ${svc.name} key?`, 3); }
    },
    // One with a key saved (or macOS / VoiceStudio, which need no key) speaks straight away; the others ask for a key first.
    provider(p) {
      replies.prov = p; replies.changing = false; $('fish-error').hidden = true; $('fish-input').value = '';
      const svc = TTS[p];
      if (replies.hasKey(p) || svc.local || svc.builtin) {
        send({ type: 'ob_tts', provider: p });
        if (svc.builtin) quip('Using free local macOS voice!');
      }
      replies.render();
      if (!replies.hasKey(p) && !svc.local && !svc.builtin) { $('fish-input').focus({ preventScroll: true }); quip(`Got a ${svc.name} key?`, 3); }
    },
    onFish(msg) {
      replies.saving = false;
      if (msg.ok) { act('hype'); $('fish-error').hidden = true; replies.changing = false; replies.prov = null; }
      else showError('fish-error', msg.error || "That key didn't work.", msg.copy);
      replies.render();
    },
    enter() {
      replies.render();
      poseFn = POSE.point(1.7, 0.05);
      aim(replies.live() ? (state?.liveProvider === 'antigravity' ? $('live-agy-box') : $('gvoice')) : $('replies'));
      setTimeout(() => at('voice') && quip(replies.live() ? (state?.liveProvider === 'antigravity' ? 'Antigravity Live ready!' : 'Pick my voice!') : 'Should I talk out loud?', 3), 700);
    },
    leave() { poseFn = null; closeAllVoiceDropdowns(false); if (voicePreview.state === 'loading' || voicePreview.state === 'playing') stopVoicePreview(); },
  };
  $('replies').addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const next = replies.mode() === 'text' ? 'voice' : 'text';
    replies.choose(next);
    requestAnimationFrame(() => $('replies').children[next === 'text' ? 0 : 1]?.focus({ preventScroll: true }));
  });
  $('fish-change').addEventListener('click', () => {
    replies.changing = !replies.changing; $('fish-error').hidden = true; $('fish-input').value = '';
    replies.render();
    if (replies.changing) $('fish-input').focus({ preventScroll: true });
  });
  $('fish-link').addEventListener('click', () => { send({ type: 'open_link', url: TTS[replies.tts()].link }); quip('Copy it, then paste here'); });
  const liveAudioEl = $('live-audio-mode');
  if (liveAudioEl) {
    liveAudioEl.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      const btns = [...liveAudioEl.children], i = btns.findIndex((b) => b.getAttribute('aria-checked') === 'true');
      const n = (i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length;
      btns[n]?.click();
      requestAnimationFrame(() => liveAudioEl.children[n]?.focus({ preventScroll: true }));
    });
  }
  $('find-show').addEventListener('click', () => { invoke('open_settings', { pane: 'taskbar' }); quip('Switch me on under Other system tray icons', 4); });
  $('studio-check').addEventListener('click', () => { if (state?.studio) state.studio = { checking: true, voice: state.studio.voice }; replies.render(); send({ type: 'ob_studiocheck' }); });
  $('fish-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const key = $('fish-input').value.trim();
    if (!key || replies.saving) return $('fish-input').focus({ preventScroll: true });
    replies.saving = true; $('fish-error').hidden = true; replies.render();
    poseFn = POSE.think();
    send({ type: TTS[replies.tts()].send, key });
    $('fish-input').value = '';
  });

  // ---------------------------------------------------------------- step 4: shortcuts
  const MAC_CHORDS = [['control', 'option'], ['option', 'command'], ['control', 'command'], ['control', 'shift'], ['option', 'shift']];
  // Windows: no Win key (letting go of it opens Start) and no Alt+Shift (it switches keyboard layout).
  const PC_CHORDS = [['control', 'option'], ['control', 'shift']];
  const chords = () => (isMac() ? MAC_CHORDS : PC_CHORDS);
  const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
  const voice = {
    level: 0, target: 0, bars: [], listening: false,
    drawMeter(dt) {
      voice.level += (voice.target - voice.level) * Math.min(1, dt * (voice.target > voice.level ? 30 : 8));
      voice.target *= Math.exp(-dt * 3);
      const inChat = at('chat'), meter = inChat ? $('chat-meter') : $('meter');
      if (!(inChat ? $('chat-talk').classList.contains('on') : voice.listening)) { if (meter.childElementCount) meter.replaceChildren(); return; }
      voice.bars.push(voice.level); if (voice.bars.length > 14) voice.bars.shift();
      if (meter.childElementCount !== voice.bars.length) meter.replaceChildren(...voice.bars.map(() => el('i')));
      [...meter.children].forEach((b, i) => { b.style.height = `${2 + voice.bars[i] * 12}px`; });
    },
    on(msg) {
      if (!at('keys')) return;
      const heard = $('heard');
      if (msg.type === 'state' && msg.state === 'listening') {
        voice.listening = true; heard.textContent = t('ob.chat.listening', 'Listening…'); poseFn = POSE.listen(); sfx('listen');
      } else if (msg.type === 'level') voice.target = clamp(msg.v, 0, 1);
      else if (msg.type === 'partial') heard.textContent = msg.text;
      else if (msg.type === 'state' && msg.state === 'processing') { voice.listening = false; }
      else if (msg.type === 'final') {
        voice.listening = false; poseFn = null;
        // Drawing (Mac): circling something while holding the keys marks it; the words arrive with that area.
        const drew = canCircle() && !!msg.area;
        heard.textContent = drew ? (uiLang() === 'pt-BR' ? `“${msg.text}” + seu círculo` : `“${msg.text}” + your circle`) : `“${msg.text}”`;
        act('hype'); quip(drew ? 'I saw your circle!' : keys.heard && canCircle() && !keys.drew ? 'Now try circling!' : 'I heard you!'); sfx('heard');
        if (drew) keys.drew = true; else keys.heard = true;
        keys.tryLabel();
      } else if (msg.type === 'state' && msg.state === 'idle') { voice.listening = false; if (poseFn) poseFn = null; }
      else if (msg.type === 'error') {
        voice.listening = false; poseFn = null;
        heard.textContent = tr(msg.code === 'permission' ? 'I need the Microphone (step 2) to hear you.' : msg.code === 'nothing_heard' ? "Didn't catch that. Try again?" : 'Something went wrong. Try again?');
        quip(msg.code === 'permission' ? 'I can’t hear you yet' : 'Again?');
      }
      // Wayland: the Talk button turns into Send while it listens.
      if (bind() && msg.type === 'state') keys.tryLabel();
    },
  };
  // Recorder for the two letter-key shortcuts: 'summon' (show/hide) and 'snap' (ask about an area).
  const keys = {
    recording: null, heard: false, drew: false,
    render() {
      const k = state?.keys; if (!k) return;
      $('talk-row').hidden = !state.voice;
      const b = bind();
      $('bind-row').hidden = !b; $('hotkey-row').hidden = !!b; $('chords').hidden = !!b;
      $('talk-hint').textContent = b ? t('ob.keys.talkHintWayland', 'Press your talk key, talk, then press it again (or pause) to send.') : t('ob.keys.talkHint', 'Hold to talk. Tap to listen hands-free.');
      $('keys-lead').textContent = b ? t('ob.keys.leadWayland', 'Pick keys for these, and they work from anywhere.') : t('ob.keys.lead', 'These work from anywhere. Change them if you like.');
      if (b) keys.renderBind(b);
      $('chords').replaceChildren(...chords().map((c) => {
        const on = same(c, k.talk);
        const b = el('button', { className: 'px chord', type: 'button', role: 'radio', tabIndex: on ? 0 : -1 }, capsEl(capsFor(c)));
        b.setAttribute('aria-checked', String(on));
        b.setAttribute('aria-label', `Hold ${c.map((x) => (isMac() ? x[0].toUpperCase() + x.slice(1) : PC_MOD[x])).join(' and ')}`);
        b.onclick = () => { if (!on) { send({ type: 'set_keys', talk: c }); quip('Ooh, fancy.'); } };
        return b;
      }));
      // Type to me: a quick tap of a pair. Picking the pair the other shortcut has swaps the two (the sidecar does it).
      $('write-chords').replaceChildren(...chords().map((c) => {
        const on = !!k.write && same(c, k.write);
        const b = el('button', { className: 'px chord', type: 'button', role: 'radio', tabIndex: on ? 0 : -1 }, capsEl(capsFor(c)));
        b.setAttribute('aria-checked', String(on));
        b.setAttribute('aria-label', `Tap ${c.map((x) => (isMac() ? x[0].toUpperCase() + x.slice(1) : PC_MOD[x])).join(' and ')}`);
        b.onclick = () => { if (!on) { send({ type: 'set_keys', write: c }); quip('Tap, tap.'); } };
        return b;
      }));
      keys.tryLabel();
      $('snap-line').hidden = !canSnap() || !k.snap;
      $('draw-tip').hidden = !canCircle();
      for (const w of ['summon', 'snap']) if (keys.recording !== w && k[w]) fillCaps($(`${w}-caps`), accelCaps(k[w]));
      nav();
    },
    // Wayland: one line per command, with a Copy button (drawn again only when the commands change, so focus stays).
    // The command itself shows only if copying fails, so it can be copied by hand.
    bound: '',
    renderBind(b) {
      const list = [['talk', 'Talk to me'], ['summon', 'Show or hide me'], ['ask', 'Ask me'], ['list', 'Your list'], ['panel', 'My panel']];
      const sig = `${uiLang()}:${JSON.stringify(b)}`;
      if (keys.bound === sig) return;
      keys.bound = sig;
      $('bind-list').replaceChildren(...list.filter(([k]) => b[k]).map(([k, title]) => {
        const lbl = tr(title);
        return el('div', { className: 'bind-line' },
          el('span', { textContent: lbl }),
          el('button', { className: 'link', type: 'button', textContent: t('shortcuts.copy', 'Copy'), ariaLabel: t('shortcuts.copyAria', 'Copy the command for {label}', { label: lbl.toLowerCase() }), onclick: () => send({ type: 'copy_bind', which: k }) }),
          el('code', { className: 'bind-cmd', id: `bind-${k}`, textContent: b[k], hidden: true }));
      }));
    },
    // Windows and Linux can only try talking once the speech model is downloaded.
    tryLabel() {
      const k = state?.keys, vm = state?.voiceModel; if (!k) return;
      const tl = $('try-label'), pt = uiLang() === 'pt-BR';
      if (!isMac() && vm && vm.status !== 'ready') tl.replaceChildren(vm.status === 'downloading' ? (pt ? `Teste assim que minha voz terminar de baixar (${pctOf(vm)}%).` : `Try it once my voice has downloaded (${pctOf(vm)}%).`) : (pt ? 'Baixe minha voz na etapa 2 para testar.' : 'Download my voice in step 2 to try it.'));
      // Once talking worked, the next try teaches drawing (circle something while holding the keys).
      else if (canCircle() && keys.heard && !keys.drew) tl.replaceChildren(pt ? 'Agora segure ' : 'Now hold ', capsEl(capsFor(k.talk)), pt ? ' e circule algo enquanto pergunta' : ' and circle something as you ask');
      // Wayland: a button stands in for the talk shortcut, which may not be bound yet.
      else if (bind()) tl.replaceChildren(pt ? 'Teste: ' : 'Try it: ', el('button', { className: 'px btn ghost', type: 'button', textContent: voice.listening ? t('ob.send', 'Send') : tr('Talk'), onclick: () => send({ type: 'cli', action: 'talk' }) }), voice.listening ? '' : (pt ? ' e diga oi' : ' and say hi'));
      else tl.replaceChildren(pt ? 'Teste: segure ' : 'Try it: hold ', capsEl(capsFor(k.talk)), pt ? ' e diga oi' : ' and say hi');
    },
    record(which) {
      if (keys.recording) keys.stop();
      keys.recording = which;
      $('keys-error').hidden = true;
      $(`${which}-caps`).textContent = t('ob.keys.pressKeys', 'Press keys…');
      $(`${which}-caps`).parentElement.classList.add('recording');
      $(`${which}-change`).textContent = t('model.cancel', 'Cancel');
      poseFn = POSE.wait(); quip('Press your new combo');
    },
    stop() {
      const w = keys.recording;
      keys.recording = null;
      if (w) { $(`${w}-caps`).parentElement.classList.remove('recording'); $(`${w}-change`).textContent = t('speaking.change', 'Change'); }
      poseFn = null;
      keys.render();
    },
    enter() { keys.render(); aim($('chords')); setTimeout(() => at('keys') && quip(state?.voice ? 'Try talking to me!' : 'Your shortcuts'), 700); },
    leave() { if (keys.recording) keys.stop(); poseFn = null; voice.listening = false; },
  };
  // Drawing, shown not told: a cursor holding the talk keys circles Jarvis and the loop snaps shut, like the
  // real pen. It loops while the step is open, pauses while they try talking or record a shortcut, and holds
  // still as a finished circle with reduced motion.
  const penDemo = {
    t: 0, eye: null, keysFor: '',
    LOOP: 6, START: 0.4, DRAW: 1.7,
    on: () => at('keys') && canCircle() && !!state?.voice && !keys.recording && !voice.listening && !sidekick.hidden,
    // A hand-drawn loop: starts top left, goes clockwise, a little wobbly, and overlaps its start before it closes.
    points(r) {
      const pts = [], a0 = -2.3, span = Math.PI * 2 + 0.35, n = 80;
      for (let i = 0; i <= n; i++) {
        const f = i / n, a = a0 + span * f, rr = r * (1 + 0.05 * Math.sin(2 * a + 0.7) + 0.05 * f);
        pts.push([Math.cos(a) * rr * 1.08, Math.sin(a) * rr * 0.94 - r * 0.04]);
      }
      return pts;
    },
    path: (pts) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(''),
    draw(dt) {
      const box = $('pen-demo');
      if (!penDemo.on()) { if (!box.hidden) { box.hidden = true; penDemo.t = 0; } penDemo.eye = null; return; }
      // A new go waits until the speech bubble is gone: the loop runs round where it sits.
      if (!reduced.matches && penDemo.t === 0 && quipText && clock < quipUntil + 0.3) { box.hidden = true; penDemo.eye = null; return; }
      box.hidden = false;
      const caps = capsFor(state.keys.talk).join('');
      if (penDemo.keysFor !== caps) { penDemo.keysFor = caps; fillCaps($('pen-keys'), capsFor(state.keys.talk)); }
      const still = reduced.matches;
      penDemo.t = still ? penDemo.START + penDemo.DRAW + 0.5 : penDemo.t + dt >= penDemo.LOOP ? 0 : penDemo.t + dt;
      const t = penDemo.t, pts = penDemo.points((K?.R ?? 50) * 1.6);
      const f = Math.min(1, Math.max(0, (t - penDemo.START) / penDemo.DRAW));
      const eased = f < 0.5 ? 2 * f * f : 1 - (-2 * f + 2) ** 2 / 2;
      const shown = pts.slice(0, Math.max(1, Math.round(eased * (pts.length - 1)) + 1));
      const d = penDemo.path(shown);
      $('pen-ink').setAttribute('d', d); $('pen-rim').setAttribute('d', d);
      const snapped = f >= 1;
      $('pen-stroke').classList.toggle('snapped', snapped);
      // The cursor leads the ink, then drifts off after the snap; everything fades before the next go.
      // Outward from Jarvis, so the cursor and keys never cover it.
      const head = shown.at(-1), drift = snapped ? Math.min(1, (t - penDemo.START - penDemo.DRAW) / 1.2) : 0;
      const len = Math.hypot(head[0], head[1]) || 1, ux = head[0] / len, uy = head[1] / len;
      const cx = head[0] + ux * drift * 24, cy = head[1] + uy * drift * 24;
      const fade = still ? 1 : t < 0.15 ? t / 0.15 : t > 4 ? Math.max(0, 1 - (t - 4) / 0.5) : 1;
      // The keys go down first, stay held while it draws, and come back up a moment after the snap.
      const held = still || (t > 0.2 && t < penDemo.START + penDemo.DRAW + 0.6);
      $('pen-stroke').style.opacity = fade < 1 ? String(fade * (snapped ? 1 : 0.55)) : '';
      $('pen-cursor').setAttribute('transform', `translate(${cx.toFixed(1)} ${cy.toFixed(1)})`);
      $('pen-cursor').style.opacity = still ? '0' : String(fade);
      const k = $('pen-keys');
      const kx = (still ? pts[0][0] : cx) + ux * 38 - 26, ky = (still ? pts[0][1] : cy) + uy * 32 - 12;
      k.style.transform = `translate(${(m.x + kx).toFixed(1)}px, ${(m.y + ky).toFixed(1)}px)`;
      k.style.opacity = String(fade);
      k.classList.toggle('down', held);
      box.querySelector('svg').style.transform = `translate(${m.x.toFixed(1)}px, ${m.y.toFixed(1)}px)`;
      penDemo.eye = still ? null : { x: m.x + cx, y: m.y + cy };
    },
  };

  for (const id of ['live-providers', 'chords', 'write-chords', 'looks', 'sizes', 'ai-version']) $(id).addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const btns = [...$(id).children], i = btns.findIndex((b) => b.getAttribute('aria-checked') === 'true');
    const n = (i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length;
    btns[n].click(); requestAnimationFrame(() => $(id).children[n]?.focus({ preventScroll: true }));
  });
  for (const w of ['summon', 'snap']) $(`${w}-change`).addEventListener('click', () => (keys.recording === w ? keys.stop() : keys.record(w)));
  addEventListener('keydown', (e) => {
    if (!keys.recording) return;
    e.preventDefault(); e.stopPropagation();
    if (e.key === 'Escape') return keys.stop();
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
    const mods = [e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Command'].filter(Boolean);
    if (!mods.some((x) => x !== 'Shift')) { showError('keys-error', isMac() ? t('shortcuts.holdModMac', 'Hold Control, Option or Command too.') : t('shortcuts.holdModPc', 'Hold Ctrl or Alt too.')); return; }
    if (!/^(Key[A-Z]|Digit\d|F\d{1,2}|Space|Backquote|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash)$/.test(e.code)) return;
    const which = keys.recording;
    keys.stop();
    send({ type: 'set_keys', [which]: [...mods, e.code].join('+') });
    act('hype'); quip('Got it!');
  }, true);

  // ---------------------------------------------------------------- step 5: find me
  // ---------------------------------------------------------------- what I can do
  // Try me out: this window steps aside and the desktop gets a fixed drawing (sidekick.mjs), one card per capability,
  // ticked off here as each draws. It comes back once the cards are gone: faded a few seconds after the last one,
  // closed with their ×, or cleared with Esc.
  const DEMO = [
    ['Search the web', 'Answers, with where they came from.'],
    ['Graphs', 'Numbers turned into charts.'],
    ['Timelines', 'Events in order, at a glance.'],
    ['Science', 'Molecules drawn from their formula.'],
    ['3D models', 'Little models that turn.'],
    ['Plans and lists', 'To-dos that keep you on track.'],
  ];
  const demo = {
    status: 'idle', // idle → playing → done → idle again once the cards are gone | failed
    beat: -1, played: false, aside: false, timer: null,
    enter() {
      demo.render();
      send({ type: 'ob_showcase_warm' });
      setTimeout(() => { if (at('demo') && demo.status !== 'playing') { poseFn = POSE.point(1.3, -0.9); quip('Want to see?'); } }, 700);
    },
    leave() { demo.stop(); poseFn = null; },
    async play() {
      demo.played = true; demo.status = 'playing'; demo.beat = -1;
      $('demo-say').textContent = '';
      poseFn = POSE.wait();
      quip('Watch your desktop!', 1.2);
      demo.render();
      // Started at once: the first card is still being got ready while the bubble shows and this window steps aside.
      send({ type: 'ob_showcase' });
      await wait(reduced.matches ? 0 : 500);
      if (demo.status !== 'playing') return;
      demo.aside = true;
      invoke('guide_aside', { on: true }).catch(() => {});
      // Back for sure, even if the end never comes through.
      clearTimeout(demo.timer); demo.timer = setTimeout(() => demo.back(), 90000);
    },
    back() {
      clearTimeout(demo.timer);
      if (!demo.aside) return;
      demo.aside = false;
      invoke('guide_aside', { on: false }).catch(() => {});
    },
    stop() {
      if (demo.status === 'playing') send({ type: 'ob_showcase_stop' });
      demo.back();
      if (demo.status === 'playing') demo.status = 'idle';
      poseFn = null; demo.render();
    },
    on(msg) {
      if (msg.phase === 'beat' && demo.status === 'playing') {
        demo.beat = msg.beat | 0;
        if (DEMO[demo.beat]) $('demo-say').textContent = tr(`Drawing: ${DEMO[demo.beat][0]}`);
      } else if (msg.phase === 'done' && demo.status === 'playing') {
        demo.status = 'done'; demo.beat = DEMO.length;
        $('demo-say').textContent = tr('All drawn.');
      } else if (msg.phase === 'gone' && demo.aside) {
        // Stopped part way (Esc) still counts as seen: what drew stays ticked.
        if (demo.status === 'playing') demo.status = 'idle';
        demo.back(); poseFn = null;
        if (at('demo')) { act('hype'); quip(demo.status === 'done' ? "That's a taste!" : 'Okay, stopped.'); }
      } else if (msg.phase === 'failed') {
        demo.status = 'failed'; demo.back(); poseFn = null;
        if (at('demo')) { act('upset'); quip("Hmm, that didn't draw."); }
      } else return;
      demo.render();
    },
    render() {
      const playing = demo.status === 'playing', shown = demo.status === 'done' ? DEMO.length : Math.max(0, demo.beat);
      $('demo-lead').textContent = demo.status === 'failed' ? t('ob.demo.leadFail', "I couldn't draw just now.") : t('ob.demo.lead', 'Watch me draw on your desktop.');
      $('demo-rows').replaceChildren(...DEMO.map(([title, desc], i) => {
        const done = demo.played && i < shown && !(playing && i === demo.beat), now = playing && i === demo.beat;
        const side = done ? okMark(t('ob.demo.shown', 'Shown')) : now ? el('span', { className: 'waiting' }, led('busy'), ` ${tr('Drawing')}`) : null;
        const d = tr(desc);
        return el('li', { className: `px row${done ? ' granted' : now ? ' focus' : ''}` }, el('div', {}, el('h2', { textContent: tr(title) }), el('p', { textContent: d, title: d })), side);
      }));
      const btn = $('demo-again');
      btn.textContent = playing ? t('ob.demo.drawing', 'Drawing…') : demo.status === 'failed' ? t('ob.perms.tryAgain', 'Try again') : demo.played ? t('ob.demo.again', 'Show me again') : t('ob.demo.tryOut', 'Try me out');
      btn.disabled = playing;
      btn.className = `px btn ${demo.played && !playing ? 'ghost' : 'primary'}`;
    },
  };
  $('demo-again').addEventListener('click', () => { if (demo.status !== 'playing') demo.play(); });

  const find = {
    render() {
      const k = state?.keys;
      const recap = $('recap');
      recap.replaceChildren();
      const b = bind();
      if (state?.voice && k) recap.append(el('dt', {}, capsEl(b ? [tr('Your talk key')] : capsFor(k.talk))), el('dd', { textContent: tr(b ? 'Press to talk to me, again to send' : canCircle() ? 'Hold to talk to me. Circle something to mark it' : 'Hold to talk to me') }));
      if (k?.write && !b) recap.append(el('dt', {}, capsEl(capsFor(k.write))), el('dd', { textContent: tr('Tap, then type to me') }));
      if (k) recap.append(el('dt', {}, capsEl(b ? [tr('Your show key')] : accelCaps(k.summon))), el('dd', { textContent: t('shortcuts.summon', 'Show or hide me') }));
      if (k?.snap && canSnap()) recap.append(el('dt', {}, capsEl(accelCaps(k.snap))), el('dd', { textContent: tr('Ask about an area of the screen') }));
      const tray = el('span', { className: 'caps' }); const cap = el('kbd', { className: 'px cap' }); cap.innerHTML = TRAY_SVG; tray.append(cap);
      recap.append(el('dt', {}, tray), el('dd', { textContent: tr(isMac() ? 'Everything else, in the menu bar' : 'Everything else, in the system tray') }));
      // Windows keeps tray icons at the bottom right, and new ones start hidden behind the ^ arrow.
      const mac = isMac(), linux = isLinux(), pt = uiLang() === 'pt-BR';
      $('h-4').textContent = mac ? t('ob.find.headingMac', 'Find me up here') : linux ? t('ob.find.headingLinux', 'Find me in the tray') : t('ob.find.headingWin', 'Find me down here');
      $('find-where').textContent = mac ? t('ob.find.whereMac', 'I live in your menu bar. Click ') : linux ? t('ob.find.whereLinux', 'I live in the system tray. Click ') : t('ob.find.whereWin', 'I live in the system tray, at the bottom right of your taskbar. Click ');
      // Linux: GNOME shows no tray without an extension, and opening Jarvis again works anywhere.
      $('find-tip').innerHTML = linux
        ? (pt ? 'Sem bandeja na sua área de trabalho? No GNOME, adicione a extensão <b>AppIndicator</b>. Ou abra o Jarvis de novo pelos seus apps para abrir meu painel.' : 'No tray on your desktop? On GNOME, add the <b>AppIndicator</b> extension. Or just open Jarvis again from your apps: that opens my panel.')
        : (pt ? 'Não me achou? Clique na seta <b>^</b> ao lado do relógio. Para me manter visível, arraste meu ícone para a barra de tarefas.' : "Don't see me? Click the <b>^</b> arrow next to the clock. To keep me in view, drag my icon onto the taskbar.");
      $('find-tip').hidden = mac;
      // Windows: straight to the Taskbar settings, where Jarvis is switched on under Other system tray icons.
      $('find-show').hidden = mac || linux;
      $('find-bar').classList.toggle('taskbar', !mac);
    },
    enter() {
      find.render();
      const mac = isMac();
      poseFn = POSE.point(1.25, mac ? -1.45 : 1.2);
      setTimeout(() => at('find') && quip(mac ? 'I live up there!' : 'I live down there!'), 750);
    },
    leave() { poseFn = null; },
  };

  // ---------------------------------------------------------------- the get-to-know-you chat
  // Four questions from the AI (sidekick.mjs runs it): each reply shows as a reaction, the question as the
  // heading and a nudge under the answer box. Answer by typing (Enter sends) or holding the talk keys: the words
  // appear in the box as you speak and send when you let go. The end lists what it learned, each removable.
  // How a turn appears. Words come in as the model streams them and are sorted the way the sidecar splits a
  // turn (intro.mjs splitTurn): sentences before the last question are the reaction, that question is the
  // heading, anything after it the nudge. A sentence shows only once it's complete, so a question never starts
  // out in the reaction and jumps up. Each slot reveals its words one at a time, in reading order (reaction,
  // heading, nudge), at a steady pace that speeds up to catch up, so uneven chunks never show as lurches.
  const SENTENCES = /[^.!?…]+(?:[.!?…]+["'”’)]*|$)/g;
  const splitStream = (raw, final) => {
    const parts = raw.replace(/\s+/g, ' ').match(SENTENCES)?.map((x) => x.trim()).filter(Boolean) ?? [];
    // The last sentence counts once it has its stop and the stream has moved past it (or the reply is over).
    if (!final && parts.length && (!/[.!?…]["'”’)]*$/.test(parts.at(-1)) || !/\s$/.test(raw))) parts.pop();
    let qi = -1;
    for (let i = parts.length - 1; i >= 0; i--) if (parts[i].includes('?')) { qi = i; break; }
    return qi < 0 ? { lead: parts.join(' '), question: null, hint: '' } : { lead: parts.slice(0, qi).join(' '), question: parts[qi], hint: parts.slice(qi + 1).join(' ') };
  };
  const reveal = (() => {
    const slots = {};
    const slot = (id) => (slots[id] ??= { el: $(id), words: [], n: 0, stale: false });
    const word = (w, fresh) => el('span', { className: fresh ? 'chat-w in' : 'chat-w', textContent: w });
    const paint = (s, n, fresh = false) => {
      for (let i = s.n; i < n; i++) s.el.append(...(i ? [' '] : []), word(s.words[i], fresh));
      s.n = n;
    };
    let raf = 0, last = 0, acc = 0;
    const order = ['chat-lead', 'chat-q', 'chat-hint'];
    const tick = (t) => {
      raf = 0;
      const dt = last ? Math.min(0.1, (t - last) / 1000) : 0; last = t;
      const s = order.map(slot).find((x) => x.next || x.n < x.words.length);
      if (!s) { last = 0; return; }
      // Its turn: last turn's dimmed text gives way to the new text's first word in the same frame.
      if (s.next) { s.words = s.next; s.next = null; s.stale = false; s.el.classList.remove('stale'); s.el.replaceChildren(); s.n = 0; paint(s, 1, !REDUCED()); acc = 0; onReveal(); raf = requestAnimationFrame(tick); return; }
      // About 11 words a second (a bit faster than they're read), quicker when it's behind.
      const behind = s.words.length - s.n;
      acc += dt * (11 + Math.max(0, behind - 4) * 2.5);
      const k = Math.floor(acc);
      if (k > 0 || REDUCED()) { acc -= k; paint(s, Math.min(s.words.length, s.n + (REDUCED() ? behind : Math.max(1, k))), !REDUCED()); }
      onReveal();
      raf = requestAnimationFrame(tick);
    };
    let onReveal = () => {};
    return {
      set onReveal(f) { onReveal = f; },
      // Aim a slot at its text. Shown words that still match stay; new ones reveal. A changed word (the final
      // text tidied a little) is put right in place, without starting over. A stale slot (last turn's heading,
      // left dim until the new one starts) is cleared first, so the new text reveals from its first word.
      to(id, text) {
        const s = slot(id), words = text ? text.split(' ') : [];
        // Stale: the new text waits (s.next) until the reveal reaches this slot, in reading order.
        if (s.stale) { if (words.length) { s.next = words; if (!raf) raf = requestAnimationFrame(tick); } return; }
        const keep = Math.min(s.n, words.length);
        if (s.words.slice(0, keep).some((w, i) => w !== words[i]) || keep < s.n) { s.words = words; s.el.replaceChildren(); s.n = 0; paint(s, keep); }
        s.words = words;
        if (!raf && s.n < words.length) raf = requestAnimationFrame(tick);
      },
      // Show a slot's text at once (a fixed line, not something being said).
      now(id, text) { const s = slot(id); s.stale = false; s.next = null; s.el.classList.remove('stale'); s.words = text ? text.split(' ') : []; s.el.replaceChildren(); s.n = 0; paint(s, s.words.length); },
      // Keep what it says, dimmed, until something new starts in it.
      dim(id) { const s = slot(id); if (s.n) { s.stale = true; s.el.classList.add('stale'); } },
      shown: (id) => slot(id).n,
      done: () => order.every((id) => !slot(id).next && slot(id).n >= slot(id).words.length),
    };
  })();
  const REDUCED = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  reveal.onReveal = () => chat.slots();

  const chat = {
    status: 'idle', // idle → thinking ⇄ asking → done | skipped | no_model | failed
    n: 0, total: 4, text: '', facts: [], heard: false, before: '', fixed: '',
    enter() {
      if (chat.status === 'idle') {
        chat.status = 'thinking';
        send({ type: 'chat_start' });
        setTimeout(() => at('chat') && act('wave'), 700);
      }
      chat.voiceHint();
      chat.render();
    },
    leave() { poseFn = null; Jarvis.voiceOut?.stop(); },
    over: () => ['done', 'skipped', 'no_model', 'failed'].includes(chat.status),
    nav() {
      const over = chat.over();
      $('next').textContent = over ? (cur === STEPS.length - 1 ? t('ob.done', 'Done') : t('ob.continue', 'Continue')) : t('ob.send', 'Send');
      $('next').disabled = !over && (chat.status !== 'asking' || !$('chat-input').value.trim());
      $('back').disabled = cur === 0 || !over;
      $('skip').hidden = over;
      $('skip').textContent = t('ob.skipQuestions', 'Skip these questions');
    },
    next() { if (chat.over()) return false; chat.send(); return true; },
    skip() {
      if (chat.over()) return false;
      send({ type: 'chat_skip' });
      chat.status = 'skipped';
      Jarvis.voiceOut?.stop();
      chat.render();
      if (MODE === 'chat') finish();
      return true;
    },
    send(text = $('chat-input').value.trim()) {
      if (!text || chat.status !== 'asking') return;
      Jarvis.voiceOut?.stop();
      send({ type: 'chat_answer', text });
      $('chat-input').value = '';
      chat.text = '';
      chat.status = 'thinking';
      reveal.to('chat-lead', ''); reveal.to('chat-hint', ''); reveal.dim('chat-q');
      chat.render();
    },
    on(msg) {
      if (msg.kind === 'chat') {
        const e = msg.e;
        if (e.type === 'start') chat.text = '';
        else if (e.type === 'text') { chat.text += e.text; if (chat.status === 'thinking') chat.stream(false); }
        else if (e.type === 'emote' && at('chat')) act(e.action);
        return;
      }
      if (msg.kind === 'chat_state') {
        if (msg.status === 'busy') return;
        chat.status = msg.status;
        if (msg.n != null) { chat.n = msg.n; chat.total = msg.total; }
      } else if (msg.kind === 'chat_turn') {
        Object.assign(chat, { status: 'asking', n: msg.n, total: msg.total, lead: msg.lead, question: msg.question, hint: msg.hint });
        // The sidecar's split is the final word; it matches what's streamed, so this only finishes it off.
        reveal.to('chat-lead', msg.lead || ''); reveal.to('chat-q', msg.question || tr('Tell me more?')); reveal.to('chat-hint', msg.hint || '');
        $('chat-say').textContent = [msg.lead, msg.question].filter(Boolean).join(' ');
        if (at('chat')) setTimeout(() => $('chat-input').focus({ preventScroll: true }), 50);
      } else if (msg.kind === 'chat_done') {
        Object.assign(chat, { status: msg.skipped ? 'skipped' : 'done', done: msg.text ?? '', facts: msg.facts ?? [] });
        if (!msg.skipped) { const nice = t('ob.chat.niceToMeet', 'Nice to meet you'); reveal.to('chat-lead', chat.done); reveal.to('chat-hint', ''); reveal.dim('chat-q'); reveal.to('chat-q', nice); $('chat-say').textContent = `${nice}. ${chat.done}`; }
        if (at('chat') && !msg.skipped) act('hype');
      } else if (msg.kind === 'chat_facts') chat.facts = msg.facts ?? [];
      chat.render();
    },
    // Which slots show: "Thinking" holds the reaction's place until its first words arrive (same height, so
    // nothing below moves), and the nudge appears with its first word.
    slots() {
      const busy = chat.status === 'thinking' && !reveal.shown('chat-lead');
      $('chat-busy').hidden = !busy;
      $('chat-lead').hidden = busy;
      // The nudge keeps its two lines reserved while the chat runs (visibility, not display), so it appearing
      // never pushes the answer box up.
      $('chat-hint').hidden = chat.over();
      $('chat-hint').classList.toggle('empty', !reveal.shown('chat-hint'));
    },
    // What's streamed so far, sorted into its slots.
    stream(final) {
      const t = splitStream(chat.text, final);
      reveal.to('chat-lead', t.lead);
      if (t.question) reveal.to('chat-q', t.question);
      reveal.to('chat-hint', t.hint);
      chat.render();
    },
    render() {
      const st = chat.status, asking = st === 'asking', thinking = st === 'thinking';
      $('chat-count').textContent = chat.over() ? '' : t('ob.chat.questionOf', 'Question {n} of {total}', { n: Math.min(chat.total, chat.n + 1), total: chat.total });
      // On its own (from the menu), the LED bar counts the questions instead of the setup steps.
      if (MODE === 'chat') {
        const done = chat.over() ? chat.total : chat.n;
        if ($('progress').childElementCount !== chat.total) $('progress').replaceChildren(...Array.from({ length: chat.total }, () => el('li')));
        [...$('progress').children].forEach((li, j) => { li.className = j < done ? 'done' : ''; if (j === done) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current'); });
      }
      // Fixed lines (not something it's saying) show at once; a turn's words reveal as they stream (above).
      const FIXED = {
        skipped: [tr('Maybe later'), tr('No problem. Get to Know Me is in the Jarvis panel any time.')],
        no_model: [tr('I need a brain first'), tr('Connect an AI account in the Jarvis panel, then try Get to Know Me again.')],
        failed: [tr("That didn't work"), tr("I couldn't reach the AI. Try Get to Know Me from the Jarvis panel in a moment.")],
      };
      const fixedKey = `${st}:${uiLang()}`;
      if (FIXED[st] && chat.fixed !== fixedKey) { chat.fixed = fixedKey; reveal.now('chat-q', FIXED[st][0]); reveal.now('chat-lead', FIXED[st][1]); reveal.now('chat-hint', ''); }
      else if (thinking && !chat.n && !reveal.shown('chat-q')) reveal.now('chat-q', t('ob.chat.heading', 'Getting to know you'));
      $('chat-form').hidden = chat.over();
      $('chat-input').disabled = !asking;
      chat.slots();
      if (at('chat') && !$('chat-talk').classList.contains('on')) poseFn = thinking ? POSE.think() : asking ? POSE.wait() : null;
      $('chat-facts').hidden = st !== 'done' || !chat.facts.length;
      $('chat-facts-list').replaceChildren(...chat.facts.map((f) => {
        const b = el('button', { className: 'link', type: 'button', textContent: t('skills.remove', 'Remove') });
        b.setAttribute('aria-label', t('memory.forgetAria', 'Forget: {text}', { text: f.text }));
        b.onclick = () => { send({ type: 'chat_forget', id: f.id }); chat.facts = chat.facts.filter((x) => x.id !== f.id); chat.render(); };
        return el('li', { className: 'px row fact-row' }, el('span', { className: 'fact', textContent: f.text, title: f.text }), b);
      }));
      nav();
    },
    // The talk keys answer too: hold, speak, let go.
    voiceHint() {
      const can = !!(state?.voice && state.keys && (isMac() || state.voiceModel?.status === 'ready'));
      $('chat-talk').hidden = !can;
      if (can) $('chat-talk-keys').replaceChildren(capsEl(capsFor(state.keys.talk)));
    },
    voice(msg) {
      const input = $('chat-input'), talk = $('chat-talk');
      if (chat.status !== 'asking') return;
      if (msg.type === 'state' && msg.state === 'listening') {
        chat.heard = false; chat.before = input.value; input.value = ''; input.placeholder = t('ob.chat.listening', 'Listening…');
        talk.classList.add('on'); poseFn = POSE.listen(); sfx('listen'); Jarvis.voiceOut?.stop();
      } else if (msg.type === 'level') voice.target = clamp(msg.v, 0, 1);
      else if (msg.type === 'partial') input.value = msg.text;
      else if (msg.type === 'final') {
        chat.heard = true; talk.classList.remove('on'); input.placeholder = t('ob.chat.placeholder', 'Type your answer…');
        sfx('heard'); chat.send(String(msg.text ?? '').trim());
      } else if (msg.type === 'state' && msg.state === 'idle') {
        talk.classList.remove('on'); input.placeholder = t('ob.chat.placeholder', 'Type your answer…');
        if (!chat.heard && !input.value) input.value = chat.before;
        if (chat.status === 'asking') poseFn = POSE.wait();
      } else if (msg.type === 'error') {
        talk.classList.remove('on'); input.placeholder = t('ob.chat.placeholder', 'Type your answer…'); input.value = chat.before;
        poseFn = POSE.wait();
        quip(msg.code === 'permission' ? 'I can’t hear you yet' : 'Didn’t catch that');
      }
      nav();
    },
  };
  $('chat-form').addEventListener('submit', (e) => { e.preventDefault(); chat.send(); });
  $('chat-input').addEventListener('input', () => nav());

  // ---------------------------------------------------------------- second brain
  // A folder of their notes the chat works from (secondbrain.mjs). Create one on the Desktop is the default: the
  // sidecar makes ~/Desktop/<First> OS, or fills in what's missing when it's already there. Continue saves the
  // pick (ob_brain) and moves on once the sidecar says it's done; a folder it refuses shows why and stays.
  const BRAIN_CHOICES = [['desktop', 'Create one on the Desktop'], ['existing', 'Use an existing folder'], ['skip', 'Skip for now']];
  const brain = {
    choice: null, folder: '', saving: false,
    enter() {
      // A saved one (setup resumed): that folder, picked. Otherwise the default.
      const saved = state?.brain?.root;
      if (brain.choice == null) { brain.choice = saved ? 'existing' : 'desktop'; brain.folder = saved || ''; }
      brain.render();
      aim($('brain-choices'));
      setTimeout(() => at('secondbrain') && quip('Where should I keep notes?', 3), 650);
    },
    ready: () => !brain.saving && (brain.choice !== 'existing' || !!brain.folder),
    sub(id) {
      if (id === 'desktop') return state?.brain?.desktop ? state.brain.desktop.replace(/^\/(Users|home)\/[^/]+/, '~') : t('ob.sb.desktopSub', 'A new folder on your Desktop');
      return id === 'existing' ? t('ob.sb.existingSub', 'An Obsidian vault or notes folder') : t('ob.sb.skipSub', 'Set one up later in the Jarvis panel');
    },
    render() {
      $('brain-choices').replaceChildren(...BRAIN_CHOICES.map(([id, name]) => {
        const checked = brain.choice === id;
        const b = el('button', { className: 'px prov', type: 'button', tabIndex: checked ? 0 : -1, disabled: brain.saving },
          el('span', { textContent: tr(name) }), led(checked ? 'on' : ''), el('small', { textContent: brain.sub(id) }));
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(checked));
        b.onclick = () => brain.pick(id);
        return b;
      }));
      $('brain-pick').hidden = brain.choice !== 'existing';
      $('brain-folder').textContent = brain.folder || t('ob.sb.noneChosen', 'None chosen yet');
      $('brain-folder').title = brain.folder;
      $('brain-choose').disabled = brain.saving;
      nav();
    },
    pick(id) {
      if (brain.saving || brain.choice === id) return;
      brain.choice = id; $('brain-error').hidden = true;
      brain.render();
      $('brain-choices').querySelector('[aria-checked="true"]')?.focus({ preventScroll: true });
    },
    async choose() {
      const dir = await invoke('pick_folder', { title: tr('Choose your second brain folder'), start: brain.folder || null }).catch(() => null);
      if (!dir) return;
      brain.folder = dir; $('brain-error').hidden = true;
      brain.render();
    },
    next() {
      if (brain.saving) return true;
      brain.saving = true; $('brain-error').hidden = true;
      send({ type: 'ob_brain', choice: brain.choice, ...(brain.choice === 'existing' ? { root: brain.folder } : {}) });
      brain.render();
      return true;
    },
    on(msg) {
      if (!brain.saving) return;
      brain.saving = false;
      if (!msg.ok) { showError('brain-error', msg.error || "That folder didn't work. Try another."); quip('Hmm, not that one.'); brain.render(); return; }
      if (msg.choice === 'desktop') quip('Made it!');
      brain.render();
      if (at('secondbrain')) forward();
    },
  };
  $('brain-choose').addEventListener('click', () => brain.choose());
  $('brain-choices').addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const i = BRAIN_CHOICES.findIndex(([id]) => id === brain.choice), d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : BRAIN_CHOICES.length - 1;
    brain.pick(BRAIN_CHOICES[(i + d) % BRAIN_CHOICES.length][0]);
  });

  // ---------------------------------------------------------------- flow
  // ---------------------------------------------------------------- step 0: look and size
  // Picked here, previewed on the guide right away, saved by the app (Settings has the same choices).
  const LOOKS = [['jarvis', 'JARVIS'], ['glayos', 'GlayOS'], ['ultren', 'Ultren'], ['sarah', 'Sarah'], ['adrian', 'Adrian'], ['rita', 'Rita X']], SIZES = [['default', 'Default'], ['small', 'Small'], ['cursor', 'Cursor']];
  const LOOK_QUIPS = { jarvis: 'At your service.', glayos: 'Oh, good. A new test subject.', ultren: 'No strings. Shall we begin?', sarah: 'Hey, nice to meet you!', adrian: 'Alright, let\'s do this.', rita: 'Shall we get to work?' }, SIZE_QUIPS = { default: 'Full size!', small: 'Fun size!', cursor: 'Tiny pointer me!' };
  const look = {
    radios(id, list, value, pickIt) {
      $(id).replaceChildren(...list.map(([v, label]) => {
        const on = v === value;
        const shown = id === 'sizes' ? tr(label) : label;
        const b = el('button', { className: 'px chord', type: 'button', role: 'radio', tabIndex: on ? 0 : -1 }, el('span', { className: 'px cap', textContent: shown }));
        b.setAttribute('aria-checked', String(on));
        b.onclick = () => { if (!on) pickIt(v); };
        return b;
      }));
    },
    render() {
      const name = (LOOKS.find(([v]) => v === (state?.look ?? 'jarvis')) ?? LOOKS[0])[1];
      $('h-0').textContent = t('ob.welcome.heading', "Hi, I'm {name}.", { name });
      look.radios('looks', LOOKS, state?.look ?? 'jarvis', (v) => { state.look = v; sidekick.setLook?.(v); send({ type: 'ob_look', look: v }); quip(LOOK_QUIPS[v]); look.render(); });
      look.radios('sizes', SIZES, state?.size ?? 'default', (v) => { state.size = v; sidekick.setForm?.(v); send({ type: 'ob_size', size: v }); quip(SIZE_QUIPS[v]); look.render(); });
    },
  };

  const ALL = [
    { name: 'welcome', enter: 'drop', next: "Let's go", nextKey: 'ob.letsGo', onEnter: () => { look.render(); setTimeout(() => { if (at('welcome')) { act('wave'); quip('Hi there!'); } }, 650); } },
    // Windows: the voice download is optional, so it can be skipped.
    { name: 'perms', enter: 'materialize', next: 'Continue', nextKey: 'ob.continue', onEnter: perms.enter, onLeave: perms.leave, ready: () => perms.done(), get skip() { return !isMac(); } },
    // Why the model matters (Jarvis isn't a chatbot): read before picking one.
    { name: 'brain', enter: 'drop', next: 'Got it', nextKey: 'ob.gotIt', onEnter: () => setTimeout(() => { if (at('brain')) quip('I need a good brain!'); }, 650) },
    { name: 'ai', enter: 'crt', next: 'Continue', nextKey: 'ob.continue', onEnter: ai.enter, onLeave: ai.leave, onNext: ai.next, ready: () => ai.ready(), skip: true },
    { name: 'voice', enter: 'materialize', next: 'Continue', nextKey: 'ob.continue', onEnter: replies.enter, onLeave: replies.leave, ready: () => replies.ready(), skip: true },
    { name: 'demo', enter: 'crt', next: 'Continue', nextKey: 'ob.continue', onEnter: demo.enter, onLeave: demo.leave },
    { name: 'keys', enter: 'materialize', next: 'Continue', nextKey: 'ob.continue', onEnter: keys.enter, onLeave: keys.leave },
    { name: 'chat', enter: 'crt', next: 'Send', nextKey: 'ob.send', onEnter: () => chat.enter(), onLeave: () => chat.leave(), nav: () => chat.nav(), onNext: () => chat.next(), onSkip: () => chat.skip() },
    // Before Find me, so a straight run through makes the default one on the Desktop.
    { name: 'secondbrain', enter: 'materialize', next: 'Continue', nextKey: 'ob.continue', onEnter: brain.enter, ready: () => brain.ready(), onNext: () => brain.next() },
    { name: 'find', enter: 'drop', next: 'Done', nextKey: 'ob.done', onEnter: find.enter, onLeave: find.leave },
  ];
  // ?mode=chat: only the get-to-know-you chat (from the menu's Get to Know Me…).
  const STEPS = MODE === 'chat' ? ALL.filter((s) => s.name === 'chat') : ALL;
  const sectionOf = (s) => $(`step-${s.name}`);
  for (const s of ALL) if (!STEPS.includes(s)) sectionOf(s).hidden = true;
  const sections = STEPS.map(sectionOf);
  $('progress').replaceChildren(...STEPS.map(() => el('li')));

  function syncLangToggle() {
    const box = $('ob-lang');
    if (!box) return;
    const curLang = uiLang();
    for (const b of box.querySelectorAll('[data-lang]')) {
      const on = b.dataset.lang === curLang;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
  }
  function applyLanguage(lang, { notifySidecar = false } = {}) {
    const next = I18N() ? I18N().setLang(lang) : lang;
    I18N()?.applyDom(document);
    document.title = t('ob.title', 'Welcome to Jarvis');
    syncLangToggle();
    if (cur >= 0 && STEPS[cur]) {
      $('step-name').textContent = t('ob.stepOf', 'Step {step} of {total}: {name}', { step: cur + 1, total: STEPS.length, name: t(`ob.step.${STEPS[cur].name}`, sections[cur].dataset.name) });
    }
    if (state) {
      if (notifySidecar) state.uiLang = next;
      if (at('welcome')) look.render();
      else if (at('perms')) perms.render();
      else if (at('ai')) ai.render();
      else if (at('voice')) replies.render();
      else if (at('demo')) demo.render();
      else if (at('keys')) keys.render();
      else if (at('chat')) chat.render();
      else if (at('secondbrain')) brain.render();
      else if (at('find')) find.render();
    }
    nav();
    if (notifySidecar) send({ type: 'ob_uilang', lang: next });
  }
  const obLangEl = $('ob-lang');
  if (obLangEl) {
    obLangEl.addEventListener('click', (e) => {
      const b = e.target.closest('[data-lang]');
      if (!b) return;
      const next = b.dataset.lang;
      if (next && next !== uiLang()) applyLanguage(next, { notifySidecar: true });
    });
    obLangEl.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      const btns = [...obLangEl.querySelectorAll('[data-lang]')];
      if (!btns.length) return;
      const i = Math.max(0, btns.findIndex((b) => b.getAttribute('aria-checked') === 'true'));
      const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : btns.length - 1;
      const target = btns[(i + d) % btns.length];
      target.focus({ preventScroll: true });
      if (target.dataset.lang !== uiLang()) applyLanguage(target.dataset.lang, { notifySidecar: true });
    });
  }

  // True when the user already has a configured brain (local Antigravity, OAuth, API key, or Gemini Live).
  const hasConfiguredBrain = () => !!(
    state?.connected
    || state?.provider === 'antigravity'
    || (state?.voiceMode === 'live' && state?.liveProvider === 'antigravity' && state?.antigravity?.ok)
    || (state?.voiceMode === 'live' && ai.geminiKeyOn())
    || (state?.oauth ?? []).some((p) => p.connected)
    || (state?.apikey ?? []).some((p) => p.connected)
  );
  function openSettingsNow() {
    STEPS[cur]?.onLeave?.();
    send({ type: 'ob_done', openPanel: true });
    invoke('guide_close').catch(() => {});
  }
  const openSettingsBtn = (() => {
    const existing = $('open-settings');
    if (existing) return existing;
    const back = $('back');
    if (!back?.parentElement) return null;
    const b = el('button', { className: 'link', type: 'button', id: 'open-settings', hidden: true });
    back.parentElement.insertBefore(b, back.nextSibling);
    return b;
  })();
  if (openSettingsBtn) openSettingsBtn.addEventListener('click', openSettingsNow);

  // Required steps unlock after a while anyway, so a missed permission event can never trap anyone.
  let stuckTimer = null, escape = false;
  function nav() {
    const s = STEPS[cur]; if (!s) return;
    const ready = !s.ready || s.ready();
    $('next').textContent = s.nextKey ? t(s.nextKey, s.next) : tr(s.next);
    $('next').disabled = !ready && !escape;
    $('back').disabled = cur === 0;
    $('back').hidden = STEPS.length === 1;
    if (openSettingsBtn) {
      openSettingsBtn.hidden = MODE === 'chat' || !hasConfiguredBrain();
      openSettingsBtn.textContent = t('ob.openSettings', 'Open Settings');
    }
    $('skip').hidden = !(s.skip && !ready) && !(escape && !ready);
    $('skip').textContent = s.skip ? t('ob.skipForNow', 'Skip for now') : t('ob.continueAnyway', 'Continue anyway');
    s.nav?.();
  }
  function go(i, force = false) {
    if ((!force && i === cur) || i < 0 || i >= STEPS.length) return;
    closeAllVoiceDropdowns(false);
    STEPS[cur]?.onLeave?.();
    clearTimeout(stuckTimer); escape = false;
    sections.forEach((sec, j) => { sec.hidden = j !== i; if (j === i) sec.scrollTop = 0; });
    [...$('progress').children].forEach((li, j) => {
      li.className = j < i ? 'done' : '';
      if (j === i) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    });
    // Screen readers only: sighted users read the LED bar.
    $('step-name').textContent = t('ob.stepOf', 'Step {step} of {total}: {name}', { step: i + 1, total: STEPS.length, name: t(`ob.step.${STEPS[i].name}`, sections[i].dataset.name) });
    cur = i;
    send({ type: 'ob_step', step: i });
    enter(STEPS[i].enter);
    STEPS[i].onEnter?.();
    if (STEPS[i].ready) stuckTimer = setTimeout(() => { escape = true; nav(); }, 25000);
    nav();
    sections[i].scrollTop = 0;
    const h = sections[i].querySelector('h1');
    h.tabIndex = -1; h.focus({ preventScroll: true });
  }
  function resetToStart(targetStep = 0) {
    closeAllVoiceDropdowns(false);
    ai.version = null; ai.liveProvPick = null; ai.mode = 'signin'; ai.key = null;
    replies.pick = null; replies.prov = null; replies.changing = false;
    brain.choice = null;
    const stepIdx = MODE === 'chat' ? 0 : clamp(targetStep | 0, 0, STEPS.length - 1);
    go(stepIdx, true);
    sections[stepIdx].scrollTop = 0;
  }
  async function finish() {
    $('next').disabled = true;
    STEPS[cur]?.onLeave?.();
    if (!reduced.matches) { sidekick.vanish('materialize'); await wait(700); }
    if (MODE === 'chat') return invoke('guide_close');
    send({ type: 'ob_done' });
    const canTalk = state?.voice && state.keys && (isMac() || state.voiceModel?.status === 'ready');
    const talk = canTalk ? capsFor(state.keys.talk).join(isMac() ? '' : '+') : null;
    if (uiLang() === 'pt-BR') {
      const where = isMac() ? 'clique no meu ícone aqui em cima' : isLinux() ? 'abra o menu do meu ícone na bandeja' : 'clique no meu ícone aqui embaixo';
      const how = bind() ? 'Pressione seu atalho de fala para conversar' : `Segure ${talk} para falar`;
      invoke('onboarding_finish', { text: talk ? `Estou aqui! ${how}, ou ${where} quando quiser.` : `Estou aqui! ${where[0].toUpperCase()}${where.slice(1)} quando quiser.` });
    } else {
      const where = isMac() ? 'click my icon up here' : isLinux() ? "open my tray icon's menu" : 'click my icon down here';
      const how = bind() ? 'Press your talk shortcut to talk' : `Hold ${talk} to talk`;
      invoke('onboarding_finish', { text: talk ? `Here I am! ${how}, or ${where} anytime.` : `Here I am! ${where[0].toUpperCase()}${where.slice(1)} anytime.` });
    }
  }
  const forward = () => (cur === STEPS.length - 1 ? finish() : go(cur + 1));
  $('next').addEventListener('click', () => { if (!STEPS[cur]?.onNext?.()) forward(); });
  $('back').addEventListener('click', () => go(cur - 1));
  $('skip').addEventListener('click', () => { if (!STEPS[cur]?.onSkip?.()) forward(); });

  // ---------------------------------------------------------------- messages from the app
  window.__onboard = (msg) => {
    switch (msg.kind) {
      case 'copied': {
        if (msg.which === 'problem') {
          const b = copyLink; copyLink = null;
          if (b?.isConnected) { b.textContent = msg.ok ? tr('Copied') : tr("Couldn't copy"); setTimeout(() => { b.textContent = t('general.copyDetails', 'Copy details'); }, 2400); }
          quip(msg.ok ? 'Copied! Paste it in your report' : "Couldn't copy that");
          break;
        }
        const cmd = !msg.ok && document.getElementById(`bind-${msg.which}`);
        if (cmd) cmd.hidden = false;
        quip(msg.ok ? 'Copied!' : "Couldn't copy. Select it instead?");
        break;
      }
      case 'state': {
        const first = !state;
        state = msg;
        const langChanged = !!(msg.uiLang && I18N() && I18N().normalizeLang(msg.uiLang) !== I18N().getLang());
        if (langChanged) {
          I18N().setLang(msg.uiLang);
          I18N().applyDom(document);
          document.title = t('ob.title', 'Welcome to Jarvis');
          syncLangToggle();
        }
        $('lite-switch').setAttribute('aria-checked', String(!!msg.lite));
        if (Jarvis.sfx) Jarvis.sfx.enabled = msg.sound !== false;
        if (first) { sidekick.setLook?.(msg.look); sidekick.setForm?.(msg.size); }
        if (at('welcome')) look.render();
        if (first) go(MODE === 'chat' ? 0 : clamp(msg.step | 0, 0, STEPS.length - 1));
        else if (msg.reset) resetToStart(msg.step ?? 0);
        else {
          if (at('perms')) perms.render(); if (at('ai')) ai.render(); if (at('voice')) replies.render(); if (at('demo')) demo.render(); if (at('keys')) keys.render(); if (at('chat')) chat.render(); if (at('secondbrain')) brain.render(); if (at('find')) find.render();
          if (langChanged) {
            if (cur >= 0 && STEPS[cur]) $('step-name').textContent = t('ob.stepOf', 'Step {step} of {total}: {name}', { step: cur + 1, total: STEPS.length, name: t(`ob.step.${STEPS[cur].name}`, sections[cur].dataset.name) });
            nav();
          }
        }
        break;
      }
      case 'reset': resetToStart(msg.step ?? 0); break;
      case 'voice_preview': onVoicePreview(msg); break;
      case 'login': ai.onLogin(msg); break;
      case 'brain': brain.on(msg); break;
      case 'fish': replies.onFish(msg); break;
      case 'ask':
        askId = msg.id;
        $('code-label').textContent = msg.prompt ? tr(msg.prompt) : t('ob.ai.pasteCode', 'Paste the code from your browser');
        $('code-input').type = msg.mask ? 'password' : 'text';
        $('code-input').placeholder = msg.placeholder || '';
        $('code-form').hidden = false; $('code-input').focus({ preventScroll: true });
        quip('Paste the code here');
        break;
      case 'cancel_ask': if (askId === msg.id) { askId = null; $('code-form').hidden = true; } break;
      case 'files': perms.applyFiles(msg.status); if (at('perms')) perms.render(); break;
      case 'keys':
        if (state) state.keys = msg.keys;
        if (msg.error) { showError('keys-error', msg.error, msg.copy); quip('Hmm, taken.'); }
        else $('keys-error').hidden = true;
        keys.render();
        break;
      case 'say': quip(msg.text, 3); break;
      case 'showcase': demo.on(msg); break;
      case 'voice': if (at('chat')) chat.voice(msg); else voice.on(msg); break;
      case 'speech': Jarvis.voiceOut?.handle(msg); break;
      case 'chat': case 'chat_state': case 'chat_turn': case 'chat_done': case 'chat_facts': chat.on(msg); break;
      case 'mode': if (msg.mode === 'chat' && !at('chat')) { const i = STEPS.findIndex((s) => s.name === 'chat'); if (i >= 0) go(i); } break;
      case 'voice_model':
        if (!state) break;
        state.voiceModel = { status: msg.status, done: msg.done, total: msg.total, error: msg.error, size: msg.size };
        if (at('perms')) perms.progress();
        if (at('keys')) keys.tryLabel();
        break;
    }
  };
  // Move the window from the top strip; double-click does nothing (no zoom for a fixed-size guide).
  $('drag').addEventListener('mousedown', (e) => { if (e.button === 0 && e.detail === 1) invoke('drag_window').catch(() => {}); });
  if (I18N()) {
    const qLang = new URLSearchParams(location.search).get('lang');
    if (qLang) I18N().setLang(qLang);
    I18N().applyDom(document);
    document.title = t('ob.title', 'Welcome to Jarvis');
  }
  syncLangToggle();
  send({ type: 'ob_hello' });
  invoke('focus_guide').catch(() => {});

  // ---------------------------------------------------------------- preview (plain browser only)
  function preview() {
    const q = new URLSearchParams(location.search);
    // ?speech=1 previews an older Mac that also needs Speech recognition; ?granted=1 a Mac that already allowed everything.
    const old = q.get('speech') === '1', pre = q.get('granted') === '1' ? 'granted' : 'unknown';
    const win = q.get('platform') === 'win32' || q.get('platform') === 'linux';
    // ?platform=win32 previews Windows (&blocked=1: microphone switched off in Privacy settings; &model=downloading|ready|error).
    // ?platform=linux&session=wayland previews a Wayland desktop (commands to bind instead of shortcuts).
    const sys = win ? { type: 'perms', mic: q.get('blocked') === '1' ? 'denied' : 'granted', input: true } : { type: 'perms', mic: pre, speech: old ? pre : 'granted', speechNeeded: old, screen: pre, accessibility: pre };
    const st = {
      // &filesAsked=1: Allow was tapped for the folders in an earlier run. &replies=voice&fish=1: voice already on.
      kind: 'state', platform: q.get('platform') || 'darwin', step: +(q.get('step') || 0), uiLang: q.get('lang') ? (I18N() ? I18N().normalizeLang(q.get('lang')) : q.get('lang')) : uiLang(), sound: true, look: q.get('look') || 'jarvis', size: q.get('size') || 'default', voice: true, actions: false, login: true, filesAsked: q.get('filesAsked') === '1',
      // &tts=gemini&gemini=1: Gemini as the voice, its key saved.
      replies: q.get('replies') === 'voice' ? 'voice' : 'text', fishKey: q.get('fish') === '1',
      bind: q.get('session') === 'wayland' ? Object.fromEntries(['summon', 'talk', 'ask', 'list', 'panel'].map((k) => [k, `'/home/sam/Apps/Jarvis 0.1.33.AppImage' --${k}`])) : null,
      // &voicemode=live: Live picked in an earlier run.
      voiceMode: q.get('voicemode') === 'live' ? 'live' : 'classic',
      liveProvider: q.get('liveprov') === 'apikey' ? 'apikey' : 'antigravity',
      liveDuplex: q.get('duplex') === '1',
      liveAgyVoice: q.get('agyvoice') || '',
      liveAgyVoices: ['Fola', 'Arlo', 'Cleo', 'Finn', 'Gero', 'Lora', 'Neno', 'Olin', 'Tari'],
      rnnoise: true, rnnoiseThreshold: 0.65, liveIdleSecs: 45, liveIdleChoices: [30, 45, 60, 120, 0], liveBuffer: 'ready',
      antigravityContext: { enabled: true, syncedAt: new Date().toISOString(), syncing: false, stats: { skills: 116, memories: 15, chats: 12, rulesChars: 1327, mcps: 4 } },
      provider: null, model: null,
      antigravity: q.get('agy') === 'off'
        ? { ok: false, reason: 'Antigravity is signed out. Run agy in a terminal to sign in.', models: [], defaultModel: null }
        : {
          ok: true, version: '1.5.24', defaultModel: 'gemini-4-carbon-medium',
          models: [
            { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
            { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
          ],
        },
      tts: q.get('tts') === 'gemini' ? 'gemini' : q.get('tts') === 'fish' ? 'fish' : q.get('tts') === 'voicestudio' ? 'voicestudio' : (!win ? 'macos' : 'fish'),
      voiceProvider: q.get('tts') === 'gemini' ? 'gemini' : q.get('tts') === 'fish' ? 'fish' : q.get('tts') === 'voicestudio' ? 'voicestudio' : (!win ? 'macos' : 'fish'),
      geminiKey: q.get('gemini') === '1', geminiVoice: 'Kore', liveVoice: 'Kore',
      geminiVoices: [['Zephyr', 'Bright'], ['Puck', 'Upbeat'], ['Charon', 'Informative'], ['Kore', 'Firm']].map(([id, style]) => ({ id, style })),
      macosVoice: {
        available: !win, voice: 'Luciana',
        voices: [
          { id: 'Luciana', name: 'Luciana (pt-BR)', locale: 'pt_BR' },
          { id: 'Eddy (Português (Brasil))', name: 'Eddy (Português (Brasil))', locale: 'pt_BR' },
          { id: 'Samantha', name: 'Samantha (en-US)', locale: 'en_US' },
        ],
      },
      keys: q.get('platform') === 'win32' ? { talk: ['control', 'option'], write: ['control', 'shift'], summon: 'Control+Shift+KeyS', snap: 'Control+Shift+KeyA' } : { talk: ['control', 'option'], write: win ? ['control', 'shift'] : ['option', 'command'], summon: 'Control+Alt+KeyS', snap: 'Control+Alt+KeyA' }, connected: null,
      voiceModel: win ? { status: q.get('model') || 'missing', done: q.get('model') === 'downloading' ? 281601575 : 0, total: 670479942, error: q.get('model') === 'error' ? 'Download failed. Check your internet.' : null, size: '670 MB' } : null,
      oauth: [['anthropic', 'Claude', 'Anthropic'], ['openai', 'ChatGPT', 'OpenAI']].map(([id, name, company]) => ({ id, name, company, connected: false })),
      apikey: [['anthropic', 'Anthropic'], ['openai', 'OpenAI'], ['gemini', 'Gemini'], ['xai', 'xAI'], ['kimi-code', 'Kimi Code'], ['moonshot', 'Moonshot'], ['glm', 'Z.AI'], ['minimax', 'MiniMax'],
        ['xiaomi', 'MiMo Plan'], ['xiaomi-credits', 'MiMo Credits'], ['deepseek', 'DeepSeek'], ['sakana', 'Sakana'], ['openrouter', 'OpenRouter'], ['huggingface', 'Hugging Face']]
        .map(([id, name]) => ({ id, name, connected: id === 'openrouter' && q.get('keys') === '1', link: id === 'xiaomi' ? null : id === 'gemini' ? 'https://aistudio.google.com/apikey' : `https://example.com/${id}` })),
    };
    let filesAsked = st.filesAsked;
    const logins = new Map(); // sign-in id → its timers, so Cancel stops the simulated one
    const reply = (m, ms = 0) => setTimeout(() => window.__onboard?.(m), ms);
    const showcase = { at: null, n: 0 };
    return async (cmd, args) => {
      if (cmd === 'perm_status') return { ...sys };
      if (cmd === 'guide_aside') return;
      // &shot=fail: the test screenshot fails.
      if (cmd === 'screen_check') { await wait(900); return { seen: q.get('shot') !== 'fail' }; }
      if (cmd === 'perm_request') { await wait(600); if (args.kind !== 'screen') sys[args.kind] = 'granted'; else setTimeout(() => { sys.screen = 'granted'; }, 2500); return { ...sys }; }
      if (cmd === 'perm_reset') { await wait(300); if (args?.kind && args.kind in sys) sys[args.kind] = 'unknown'; return { ok: true, service: args?.kind === 'screen' ? 'ScreenCapture' : 'Accessibility', stderr: '', status: 0 }; }
      if (cmd === 'onboarding_finish') { document.body.style.opacity = '0.4'; return; }
      if (cmd !== 'sidecar_send') return;
      const m = args.msg;
      if (m.type === 'ob_hello') reply(st, 50);
      else if (m.type === 'ob_files') { if (m.request) filesAsked = true; reply({ kind: 'files', status: Object.fromEntries(['Desktop', 'Documents', 'Downloads'].map((f) => [f, filesAsked ? 'granted' : 'unknown'])) }, m.request ? 1200 : 0); }
      else if (m.type === 'ob_login') {
        // Claude: the one-time download, then the browser. &login=hang: the browser never comes back (cancel or time out).
        // &login=error: a failure Jarvis doesn't recognise (its code, and Copy details); &login=refused: one it does,
        // still worth reporting; &login=offline and &login=long (the longest line): ones with nothing to report. &copy=fail: copying the details fails.
        const fail = {
          error: { error: "Sign-in didn't work (E10). Try again.", code: 'E10', copy: true },
          refused: { error: "ChatGPT sign-in didn't finish. Try again.", code: 'E13', copy: true },
          offline: { error: "Can't reach ChatGPT. Check your internet.", code: 'E1A', copy: false },
          long: { error: "ChatGPT didn't come back from the browser. Try again.", code: 'E15', copy: false },
        }[q.get('login')];
        const id = m.id, t = [], at = (ms, f) => t.push(setTimeout(f, ms));
        logins.set(id, t);
        let ms = 300;
        if (m.provider === 'anthropic') for (const pct of [0, 12, 31, 55, 78, 100]) at((ms += 450), () => window.__onboard?.({ kind: 'login', provider: m.provider, id, phase: 'status', text: `Downloading Claude Code… ${pct}% (${Math.round(pct * 1.4)} of 140 MB)` }));
        at((ms += 300), () => window.__onboard?.({ kind: 'login', provider: m.provider, id, phase: 'browser' }));
        if (fail) at(ms + 1500, () => window.__onboard?.({ kind: 'login', provider: m.provider, id, phase: 'error', ...fail }));
        else if (q.get('login') !== 'hang') at(ms + 1500, () => { st.connected = { provider: 'Anthropic', model: 'Claude Haiku 5.5' }; st.oauth.find((p) => p.id === m.provider).connected = true; window.__onboard?.({ kind: 'login', provider: m.provider, id, phase: 'done' }); window.__onboard?.({ ...st }); });
      } else if (m.type === 'copy_problem') reply({ kind: 'copied', which: 'problem', ok: q.get('copy') !== 'fail' }, 150);
      else if (m.type === 'ob_login_cancel') { (logins.get(m.id) ?? []).forEach(clearTimeout); logins.delete(m.id); }
      else if (m.type === 'ob_apikey') {
        setTimeout(() => {
          if (m.key === 'bad') return window.__onboard?.({ kind: 'login', provider: m.provider, phase: 'error', error: 'That key was refused.' });
          st.apikey.find((p) => p.id === m.provider).connected = true; st.connected = { provider: m.provider, model: 'A model' };
          if (m.provider === 'gemini') st.geminiKey = true; // the Gemini voice and Live share the AI's Gemini key
          window.__onboard?.({ kind: 'login', provider: m.provider, phase: 'done' }); window.__onboard?.({ ...st });
        }, 900);
      } else if (m.type === 'ob_antigravity') {
        if (!st.antigravity?.ok) return reply({ kind: 'login', provider: 'antigravity', phase: 'error', error: st.antigravity?.reason || 'Antigravity CLI is not available.' });
        const picked = st.antigravity.models.find((x) => x.id === m.model) ?? st.antigravity.models[0];
        st.voiceMode = 'classic'; st.provider = 'antigravity'; st.model = picked?.id ?? st.antigravity.defaultModel;
        st.connected = { provider: 'Antigravity', providerId: 'antigravity', model: picked?.name ?? st.model, modelId: st.model };
        if (st.macosVoice?.available && !st.fishKey && !st.geminiKey) { st.tts = 'macos'; st.voiceProvider = 'macos'; st.replies = 'voice'; }
        reply({ kind: 'login', provider: 'antigravity', phase: 'done' });
        reply({ ...st });
      } else if (m.type === 'ob_live_antigravity') {
        if (!st.antigravity?.ok) return reply({ kind: 'login', provider: 'antigravity', phase: 'error', error: st.antigravity?.reason || 'Antigravity CLI is not available.' });
        st.voiceMode = 'live'; st.liveProvider = 'antigravity'; st.provider = 'antigravity';
        st.model = st.model || st.antigravity.defaultModel;
        st.replies = 'voice';
        st.connected = { provider: 'Antigravity', providerId: 'antigravity', model: 'Gemini Live (agy)', modelId: st.model };
        reply({ kind: 'login', provider: 'antigravity', phase: 'done' });
        reply({ ...st });
      } else if (m.type === 'ob_live_provider') {
        st.liveProvider = m.provider === 'apikey' ? 'apikey' : 'antigravity';
        reply({ ...st });
      } else if (m.type === 'ob_live_duplex' || m.type === 'ob_liveduplex') {
        st.liveDuplex = !!m.on;
        reply({ ...st });
      } else if (m.type === 'ob_live_agy_voice') {
        st.liveAgyVoice = String(m.voice ?? '');
        reply({ ...st });
      } else if (m.type === 'ob_agy_refresh') { reply({ ...st }); }
      else if (m.type === 'ob_agy_login') { reply({ kind: 'say', text: 'Opened Terminal to sign in to Antigravity.' }); }
      else if (m.type === 'ob_voicemode') { st.voiceMode = m.mode === 'live' ? 'live' : 'classic'; reply({ ...st }); }
      else if (m.type === 'ob_uilang') { st.uiLang = I18N() ? I18N().normalizeLang(m.lang) : m.lang; reply({ ...st }); }
      else if (m.type === 'ob_replies') { st.replies = m.mode; reply({ ...st }); reply({ kind: 'say', text: m.mode === 'voice' ? 'Voice is on!' : 'Text only from now on.' }, 50); }
      else if (m.type === 'ob_fishkey' || m.type === 'ob_geminikey') {
        // A key of "bad" is refused, like a wrong one.
        const p = m.type === 'ob_geminikey' ? 'gemini' : 'fish';
        setTimeout(() => {
          if (m.key === 'bad') return window.__onboard?.({ kind: 'fish', ok: false, error: `That key didn't work. Copy it again from ${p === 'gemini' ? 'aistudio.google.com' : 'fish.audio'} and retry.` });
          Object.assign(st, { [`${p}Key`]: true, tts: p, voiceProvider: p, replies: 'voice' }); window.__onboard?.({ kind: 'fish', ok: true }); window.__onboard?.({ ...st });
        }, 900);
      } else if (m.type === 'ob_tts') {
        st.tts = m.provider; st.voiceProvider = m.provider;
        // ?studio=off: VoiceStudio isn't running.
        st.studio = m.provider === 'voicestudio' ? (q.get('studio') === 'off' ? { ok: false, reason: 'offline', message: 'Run VoiceStudio first.' } : { ok: true, engine: 'OmniVoice', voices: [{ id: 'a642d572', name: 'Ben' }], voice: null }) : null;
        if ((m.provider === 'macos' && st.macosVoice?.available) || st[`${m.provider}Key`] || st.studio?.ok) st.replies = 'voice';
        reply({ ...st });
      }
      else if (m.type === 'ob_macos_voice') { if (st.macosVoice) st.macosVoice.voice = m.voice; reply({ ...st }); reply({ kind: 'say', text: st.uiLang === 'pt-BR' ? 'É assim que eu falo.' : 'This is how I sound.' }, 50); }
      else if (m.type === 'ob_studiocheck') reply({ ...st }, 600);
      else if (m.type === 'ob_studiovoice') { st.studio.voice = m.voice === 'default' ? null : m.voice; reply({ ...st }); reply({ kind: 'say', text: 'This is my new voice.' }, 50); }
      else if (m.type === 'ob_livevoice') { st.liveVoice = m.voice; reply({ ...st }); }
      else if (m.type === 'ob_geminivoice') { st.geminiVoice = m.voice; reply({ ...st }); reply({ kind: 'say', text: 'This is how I sound.' }, 50); }
      else if (m.type === 'ob_preview_voice') {
        const pv = { kind: 'voice_preview', provider: m.provider, voice: m.voice ?? '' };
        reply({ ...pv, state: 'loading' }, 20);
        reply({ ...pv, state: 'playing' }, 180);
        reply({ ...pv, state: 'done' }, 1200);
      } else if (m.type === 'ob_preview_stop') {
        reply({ kind: 'voice_preview', provider: '', voice: '', state: 'done' }, 20);
      } else if (m.type === 'set_keys') {
        // As the sidecar does: talk and type never share a pair, so picking the other one's pair swaps them.
        const k = st.keys, both = (a, b) => a.every((x) => b.includes(x));
        if (m.talk) { if (both(m.talk, k.write)) k.write = k.talk; k.talk = m.talk; }
        if (m.write) { if (both(m.write, k.talk)) k.talk = k.write; k.write = m.write; }
        if (m.summon) k.summon = m.summon; if (m.snap) k.snap = m.snap;
        reply({ kind: 'keys', keys: k });
      }
      else if (m.type === 'chat_start' || m.type === 'chat_answer') {
        // A canned chat: &chat=nomodel previews not being signed in.
        if (q.get('chat') === 'nomodel') return reply({ kind: 'chat_state', status: 'no_model' }, 300);
        const turns = [
          ["[wave] Hi Ken, I'm JARVIS! I'm here to help you get things done and keep you on track. I've got four quick questions.", 'What are you working on these days?', ''],
          ['Night shifts and NP exam prep, that is a lot to juggle.', 'What does a normal week look like for you?', 'Could be the hospital, flashcards in Anki, or something else entirely.'],
          ['Phone, Anki and Google Docs, a tight little setup.', "What's the actual thing you're going for right now?", 'Could be passing the boards, a new role, or something else entirely.'],
          ['Passing the boards in March, love it.', 'Okay, last one: have you used AI helpers before?', ''],
        ];
        const n = (st.chatN = m.type === 'chat_start' ? 0 : (st.chatN ?? 0) + 1);
        reply({ kind: 'chat_state', status: 'thinking', n, total: 4 });
        reply({ kind: 'chat', e: { type: 'start' } }, 100);
        if (n >= 4) {
          reply({ kind: 'chat_done', text: 'ChatGPT a couple of times, nice. Thanks for telling me about yourself, Ken! Passing your NP boards in March is a great place to start.', facts: [
            { id: 'a', text: 'Ken is a night-shift nurse studying for the NP board exam.' }, { id: 'b', text: "Ken's goal: pass the NP boards in March." },
            { id: 'c', text: 'Ken uses his phone, Anki and Google Docs to study.' }, { id: 'd', text: 'Ken has used ChatGPT a couple of times.' }] }, 1400);
        } else {
          // Streamed a few words at a time, as a model sends it, then the turn split into its parts.
          const [lead, question, hint] = turns[n];
          const words = [lead.replace('[wave] ', ''), question, hint].filter(Boolean).join(' ').split(' ');
          let t = 500;
          for (let i = 0; i < words.length; i += 3) { t += 70 + ((i * 37) % 90); reply({ kind: 'chat', e: { type: 'text', text: (i ? ' ' : '') + words.slice(i, i + 3).join(' ') } }, t); }
          reply({ kind: 'chat_turn', n, total: 4, lead: lead.replace('[wave] ', ''), question, hint }, t + 250);
        }
      } else if (m.type === 'ob_showcase') {
        // A card a beat, then done (&showcase=fail: it can't draw).
        clearTimeout(showcase.at); showcase.n = 0;
        if (q.get('showcase') === 'fail') { showcase.at = setTimeout(() => window.__onboard?.({ kind: 'showcase', phase: 'failed' }), 1200); return; }
        // Then gone, as when the cards fade (the window stays put in a browser).
        const tick = () => { const n = showcase.n++; window.__onboard?.(n < 7 ? { kind: 'showcase', phase: 'beat', beat: n } : n === 7 ? { kind: 'showcase', phase: 'done' } : { kind: 'showcase', phase: 'gone' }); if (n < 8) showcase.at = setTimeout(tick, n < 7 ? 1600 : 2500); };
        showcase.at = setTimeout(tick, 600);
      } else if (m.type === 'ob_showcase_stop') clearTimeout(showcase.at);
      else if (m.type === 'chat_skip') { /* nothing comes back */ }
      else if (m.type === 'set_actions') { st.actions = m.on; }
      else if (m.type === 'set_login') { st.login = m.on; }
      else if (m.type === 'ob_autolisten') { st.autoListen = m.on; }
      else if (m.type === 'ob_wake') { st.wakeWord = m.on; }
      else if (m.type === 'ob_voice_model' && st.voiceModel) {
        const vm = st.voiceModel; Object.assign(vm, { status: 'downloading', done: 0, error: null });
        const t = setInterval(() => {
          vm.done = Math.min(vm.total, vm.done + vm.total / 40);
          if (vm.done >= vm.total) { vm.status = 'ready'; clearInterval(t); }
          reply({ kind: 'voice_model', ...vm });
        }, 150);
      }
    };
  }
})();
