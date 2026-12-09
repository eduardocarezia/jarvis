// The panel that opens from the menu bar or tray icon: a sidebar of pages. Home (what's going on) and Memory,
// then a page per group of settings: Model, Appearance, Speaking, Listening, Shortcuts, General, Permissions, Second brain, and What's new.
// The sidecar owns every value: it sends the whole state when the panel opens and after each change, and the
// panel sends back the same actions the menu used ({type:'menu', id}). Opened in a plain browser it shows a
// labelled preview with sample data instead.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const I18N = () => window.JarvisI18n;
  const fmtFb = (s, vars) => (!vars ? String(s ?? '') : String(s ?? '').replace(/\{([a-zA-Z0-9_]+)\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m)));
  const t = (key, fallback, vars) => (I18N() ? I18N().t(key, vars) : fmtFb(fallback ?? key, vars));
  const tr = (s, vars) => (s == null ? '' : I18N() ? I18N().tr(s, vars) : fmtFb(s, vars));
  const uiLang = () => (I18N() ? I18N().getLang() : 'en');
  const locale = () => (uiLang() === 'pt-BR' ? 'pt-BR' : 'en-US');
  const DEFAULT_TIME_ZONE = 'America/Sao_Paulo';
  const TAURI = window.__TAURI__?.core?.invoke;
  const invoke = TAURI ?? preview();
  const send = (msg) => invoke('sidecar_send', { msg }).catch(() => {});
  const hide = () => { stopPermPoll(); unguidePerms(true); invoke('panel_hide').catch(() => {}); };
  // An action from the menu's list. away: it happens on the desktop, so the panel steps aside first.
  const act = (id, away = false) => { if (away) hide(); send({ type: 'menu', id }); };

  function syncLangPills() {
    const cur = uiLang();
    for (const b of document.querySelectorAll('#side-lang [data-lang]')) {
      const on = b.dataset.lang === cur;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
  }
  function applyLanguage(lang, { notifySidecar = false, focusKey = null } = {}) {
    const api = I18N();
    const next = api ? api.setLang(lang) : (lang === 'en' ? 'en' : 'pt-BR');
    if (state) state.uiLang = next;
    api?.applyDom(document);
    syncLangPills();
    document.title = TAURI ? t('panel.title', 'Jarvis') : t('panel.previewTitle', 'Jarvis panel (preview with sample data)');
    const qb = $('head-quit');
    if (qb) qb.setAttribute('aria-label', qb.getAttribute('aria-pressed') === 'true' ? t('panel.quitConfirmAria', 'Confirm: quit Jarvis') : t('panel.quitAria', 'Quit Jarvis'));
    if (notifySidecar) act(`uilang:${next}`);
    if (state) render(focusKey);
  }

  let state = null, tab = 'home', deferred = false;
  // What's open in the panel itself: a key field (provider id, 'fish' or 'gemini'), the row action waiting for its
  // Confirm, each long list's page (pg) and how many rows fit on one (per, measured), Memory's tab and its search.
  const ui = { key: null, kind: {}, arm: null, add: { label: '', url: '', key: '', images: false }, addSent: null, pg: {}, per: {}, base: {}, rec: null, mtab: 'facts', tabs: {}, q: '', skillQ: '', bindShown: new Set() };
  let armTimer = 0;
  const disarm = () => { clearTimeout(armTimer); if (ui.arm) { ui.arm = null; return true; } return false; };

  // ---------------------------------------------------------------- custom in-app pixel voice dropdown
  // Replaces native OS <select> for voice pickers (Antigravity Gemini Live, Gemini API, macOS, VoiceStudio)
  // with a Jarvis pixel-framed listbox, smart viewport flip, keyboard navigation, and click-to-preview badges.
  const voiceDds = new Set();
  let openVoiceDd = null;
  let voicePreview = { provider: null, voice: null, state: 'idle', error: null };
  let voicePreviewTimer = 0;

  function closeOpenVoiceDd(returnFocus = false) {
    if (openVoiceDd) openVoiceDd.close(returnFocus);
  }
  function syncVoiceDdPreviews() {
    for (const dd of voiceDds) dd.syncPreview(voicePreview);
  }
  function previewPanelVoice(provider, voice) {
    if (!provider) return;
    clearTimeout(voicePreviewTimer);
    const v = String(voice ?? '');
    voicePreview = { provider, voice: v, state: 'loading', error: null };
    syncVoiceDdPreviews();
    const id = provider === 'antigravity' ? `preview:agy:${v}` : provider === 'gemini' ? `preview:gemini:${v}` : `preview:macos:${v}`;
    act(id);
  }
  function stopPanelVoicePreview() {
    clearTimeout(voicePreviewTimer);
    voicePreview = { provider: null, voice: null, state: 'idle', error: null };
    syncVoiceDdPreviews();
    act('preview:stop');
  }
  function onPanelVoicePreview(msg) {
    clearTimeout(voicePreviewTimer);
    voicePreview = {
      provider: msg.provider ?? voicePreview.provider,
      voice: msg.voice != null ? String(msg.voice) : voicePreview.voice,
      state: msg.state || 'idle',
      error: msg.error || null,
    };
    syncVoiceDdPreviews();
    if (voicePreview.state === 'done') {
      voicePreviewTimer = setTimeout(() => {
        if (voicePreview.state === 'done') {
          voicePreview = { provider: null, voice: null, state: 'idle', error: null };
          syncVoiceDdPreviews();
        }
      }, 1500);
    } else if (voicePreview.state === 'error' && voicePreview.error) {
      note(voicePreview.error, true);
    }
  }
  function createVoiceDropdown({ k, ariaLabel, options = [], value = '', provider = '', previewable = false, onSelect, onPreview, onStopPreview }) {
    const norm = options.map((o) => ({ value: String(o.value ?? o.id ?? ''), label: String(o.label ?? o.name ?? o.id ?? ''), style: o.style ? String(o.style) : '' }));
    let curVal = String(value ?? '');
    let isOpen = false;
    let hiIdx = -1;
    const listId = `dd-list-${k}`;

    const nameEl = el('span', { className: 'dd-name' });
    const styleEl = el('span', { className: 'dd-style' });
    const badgeLed = el('span', { className: 'led', 'aria-hidden': 'true' });
    const badgeText = el('span', {});
    const badge = el('span', { className: 'dd-live-badge', hidden: true }, badgeLed, badgeText);
    const chev = el('span', { className: 'dd-chev', 'aria-hidden': 'true' });
    const trigger = el('button', {
      className: 'px dd-trigger', type: 'button', role: 'combobox',
      'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-controls': listId,
      'aria-label': tr(ariaLabel), 'data-k': k,
    }, el('span', { className: 'dd-val' }, nameEl, styleEl), badge, chev);

    const previewBtn = previewable
      ? el('button', { className: 'px btn ghost mini dd-preview-btn', type: 'button', 'data-k': `preview:${k}` })
      : null;

    const scrollBox = el('div', { className: 'dd-scroll' });
    const menu = el('div', { className: 'px dd-menu', id: listId, role: 'listbox', 'aria-label': tr(ariaLabel), hidden: true }, scrollBox);
    const wrap = el('div', { className: 'dd-wrap', 'data-voice-dd': k, 'data-provider': provider },
      el('div', { className: 'dd-bar' }, trigger, previewBtn), menu);

    const isActiveFor = (pv) => !!(pv && previewable && pv.provider && pv.provider === provider && (pv.state === 'loading' || pv.state === 'playing'));

    function syncTrigger() {
      const picked = norm.find((o) => o.value === curVal) ?? norm[0] ?? null;
      nameEl.textContent = picked ? picked.label : t('voiceDd.selectVoice', 'Select a voice');
      styleEl.textContent = picked?.style || '';
      styleEl.hidden = !picked?.style;
      for (const optEl of scrollBox.children) {
        const on = optEl.getAttribute('data-val') === curVal;
        optEl.setAttribute('aria-selected', String(on));
        const dot = optEl.querySelector('.led');
        if (dot) dot.className = `led${on ? ' on' : ''}`;
      }
      syncPreview(voicePreview);
    }

    function syncPreview(pv) {
      if (!previewBtn) { badge.hidden = true; return; }
      const sameProv = !!(pv && pv.provider === provider);
      const loading = sameProv && pv.state === 'loading';
      const playing = sameProv && pv.state === 'playing';
      const failed = sameProv && pv.state === 'error';
      const picked = norm.find((o) => o.value === curVal) ?? norm[0];
      const vLabel = picked?.label || curVal || t('voiceDd.defaultVoice', 'Default');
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
      const vw = innerWidth || 640, vh = innerHeight || 600, gut = 10;
      const w = Math.min(vw - gut * 2, Math.max(r.width || 220, 220));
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
      // Correct fixed coordinates if an ancestor animation/frame shifts the viewport origin (same as #tip).
      const at = menu.getBoundingClientRect();
      if (at && Number.isFinite(at.left) && at.width > 50) {
        menu.style.left = `${left + (left - Math.round(at.left))}px`;
        if (!flip && Number.isFinite(at.top)) {
          const top = Math.round(r.bottom + 4);
          menu.style.top = `${top + (top - Math.round(at.top))}px`;
        }
      }
    }

    function setHighlight(idx) {
      if (!norm.length) { hiIdx = -1; return; }
      hiIdx = ((idx % norm.length) + norm.length) % norm.length;
      const kids = [...scrollBox.children];
      kids.forEach((n, i) => n.classList.toggle('hi', i === hiIdx));
      const activeOpt = kids[hiIdx];
      if (activeOpt) {
        trigger.setAttribute('aria-activedescendant', activeOpt.id);
        activeOpt.scrollIntoView?.({ block: 'nearest' });
      }
    }

    function selectIndex(idx) {
      const opt = norm[idx];
      if (!opt) return;
      curVal = opt.value;
      syncTrigger();
      close(true);
      onSelect?.(opt.value);
    }

    function open(startOffset = 0) {
      if (!norm.length) return;
      if (openVoiceDd && openVoiceDd !== ctrl) openVoiceDd.close(false);
      isOpen = true;
      openVoiceDd = ctrl;
      wrap.setAttribute('data-dd-open', 'true');
      trigger.setAttribute('aria-expanded', 'true');
      menu.hidden = false;
      menu.classList.add('open');
      positionMenu();
      const selIdx = Math.max(0, norm.findIndex((o) => o.value === curVal));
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
      if (returnFocus) trigger.focus();
    }

    function onKey(e) {
      if (e.key === 'ArrowDown') {
        e.preventDefault(); e.stopPropagation();
        if (!isOpen) open(0); else setHighlight(hiIdx + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault(); e.stopPropagation();
        if (!isOpen) open(0); else setHighlight(hiIdx - 1);
      } else if (e.key === 'Home' && isOpen) {
        e.preventDefault(); e.stopPropagation(); setHighlight(0);
      } else if (e.key === 'End' && isOpen) {
        e.preventDefault(); e.stopPropagation(); setHighlight(norm.length - 1);
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault(); e.stopPropagation();
        if (!isOpen) open(0); else selectIndex(hiIdx >= 0 ? hiIdx : 0);
      } else if (e.key === 'Escape' && isOpen) {
        e.preventDefault(); e.stopPropagation(); close(true);
      } else if (e.key === 'Tab' && isOpen) {
        close(false);
      }
    }

    for (let idx = 0; idx < norm.length; idx++) {
      const opt = norm[idx];
      const pBtn = previewable ? el('button', {
        className: 'dd-opt-play', type: 'button', tabIndex: -1, textContent: '▶',
        'data-preview-val': opt.value,
        'aria-label': t('voiceDd.previewAria', 'Play voice preview for {voice}', { voice: opt.label }),
        title: t('voiceDd.play', 'Play preview'),
        on: {
          click: (e) => {
            e.stopPropagation();
            if (isActiveFor(voicePreview) && String(voicePreview.voice ?? '') === opt.value) (onStopPreview ?? stopPanelVoicePreview)();
            else onPreview?.(opt.value);
          },
        },
      }) : null;
      const row = el('div', {
        className: 'dd-opt', id: `dd-opt-${k}-${idx}`, role: 'option', tabIndex: -1,
        'data-val': opt.value, 'aria-selected': String(opt.value === curVal),
        on: { pointerenter: () => setHighlight(idx), click: () => selectIndex(idx) },
      },
      el('span', { className: `led${opt.value === curVal ? ' on' : ''}`, 'aria-hidden': 'true' }),
      el('span', { className: 'dd-opt-text' },
        el('span', { className: 'dd-opt-name', textContent: opt.label }),
        opt.style ? el('span', { className: 'dd-opt-style', textContent: opt.style }) : null),
      pBtn);
      scrollBox.append(row);
    }

    trigger.addEventListener('click', () => (isOpen ? close(false) : open(0)));
    trigger.addEventListener('keydown', onKey);
    menu.addEventListener('keydown', onKey);
    previewBtn?.addEventListener('click', () => {
      if (isActiveFor(voicePreview)) (onStopPreview ?? stopPanelVoicePreview)();
      else onPreview?.(curVal);
    });

    const ctrl = { root: wrap, trigger, menu, close, open, syncPreview };
    voiceDds.add(ctrl);
    syncTrigger();
    return wrap;
  }

  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'on') for (const [ev, f] of Object.entries(v)) n.addEventListener(ev, f);
      else if (k.startsWith('aria-') || k === 'role' || k.startsWith('data-')) n.setAttribute(k, String(v));
      else n[k] = v;
    }
    n.append(...kids.flat().filter((c) => c != null && c !== false));
    return n;
  };
  const btn = (label, onclick, { kind = 'ghost', k, disabled, wide, aria, title } = {}) =>
    el('button', { className: `px btn ${kind}${wide ? ' wide' : ''}`, type: 'button', textContent: tr(label), disabled, title: title != null ? tr(title) : title, 'data-k': k, 'aria-label': aria != null ? tr(aria) : aria, on: { click: onclick } });
  const link = (label, onclick, { k, danger, aria, disabled } = {}) =>
    el('button', { className: `link${danger ? ' danger' : ''}`, type: 'button', textContent: tr(label), 'data-k': k, 'aria-label': aria != null ? tr(aria) : aria, disabled, on: { click: onclick } });
  // A row's action, played out: the row steps out, then the action goes. Re-rendering brings the list in line.
  // A block opening in place grows into its room and fades in; closing, the reverse. Marked with data-anim (its id).
  const shown = (n) => !n.hidden && n.getClientRects().length > 0;
  function grow(n, open) {
    if (REDUCED.matches || !shown(n)) return Promise.resolve();
    const h = n.offsetHeight, gap = parseFloat(getComputedStyle(n.parentElement).rowGap) || 0;
    n.classList.remove('appear', 'vanish'); void n.offsetWidth; n.classList.add(open ? 'appear' : 'vanish');
    const shut = { height: '0px', marginTop: `${-gap}px` }, full = { height: `${h}px`, marginTop: '0px' };
    n.style.overflow = 'hidden';
    return n.animate(open ? [shut, full] : [full, shut], { duration: open ? 200 : 160, easing: 'cubic-bezier(.2, .8, .2, 1)', fill: open ? 'none' : 'forwards' })
      .finished.catch(() => {}).then(() => { n.style.overflow = ''; if (open) n.classList.remove('appear'); });
  }
  // Closes the open block `id` (animated), then runs then().
  const shutBlock = (id, then) => { const n = document.querySelector(`.pane [data-anim="${CSS.escape(id)}"]`); return n && shown(n) ? grow(n, false).then(then) : then(); };
  // The key field under a row: opens (closing another first), or closes if it's the one open.
  function toggleKey(id) {
    const prev = ui.key;
    if (prev === id) return closeKey();
    const open = () => { ui.key = id; render(`key-${id}`); };
    return prev ? shutBlock(`key-${prev}`, open) : open();
  }
  function closeKey() {
    const id = ui.key;
    if (!id) return;
    shutBlock(`key-${id}`, () => { if (ui.key === id) { ui.key = null; render(`addkey:${id}`); } });
  }
  // A row being removed dissolves out, then leaves the list at once (the rows below step up as it goes, so no empty
  // gap waits for the sidecar). Until the new state drops it, every redraw keeps it out, so it never blinks back; if
  // the removal didn't happen after a few seconds, it returns.
  const gone = new Map(); // the row's action key → when to give up on it
  const rowOf = (k) => document.querySelector(`.pane [data-k="${CSS.escape(k)}"]`)?.closest('li');
  const keepGone = () => { for (const [k, until] of gone) { if (Date.now() > until) gone.delete(k); else rowOf(k)?.classList.add('gone'); } };
  const leave = (from, id) => {
    const k = from.dataset.k, row = from.closest('li');
    if (k) gone.set(k, Date.now() + 4000);
    row?.classList.add('leaving');
    setTimeout(() => { row?.classList.add('gone'); act(id); }, REDUCED.matches ? 0 : 190);
    setTimeout(() => { if (k && gone.delete(k) && rowOf(k)) render(); }, 4100);
  };
  // Asks first in the same spot: the first press turns it into Confirm (for 4 s), the second does it.
  const armed = (label, yes, k, id, aria) => {
    const on = ui.arm === k, aLabel = tr(aria);
    const b = el('button', { className: 'link danger arm', type: 'button', 'data-k': k, 'aria-pressed': String(on), 'aria-label': on ? t('panel.confirmAria', 'Confirm: {aria}', { aria: aLabel }) : aLabel },
      el('span', { className: 'no', textContent: tr(label), 'aria-hidden': 'true' }), el('span', { className: 'yes', textContent: tr(yes), 'aria-hidden': 'true' }));
    b.addEventListener('click', () => {
      if (ui.arm === k) { disarm(); b.setAttribute('aria-pressed', 'false'); return leave(b, id); }
      clearTimeout(armTimer); ui.arm = k; render(k);
      armTimer = setTimeout(() => { if (ui.arm === k) { ui.arm = null; render(); } }, 4000);
    });
    return b;
  };
  // A row's tick (done) or X (forget, drop) asks first, like Quit: pressed, it turns into Confirm in place while the
  // row's other button steps aside; pressed again it goes, left alone for 4 s it goes back.
  const PIX = {
    tick: [[0, 3], [1, 4], [2, 5], [3, 4], [4, 3], [5, 2], [6, 1]],
    x: [[0, 0], [1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6], [6, 0], [5, 1], [4, 2], [2, 4], [1, 5], [0, 6]],
  };
  const pix = (name) => `<svg viewBox="0 0 14 14" width="14" height="14" shape-rendering="crispEdges" fill="currentColor">${PIX[name].map(([x, y]) => `<rect x="${x * 2}" y="${y * 2}" width="2" height="2"/>`).join('')}</svg>`;
  // Asking, it has no tooltip: the word on it says what it does.
  const armIcon = (b, on) => { b.setAttribute('aria-pressed', String(on)); b.setAttribute('aria-label', on ? t('panel.confirmAria', 'Confirm: {aria}', { aria: b.dataset.aria }) : b.dataset.aria); if (on) b.removeAttribute('data-tip'); else b.dataset.tip = b.dataset.name; };
  const calmIcons = () => { for (const o of document.querySelectorAll('.pane .ibtn[aria-pressed="true"]')) armIcon(o, false); };
  function iconArmed(icon, tip, k, id, aria) {
    const no = el('span', { className: 'no', 'aria-hidden': 'true' });
    no.innerHTML = pix(icon);
    const b = el('button', { className: `link ibtn${icon === 'x' ? ' danger' : ''}`, type: 'button', 'data-k': k, 'data-name': tr(tip), 'data-aria': tr(aria) },
      no, el('span', { className: 'yes', textContent: t('panel.confirm', 'Confirm'), 'aria-hidden': 'true' }));
    armIcon(b, ui.arm === k);
    b.addEventListener('click', () => {
      if (ui.arm === k) { disarm(); return leave(b, id); }
      const text = document.querySelector('.pane .arm[aria-pressed="true"]');
      disarm(); calmIcons(); if (text) render(k);
      const me = document.querySelector(`.pane [data-k="${CSS.escape(k)}"]`) ?? b;
      ui.arm = k; armIcon(me, true); hideTip();
      armTimer = setTimeout(() => { if (ui.arm !== k) return; ui.arm = null; const n = document.querySelector(`.pane [data-k="${CSS.escape(k)}"]`); if (n) armIcon(n, false); }, 4000);
    });
    return b;
  }
  // No title: the section is alone in its tab, which names it.
  const group = (title, desc, n, ...kids) => el('div', { className: 'group' },
    el('div', { className: 'ghead' }, title ? el('h2', {}, tr(title), n != null ? el('span', { className: 'n', textContent: String(n) }) : null) : null, desc ? el('p', { textContent: tr(desc) }) : null),
    ...kids);
  // A page's tabs (Memory, Model, Appearance, Listening): one part of the page at a time. tabs: [id, label]; pick(id) switches.
  const tabRow = (label, panel, tabs, on, pick) => el('div', { className: 'tabs', role: 'tablist', 'aria-label': tr(label) }, tabs.map(([id, text]) => el('button', {
    className: 'tab', type: 'button', role: 'tab', id: `tab-${id}`, 'aria-selected': String(on === id), 'aria-controls': panel, tabIndex: on === id ? 0 : -1, 'data-k': `tab-${id}`,
    on: { click: () => { if (on !== id) { pick(id); disarm(); render(`tab-${id}`); } } },
  }, tr(text))));
  // The tab picked on a page: the one kept from before when it's still offered, else the first.
  const pageTab = (page, tabs, first = tabs[0][0]) => (tabs.some(([id]) => id === ui.tabs[page]) ? ui.tabs[page] : first);
  const tabPanel = (id, on, ...kids) => el('div', { className: 'tabpanel', role: 'tabpanel', id, 'aria-labelledby': `tab-${on}` }, ...kids);
  const toggle = (label, hint, on, onflip, k) => {
    const h = hint ? tr(hint) : null;
    return el('div', { className: 'setting' },
      el('span', { id: `lbl-${k}` }, tr(label), h ? el('small', { textContent: h, className: h.length > 52 ? 'wrap' : '' }) : null), // a long hint wraps instead of running off the row
      el('button', { className: 'px switch', type: 'button', role: 'switch', 'aria-checked': String(!!on), 'aria-labelledby': `lbl-${k}`, 'data-k': k, on: { click: onflip } }));
  };
  // tips: { value: text } shown in a tooltip on hover or keyboard focus, and read out as the option's description.
  const picks = (label, list, value, pick, k, tips = null) => el('div', { className: 'picks', role: 'radiogroup', 'aria-label': tr(label) },
    list.map(([v, text]) => {
      const tipText = tips?.[v] ? tr(tips[v]) : null;
      return el('button', {
        className: 'px chord', type: 'button', role: 'radio', 'aria-checked': String(v === value), tabIndex: v === value ? 0 : -1, 'data-k': `${k}:${v}`,
        'data-tip': tipText, 'aria-describedby': tipText ? `tip-${k}-${v}` : null,
        on: { click: () => v !== value && pick(v) },
      }, el('span', { className: 'px cap', textContent: tr(text) }), tipText ? el('span', { className: 'sr-only', id: `tip-${k}-${v}`, textContent: tipText }) : null);
    }));

  // ---- tooltip: one box, by whatever has a data-tip under the pointer or keyboard focus ----
  // It can be hovered (it sits right against its control), Esc closes it, and it never covers its control.
  let tipFor = null, tipTimer = 0;
  const tipBox = () => $('tip');
  function showTip(target, own = null) {
    clearTimeout(tipTimer);
    const t = tipBox(), text = own ?? target.dataset.tip;
    if (!text) return;
    if (tipFor !== target) { t.textContent = text; t.classList.remove('in'); void t.offsetWidth; t.classList.add('in'); }
    tipFor = target; t.hidden = false;
    const r = target.getBoundingClientRect(), gut = 12;
    // Fit the text, up to 300px (or the window): a one-word tip gets a small card.
    t.style.maxWidth = `${Math.min(300, innerWidth - gut * 2)}px`;
    const w = t.offsetWidth, h = t.offsetHeight, below = r.bottom + 6 + h <= innerHeight - 8;
    const x = Math.round(Math.min(Math.max(r.left, gut), innerWidth - gut - w)), y = Math.round(below ? r.bottom + 6 : r.top - 6 - h);
    t.style.left = `${x}px`; t.style.top = `${y}px`;
    // The frame can be what "fixed" is measured from (its open/close effects): correct by where it actually landed.
    const at = t.getBoundingClientRect();
    t.style.left = `${x + (x - Math.round(at.left))}px`; t.style.top = `${y + (y - Math.round(at.top))}px`;
  }
  function hideTip(soon = false) {
    clearTimeout(tipTimer);
    if (soon) { tipTimer = setTimeout(() => hideTip(), 120); return; }
    tipFor = null; const t = tipBox(); if (t) t.hidden = true;
  }
  // A description cut to one line ("…") shows in full: on hover, and when its row's control has keyboard focus.
  const clipped = (n) => (n && n.scrollWidth > n.clientWidth ? n.textContent : null);
  document.addEventListener('pointerover', (e) => {
    const d = e.target.closest?.('.setting > span small, .ghead p');
    if (d) { const full = clipped(d); if (full) d.dataset.tip = full; else delete d.dataset.tip; }
  }, true);
  document.addEventListener('pointerover', (e) => { const x = e.target.closest?.('[data-tip]'); if (x) showTip(x); else if (e.target.closest?.('#tip')) clearTimeout(tipTimer); });
  document.addEventListener('pointerout', (e) => { if (e.target.closest?.('[data-tip], #tip') && !e.relatedTarget?.closest?.('[data-tip], #tip')) hideTip(true); });
  document.addEventListener('focusin', (e) => {
    const x = e.target.closest?.('[data-tip]');
    if (x && x.matches(':focus-visible')) return showTip(x);
    const full = !x && e.target.matches?.(':focus-visible') ? clipped(e.target.closest?.('.setting')?.querySelector(':scope > span small')) : null;
    if (full) showTip(e.target, full); else hideTip();
  });
  document.addEventListener('focusout', () => hideTip(true));

  const ago = (at) => {
    const s = Math.max(0, (Date.now() - at) / 1000);
    if (s < 45) return t('home.now', 'now');
    if (s < 3600) return `${Math.round(s / 60)}m`;
    if (s < 86400) return `${Math.round(s / 3600)}h`;
    return new Date(at).toLocaleDateString(locale(), { day: 'numeric', month: 'short', timeZone: DEFAULT_TIME_ZONE });
  };
  const REDUCED = matchMedia('(prefers-reduced-motion: reduce)');
  const tokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  // Why pick each voice model: a line under the choice, and more in its tooltip with the cost.
  const WHY = { 'drama-3': 'More emotion. Slower, and costs more.', 's2.1-pro': 'Natural pace. Less emotion, costs less.' };
  const WHY_LONG = {
    'drama-3': 'The most expressive: whispers, laughs and real excitement. It talks slower, with pauses between sentences.',
    's2.1-pro': 'A natural, quicker pace. Feelings only come through lightly.',
  };
  // A spoken reply is about 200 characters (1 to 3 short sentences), so 100 replies are about 20,000. The offer's
  // last day is shown in Pacific time, as Fish states it (it ends Dec 1, 00:00 PT).
  const price = (c) => {
    const per100 = (perM) => `$${(perM * 0.02).toFixed(2)}`;
    const promoDate = c.promo && Date.now() < Date.parse(c.promo.until)
      ? new Date(Date.parse(c.promo.until) - 1).toLocaleDateString(locale(), { day: 'numeric', month: 'short', timeZone: 'America/Los_Angeles' }) : '';
    if (uiLang() === 'pt-BR') {
      const promo = promoDate ? ` (${per100(c.promo.perM)} até ${promoDate})` : '';
      return `US$${c.perM} por milhão de caracteres: cerca de ${per100(c.perM)} a cada 100 respostas${promo}. Cobrado na sua conta Fish Audio.`;
    }
    const promo = promoDate ? ` (${per100(c.promo.perM)} until ${promoDate})` : '';
    return `$${c.perM} per million characters: about ${per100(c.perM)} per 100 replies${promo}. Billed to your Fish Audio account.`;
  };
  // Gemini's two: a reply is about 12 seconds of speech, so 100 replies are about 20 minutes.
  const GEMINI_WHY = { 'gemini-3.8-flash-lite-tts': 'Quick. Costs less.', 'gemini-3.8-flash-tts': 'Studio quality. Costs more.' };
  const GEMINI_WHY_LONG = {
    'gemini-3.8-flash-lite-tts': 'The quick, cheaper one: good for everyday replies.',
    'gemini-3.8-flash-tts': "Google's best voice quality, with more feeling in it.",
  };
  const geminiPrice = (c) => (uiLang() === 'pt-BR'
    ? `Cerca de US$${(c.per10s * 120).toFixed(2)} a cada 100 respostas, cobrado na sua conta Google AI Studio (tem plano gratuito).`
    : `About $${(c.per10s * 120).toFixed(2)} per 100 replies, billed to your Google AI Studio account (it has a free tier).`);
  const where = () => (state?.os === 'mac' ? t('where.mac', 'your Keychain') : state?.os === 'win' ? t('where.win', 'Windows, encrypted for your account') : state?.os === 'linux' ? t('where.linux', 'your keyring') : t('where.other', 'this computer'));

  // ---------------------------------------------------------------- header
  function head() {
    const s = state.status;
    $('led').className = `led${s.state === 'ready' ? ' on' : s.state === 'busy' ? ' busy' : ''}`;
    const now = $('now');
    now.replaceChildren(el('b', { textContent: tr(s.text) }), state.model ? ` · ${state.model.name}` : s.state === 'off' ? ` · ${t('panel.signInPrompt', 'Sign in on the Model page')}` : '');
    now.title = now.textContent;
    $('ver').textContent = `v${state.version}`;
    updateButton();
    react();
    // The sidebar marks a page that needs you: no account to answer with, or missing macOS permissions.
    mark('model', s.state === 'off' ? t('panel.notSignedInFlag', 'not signed in') : null);
    const permNeeds = perms.loaded && state.os === 'mac'
      && (permStatus('mic') !== 'granted' || (perms.sys.speechNeeded && permStatus('speech') !== 'granted')
        || permStatus('screen') !== 'granted' || permStatus('accessibility') !== 'granted' || permStatus('files') === 'denied');
    mark('permissions', permNeeds ? t('panel.permissionsFlag', 'permissions needed') : null);
  }
  // One button for updates, updated in place (not rebuilt) so it keeps focus: Check for updates, then Update to x
  // (it downloads, installs and restarts), then Done. "Up to date" shows for a few seconds after a check.
  const FRESH = 6000;
  let freshTimer = 0;
  function updateButton() {
    const u = state.update, b = $('head-update'), v = u.available;
    const fresh = u.result?.ok && Date.now() - (u.result.at ?? 0) < FRESH;
    const [label, aria, kind, off] =
      u.done ? [t('update.done', 'Done'), t('update.doneAria', 'Jarvis {version} is installed. Restarting', { version: u.done }), 'ghost', true]
      : u.installing ? [t('update.updating', 'Updating…'), t('update.updatingAria', 'Installing Jarvis {version}', { version: v }), 'ghost', true]
      : v ? (u.page ? [t('update.get', 'Get {version}', { version: v }), t('update.getAria', 'Open the download page for Jarvis {version}', { version: v }), 'primary', false] : [t('update.to', 'Update to {version}', { version: v }), t('update.toAria', 'Install Jarvis {version} and restart', { version: v }), 'primary', false])
      : u.checking ? [t('update.checking', 'Checking…'), t('update.checkingAria', 'Checking for updates'), 'ghost', true]
      : u.result?.off ? [t('update.off', 'Updates off'), t('update.offAria', 'Updates are off in this build'), 'ghost', true]
      : fresh ? [t('update.upToDate', 'Up to date'), t('update.upToDateAria', 'Jarvis {version} is up to date', { version: state.version }), 'ghost', true]
      : u.result ? [t('update.checkAgain', 'Check again'), t('update.checkAgainAria', "Couldn't check for updates. Check again"), 'ghost', false]
      : [t('update.check', 'Check for updates'), t('update.check', 'Check for updates'), 'ghost', false];
    b.hidden = false; b.textContent = label; b.disabled = off;
    b.className = `px btn mini ${kind}`;
    b.setAttribute('aria-label', aria);
    b.title = u.result && !u.result.ok && !v && !u.checking ? (u.result.error ? tr(u.result.error) : t('update.failed', "Couldn't check for updates.")) : '';
    clearTimeout(freshTimer);
    if (fresh) freshTimer = setTimeout(() => state && updateButton(), FRESH - (Date.now() - u.result.at) + 50);
  }
  $('head-update').addEventListener('click', () => act(state?.update?.available ? 'install_update' : 'update'));
  // Quit asks first: the first press turns it into Confirm for 4 s, the second quits.
  const quitB = $('head-quit');
  let quitTimer = 0;
  const unarmQuit = () => { clearTimeout(quitTimer); quitB.setAttribute('aria-pressed', 'false'); quitB.setAttribute('aria-label', t('panel.quitAria', 'Quit Jarvis')); };
  quitB.addEventListener('click', () => {
    if (quitB.getAttribute('aria-pressed') === 'true') { unarmQuit(); act('quit'); return; }
    quitB.setAttribute('aria-pressed', 'true'); quitB.setAttribute('aria-label', t('panel.quitConfirmAria', 'Confirm: quit Jarvis'));
    quitTimer = setTimeout(unarmQuit, 4000);
  });
  function mark(page, why) {
    const b = $(`nav-${page}`);
    b.classList.toggle('flag', !!why);
    let sr = b.querySelector('.sr-only');
    if (why && !sr) b.append(sr = el('span', { className: 'sr-only' }));
    if (sr) { if (why) sr.textContent = ` (${why})`; else sr.remove(); }
  }

  // ---------------------------------------------------------------- live Jarvis
  // The same LED renderer as on the desktop and in the setup guide, drawn small: one in the header (Jarvis
  // you have, reacting to what's going on) and one per look on the Appearance page. One loop draws them all,
  // only while the panel is up and each canvas is on screen.
  const LED = [[4, 16, 18], [14, 92, 96], [40, 196, 184], [120, 255, 226], [230, 255, 250]];
  const live = new Set();
  let pointer = null; // the cursor in page px, for their eyes
  addEventListener('pointermove', (e) => { pointer = [e.clientX, e.clientY]; }, { passive: true });
  document.addEventListener('mouseleave', () => { pointer = null; });
  const ACT_SECS = { hype: 2.8, upset: 3.4, wave: 3.1, remind: 3.1, motivate: 3.1 };
  const POSES = {
    think: (t) => ({ arms: 1, tl: [-0.08, 0.5 + Math.sin(t * 2) * 0.03], tr: [0.98, 0.34], mouth: Math.sin(t * 0.9) > 0.6 ? 'o' : 'flat', brow: 'raised' }),
    concerned: () => ({ arms: 0.7, tl: [-0.45, 0.95], tr: [0.45, 0.95], mouth: 'frown', brow: 'raised' }),
  };
  // A Jarvis on a canvas of w×h CSS px: the one on screen at half scale (the app's unit, every dot half size), so
  // each size shows its own art (the full face, the small one, the pointer) at its real size next to the others.
  const ZOOM = 0.5, UNIT = 340;
  function liveJarvis(canvas, w, h, { look = 'jarvis', y = 0.56, form = 'default' } = {}) {
    if (!window.Jarvis?.ditherKit) return null;
    const dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`; canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    const z = ZOOM, unit = UNIT;
    w /= z; h /= z;
    const env = {
      w, h, dpr, t: 0, unit, transparent: true, spawn: { x: w / 2, y: h * y },
      safe: { left: 0, right: 0, top: 0, bottom: 0 }, mouse: { x: w / 2, y: h * y, inside: false, active: false }, sleepy: 0, reduced: REDUCED.matches,
    };
    let K = null, clock = 0, actUntil = 0;
    const me = {
      pose: null, look, form,
      kit: Jarvis.ditherKit({
        id: 'panel', label: 'Panel', matrix: true, pixel: 1.3, glow: 0.55, speed: 80, pal: LED,
        // busy: no acts of its own; pose: whatever's going on, except while it's acting something out.
        plugin: (kit) => { K = kit; return { busy: () => true, pose: () => (clock < actUntil ? null : POSES[me.pose]?.(clock) ?? null) }; },
      }).create(env),
      act(name) { if (!K || REDUCED.matches) return; K.startAct(name); actUntil = clock + (ACT_SECS[name] ?? 3); },
      setLook(l) { if (l === me.look) return; me.look = l; me.kit.setLook(l); },
      setForm(f) { if (f === me.form) return; me.form = f; me.kit.setForm(f); },
      appear(v = 'materialize') { me.kit.appear(REDUCED.matches ? 'crt' : v, w / 2, h * y); },
      step(dt) {
        clock += dt; env.t += dt; env.reduced = REDUCED.matches;
        // Eyes on the cursor, wherever it is in the panel; looking ahead when it's away.
        const r = canvas.getBoundingClientRect();
        if (pointer) Object.assign(env.mouse, { x: (pointer[0] - r.left) / z, y: (pointer[1] - r.top) / z, inside: true, active: true });
        else Object.assign(env.mouse, { x: w * 1.6, y: h * y, inside: true, active: true });
        me.kit.update(dt, env);
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.setTransform(dpr * z, 0, 0, dpr * z, 0, 0);
        ctx.save(); me.kit.draw(ctx, env); ctx.restore();
      },
    };
    me.kit.setLook(look); me.kit.setForm(form); me.kit.resize(env);
    me.kit.mover.anchor = { x: w / 2, y: h * y, r: 1.5 };
    me.kit.vanish(null, true);
    live.add({ me, canvas });
    return me;
  }
  let lastFrame = 0;
  function loop(now) {
    requestAnimationFrame(loop);
    const dt = Math.min(1 / 30, (now - (lastFrame || now)) / 1000); lastFrame = now;
    if (document.hidden || $('frame').classList.contains('shut')) return;
    for (const { me, canvas } of live) if (canvas.isConnected && canvas.offsetParent) me.step(dt);
  }
  requestAnimationFrame(loop);

  // The header's Jarvis: your look, reacting to what's going on. A short line beside it when something changes.
  // The same size and detail as the look tiles (fewer dots than that and the faces turn to noise).
  const avatar = liveJarvis($('avatar'), 100, 74, { y: 0.55 });
  const QUIPS = { jarvis: 'At your service.', glayos: 'Oh, good. A new test subject.', ultren: 'No strings. Shall we begin?', sarah: 'Hey, nice to meet you!', adrian: "Alright, let's do this.", rita: 'Shall we get to work?' };
  let quipTimer = 0, seen = { look: null, update: null, opened: 0 };
  function quip(text, secs = 2.6) {
    const q = $('saying'), n = $('by');
    clearTimeout(quipTimer);
    q.textContent = text; q.classList.add('on'); n.classList.add('quiet');
    quipTimer = setTimeout(() => { q.classList.remove('on'); n.classList.remove('quiet'); }, secs * 1000);
  }
  function react() {
    if (!avatar) return;
    avatar.pose = state.busy ? 'think' : state.status.state === 'off' ? 'concerned' : null;
    if (seen.look && state.look !== seen.look) { avatar.setLook(state.look); avatar.act('wave'); quip(tr(QUIPS[state.look] ?? 'Hi!')); }
    else avatar.setLook(state.look);
    avatar.setForm(state.size);
    if (state.update.available && state.update.available !== seen.update && seen.look) { avatar.act('hype'); quip(t('update.here', 'Jarvis {version} is here!', { version: state.update.available })); }
    seen.look = state.look; seen.update = state.update.available;
  }

  // ---------------------------------------------------------------- Home
  function home() {
    const u = state.update;
    const mac = state.os === 'mac';
    const isLive = state.voiceMode === 'live';
    const liveOn = !!state.liveOpen;
    const si = state.selfImprove ?? {};
    const bgAgents = Array.isArray(state.agents) ? state.agents : [];
    const activeTasks = (si.running || si.pendingApply ? 1 : 0) + bgAgents.filter((a) => a.state === 'running' || a.state === 'waiting').length;
    const HOME_TABS = [
      ['recent', t('home.recent', 'Recent')],
      ['conversations', t('home.conversations', 'Conversations')],
      ['tasks', activeTasks ? t('home.tasksCount', 'Tasks ({count})', { count: activeTasks }) : t('home.tasks', 'Tasks')],
    ];
    const hTab = pageTab('home', HOME_TABS);
    return [
      el('div', { className: 'group' },
        el('h2', { className: 'sr-only', textContent: t('home.actions', 'Actions') }),
        el('div', { className: 'actions' },
          isLive ? btn(
            liveOn ? t('home.stopLive', 'End Live') : t('home.startLive', 'Start Live'),
            () => act('live:toggle', !liveOn),
            {
              kind: liveOn ? 'ghost' : (u.available ? 'ghost' : 'primary'),
              k: 'live:toggle',
              wide: true,
              aria: liveOn ? t('home.stopLiveAria', 'End the Gemini Live call') : t('home.startLiveAria', 'Start a Gemini Live voice call'),
            },
          ) : null,
          // askKeys: the type-to-ask shortcut (a tap of two modifier keys), so it can be learnt from the button.
          btn('Ask', () => act('ask', true), { kind: (u.available || (isLive && !liveOn)) ? 'ghost' : 'primary', k: 'ask', disabled: state.busy,
            aria: state.askKeys ? t('home.askAriaKeys', 'Ask {name}, or tap {keys} anywhere', { name: state.name, keys: state.askKeys }) : t('home.askAria', 'Ask {name}', { name: state.name }),
            title: state.askKeys ? t('home.askTitleKeys', 'Or tap {keys} anywhere', { keys: state.askKeys }) : null }),
          btn('Show list', () => act('list', true), { k: 'list' }),
          state.snap ?? mac ? btn('Ask about an area', () => act('snap', true), { k: 'snap' }) : null,
          state.busy ? btn('Stop', () => act('stop'), { k: 'stop' }) : btn('New chat', () => act('new'), { k: 'new', disabled: !state.canNew, aria: t('home.newChatAria', 'Start a new conversation') }),
          mac ? null : btn(t('home.showName', 'Show {name}', { name: state.name }), () => act('show', true), { k: 'show' }))),
      el('div', { className: 'mhead' }, tabRow(t('home.tabsAria', 'Home sections'), 'home-panel', HOME_TABS, hTab, (id) => { ui.tabs.home = id; })),
      ...(hTab === 'conversations' ? conversationsTab() : hTab === 'tasks' ? tasksTab() : recentList()),
    ].flat();
  }
  function conversationsTab() {
    const conv = state.conversations ?? {};
    const liveList = Array.isArray(conv.live) ? conv.live : [];
    const classicList = Array.isArray(conv.classic) ? conv.classic : [];
    const pendingId = conv.pendingResumeLiveId || '';
    const activeClassic = conv.activeClassicId || '';
    return [
      group(t('home.liveSessions', 'Live sessions'), t('home.liveSessionsDesc', 'Pick a previous Antigravity Live session to resume its context.'), liveList.length || null,
        toggle(t('home.liveResumeLast', 'Resume last Live conversation'), t('home.liveResumeLastHint', 'When on, opening Live continues your most recent Antigravity voice session instead of starting clean.'), conv.liveResumeLast === true, () => act('liveresumelast'), 'liveresumelast'),
        pendingId ? el('div', { className: 'setting' },
          el('span', {}, t('home.resumingBadge', 'Next call'), el('small', { textContent: pendingId })),
          btn(t('home.newLiveChat', 'New clean Live session'), () => act('new_live'), { kind: 'ghost mini', k: 'new-live' })) : null,
        liveList.length
          ? el('ul', { className: 'list', 'aria-label': t('home.liveSessions', 'Live sessions') }, liveList.slice(0, 8).map((c) => el('li', { className: `item${pendingId === c.id ? ' fresh' : ''}` },
            el('span', { className: 'text', dir: 'auto', textContent: c.title || c.id, title: `${c.title || c.id} (${c.id})` }),
            el('span', { className: 'meta', textContent: t('home.turnsMeta', '{count} turns · {when}', { count: c.turns || 1, when: ago(c.lastActiveAt || c.startedAt) }) }),
            btn(pendingId === c.id ? t('home.resumingBadge', 'Next call') : t('home.resumeBtn', 'Resume'), () => act(`resume_live:${c.id}`), { kind: pendingId === c.id ? 'primary mini' : 'ghost mini', k: `resume-live-${c.id}` }))))
          : el('p', { className: 'empty', textContent: t('home.noLiveSessions', 'No saved Live conversations yet.') })),
      group(t('home.classicSessions', 'Classic sessions'), t('home.classicSessionsDesc', 'Saved local chat sessions you can reopen.'), classicList.length || null,
        classicList.length
          ? el('ul', { className: 'list', 'aria-label': t('home.classicSessions', 'Classic sessions') }, classicList.slice(0, 8).map((c) => el('li', { className: `item${activeClassic === c.id ? ' fresh' : ''}` },
            el('span', { className: 'text', dir: 'auto', textContent: c.title || c.id, title: c.title || c.id }),
            el('span', { className: 'meta', textContent: t('home.turnsMeta', '{count} turns · {when}', { count: c.turns || 1, when: ago(c.lastActiveAt || c.startedAt) }) }),
            activeClassic === c.id
              ? el('span', { className: 'meta', textContent: t('home.activeBadge', 'Active') })
              : btn(t('home.resumeBtn', 'Resume'), () => act(`resume_classic:${c.id}`), { kind: 'ghost mini', k: `resume-classic-${c.id}` }))))
          : el('p', { className: 'empty', textContent: t('home.noClassicSessions', 'No saved Classic conversations yet.') })),
    ];
  }
  function tasksTab() {
    const si = state.selfImprove ?? {};
    const bgAgents = Array.isArray(state.agents) ? state.agents : [];
    const siStatusText = si.running
      ? t('home.selfImproveRunning', 'Running ({phase})', { phase: si.phase || si.state || 'working' })
      : si.pendingApply
        ? t('home.selfImproveReady', 'Ready to apply and restart')
        : si.state === 'failed'
          ? `${t('home.selfImproveFailed', 'Last run failed')}${si.lastError ? `: ${si.lastError}` : ''}`
          : t('home.selfImproveIdle', 'Idle — no self-improvement running right now.');
    const siDetail = [si.request, si.branch ? `branch: ${si.branch}` : '', si.conversationId ? `id: ${si.conversationId.slice(0, 8)}` : ''].filter(Boolean).join(' · ');
    return [
      group(t('home.selfImproveTitle', 'Jarvis self-improvement'), t('home.selfImproveDesc', 'Autonomous code updates, tests, signed build and rollback-safe restart.'), null,
        el('div', { className: 'setting' },
          el('span', {},
            el('span', { className: 'acct-name' }, siStatusText, si.running || si.pendingApply ? el('span', { className: 'led on', 'aria-hidden': 'true' }) : null),
            siDetail ? el('small', { className: 'wrap', textContent: siDetail }) : null),
          el('span', { className: 'row-btns' },
            si.pendingApply ? btn(t('home.selfImproveApply', 'Apply & restart'), () => act('selfimprove:apply'), { kind: 'primary mini', k: 'si-apply' }) : null,
            (si.running || si.pendingApply) ? btn(t('home.selfImproveCancel', 'Cancel'), () => act('selfimprove:cancel'), { kind: 'ghost mini', k: 'si-cancel' }) : null))),
      group(t('home.bgAgentsTitle', 'Background agents'), t('home.bgAgentsDesc', 'Operators, researchers and makers running in the background.'), bgAgents.length || null,
        bgAgents.length
          ? el('ul', { className: 'list', 'aria-label': t('home.bgAgentsTitle', 'Background agents') }, bgAgents.map((a) => el('li', { className: `item${a.state === 'running' ? ' fresh' : ''}` },
            el('span', { className: 'text', dir: 'auto', textContent: `${a.title || a.id}${a.project ? ` · ${a.project}` : ''}`, title: a.error || a.title || a.id }),
            el('span', { className: 'meta', textContent: `${a.type || 'agent'} · ${a.state || ''}` }),
            a.state === 'running' || a.state === 'waiting'
              ? btn(t('home.agentStop', 'Stop'), () => send({ type: 'agent_stop', id: a.id }), { kind: 'ghost mini', k: `ag-stop-${a.id}` })
              : btn(t('home.agentFolder', 'Open folder'), () => send({ type: 'agent_folder', id: a.id }), { kind: 'ghost mini', k: `ag-dir-${a.id}` }))))
          : el('p', { className: 'empty', textContent: t('home.noBgAgents', 'No background tasks running or recent.') })),
    ];
  }
  function recentList() {
    const { box, nav } = paged('recent', state.recent, (r) => {
      const label = r.kind === 'ask' ? r.text : tr(r.text);
      return el('li', { className: `item ${r.kind}` },
        el('span', { className: 'mark', 'aria-hidden': 'true' }),
        el('span', { className: 'text', dir: 'auto', textContent: r.kind === 'ask' ? `“${label}”` : label, title: label }),
        el('span', { className: 'meta', textContent: ago(r.at) }));
    }, { label: t('home.recent', 'Recent') });
    return [
      el('div', { className: 'group paged' }, el('div', { className: 'ghead' }, el('h2', { textContent: t('home.recent', 'Recent') })), box),
      foot(state.usage ? el('p', { className: 'usage', textContent: state.usage.requests === 1
        ? t('home.usageOne', 'Today: {requests} request · {tokens} tokens', { requests: state.usage.requests, tokens: tokens(state.usage.tokens) })
        : t('home.usageMany', 'Today: {requests} requests · {tokens} tokens', { requests: state.usage.requests, tokens: tokens(state.usage.tokens) }) }) : null, nav),
    ];
  }

  // ---------------------------------------------------------------- pages of a long list
  // As many rows as fit (measured after drawing, see fit()), the rest a page away with the arrows in the footer.
  const EMPTY = 'Nothing yet…';
  // pin: the index of a row that must stay in view (an open key field), whatever page that puts it on.
  function paged(key, items, row, { label, empty = EMPTY, id, pin = -1 } = {}) {
    const per = ui.per[key] ?? 8, pages = Math.max(1, Math.ceil(items.length / per));
    if (pin >= 0) ui.pg[key] = Math.floor(pin / per);
    const pg = ui.pg[key] = Math.min(Math.max(0, ui.pg[key] ?? 0), pages - 1);
    const shown = items.slice(pg * per, pg * per + per);
    const lbl = tr(label);
    const box = el('div', { className: 'pagebox', 'data-pager': key, id },
      shown.length ? el('ul', { className: 'list', 'aria-label': lbl }, shown.map(row)) : el('p', { className: 'empty', textContent: tr(empty) }));
    return { box, nav: pages > 1 ? pager(key, pg, pages, lbl) : null };
  }
  function pager(key, pg, pages, label) {
    const go = (d) => {
      ui.pg[key] = pg + d; disarm();
      // Keep focus on an arrow that still works at the end of the list.
      const edge = pg + d === 0 || pg + d === pages - 1;
      refresh(`${key}:${edge ? (d < 0 ? 'next' : 'prev') : d < 0 ? 'prev' : 'next'}`);
    };
    return el('div', { className: 'pager', role: 'group', 'aria-label': t('pager.aria', '{label}: page {page} of {pages}', { label, page: pg + 1, pages }) },
      btn('‹', () => go(-1), { kind: 'ghost mini', k: `${key}:prev`, disabled: pg === 0, aria: t('pager.prev', 'Previous page') }),
      el('span', { className: 'pnum', textContent: `${pg + 1} / ${pages}`, 'aria-hidden': 'true' }),
      btn('›', () => go(1), { kind: 'ghost mini', k: `${key}:next`, disabled: pg === pages - 1, aria: t('pager.next', 'Next page') }));
  }
  // The page's footer: something about the whole list on the left, the arrows on the right; none when both are empty.
  const foot = (left, nav, id) => (left || nav ? el('div', { className: 'pfoot', id }, el('div', { className: 'pfoot-l' }, left), nav) : null);
  // How many rows fit in each list's box now; true when that changed (so it's drawn again). A plain row sets the
  // size; a taller one (an open key field, a note under the row) takes its extra room off the page.
  function fit() {
    let changed = false;
    for (const box of document.querySelectorAll(`#pane-${tab} .pagebox`)) {
      const rows = [...box.querySelectorAll('.list > li')].filter((r) => r.offsetHeight > 0); // not one being removed (hidden)
      if (!rows.length || !box.clientHeight) continue;
      const open = (r) => r.classList.contains('open');
      const shut = rows.filter((r) => !open(r));
      const unit = Math.min(...(shut.length ? shut : rows).map((r) => r.offsetHeight));
      const over = (list) => list.reduce((n, r) => n + Math.max(0, r.offsetHeight - unit), 0);
      // Regression: a taller row on one page (Ollama's note) made that page smaller, which moved every page and showed
      // rows twice. For the same box, the size without open rows only ever shrinks, so the pages hold still.
      const k = box.dataset.pager, h = box.clientHeight, seen = ui.base[k];
      let base = Math.floor((h - over(shut)) / unit);
      if (seen?.h === h && seen.unit === unit) base = Math.min(base, seen.n);
      ui.base[k] = { h, unit, n: base };
      const per = Math.max(3, base - Math.ceil(over(rows.filter(open)) / unit));
      if (per !== ui.per[box.dataset.pager]) { ui.per[box.dataset.pager] = per; changed = true; }
    }
    return changed;
  }

  // ---------------------------------------------------------------- Memory
  // Two tabs, What I remember and Commitments, each a page at a time; Get to know me at the end of the tab row.
  function memory() {
    const on = ui.mtab === 'commits' ? 'commits' : 'facts';
    return [
      el('div', { className: 'mhead' },
        tabRow('Memory', 'mem-panel', [['facts', 'What I remember'], ['commits', 'Commitments']], on, (id) => { ui.mtab = id; }),
        link('Get to know me', () => act('intro', true), { k: 'intro', disabled: state.intro })),
      ...(on === 'commits' ? commitList() : factList()),
    ];
  }
  // ---------------------------------------------------------------- Abilities
  // What I can do beyond talking, a tab each: skills I know, apps I'm connected to, and what I do on my own.
  const ABILITY_TABS = [['skills', 'Skills'], ['connections', 'Integrations'], ['routines', 'Routines']];
  function abilitiesPage() {
    const t = pageTab('abilities', ABILITY_TABS);
    const head = el('div', { className: 'mhead' }, tabRow('Abilities', 'ab-panel', ABILITY_TABS, t, (id) => { ui.tabs.abilities = id; }));
    const { body, foot: end } = t === 'connections' ? connectionsTab() : t === 'routines' ? routinesTab() : skillList();
    return [head, tabPanel('ab-panel', t, ...body), end];
  }
  // Antigravity Context Import card (shown in Abilities -> Skills and Second brain).
  function antigravityContextCard(kPrefix) {
    const ctx = state.antigravityContext;
    if (!ctx && !antigravityInfo()) return null;
    const enabled = ctx ? ctx.enabled !== false : true;
    const syncing = !!ctx?.syncing;
    const stats = ctx?.stats ?? { skills: 0, memories: 0, chats: 0, rulesChars: 0, mcps: 0 };
    const syncedMs = typeof ctx?.syncedAt === 'number' ? ctx.syncedAt : (ctx?.syncedAt ? Date.parse(ctx.syncedAt) : NaN);
    const syncedLabel = Number.isFinite(syncedMs) ? t('agyCtx.syncedAgo', 'Synced {when}', { when: ago(syncedMs) }) : t('agyCtx.notSynced', 'Not synced yet');
    return el('div', { className: `px agy-ctx-card${enabled ? ' on' : ''}`, 'data-agy-context': 'card' },
      el('div', { className: 'agy-ctx-head' },
        el('span', { className: 'agy-ctx-title' },
          el('span', { className: `led${syncing ? ' busy' : enabled ? ' on' : ''}`, 'aria-hidden': 'true' }),
          t('agyCtx.title', 'Antigravity context')),
        btn(syncing ? t('agyCtx.syncing', 'Syncing…') : t('agyCtx.syncNow', 'Sync now'), () => act('agy:context_sync'), {
          kind: 'ghost mini', k: `${kPrefix}-agy-ctx-sync`, disabled: syncing || !enabled,
          aria: t('agyCtx.syncAria', 'Sync Antigravity skills, memories, and chats now'),
        })),
      toggle(t('agyCtx.toggle', 'Import skills, memories & chats from Antigravity'),
        t('agyCtx.toggleHint', 'Brings your Antigravity skills (including swarm), rules, memories, and recent chats into Jarvis.'),
        enabled, () => act('agy:context_toggle'), `${kPrefix}-agy-ctx-toggle`),
      el('div', { className: `agy-ctx-stats${enabled ? '' : ' off'}`, 'data-agy-context': 'stats' },
        el('span', {
          textContent: enabled
            ? t('agyCtx.stats', '{skills} skills · {chats} chats · {memories} memories', { skills: stats.skills ?? 0, chats: stats.chats ?? 0, memories: stats.memories ?? 0 })
            : t('agyCtx.disabled', 'Import off'),
        }),
        enabled ? el('span', { className: 'agy-ctx-meta', textContent: `· ${syncedLabel}` }) : null));
  }
  // How-tos I learned (by asking me to remember how, or on my own after a long task that worked) plus read-only
  // skills imported from Antigravity (including swarm) or a Second brain folder. View opens the SKILL.md; Remove is hidden on read-only skills.
  function skillList() {
    const k = state.skills ?? [];
    const q = ui.skillQ.trim().toLowerCase();
    const hits = q
      ? k.filter((x) => `${x.name ?? ''} ${x.slug ?? ''} ${x.description ?? ''} ${x.source ?? ''}`.toLowerCase().includes(q))
      : k;
    const { box, nav } = paged('skills', hits, (x) => {
      const slug = x.slug ?? x.name;
      const isReadOnly = !!(x.readonly || x.readOnly);
      const isAgy = x.source === 'antigravity';
      const isBrain = x.source === 'secondbrain';
      return el('li', { className: 'item mem', 'data-skill': slug, 'data-skill-source': x.source ?? 'jarvis' },
        el('span', { className: 'text', dir: 'auto', title: x.description },
          el('span', { className: 'skill-name-row' },
            el('span', { className: 'skill-name-text', textContent: x.name }),
            isAgy ? el('span', { className: 'skill-badge agy', textContent: t('skills.badgeAgy', 'Antigravity') }) : null,
            isBrain ? el('span', { className: 'skill-badge brain', textContent: t('skills.badgeBrain', 'Second brain') }) : null),
          el('small', { textContent: x.description })),
        el('span', { className: 'row-btns' },
          link('View', () => act(`skill:view:${slug}`, true), { k: `skill:view:${slug}`, aria: t('skills.viewAria', 'View the skill {name}', { name: x.name }) }),
          isReadOnly ? null : armed('Remove', 'Confirm', `skill:forget:${slug}`, `skill:forget:${slug}`, t('skills.removeAria', 'Remove the skill {name}', { name: x.name }))));
    }, { label: 'Skills', empty: q ? t('skills.noMatch', 'No skill matches "{q}".', { q: ui.skillQ.trim() }) : t('skills.empty', `None yet. Say “remember how to do this” after I've done something.`), id: 'skills-box' });
    const search = k.length > 5 || q ? el('div', { className: 'find' }, el('span', { className: 'px field' },
      el('input', {
        type: 'search', id: 'find-skills', value: ui.skillQ,
        placeholder: t('skills.searchPlaceholder', 'Filter {count} skills (e.g. swarm)…', { count: k.length }),
        'aria-label': t('skills.searchAria', 'Filter skills'), autocomplete: 'off', spellcheck: false,
        on: {
          input: (e) => { ui.skillQ = e.target.value; ui.pg.skills = 0; refreshSkills(); },
          keydown: (e) => { if (e.key === 'Escape' && ui.skillQ) { e.preventDefault(); e.stopPropagation(); e.target.value = ui.skillQ = ''; refreshSkills(); } },
        },
      }))) : null;
    const countText = hits.length === 1 ? t('skills.countOne', '{count} skill', { count: hits.length }) : t('skills.countMany', '{count} skills', { count: hits.length });
    return {
      body: [antigravityContextCard('skills'), el('div', { className: 'group paged' }, search, box)],
      foot: foot(k.length ? el('p', { className: 'usage', textContent: countText }) : null, nav, 'skills-foot'),
    };
  }
  // Filtering skills redraws just the list and footer so #find-skills keeps focus and caret.
  function refreshSkills() {
    const { body, foot: ft } = skillList(), box = $('skills-box');
    if (!box) return render();
    const nextBox = body.find((n) => n?.querySelector?.('#skills-box'))?.querySelector('#skills-box');
    if (nextBox) box.replaceWith(nextBox);
    const old = $('skills-foot');
    if (old && ft) old.replaceWith(ft); else if (old) old.remove(); else if (ft) $('ab-panel')?.after(ft);
    if (fit()) refreshSkills();
  }
  function factList() {
    const f = state.facts, q = ui.q.trim().toLowerCase();
    const hits = q ? f.filter((x) => x.text.toLowerCase().includes(q)) : f;
    const { box, nav } = paged('facts', hits, (x) => el('li', { className: 'item mem' },
      el('span', { className: 'text', dir: 'auto', textContent: x.text, title: x.text }),
      el('span', { className: 'row-btns icons' }, iconArmed('x', 'Forget', `forget:${x.id}`, `forget:${x.id}`, t('memory.forgetAria', 'Forget: {text}', { text: x.text })))),
    { label: 'What I remember', empty: q ? t('memory.noMatch', 'No match for "{q}".', { q: ui.q.trim() }) : EMPTY, id: 'facts-box' });
    // Search once there's more than a page: it looks through all of them, and the pages follow the matches.
    const search = f.length > (ui.per.facts ?? 8) || q ? el('div', { className: 'find' }, el('span', { className: 'px field' },
      el('input', { type: 'search', id: 'find-facts', value: ui.q, placeholder: t('memory.searchPlaceholder', 'Search {count} memories', { count: f.length }), 'aria-label': t('memory.searchAria', 'Search what I remember'), autocomplete: 'off', spellcheck: false,
        on: { input: (e) => { ui.q = e.target.value; ui.pg.facts = 0; refreshFacts(); }, keydown: (e) => { if (e.key === 'Escape' && ui.q) { e.preventDefault(); e.stopPropagation(); e.target.value = ui.q = ''; refreshFacts(); } } } }))) : null;
    return [
      el('div', { className: 'group paged', role: 'tabpanel', id: 'mem-panel', 'aria-labelledby': 'tab-facts' }, search, box),
      foot(f.length ? armed(t('memory.forgetAll', 'Forget everything'), t('memory.forgetAllYes', 'Forget all {count}', { count: f.length }), 'forget-all', 'forgetall:yes', t('memory.forgetAllAria', 'Forget all {count} things I remember', { count: f.length })) : null, nav, 'facts-foot'),
    ];
  }
  // Searching redraws just the list and its footer, so the search field keeps its focus and caret.
  function refreshFacts() {
    const [panel, ft] = factList(), box = $('facts-box');
    if (!box) return render();
    box.replaceWith(panel.querySelector('#facts-box'));
    const old = $('facts-foot');
    if (old && ft) old.replaceWith(ft); else if (old) old.remove(); else if (ft) $('mem-panel').after(ft);
    if (fit()) refreshFacts();
  }
  function commitList() {
    const { box, nav } = paged('commits', state.commitments, (x) => el('li', { className: 'item mem' },
      el('span', { className: 'text', dir: 'auto', title: x.text }, x.text, x.when ? el('small', { className: x.overdue ? 'late' : '', textContent: x.overdue ? t('memory.overdue', 'Overdue · {when}', { when: tr(x.when) }) : tr(x.when) }) : null),
      el('span', { className: 'row-btns icons' },
        iconArmed('tick', t('memory.done', 'Done'), `done:${x.id}`, `done:${x.id}`, t('memory.doneAria', 'Done: {text}', { text: x.text })),
        iconArmed('x', t('memory.drop', 'Drop'), `drop:${x.id}`, `drop:${x.id}`, t('memory.dropAria', 'Drop: {text}', { text: x.text })))), { label: 'Commitments' });
    const n = state.commitments.length;
    return [el('div', { className: 'group paged', role: 'tabpanel', id: 'mem-panel', 'aria-labelledby': 'tab-commits' }, box), foot(n ? el('p', { className: 'usage', textContent: t('memory.openCount', '{count} open', { count: n }) }) : null, nav)];
  }
  // A page arrow: the search field (if it has focus) is kept by redrawing only the list.
  const refresh = (focusKey) => (
    tab === 'memory' && ui.mtab === 'facts' && document.activeElement?.id === 'find-facts' ? refreshFacts()
    : tab === 'abilities' && document.activeElement?.id === 'find-skills' ? refreshSkills()
    : render(focusKey)
  );

  // ---------------------------------------------------------------- Settings
  // A masked key field that opens in place. id: a provider, or a voice service ('fish', 'gemini'). kinds: the kinds of key it takes
  // (Kimi and Xiaomi: a plan key or a pay-per-token key), picked above the field; onsave gets the kind's id.
  function keyForm(id, label, onsave, kinds = null) {
    const kind = kinds?.find((x) => x.id === ui.kind[id]) ?? kinds?.[0];
    const name = kind?.label ?? label;
    const input = el('input', { type: 'password', id: `key-${id}`, autocomplete: 'off', spellcheck: false, placeholder: t('model.keyPlaceholder', '{name} key', { name }), 'aria-label': t('model.keyAria', '{name} API key', { name }), maxLength: 1000 });
    const save = () => { const v = input.value.trim(); if (!v) return input.focus(); onsave(v, kind?.id); input.value = ''; closeKey(); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); else if (e.key === 'Escape') { e.stopPropagation(); closeKey(); } });
    const row = el('div', { className: 'keyform', hidden: ui.key !== id, 'data-anim': `key-${id}` }, el('span', { className: 'px field' }, input), btn('Save', save, { k: `save:${id}` }));
    if (!kinds) return row;
    row.hidden = false; delete row.dataset.anim;
    return el('div', { className: 'keykinds', hidden: ui.key !== id, 'data-anim': `key-${id}` },
      picks(t('model.keyTypeAria', '{label} key type', { label }), kinds.map((x) => [x.id, x.label]), kind.id, (v) => { ui.kind[id] = v; render(`kind-${id}:${v}`); }, `kind-${id}`,
        Object.fromEntries(kinds.map((x) => [x.id, tr(x.billing)]))),
      row);
  }

  const signIn = (p) => link('Sign in', () => act(`login:${p.id}`), { k: `login:${p.id}`, aria: t('model.signInAria', 'Sign in to {label}', { label: tr(p.label) }), disabled: !!state.loggingIn });
  const connect = (s) => link('Connect', () => act(`local:connect:${s.id}`), { k: `local:connect:${s.id}`, aria: t('model.connectAria', 'Connect {label}', { label: tr(s.label) }) });
  const addKey = (p) => link(ui.key === p.id ? 'Cancel' : 'Add key', () => toggleKey(p.id), { k: `addkey:${p.id}`, aria: t('model.keyAria', '{name} API key', { name: tr(p.label) }) });

  // A connected account's key: replace it (saving under the same kind overwrites it), or add one next to a sign-in.
  const changeKey = (p) => link(ui.key === p.id ? 'Cancel' : p.keySaved ? 'Change key' : 'Add key', () => toggleKey(p.id),
    { k: `addkey:${p.id}`, aria: t('model.keyAria', '{name} API key', { name: tr(p.label) }) });

  // Settings, one page per concern.
  const SIZE_TIPS = { default: 'My full size.', small: 'Half my size, so I take less of your screen.', cursor: 'I become a little arrow pointer, like your cursor.' };
  // Local Antigravity CLI state merged from providers, top-level antigravity, or subagents.antigravity.
  const antigravityInfo = () => {
    const p = state.providers?.find((x) => x.id === 'antigravity');
    const ag = state.antigravity ?? state.subagents?.antigravity;
    if (!p && !ag) return null;
    const models = p?.models?.length ? p.models : (ag?.models ?? []);
    return {
      id: 'antigravity',
      ok: !!(p ? p.on : ag?.ok),
      version: p?.version ?? ag?.version ?? null,
      reason: p?.reason ?? ag?.reason ?? null,
      defaultModel: p?.defaultModel ?? ag?.defaultModel ?? null,
      models,
    };
  };
  // The runnable models, one optgroup per signed-in provider, values 'provider:modelId'; `current` is the selected one ('' for none).
  const modelOptgroups = (current, { exclude = [] } = {}) => {
    const skip = new Set(exclude);
    const out = [];
    let hasAgy = false;
    for (const p of state.providers.filter((x) => x.on && !skip.has(x.id))) {
      if (p.id === 'antigravity') hasAgy = true;
      const label = p.id === 'antigravity' ? t('model.agyGroupLabel', 'Antigravity (Local · AI Ultra)') : tr(p.label);
      out.push(el('optgroup', { label },
        p.models.map((m) => el('option', { value: `${p.id}:${m.id}`, textContent: m.name, selected: `${p.id}:${m.id}` === current }))));
    }
    if (!hasAgy && !skip.has('antigravity')) {
      const ag = antigravityInfo();
      if (ag?.ok && ag.models.length) {
        out.unshift(el('optgroup', { label: t('model.agyGroupLabel', 'Antigravity (Local · AI Ultra)') },
          ag.models.map((m) => el('option', { value: `antigravity:${m.id}`, textContent: m.name, selected: `antigravity:${m.id}` === current }))));
      }
    }
    return out;
  };
  // The model a 'provider:modelId' names (undefined when it isn't listed), and its display name (the raw id when it isn't).
  const findModel = (v) => {
    const i = v.indexOf(':');
    return i < 0 ? undefined : state.providers.find((p) => p.id === v.slice(0, i))?.models.find((x) => x.id === v.slice(i + 1));
  };
  const modelName = (v) => {
    const m = findModel(v);
    if (m) return m.name;
    const s = String(v ?? ''), i = s.indexOf(':');
    if (i > 0) {
      const p = s.slice(0, i), id = s.slice(i + 1);
      if (p === 'codex') return state.subagents?.codex?.models?.find((x) => x.id === id)?.name ?? s;
      if (p === 'antigravity') return (state.antigravity?.models ?? state.subagents?.antigravity?.models)?.find((x) => x.id === id)?.name ?? s;
    }
    return s;
  };
  // A model select with a first option `first` (value ''), for the value `current`; onpick gets the select element.
  const modelSelect = (aria, k, current, first, onpick, opts) => el('span', { className: 'px field select' },
    el('select', { 'aria-label': tr(aria), 'data-k': k, on: { change: (e) => onpick(e.target) } },
      el('option', { value: '', textContent: tr(first), selected: !current }),
      modelOptgroups(current, opts)));
  // Effort: how hard a model thinks before it answers. A model's `levels` are the thinking levels it supports (none: it
  // can't think). The stops are Off, then those levels; the automatic value ('') starts at the app default, 'low'.
  const EFFORT_NAMES = { off: 'Off', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max', ultra: 'Ultra' };
  const EFFORT_HINT = 'Higher is smarter but slower.';
  const effortStops = (m) => (m?.levels?.length ? ['off', ...m.levels.filter((x) => x !== 'off')] : null);
  // Where a slider starts: the slot's level when its model has it, else low, else the model's lowest level.
  const effortStart = (stops, v) => stops.indexOf(stops.includes(v) ? v : stops.includes('low') ? 'low' : stops[1]);
  // Max and Ultra can take a minute before the first word (GPT-6.2 Sol on Max: 37-52 s), so the hint says so.
  const effortNote = (level) => (typeof tr === 'function' ? tr : (s) => s)(level === 'max' || level === 'ultra' ? 'Much slower: answers can take a minute.' : EFFORT_HINT);
  const effortHint = () => el('p', { className: 'why wrap effort-hint', textContent: tr(EFFORT_HINT) });
  // The Effort slider for a slot ('default', a job kind, 'backup1' or 'backup2') running `value` ('provider:modelId').
  // Nothing when no model is chosen; a note when the model can't think. hint: show the explanation under it.
  function effortRow(slot, value, hint = false) {
    if (String(value ?? '').startsWith('antigravity:')) return null;
    const m = findModel(value);
    if (!m) return null;
    const stops = effortStops(m);
    if (!stops) return el('p', { className: 'effort-none', textContent: t('model.effortNone', "This model doesn't think.") });
    const effortLabel = (s) => t(`effort.${s}`, EFFORT_NAMES[s] ?? s);
    const ticks = el('div', { className: 'effort-ticks', 'aria-hidden': 'true' }, stops.map((s, i) => { const tEl = el('span', { textContent: effortLabel(s) }); tEl.style.setProperty('--i', i); return tEl; }));
    ticks.style.setProperty('--n', stops.length);
    // Moving the thumb (input) highlights its stop; letting go (change) sends it.
    const hintEl = hint ? effortHint() : null;
    const show = (i) => {
      if (hintEl) hintEl.textContent = effortNote(stops[i]);
      if (hintEl && I18N()) hintEl.textContent = tr(hintEl.textContent);
      range.style.setProperty('--p', i / (stops.length - 1));
      range.setAttribute('aria-valuetext', effortLabel(stops[i]));
      [...ticks.children].forEach((tEl, j) => tEl.classList.toggle('on', j === i));
    };
    const range = el('input', {
      type: 'range', className: 'effort-range', min: 0, max: stops.length - 1, step: 1, value: effortStart(stops, state.efforts?.[slot] ?? ''),
      'data-k': `effort_${slot}`, 'aria-label': t('model.effortAria', 'Effort for {name}', { name: m.name }),
      on: { input: (e) => show(Number(e.target.value)), change: (e) => act(`effort_${slot}:${stops[Number(e.target.value)]}`) },
    });
    show(Number(range.value));
    return el('div', { className: 'effort' }, el('p', { className: 'sub', textContent: t('model.effort', 'Effort') }), range, ticks, hintEl);
  }
  function antigravityAccountRow(ag) {
    const active = state.model?.provider === 'antigravity' || state.provider === 'antigravity';
    const count = ag.models.length;
    const sub = ag.ok
      ? (count === 1
        ? t('model.agyStatusOne', 'Connected · v{version} · {count} model · $0 API', { version: ag.version ?? '?', count })
        : t('model.agyStatusMany', 'Connected · v{version} · {count} models · $0 API', { version: ag.version ?? '?', count }))
      : (ag.reason ? tr(ag.reason) : t('perm.agyNotChecked', 'Not checked yet.'));
    return el('li', { className: 'acct', 'data-acct': 'antigravity' },
      el('div', { className: 'setting' },
        el('span', {},
          el('span', { className: 'acct-name' }, t('model.agyAccountLabel', 'Antigravity (Local · AI Ultra)'), ag.ok ? el('span', { className: 'led on', role: 'img', 'aria-label': t('model.connected', 'Connected'), 'data-tip': t('model.connected', 'Connected') }) : null),
          el('small', { className: ag.ok ? 'ok' : 'late', textContent: sub })),
        el('span', { className: 'row-btns' },
          link('Refresh', () => act('agy:refresh'), { k: 'acct-agy-refresh', aria: `${t('perm.refresh', 'Refresh')}: Antigravity` }),
          ag.ok
            ? btn(active ? t('model.usingDefault', 'Active') : t('model.useAsDefault', 'Use as default'), () => act('provider:antigravity'), { kind: active ? 'ghost mini' : 'primary mini', k: 'provider:antigravity', disabled: active, aria: t('model.useAsDefaultAria', 'Use {label} as default model', { label: 'Antigravity' }) })
            : btn('Sign in', () => act('agy:login'), { kind: 'primary mini', k: 'acct-agy-login', aria: t('model.agySignInAria', 'Sign in to Antigravity') }))));
  }
  function modelPage() {
    const ag = antigravityInfo();
    const on = state.providers.filter((p) => p.on);
    const hasModels = on.length > 0 || !!(ag?.ok && ag.models.length);
    const model = state.model ? `${state.model.provider}:${state.model.id}` : '';
    const select = hasModels ? el('span', { className: 'px field select' },
      el('select', { 'aria-label': t('model.title', 'Model'), 'data-k': 'model', on: { change: (e) => act(`model:${e.target.value}`) } },
        model ? null : el('option', { value: '', textContent: t('model.pick', 'Pick a model'), disabled: true, selected: true }),
        modelOptgroups(model))) : null;
    // Local Antigravity first, then signed-in/API accounts, then each local server (Ollama, LM Studio, added) and Add a server.
    const servers = state.localServers ?? [];
    if (ui.addSent != null && servers.length > ui.addSent) { ui.addSent = null; ui.add = { label: '', url: '', key: '', images: false }; if (ui.key === ADD) ui.key = null; }
    const accounts = [
      ...(ag ? [{ id: 'antigravity', antigravity: ag }] : []),
      ...state.providers.filter((p) => p.id !== 'local' && p.id !== 'antigravity' && (p.on || p.method)),
      ...servers.map((x) => ({ ...x, server: true })),
      { id: ADD, add: true },
    ];
    const { box, nav } = paged('accounts', accounts, (p) => (p.antigravity ? antigravityAccountRow(p.antigravity) : p.add ? addServerRow() : p.server ? serverRow(p) : el('li', { className: `acct${ui.key === p.id ? ' open' : ''}` },
      el('div', { className: 'setting' },
        // Connected: a lit dot by the name, its word in a tooltip (and for screen readers).
        el('span', { className: 'acct-name' }, tr(p.label), p.on ? el('span', { className: 'led on', role: 'img', 'aria-label': p.method === 'local' ? t('model.connected', 'Connected') : t('model.signedIn', 'Signed in'), 'data-tip': p.method === 'local' ? t('model.connected', 'Connected') : t('model.signedIn', 'Signed in') }) : null),
        p.on ? el('span', { className: 'row-btns' },
          p.key ? changeKey(p) : null,
          ui.key === p.id ? null : armed(p.signedIn && !p.keySaved ? 'Sign out' : 'Remove', 'Confirm', `signout:${p.id}`, `signout:${p.id}`, t('model.removeAria', 'Remove {label} from Jarvis', { label: tr(p.label) })))
          : state.loggingIn === p.id ? el('span', { className: 'waiting', textContent: t('status.signingIn', 'Signing in…') })
          : p.method === 'oauth' ? (p.key ? el('span', { className: 'links' }, signIn(p), addKey(p)) : signIn(p))
          : addKey(p)),
      p.method === 'key' || p.key ? keyForm(p.id, tr(p.label), (key, kind) => send({ type: 'panel_key', provider: p.id, kind, key }), p.kinds) : null)),
    { label: 'Accounts', pin: accounts.findIndex((p) => p.id === ui.key) });
    // Tabs, so each part fits the window: the model you talk to, hybrid models, subagents, backups and the accounts. The
    // middle three need a signed-in account; with none, the page opens on Accounts.
    const hybrid = hybridGroup(), crew = subagentGroup(), backups = fallbackGroup();
    const tabs = [['default', 'Default'], hybrid ? ['hybrid', 'Hybrid'] : null, crew ? ['crew', 'Subagents'] : null, backups ? ['backups', 'Backups'] : null, ['accounts', 'Accounts']].filter(Boolean);
    const tTab = pageTab('model', tabs, hasModels ? 'default' : 'accounts');
    const head = el('div', { className: 'mhead' }, tabRow('Model', 'model-panel', tabs, tTab, (id) => { ui.tabs.model = id; }));
    if (tTab === 'accounts') return [head, tabPanel('model-panel', tTab, el('div', { className: 'group paged' }, el('div', { className: 'ghead' }, el('p', { textContent: t('model.accountsDesc', 'Sign in to use their models.') })), box)), foot(null, nav)];
    return [head, tabPanel('model-panel', tTab, ...(tTab === 'hybrid' ? [hybrid] : tTab === 'crew' ? [crew] : tTab === 'backups' ? [backups] : [group(null, 'Which AI answers you.', null,
      select ?? el('p', { className: 'empty', textContent: t('model.signInFirst', 'Sign in on the Accounts tab first.') }),
      effortRow('default', model, true),
      toggle('Lite mode', 'For small or local models. Fewer features.', state.lite, () => act('lite'), 'lite'))]))];
  }
  // Hybrid models: a fast default for chatting, and the jobs that switch to a model picked here, then back. Shown once
  // an account is signed in (or a local CLI engine is ready for background agents). Each job's value is '' (the default model) or 'provider:modelId'.
  function hybridGroup() {
    const h = state.hybrid, sa = state.subagents;
    if (!h || (!state.providers.some((p) => p.on) && !sa?.antigravity?.ok && !sa?.codex?.ok)) return null;
    // The master switch: off leaves only the title, description and switch; on shows the job rows as well.
    const on = !!h.on;
    return el('div', { className: 'group' },
      el('div', { className: 'ghead' }, el('p', { className: 'wrap', textContent: t('hybrid.desc', 'A different model for each kind of job.') }),
        on && h.active ? el('p', { className: 'why', role: 'status', textContent: t('hybrid.using', 'Using {model} for this job', { model: modelName(h.active) }) }) : null),
      toggle('Use hybrid models', 'Or name one: "use Opus for this".', on, () => act('hybrid'), 'hybrid'),
      on && state.providers.some((p) => p.on) ? el('div', { className: 'setting' },
        el('span', { id: 'lbl-heavyall' }, t('hybrid.setAll', 'Set all jobs to')),
        modelSelect(t('hybrid.setAll', 'Set all jobs to'), 'heavyall', '', t('hybrid.choose', 'Choose…'), (sel) => { if (sel.value) { act(`heavyall:${sel.value}`); sel.value = ''; } })) : null,
      on ? h.jobs.map((j) => {
        const jLabel = t(`job.${j.kind}`, j.label);
        const sel = modelSelect(t('hybrid.jobModelAria', '{label} model', { label: jLabel }), `heavy_${j.kind}`, j.value, t('hybrid.defaultModel', 'Default model'), (x) => act(`heavy_${j.kind}:${x.value}`), j.kind === 'agents' && sa ? { exclude: ['antigravity'] } : undefined);
        if (j.kind === 'agents' && sa) sel.querySelector('select').append(antigravityOptgroup(sa.antigravity, j.value), codexOptgroup(sa.codex, j.value));
        return el('div', { className: 'slot' },
          el('div', { className: 'setting' },
            el('span', { id: `lbl-heavy-${j.kind}` }, jLabel),
            sel),
          j.value ? effortRow(j.kind, j.value) : null);
      }) : null);
  }
  // If a limit is reached: up to two backup models, tried in order when a model hits its limit. Shown once an account
  // is signed in. state.fallbacks.slots are the first and second backup ('' or 'provider:modelId').
  function fallbackGroup() {
    const f = state.fallbacks;
    if (!f || !state.providers.some((p) => p.on)) return null;
    // The master switch: off leaves only the title, description and switch; on shows the backups and their status.
    const on = !!f.on;
    const slots = f.slots ?? ['', ''];
    const limits = (f.limited ?? []).map((x) => el('p', { className: 'why', role: 'status', textContent: x.until
      ? t('backups.limitUntil', '{label} is at its limit until {time}', { label: x.label, time: new Date(x.until).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit', timeZone: DEFAULT_TIME_ZONE }) })
      : t('backups.limitSoon', "{label} is at its limit; I'll try it again soon", { label: x.label }) }));
    const chain = state.model && slots.some(Boolean) ? t('backups.order', 'Order: {chain}', { chain: [state.model.name, ...slots.filter(Boolean).map(modelName)].join(' → ') }) : null;
    const row = (i, label) => el('div', { className: 'slot' },
      el('div', { className: 'setting' },
        el('span', { id: `lbl-fallback-${i}` }, tr(label)),
        modelSelect(tr(label), `fallback_${i}`, slots[i - 1] ?? '', t('backups.none', 'None'), (sel) => act(`fallback_${i}:${sel.value}`))),
      slots[i - 1] ? effortRow(`backup${i}`, slots[i - 1]) : null);
    return el('div', { className: 'group' },
      el('div', { className: 'ghead' }, el('p', { className: 'wrap', textContent: t('backups.desc', 'Up to two, tried in order.') }),
        on ? limits : null,
        on && f.using ? el('p', { className: 'why', role: 'status', textContent: t('backups.using', 'Using {model} for now', { model: modelName(f.using) }) }) : null),
      toggle('Use backup models', 'Switch when a model hits its limit.', on, () => act('backups'), 'backups'),
      on ? row(1, 'First backup') : null,
      on ? row(2, 'Second backup') : null,
      on && chain ? el('p', { className: 'why wrap', textContent: chain }) : null);
  }
  // Subagents: specialists the chat hands background work to. Each runs on the model picked here; one with no model
  // follows the model hybrid models set for its kind of job (when those are on), else it is not on the crew.
  // The Antigravity (local CLI) engine for a subagent: its models, or one disabled option that says why it can't run here.
  const antigravityOptgroup = (ag, current) => el('optgroup', { label: 'Antigravity' }, ag?.ok
    ? ag.models.map((m) => el('option', { value: `antigravity:${m.id}`, textContent: `${m.name} (Antigravity)`, selected: `antigravity:${m.id}` === current }))
    : [el('option', { value: '', disabled: true, textContent: t('crew.agyUnavailable', 'Antigravity unavailable: {reason}', { reason: ag?.reason ? tr(ag.reason) : t('crew.notChecked', 'not checked yet.') }) })]);
  // The Codex (headless) engine for a subagent: its models, or one disabled option that says why it can't run here.
  const codexOptgroup = (cx, current) => el('optgroup', { label: 'Codex (headless)' }, cx?.ok
    ? cx.models.map((m) => el('option', { value: `codex:${m.id}`, textContent: `${m.name} (Codex)`, selected: `codex:${m.id}` === current }))
    : [el('option', { value: '', disabled: true, textContent: t('crew.codexUnavailable', 'Codex unavailable: {reason}', { reason: cx?.reason ? tr(cx.reason) : t('crew.notChecked', 'not checked yet.') }) })]);
  // A subagent's engine and model in one pick: a signed-in provider's model (API or Claude Code), Antigravity, or Codex.
  const crewSelect = (c, first, ag, cx) => {
    const cLabel = t(`crew.${c.id}`, c.label);
    const sel = modelSelect(t('crew.selectAria', '{label} engine and model', { label: cLabel }), `crew_${c.id}`, c.value, first, (x) => act(`crew_${c.id}:${x.value}`), { exclude: ['antigravity'] });
    sel.querySelector('select').append(antigravityOptgroup(ag, c.value), codexOptgroup(cx, c.value));
    return sel;
  };
  function subagentGroup() {
    const sa = state.subagents;
    if (!sa || (!state.providers.some((p) => p.on) && !sa.codex?.ok && !sa.antigravity?.ok)) return null;
    const on = !!sa.on, hybridOn = !!(state.hybrid && state.hybrid.on);
    return el('div', { className: 'group' },
      el('div', { className: 'ghead' }, el('p', { className: 'wrap', textContent: t('crew.desc', 'Specialists I hand background work to.') })),
      toggle('Use subagents', 'Up to three at once. They report back.', on, () => act('subagents'), 'subagents'),
      on ? el('div', { className: 'setting' },
        el('span', { id: 'lbl-delegate' }, t('crew.handOff', 'Hand off')),
        picks('Hand off', [['ask', 'When I ask'], ['auto', 'On its own too']], sa.delegate ?? 'ask', (x) => act(`delegate_${x}`), 'delegate')) : null,
      on ? el('p', { className: 'why wrap', textContent: sa.delegate === 'auto' ? t('crew.autoHint', 'I also hand off long jobs myself.') : t('crew.askHint', 'Only when you ask for an agent.') }) : null,
      on ? sa.crew.map((c) => {
        const cLabel = t(`crew.${c.id}`, c.label), cHint = t(`crew.${c.id}Hint`, c.hint);
        return el('div', { className: 'slot' },
          el('div', { className: 'setting' },
            el('span', { id: `lbl-crew-${c.id}` }, cLabel, el('small', { className: 'wrap', textContent: c.via === 'hybrid' ? t('crew.uses', '{hint} Uses {model}.', { hint: cHint, model: modelName(c.uses) }) : cHint })),
            crewSelect(c, hybridOn ? t('crew.followHybrid', 'Follow hybrid') : t('crew.off', 'Off'), sa.antigravity, sa.codex)),
          c.value ? effortRow(`sub_${c.id}`, c.value) : null);
      }) : null);
  }
  // A local server: connected (a lit dot) or not, its address if it was added, and why its models aren't in the
  // Model menu (not running, or none can see images). Ollama and LM Studio disconnect; added ones are removed.
  function serverRow(x) {
    const remove = armed(x.custom ? 'Remove' : 'Disconnect', 'Confirm', `local:remove:${x.id}`, `local:remove:${x.id}`, `${x.custom ? t('model.remove', 'Remove') : t('model.disconnect', 'Disconnect')} ${x.label}`);
    return el('li', { className: 'acct' },
      el('div', { className: 'setting' },
        // An added server's address is in its name's tooltip, so every row stays one line.
        el('span', { className: 'acct-name' }, el('span', { className: 'acct-label', 'data-tip': x.baseUrl ?? null, tabIndex: x.baseUrl ? 0 : null, 'aria-describedby': x.baseUrl ? `addr-${x.id}` : null }, x.label, x.baseUrl ? el('span', { className: 'sr-only', id: `addr-${x.id}`, textContent: x.baseUrl }) : null),
          x.on ? el('span', { className: 'led on', role: 'img', 'aria-label': t('model.connected', 'Connected'), 'data-tip': t('model.connected', 'Connected') }) : null),
        el('span', { className: 'row-btns' }, x.on ? remove : x.custom ? el('span', { className: 'links' }, connect(x), remove) : connect(x))),
      x.note ? el('p', { className: 'empty note', textContent: tr(x.note) }) : null);
  }
  // Any other OpenAI-compatible server (llama.cpp, vLLM, oMLX…): a name, its address, a key if it needs one, and
  // whether its models can see images (most servers don't say). Saved once it answers; the sidecar says if it didn't.
  const ADD = 'local-add';
  function addServerRow() {
    const a = ui.add, open = ui.key === ADD;
    const field = (id, prop, label, o = {}) => el('span', { className: 'px field' }, el('input', {
      id, value: a[prop], 'aria-label': tr(label), placeholder: tr(o.placeholder ?? label), type: o.type ?? 'text', autocomplete: 'off', spellcheck: false, maxLength: o.max ?? 200,
      on: { input: (e) => { a[prop] = e.target.value; }, keydown: (e) => { if (e.key === 'Enter') save(); else if (e.key === 'Escape') { e.stopPropagation(); closeKey(); } } } }));
    const save = () => {
      const label = a.label.trim(), url = a.url.trim();
      if (!label) return $(`${ADD}-name`)?.focus() ?? $(`key-${ADD}`)?.focus();
      if (!url) return $(`${ADD}-url`)?.focus();
      ui.addSent = (state.localServers ?? []).length;
      send({ type: 'panel_local_add', label, baseUrl: url, key: a.key.trim(), images: a.images });
    };
    return el('li', { className: `acct${open ? ' open' : ''}` },
      el('div', { className: 'setting' },
        el('span', { className: 'acct-label', 'data-tip': t('local.anotherTip', 'llama.cpp, vLLM, oMLX or any OpenAI-compatible server.') }, t('local.another', 'Another server')),
        el('span', { className: 'row-btns' }, link(open ? 'Cancel' : 'Add server', () => toggleKey(ADD), { k: `addkey:${ADD}`, aria: open ? t('local.cancelAddAria', 'Cancel adding a server') : t('local.addServerAria', 'Add a server') }))),
      open ? el('div', { className: 'addserver', 'data-anim': `key-${ADD}` },
        el('div', { className: 'keyform' }, field(`key-${ADD}`, 'label', 'Server name', { placeholder: 'Name', max: 40 }), field(`${ADD}-url`, 'url', 'Server address', { placeholder: 'http://127.0.0.1:8080', max: 500 })),
        el('div', { className: 'keyform' }, field(`${ADD}-key`, 'key', 'API key (optional)', { type: 'password', max: 1000 }), btn('Save', save, { k: `save:${ADD}` })),
        toggle('Its models can see images', "Most servers don't say, so tell me.", a.images, () => { a.images = !a.images; render(`img:${ADD}`); }, `img:${ADD}`)) : null);
  }
  function appearancePage() {
    const tabs = [['look', 'Look'], ['size', 'Size']], tTab = pageTab('appearance', tabs);
    const head = el('div', { className: 'mhead' }, tabRow('Appearance', 'look-panel', tabs, tTab, (id) => { ui.tabs.appearance = id; }));
    return [head, tabPanel('look-panel', tTab, tTab === 'look'
      ? group(null, 'Each look has its own name and voice.', null, lookTiles())
      : group(null, 'How big I am on your screen.', null, picks('Size', state.sizes.map(([v, lbl]) => [v, t(`size.${v}`, lbl)]), state.size, (x) => act(`size:${x}`), 'size', SIZE_TIPS)))];
  }
  // The looks as live tiles: each one's character, playing, at the size picked below. Kept between renders (a state update mustn't restart
  // them); hovering or focusing one makes it wave; picking it makes it cheer.
  const tiles = new Map();
  function lookTiles() {
    const g = tiles.get('_group') ?? el('div', { className: 'looks', role: 'radiogroup', 'aria-label': t('appearance.tabLook', 'Look') });
    g.setAttribute('aria-label', t('appearance.tabLook', 'Look'));
    tiles.set('_group', g);
    g.replaceChildren(...state.looks.map(([id, name]) => {
      let tile = tiles.get(id);
      if (!tile) {
        const cv = el('canvas', { 'aria-hidden': 'true' });
        const b = el('button', { className: 'px looktile', type: 'button', role: 'radio', 'data-k': `look:${id}` }, cv, el('span', { className: 'name', textContent: name }));
        const r = liveJarvis(cv, 104, 76, { look: id, y: 0.55, form: state.size });
        tile = { b, r, waved: 0 };
        const wave = () => { if (r && Date.now() - tile.waved > 3500) { tile.waved = Date.now(); r.act('wave'); } };
        b.addEventListener('pointerenter', wave);
        b.addEventListener('focus', () => b.matches(':focus-visible') && wave());
        b.addEventListener('click', () => { if (state.look !== id) { r?.act('hype'); act(`look:${id}`); } });
        tiles.set(id, tile);
        r?.appear('crt');
      }
      tile.r?.setForm(state.size);
      const on = state.look === id;
      tile.b.setAttribute('aria-checked', String(on)); tile.b.tabIndex = on ? 0 : -1;
      tile.b.dataset.tip = on ? t('appearance.lookNow', "I'm {name} now.", { name }) : t('appearance.lookSwitch', "Switch me to {name}, with {name}'s own voice.", { name });
      return tile.b;
    }));
    return g;
  }
  // VoiceStudio on this computer: whether it's ready (or exactly why not), its engine, the voice, and Check again.
  function studioRows() {
    const vs = state.studio ?? { checking: true };
    const status = vs.checking ? t('speaking.studioChecking', 'Checking VoiceStudio…')
      : vs.ok ? (vs.engine ? t('speaking.studioConnectedEngine', 'Connected · {engine}', { engine: vs.engine }) : t('speaking.studioConnected', 'Connected'))
      : (vs.message ? tr(vs.message) : t('speaking.studioUnavailable', "VoiceStudio isn't available."));
    const voices = vs.voices ?? [];
    return [
      el('div', { className: 'setting' },
        el('span', {}, 'VoiceStudio', el('small', { className: vs.ok || vs.checking ? '' : 'bad', textContent: status, role: vs.ok || vs.checking ? null : 'alert' })),
        el('span', { className: 'row-btns' }, link('Check again', () => act('voicestudio_check'), { k: 'voicestudio_check', aria: t('speaking.studioCheckAria', 'Check VoiceStudio again') }))),
      vs.ok ? el('div', { className: 'reveal', 'data-anim': 'studio-voice' },
        el('p', { className: 'sub', textContent: t('speaking.voiceFor', 'Voice for {name}', { name: state.name }) }),
        createVoiceDropdown({
          k: 'studiovoice',
          ariaLabel: t('speaking.studioVoiceAria', 'VoiceStudio voice'),
          provider: 'voicestudio',
          previewable: false,
          value: vs.voice && voices.some((x) => x.id === vs.voice) ? vs.voice : 'default',
          options: [{ value: 'default', label: t('speaking.engineDefault', 'Engine default') }, ...voices.map((x) => ({ value: x.id, label: x.name }))],
          onSelect: (v) => act(`studiovoice:${v}`),
        }),
        voices.length ? null : el('p', { className: 'why', textContent: t('speaking.studioSaveVoice', 'Save a voice in VoiceStudio (clone or design one) to pick it here.') }),
      ) : null,
    ];
  }
  const TTS_NAMES = { macos: 'macOS (Free)', fish: 'Fish Audio', gemini: 'Gemini', voicestudio: 'VoiceStudio' };
  const rnnoisePresetKey = (val) => {
    const n = Number(val ?? 0.65);
    if (n <= 0.55) return '0.45';
    if (n >= 0.74) return '0.82';
    return '0.65';
  };
  const rnnoisePresetLabel = (val) => {
    const k = rnnoisePresetKey(val);
    return k === '0.45' ? t('listening.rnnoiseSoft', 'Soft') : k === '0.82' ? t('listening.rnnoiseStrong', 'Strong') : t('listening.rnnoiseBalanced', 'Balanced');
  };
  const liveIdleLabel = (secs) => {
    const n = Number(secs ?? 45);
    if (!n) return t('listening.liveIdleOff', 'Off');
    if (n === 120) return t('listening.liveIdle2m', '2 min');
    return `${n}s`;
  };
  function speakingPage() {
    // The service that speaks: Live mode (Antigravity Local $0 API or AI Studio API key), or Classic mode
    // (macOS built-in voice, Fish Audio, Gemini TTS, or local VoiceStudio).
    const isLive = state.voiceMode === 'live';
    const ag = antigravityInfo();
    const liveProv = state.liveProvider === 'antigravity' || state.liveProvider === 'apikey'
      ? state.liveProvider
      : (ag?.ok && !state.geminiKey ? 'antigravity' : 'apikey');
    const liveAgyVoices = state.liveAgyVoices ?? [];
    const liveAgyVoice = state.liveAgyVoice ?? '';
    const liveBuf = state.liveBuffer === 'ready' || state.liveBuffer === 'warming' ? state.liveBuffer : 'cold';
    const liveBufLabel = liveBuf === 'ready'
      ? t('speaking.liveBufferReady', 'Ready (instant)')
      : liveBuf === 'warming'
        ? t('speaking.liveBufferWarming', 'Warming…')
        : t('speaking.liveBufferCold', 'Idle');
    const rnnoiseOn = (state.voice?.rnnoise ?? state.rnnoise) !== false;
    const rnnoiseVal = state.voice?.rnnoiseThreshold ?? state.rnnoiseThreshold ?? 0.65;
    const liveIdleSecs = state.voice?.liveIdleSecs ?? state.liveIdleSecs ?? 45;
    const liveSpeed = Number(state.liveSpeed ?? 1) || 1;
    const liveSpeedChoices = (Array.isArray(state.liveSpeedChoices) && state.liveSpeedChoices.length ? state.liveSpeedChoices : [1, 1.25, 1.5, 1.75, 2]).map((s) => [String(s), `${s}x`]);
    const macosAvail = !!(state.macosVoice?.available ?? state.speaking?.macosAvailable ?? (state.os === 'mac'));
    const rawTts = state.tts ?? state.voiceProvider ?? state.speaking?.provider;
    const tts = TTS_NAMES[rawTts] && (rawTts !== 'macos' || macosAvail) ? rawTts : (macosAvail ? 'macos' : 'fish');
    const T = tts === 'macos' ? t('speaking.macosName', 'macOS (Free)') : TTS_NAMES[tts];
    const local = tts === 'voicestudio', builtin = tts === 'macos', noKey = local || builtin;
    const hasKey = noKey || !!state[`${tts}Key`];
    // Gemini can speak with the key the AI already has (the Model page), until the voice gets one of its own.
    const shared = tts === 'gemini' && hasKey && !!state.geminiShared;
    const ttsChoices = Object.entries(TTS_NAMES)
      .filter(([id]) => id !== 'macos' || macosAvail)
      .map(([id, lbl]) => [id, id === 'macos' ? t('speaking.macosName', lbl) : lbl]);
    const macVoices = state.speaking?.macosVoices ?? state.macosVoice?.voices ?? [];
    const macVoice = state.speaking?.macosVoice ?? state.macosVoice?.voice ?? macVoices[0]?.id ?? '';
    const hasGemKey = !!state.geminiKey;
    const gemShared = hasGemKey && !!state.geminiShared;
    const geminiDropdown = () => createVoiceDropdown({
      k: 'geminivoice',
      ariaLabel: t('speaking.geminiVoiceAria', 'Gemini voice'),
      provider: 'gemini',
      previewable: true,
      value: state.geminiVoice ?? state.geminiVoices?.[0]?.id ?? '',
      options: (state.geminiVoices ?? []).map((g) => ({ value: g.id, label: g.id, style: tr(g.style) })),
      onSelect: (v) => { act(`geminivoice:${v}`); previewPanelVoice('gemini', v); },
      onPreview: (v) => previewPanelVoice('gemini', v),
      onStopPreview: stopPanelVoicePreview,
    });
    const liveGroup = () => group(t('speaking.liveGroup', 'Gemini Live'), t('speaking.liveGroupDesc', 'Real-time voice conversation.'), null,
      el('div', { className: 'live-buf-row', 'data-live-buffer': liveBuf },
        el('span', { className: 'sub', textContent: t('speaking.liveBuffer', 'Connection buffer') }),
        el('span', { className: `px live-buf-pill ${liveBuf}`, 'data-tip': t('speaking.liveBufferHint', 'Pre-warms Antigravity Live in the background for instant start.') },
          el('span', { className: `led${liveBuf === 'ready' ? ' on' : liveBuf === 'warming' ? ' busy' : ''}`, 'aria-hidden': 'true' }),
          liveBufLabel)),
      el('p', { className: 'sub', textContent: t('speaking.liveProvider', 'Live provider') }),
      picks(t('speaking.liveProvider', 'Live provider'), [
        ['antigravity', t('speaking.liveProvAgy', 'Antigravity Local ($0 API)')],
        ['apikey', t('speaking.liveProvApiKey', 'AI Studio API Key')],
      ], liveProv, (x) => {
        if (x === 'antigravity') ui.key = null;
        act(`liveprov:${x}`);
      }, 'liveprov', {
        antigravity: t('speaking.liveProvAgyTip', 'Runs Gemini Live via your local Antigravity CLI (agy /voice live) using your AI Ultra plan — no API key.'),
        apikey: t('speaking.liveProvApiKeyTip', 'Connects directly to Gemini Live with your Google AI Studio API key and 30 Gemini voices.'),
      }),
      liveProv === 'antigravity' ? el('div', { className: 'reveal', 'data-anim': 'live-agy' },
        el('div', { className: 'setting', 'data-live-agy': 'status' },
          el('span', {},
            el('span', { className: 'acct-name' }, t('speaking.liveAgyTitle', 'Antigravity Local'), ag?.ok ? el('span', { className: 'led on', role: 'img', 'aria-label': t('model.connected', 'Connected'), 'data-tip': t('model.connected', 'Connected') }) : null),
            el('small', {
              className: `wrap${ag?.ok ? ' ok' : ' late'}`,
              textContent: ag?.ok
                ? (ag.version ? t('speaking.liveAgyStatusVer', 'Connected · v{version} · Gemini Live in interactive terminal', { version: ag.version }) : t('speaking.liveAgyStatus', 'Connected · Gemini Live in interactive terminal'))
                : (ag?.reason ? tr(ag.reason) : t('perm.agyNotChecked', 'Not checked yet.')),
            })),
          el('span', { className: 'row-btns' },
            link('Refresh', () => act('agy:refresh'), { k: 'live-agy-refresh', aria: `${t('perm.refresh', 'Refresh')}: Antigravity` }),
            !ag?.ok ? btn('Sign in', () => act('agy:login'), { kind: 'primary mini', k: 'live-agy-login', aria: t('model.agySignInAria', 'Sign in to Antigravity') }) : null)),
        el('p', { className: 'sub', textContent: t('speaking.liveAudioMode', 'Live conversation mode') }),
        picks(t('speaking.liveAudioMode', 'Live conversation mode'), [
          ['off', t('speaking.liveAudioSpeaker', 'Half duplex (no cut-in)')],
          ['on', t('speaking.liveAudioHeadphones', 'Full duplex (interruptible)')],
        ], state.liveDuplex === true ? 'on' : 'off', (x) => act(`liveduplex:${x}`), 'liveduplex', {
          off: t('speaking.liveAudioSpeakerTip', 'Recommended on speakers: mutes the mic while Jarvis speaks so room noise or speaker echo never interrupts it.'),
          on: t('speaking.liveAudioHeadphonesTip', 'Best with headphones: keeps the mic open so you can interrupt Jarvis while it speaks (on speakers, echo may trigger cut-ins).'),
        }),
        el('p', { className: 'why wrap', textContent: t('speaking.liveAudioModeHint', 'Antigravity Live uses its own macOS microphone directly (outside RNNoise). Use Half duplex on speakers so noise never cuts off Jarvis, or Full duplex with headphones.') }),
        liveAgyVoices.length ? el('div', { className: 'reveal', 'data-anim': 'live-agy-voice' },
          el('p', { className: 'sub', textContent: t('speaking.liveAgyVoice', 'Antigravity voice') }),
          createVoiceDropdown({
            k: 'liveagyvoice',
            ariaLabel: t('speaking.liveAgyVoice', 'Antigravity voice'),
            provider: 'antigravity',
            previewable: true,
            value: liveAgyVoice,
            options: [{ value: '', label: t('speaking.liveAgyVoiceDefault', 'Antigravity default'), style: 'Gemini Live' }, ...liveAgyVoices.map((v) => ({ value: v, label: v, style: 'Gemini Live' }))],
            onSelect: (v) => { act(`liveagyvoice:${v}`); previewPanelVoice('antigravity', v); },
            onPreview: (v) => previewPanelVoice('antigravity', v),
            onStopPreview: stopPanelVoicePreview,
          })) : null,
      ) : el('div', { className: 'reveal', 'data-anim': 'live-apikey' },
        hasGemKey && state.geminiVoices?.length ? el('div', { className: 'reveal', 'data-anim': 'live-gemini-voice' },
          el('p', { className: 'sub', textContent: t('speaking.voiceFor', 'Voice for {name}', { name: state.name }) }),
          geminiDropdown(),
        ) : null,
        el('div', { className: 'setting' },
          el('span', {}, t('speaking.keyRow', '{provider} key', { provider: 'Gemini' }), el('small', { textContent: gemShared ? t('speaking.keyShared', 'Shared with the Model page') : hasGemKey ? t('speaking.keySavedIn', 'Saved in {where}', { where: where() }) : t('speaking.keyNeeded', 'Needed for spoken replies') })),
          el('span', { className: 'row-btns' },
            link(ui.key === 'gemini' ? 'Cancel' : gemShared ? 'Use another' : hasGemKey ? 'Change' : 'Add', () => toggleKey('gemini'), { k: 'addkey:gemini', aria: hasGemKey ? t('speaking.changeKeyAria', 'Change the {provider} key', { provider: 'Gemini' }) : t('speaking.addKeyAria', 'Add a {provider} key', { provider: 'Gemini' }) }),
            hasGemKey && !gemShared && ui.key !== 'gemini' ? armed('Remove', 'Confirm', 'geminikey-remove', 'geminikey_remove', t('speaking.removeKeyAria', 'Remove the {provider} key', { provider: 'Gemini' })) : null)),
        keyForm('gemini', 'Gemini', (key) => send({ type: 'panel_geminikey', key }))),
      el('p', { className: 'sub', textContent: t('speaking.liveSpeed', 'Live response speed') }),
      picks(t('speaking.liveSpeed', 'Live response speed'), liveSpeedChoices, String(liveSpeed), (x) => act(`livespeed:${x}`), 'livespeed'),
      el('p', { className: 'why wrap', textContent: t('speaking.liveSpeedHint', 'Speeds up Gemini Live replies (pitch-preserved playback in API Key mode + faster speaking pace in Antigravity Live).') }));
    const audioSummary = el('div', { className: 'px audio-summary', 'data-audio-summary': 'speaking' },
      el('span', { className: `audio-pill${rnnoiseOn ? ' on' : ''}`, 'data-k': 'speaking-rnnoise-pill', textContent: rnnoiseOn ? t('speaking.rnnoiseSummaryOn', 'RNNoise: On ({level})', { level: rnnoisePresetLabel(rnnoiseVal) }) : t('speaking.rnnoiseSummaryOff', 'RNNoise: Off') }),
      isLive ? el('span', { className: `audio-pill${liveSpeed > 1 ? ' on' : ''}`, 'data-k': 'speaking-livespeed-pill', textContent: t('speaking.liveSpeedSummary', 'Speed: {speed}x', { speed: liveSpeed }) }) : null,
      isLive ? el('span', { className: `audio-pill${Number(liveIdleSecs) > 0 ? ' on' : ''}`, 'data-k': 'speaking-liveidle-pill', textContent: Number(liveIdleSecs) > 0 ? t('speaking.liveIdleSummaryOn', 'Silence hang-up: {when}', { when: liveIdleLabel(liveIdleSecs) }) : t('speaking.liveIdleSummaryOff', 'Silence hang-up: Off') }) : null,
      link(t('speaking.configureListening', 'Listening settings'), () => { ui.tabs.listening = isLive ? 'handsfree' : 'talking'; show('listening'); }, { k: 'speaking-open-listening' }));
    return [
      group('Voice mode', 'How I talk with you.', null,
        picks('Voice mode', [['classic', 'Classic'], ['live', 'Live']], state.voiceMode ?? 'classic', (x) => act(`voicemode_${x}`), 'voicemode',
          { classic: 'I listen, think, then speak, one sentence at a time.', live: 'A hands-free Gemini Live call: talk over me any time.' })),
      isLive ? liveGroup() : group('Spoken replies', 'Hear me as well as read me.', null,
        picks('Replies', [['text', 'Text only'], ['voice', 'Voice and text']], state.replies, (x) => {
          if (x === 'voice' && !hasKey) { ui.key = tts; render(`key-${tts}`); note(t('speaking.addKeyNote', 'Add a {provider} key to hear me talk.', { provider: T })); return; }
          act(`replies:${x}`);
        }, 'replies', { text: 'I answer in writing only.', voice: hasKey ? t('speaking.voiceTip', 'I say my answers out loud too, in the voice below.') : t('speaking.voiceTipNeedKey', 'I say my answers out loud too, in the voice below. Needs a {provider} key.', { provider: T }) }),
        el('p', { className: 'sub', textContent: t('speaking.provider', 'Voice provider') }),
        picks('Voice provider', ttsChoices, tts, (x) => {
          if (x === 'voicestudio' || x === 'macos') ui.key = null;
          else if (!state[`${x}Key`]) { ui.key = x; note(t('speaking.addKeyNote', 'Add a {provider} key to hear me talk.', { provider: TTS_NAMES[x] })); } // its key field opens with it
          act(`tts:${x}`);
        }, 'tts', { macos: t('speaking.macosTip', 'Built-in macOS voice — 100% local and free, no API key.'), fish: 'A voice for each look, acted out with feeling. Billed to your Fish Audio account.', gemini: "Google's voices: pick one of 30. Billed to your Google AI Studio account.", voicestudio: 'The free VoiceStudio app on this computer, in the engine and voices you set up there. Nothing leaves your computer.' }),
        builtin ? el('div', { className: 'reveal', 'data-anim': 'macos-voice' },
          macVoices.length ? el('p', { className: 'sub', textContent: t('speaking.voiceFor', 'Voice for {name}', { name: state.name }) }) : null,
          macVoices.length ? createVoiceDropdown({
            k: 'macosvoice',
            ariaLabel: t('speaking.macosVoiceAria', 'macOS voice'),
            provider: 'macos',
            previewable: true,
            value: macVoice,
            options: macVoices.map((v) => ({ value: v.id, label: v.name, style: v.locale ? v.locale.replace('_', '-') : '' })),
            onSelect: (v) => act(`macosvoice:${v}`),
            onPreview: (v) => previewPanelVoice('macos', v),
            onStopPreview: stopPanelVoicePreview,
          }) : null,
          el('p', { className: 'why wrap', textContent: t('speaking.macosNote', 'Built-in macOS voice — 100% local and free, no API key.') })) : null,
        local ? el('div', { className: 'reveal', 'data-anim': 'studio' }, studioRows()) : null,
        local ? el('div', { className: 'reveal', 'data-anim': 'studio-speak' },
          el('p', { className: 'sub', textContent: t('speaking.howMuch', 'How much it speaks') }),
          picks('How much it speaks', [['short', 'Short'], ['medium', 'Medium'], ['full', 'Everything']], state.voice?.studioSpeak ?? 'short', (x) => act(`studiospeak_${x}`), 'studiospeak'),
          el('p', { className: 'why wrap', textContent: t('speaking.studioSlow', 'VoiceStudio is slow. The full answer always shows as text.') })) : null,
        tts === 'gemini' && hasKey && state.geminiVoices?.length ? el('div', { className: 'reveal', 'data-anim': 'gemini-voice' },
          el('p', { className: 'sub', textContent: t('speaking.voiceFor', 'Voice for {name}', { name: state.name }) }),
          geminiDropdown(),
        ) : null,
        tts === 'gemini' && hasKey && state.geminiModels?.length ? el('div', { className: 'reveal', 'data-anim': 'gemini-model' },
          el('p', { className: 'sub', textContent: t('speaking.voiceModel', 'Voice model') }),
          picks('Voice model', state.geminiModels.map((c) => [c.id, c.name]), state.geminiModel, (x) => act(`geminimodel:${x}`), 'geminimodel',
            Object.fromEntries(state.geminiModels.map((c) => [c.id, `${tr(GEMINI_WHY_LONG[c.id] ?? '')} ${geminiPrice(c)}`.trim()]))),
          el('p', { className: 'why', textContent: tr(GEMINI_WHY[state.geminiModel] ?? '') }),
        ) : null,
        tts === 'fish' && state.replies === 'voice' && state.fishModels?.length ? el('div', { className: 'reveal', 'data-anim': 'fish-model' },
          el('p', { className: 'sub', textContent: t('speaking.voiceModel', 'Voice model') }),
          picks('Voice model', state.fishModels.map((c) => [c.id, c.name]), state.fishModel, (x) => act(`fishmodel:${x}`), 'fishmodel',
            Object.fromEntries(state.fishModels.map((c) => [c.id, `${tr(WHY_LONG[c.id] ?? '')} ${price(c)}`.trim()]))),
          el('p', { className: `why${state.fishFree ? ' late' : ''}`, textContent: state.fishFree ? t('speaking.fishFreeTier', "No credit left, so it's on Fish's free tier") : tr(WHY[state.fishModel] ?? '') }),
        ) : null,
        noKey ? null : el('div', { className: 'setting' },
          el('span', {}, t('speaking.keyRow', '{provider} key', { provider: T }), el('small', { textContent: shared ? t('speaking.keyShared', 'Shared with the Model page') : hasKey ? t('speaking.keySavedIn', 'Saved in {where}', { where: where() }) : t('speaking.keyNeeded', 'Needed for spoken replies') })),
          el('span', { className: 'row-btns' },
            link(ui.key === tts ? 'Cancel' : shared ? 'Use another' : hasKey ? 'Change' : 'Add', () => toggleKey(tts), { k: `addkey:${tts}`, aria: hasKey ? t('speaking.changeKeyAria', 'Change the {provider} key', { provider: T }) : t('speaking.addKeyAria', 'Add a {provider} key', { provider: T }) }),
            hasKey && !shared && ui.key !== tts ? armed('Remove', 'Confirm', `${tts}key-remove`, `${tts}key_remove`, t('speaking.removeKeyAria', 'Remove the {provider} key', { provider: T })) : null)),
        noKey ? null : keyForm(tts, T, (key) => send({ type: `panel_${tts}key`, key }))),
      group(t('speaking.audioSummary', 'Mic & hands-free'), null, null, audioSummary),
    ];
  }
  // Which mic I listen on (from #59, by overspend1): automatic (the system's default, or on a Mac the built-in mic while
  // that's a Bluetooth headset, which would drop to call-quality sound), or one picked here, kept while it's unplugged.
  function micPicker(v) {
    if (!v.mics?.length) return null;
    const gone = v.mic && !v.mics.some((m) => m.id === v.mic);
    return el('div', { className: 'reveal', 'data-anim': 'mic' },
      el('p', { className: 'sub', textContent: t('listening.microphone', 'Microphone') }),
      el('span', { className: 'px field select' },
        el('select', { 'aria-label': t('listening.microphone', 'Microphone'), 'data-k': 'mic', on: { change: (e) => act(`mic:${e.target.value}`) } },
          el('option', { value: '', textContent: v.micAuto ? t('listening.automaticMic', 'Automatic ({name})', { name: v.micAuto }) : t('listening.automatic', 'Automatic'), selected: !v.mic }),
          v.mics.map((m) => el('option', { value: m.id, textContent: m.name, selected: m.id === v.mic })),
          gone ? el('option', { value: v.mic, textContent: t('listening.unpluggedMic', 'Picked mic (unplugged, using automatic)'), selected: true }) : null)));
  }
  // The language I listen for (macOS). 'auto' follows the Mac's own languages; a locale id names one. langOnline: true when
  // Apple's servers recognise it (the audio leaves this Mac); null when unknown, which is what Arabic and Hebrew do today.
  const SPEAK_LANGS = [['auto', "Automatic (my Mac's languages)"], ['en-US', 'English'], ['ar-SA', 'العربية · Arabic'], ['he-IL', 'עברית · Hebrew'],
    ['es-ES', 'Español · Spanish'], ['fr-FR', 'Français · French'], ['de-DE', 'Deutsch · German'], ['it-IT', 'Italiano · Italian'],
    ['pt-BR', 'Português · Portuguese'], ['ja-JP', '日本語 · Japanese'], ['ko-KR', '한국어 · Korean'], ['zh-CN', '中文 · Chinese'], ['hi-IN', 'हिन्दी · Hindi']];
  // The Speak in select, shown on a Mac while voice control is on, with the online hint under it when it applies.
  function speakPicker(v) {
    const lang = v.lang ?? 'auto';
    const online = v.langOnline === true || (['ar-SA', 'he-IL'].includes(lang) && v.langOnline == null);
    return el('div', { className: 'reveal', 'data-anim': 'speakin' },
      el('p', { className: 'sub', textContent: t('listening.speakIn', 'Speak in') }),
      el('p', { className: 'why wrap', textContent: t('listening.speakInDesc', 'The language you talk to me in.') }),
      el('span', { className: 'px field select' },
        el('select', { 'aria-label': t('listening.speakInAria', 'Language I speak'), 'data-k': 'speechlang', on: { change: (e) => act(`speechlang:${e.target.value}`) } },
          SPEAK_LANGS.map(([code, label]) => el('option', { value: code, textContent: code === 'auto' ? t('listening.speakAuto', label) : label, dir: 'auto', selected: code === lang })))),
      online ? el('p', { className: 'why wrap', role: 'status', textContent: t('listening.speakOnline', "This language goes to Apple's servers. Add it under Dictation in System Settings to keep it on this Mac.") }) : null);
  }
  // Wayland: the commands to bind to keys in the desktop's settings (no app may hold its own shortcuts there).
  // A command shows only after copying it failed, so it can be copied by hand.
  const BIND_ROWS = [['talk', 'Talk to me'], ['summon', 'Show or hide me'], ['ask', 'Ask me'], ['list', 'Your list'], ['panel', 'This panel']];
  // Talking to me, and when the mic opens without a key.
  function listeningPage() {
    const v = state.voice;
    if (!v) return [group('Listening', 'Voice input isn’t available on this computer.', null)];
    const needs = (hint) => (v.on ? hint : t('listening.needsVoiceOn', 'Needs Voice control on'));
    const rnnoiseOn = (v.rnnoise ?? state.rnnoise) !== false;
    const rnnoiseVal = rnnoisePresetKey(v.rnnoiseThreshold ?? state.rnnoiseThreshold ?? 0.65);
    const liveIdleSecs = String(v.liveIdleSecs ?? state.liveIdleSecs ?? 45);
    const liveIdleChoices = (v.liveIdleChoices ?? state.liveIdleChoices ?? [30, 45, 60, 120, 0]).map((s) => [String(s), liveIdleLabel(s)]);
    const tabs = [['talking', 'Talking'], ['handsfree', 'Hands-free']], tTab = pageTab('listening', tabs);
    const head = el('div', { className: 'mhead' }, tabRow('Listening', 'listen-panel', tabs, tTab, (id) => { ui.tabs.listening = id; }));
    return [head, tabPanel('listen-panel', tTab, tTab === 'talking'
      ? group(null, 'Speak instead of typing.', null,
        toggle('Voice control', v.download
          ? (v.download.status === 'downloading' ? t('listening.downloading', 'Downloading the voice model… {pct}%', { pct: v.download.pct }) : v.download.status === 'error' ? t('listening.downloadFailed', 'The download failed') : t('listening.needsDownload', 'Needs a {size} download', { size: v.download.size }))
          : v.keys ? t('listening.holdToTalk', 'Hold {keys} to talk', { keys: v.keys }) : t('listening.pressToTalk', 'Press your talk shortcut to talk'), v.on, () => act('voice'), 'voice'),
        v.download && v.download.status !== 'downloading' ? el('div', { className: 'links' }, link(v.download.status === 'error' ? t('listening.retryDownload', 'Retry the download') : t('listening.downloadSize', 'Download ({size})', { size: v.download.size }), () => act('voicedl'), { k: 'voicedl' })) : null,
        micPicker(v),
        toggle(t('listening.rnnoise', 'Noise filter (RNNoise)'), t('listening.rnnoiseHint', 'Suppresses microphone noise with the RNNoise neural network (applies to Wake word, Classic voice, and Gemini API Key Live; Antigravity Live uses Half duplex for speaker protection).'), rnnoiseOn, () => act('rnnoise'), 'rnnoise'),
        rnnoiseOn ? el('div', { className: 'reveal', 'data-anim': 'rnnoise-thresh' },
          el('p', { className: 'sub', textContent: t('listening.rnnoiseThresh', 'Filter sensitivity') }),
          picks(t('listening.rnnoiseThresh', 'Filter sensitivity'), [
            ['0.45', t('listening.rnnoiseSoft', 'Soft')],
            ['0.65', t('listening.rnnoiseBalanced', 'Balanced')],
            ['0.82', t('listening.rnnoiseStrong', 'Strong')],
          ], rnnoiseVal, (x) => act(`rnnoisethresh:${x}`), 'rnnoisethresh', {
            '0.45': t('listening.rnnoiseSoftTip', 'Gentle gate (0.45): preserves quiet voices in calm rooms.'),
            '0.65': t('listening.rnnoiseBalancedTip', 'Balanced gate (0.65): suppresses keyboard clicks, fans, and breathing.'),
            '0.82': t('listening.rnnoiseStrongTip', 'Strong gate (0.82): aggressive suppression for noisy rooms.'),
          })) : null,
        v.mac ? toggle('Mute Mac while talking', 'Other sounds go quiet while you talk', v.mute, () => act('mutetalk'), 'mutetalk') : null,
        v.mac && v.on ? speakPicker(v) : null)
      : group(null, 'When the mic opens without a key.', null,
        toggle('Auto-listen', needs(v.listenEvery ? t('listening.autoListenEvery', 'Mic opens after every spoken reply.') : t('listening.autoListenQuestion', 'Mic opens when I ask you something.')), v.autoListen, () => act('autolisten'), 'autolisten'),
        v.autoListen && v.listenChoices ? el('div', { className: 'reveal', 'data-anim': 'listen-more' },
          toggle('After every reply', needs(t('listening.afterEveryHint', 'Not just questions, so you can keep talking.')), v.listenEvery, () => act('listenevery'), 'listenevery'),
          el('p', { className: 'sub', textContent: t('listening.micWaits', 'Mic waits for you') }),
          picks('Mic waits for you', v.listenChoices.map((s) => [String(s), `${s} s`]), String(v.listenSecs), (x) => act(`listensecs:${x}`), 'listensecs')) : null,
        toggle('Listen after reminders', needs(t('listening.afterRemindersHint', 'Mic opens after a reminder, so you can say “snooze 10 minutes”.')), v.snoozeListen, () => act('snoozelisten'), 'snoozelisten'),
        v.wake ? toggle('Wake word', needs(t('listening.wakeWordHint', 'Say “Hey {name}” to talk. Runs locally on your Mac ($0 API).', { name: v.wakeName || 'Jarvis' })), v.wakeWord, () => act('wakeword'), 'wakeword') : null,
        v.wake ? el('div', { className: 'setting' }, el('span', {}, t('listening.wakeWordName', 'Wake word name'), el('small', { textContent: t('listening.wakeWordExample', 'Hey {name}', { name: v.wakeName || 'Jarvis' }) })),
          link('Change', () => act('wakename'), { k: 'wakename', aria: t('listening.changeWakeAria', 'Change the wake word name') })) : null,
        v.wake ? toggle(t('listening.wakeQuestion', 'Auto-detect questions'), t('listening.wakeQuestionHint', 'Detects questions like “What is 12+5?” by intonation (?) locally on your Mac ($0) and activates Jarvis immediately.'), v.wakeQuestion !== false, () => act('wakequestion'), 'wakequestion') : null,
        el('div', { className: 'reveal', 'data-anim': 'live-idle' },
          el('p', { className: 'sub', textContent: t('listening.liveIdle', 'Auto-hang up Live on silence') }),
          picks(t('listening.liveIdle', 'Auto-hang up Live on silence'), liveIdleChoices, liveIdleSecs, (x) => act(`liveidle:${x}`), 'liveidle'),
          el('p', { className: 'why wrap', textContent: t('listening.liveIdleHint', 'Standby wake word (“Hey Jarvis”) runs 100% locally on your Mac at $0 Gemini Live cost. Auto-hangup stops runaway listening.') }))))];
  }
  // The keys that work from anywhere. On Wayland no app may hold its own, so it lists the commands to bind instead.
  const SHORTCUT_LABELS = { summon: 'Show or hide me', snap: 'Ask about an area', list: 'Your list' };
  function shortcutsPage() {
    const b = state.bind, sc = state.shortcuts, w = state.writeKeys;
    if (b) {
      return [group('Shortcuts', 'Add these as custom shortcuts in your keyboard settings, with any keys you like.', null,
        BIND_ROWS.filter(([k]) => b[k]).map(([k, label]) => {
          const lbl = tr(label);
          return el('div', { className: 'setting' },
            el('span', {}, lbl, ui.bindShown.has(k) ? el('small', { className: 'cmd', textContent: b[k] }) : null),
            link('Copy', () => send({ type: 'copy_bind', which: k }), { k: `bind-${k}`, aria: t('shortcuts.copyAria', 'Copy the command for {label}', { label: lbl.toLowerCase() }) }));
        }))];
    }
    if (!sc) return [group('Shortcuts', 'This computer doesn’t allow shortcuts that work from anywhere.', null)];
    return [
      sc.talk ? group('Talk', 'Hold two keys to talk. Tap them to talk hands-free.', null,
        picks('Talk keys', sc.talk.pairs, sc.talk.value, (x) => act(`talk:${x}`), 'talk',
          Object.fromEntries(sc.talk.pairs.map(([id, keys]) => [id, t('shortcuts.talkTip', 'Hold {keys} to talk. If they’re your typing keys, the two swap.', { keys })])))) : null,
      sc.highlight ? group('Highlight', 'Hold two keys and move the cursor round something to show me.', null,
        el('div', { className: 'setting' }, el('span', {}, sc.highlight.words ?? t('effort.off', 'Off'),
          el('small', { className: 'wrap', textContent: tr(sc.highlight.note) })))) : null,
      w ? group('Type to me', 'Tap two keys together to open a text box by the cursor.', null,
        picks('Type-to-ask keys', [...w.pairs, ['off', 'Off']], w.value, (x) => act(`write:${x}`), 'write',
          Object.fromEntries([...w.pairs.map(([id, keys]) => [id, t('shortcuts.typeTip', 'Tap {keys} together, anywhere, to type to me.', { keys })]),
            ['off', t('shortcuts.typeOffTip', 'No tap opens the text box, so the keys stay free for other apps. The Ask button on Home still opens it.')]]))) : null,
      group('Other keys', 'Press Change, then the new keys. Esc cancels.', null,
        sc.keys.map(({ id, words }) => {
          const rec = ui.rec === id, label = tr(SHORTCUT_LABELS[id] ?? id);
          return el('div', { className: `setting${rec ? ' recording' : ''}` },
            el('span', {}, label, el('small', { textContent: rec ? t('shortcuts.pressNew', 'Press the new keys…') : words, 'aria-live': rec ? 'polite' : null })),
            link(rec ? 'Cancel' : 'Change', () => { ui.rec = rec ? null : id; render(`rec-${id}`); }, { k: `rec-${id}`, aria: `${rec ? t('model.cancel', 'Cancel') : t('speaking.change', 'Change')}: ${label}` }));
        })),
    ];
  }
  // Things I do on my own through the day.
  function routinesTab() {
    const f = state.focus;
    return { body: [
      group(null, 'Things I do on my own through the day.', null,
        state.brief ? toggle('Morning briefing', 'The first time you talk to me each day, I start with what’s due.', state.brief.on, () => act('morningbrief'), 'morningbrief') : null,
        state.brief?.on && state.brief.canTodoist ? toggle('Include Todoist', 'I read your Todoist window (opening it if needed). Stay signed in.', state.brief.todoist, () => act('brieftodoist'), 'brieftodoist') : null,
        f ? el('div', { className: 'setting' },
          el('span', {}, f.until ? t('routines.focusRunning', 'Focus block running') : t('routines.focusDistractions', 'Focus distractions'),
            el('small', { className: 'wrap', textContent: f.until
              ? `${t('routines.focusUntil', 'Until {time}', { time: new Date(f.until).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit', timeZone: DEFAULT_TIME_ZONE }) })}${f.task ? ` · ${f.task}` : ''}`
              : t('routines.focusHint', 'Say “focus for 30 minutes”. I watch for: {list}', { list: `${f.list.slice(0, 4).join(', ')}${f.list.length > 4 ? '…' : ''}` }) })),
          f.until ? link('Stop', () => act('focusstop'), { k: 'focusstop', aria: t('routines.focusStopAria', 'Stop the focus block') }) : link('Edit', () => act('distractions'), { k: 'distractions', aria: t('routines.editDistractionsAria', 'Edit the distraction list') })) : null),
      jobGroup(),
    ] };
  }
  // Work an agent does at set times. They're made by asking (schedule_job); here they're run, paused or removed.
  function jobGroup() {
    const jobs = state.jobs ?? [];
    return group('Scheduled jobs', 'Work an agent does for you at set times. Ask me to schedule one.', jobs.length || null,
      jobs.length ? el('ul', { className: 'list', 'aria-label': t('routines.jobs', 'Scheduled jobs') }, jobs.map((j) => el('li', { className: 'item mem' },
        el('span', { className: 'text', dir: 'auto', title: j.title }, j.title,
          el('small', { textContent: `${tr(j.next)}${j.repeat ? ` · ↻ ${tr(j.repeat)}` : ''}` }),
          j.last ? el('small', { className: j.bad ? 'late' : '', textContent: tr(j.last), title: tr(j.last) }) : null),
        el('span', { className: 'row-btns' },
          link('Run now', () => act(`job:run:${j.id}`), { k: `job:run:${j.id}`, aria: t('routines.runNowAria', 'Run {title} now', { title: j.title }) }),
          link(j.paused ? 'Resume' : 'Pause', () => act(`job:${j.paused ? 'resume' : 'pause'}:${j.id}`), { k: `job:pause:${j.id}`, aria: j.paused ? t('routines.resumeAria', 'Resume {title}', { title: j.title }) : t('routines.pauseAria', 'Pause {title}', { title: j.title }) }),
          armed('Remove', 'Confirm', `job:remove:${j.id}`, `job:remove:${j.id}`, t('routines.removeJobAria', 'Remove {title}', { title: j.title })))))) : el('p', { className: 'empty', textContent: t('routines.jobsEmpty', 'No scheduled jobs yet.') }));
  }
  // Apps and services I use through their MCP servers. They're added by asking me (I find the server, ask before
  // connecting, and take any key in the chat input); here they're switched off, signed in to or removed.
  const CONN_STATE = {
    connected: (x) => (x.toolCount === 1 ? t('conn.connectedOne', 'Connected · {count} tool', { count: x.toolCount }) : t('conn.connectedMany', 'Connected · {count} tools', { count: x.toolCount })),
    'needs-login': () => t('conn.needsLogin', 'Needs sign-in'),
    'needs-key': (x) => (x.error ? t('conn.needsKeyDetail', 'Needs a key ({detail})', { detail: x.error.replace(/^needs /, '') }) : t('conn.needsKey', 'Needs a key')),
    error: (x) => t('conn.error', 'Not working: {error}', { error: x.error ?? t('conn.noAnswer', 'no answer') }),
    off: () => t('conn.off', 'Off'),
    connecting: () => t('conn.connecting', 'Connecting…'),
    idle: () => t('conn.idle', 'Not connected yet'),
  };
  function nativeIntegrationsGroup() {
    const ag = antigravityInfo();
    const ctx = state.antigravityContext ?? null;
    const enabled = ctx ? ctx.enabled !== false : !!ag?.ok;
    const syncing = !!ctx?.syncing;
    const stats = ctx?.stats ?? { projects: 0, skills: 0, mcps: 0, chats: 0, memories: 0 };
    const projects = Array.isArray(ctx?.projects) ? ctx.projects : [];
    const mcps = Array.isArray(ctx?.mcps) ? ctx.mcps.map((m) => (typeof m === 'string' ? { name: m, enabled: true, isSelf: m === 'jarvis' } : m)) : [];
    const extMcps = mcps.filter((m) => m && !m.isSelf);
    const agReady = !!ag?.ok;
    const agyCard = el('div', { className: `px native-int-card${agReady && enabled ? ' on' : ''}`, 'data-native-int': 'antigravity' },
      el('div', { className: 'native-int-head' },
        el('span', { className: 'native-int-title' },
          el('span', { className: `led${syncing ? ' busy' : agReady ? ' on' : ''}`, 'aria-hidden': 'true' }),
          'Antigravity',
          el('span', { className: `native-int-badge${agReady ? ' ok' : ''}`, textContent: agReady ? t('conn.connected', 'Connected') : t('int.offline', 'Offline') })),
        el('span', { className: 'native-int-actions' },
          btn(syncing ? t('agyCtx.syncing', 'Syncing…') : t('int.sync', 'Sync'), () => act('agy:context_sync'), {
            kind: 'ghost mini', k: 'int-agy-ctx-sync', disabled: syncing || !enabled,
            aria: t('agyCtx.syncAria', 'Sync Antigravity skills, memories, and chats now'),
          }),
          btn(t('int.importMcps', 'Import MCPs'), () => act('agy:import_mcps'), {
            kind: 'primary mini', k: 'int-agy-import-mcps', disabled: syncing || !enabled,
            aria: t('int.importMcpsAria', 'Import enabled MCP servers from Antigravity into Jarvis'),
          }))),
      el('p', {
        className: 'native-int-desc', 'data-native-int-stats': 'antigravity',
        textContent: enabled
          ? t('int.agyStats', '{projects} projects · {skills} skills · {mcps} MCPs · {chats} chats · {memories} memories', {
            projects: stats.projects ?? projects.length ?? 0,
            skills: stats.skills ?? 0,
            mcps: stats.mcps ?? extMcps.length ?? 0,
            chats: stats.chats ?? 0,
            memories: stats.memories ?? 0,
          })
          : t('agyCtx.disabled', 'Import off'),
      }),
      toggle(t('int.importContext', 'Import context'), null, enabled, () => act('agy:context_toggle'), 'int-agy-ctx-toggle'),
      enabled && projects.length ? el('div', { className: 'native-int-chips', 'data-native-chips': 'projects' },
        el('span', { className: 'native-chip-label', textContent: `${t('int.projectsLabel', 'Projects')}:` }),
        projects.slice(0, 6).map((p) => el('span', { className: 'native-chip', title: p.path || p.name, textContent: p.name })),
        projects.length > 6 ? el('span', { className: 'native-chip', textContent: `+${projects.length - 6}` }) : null) : null,
      enabled && extMcps.length ? el('div', { className: 'native-int-chips', 'data-native-chips': 'mcps' },
        el('span', { className: 'native-chip-label', textContent: `${t('int.mcpsLabel', 'MCPs')}:` }),
        extMcps.slice(0, 8).map((m) => el('span', { className: 'native-chip', title: m.where || m.name, textContent: m.name }))) : null);

    const si = state.selfImprove ?? { state: 'idle', running: false, autoRestart: true };
    const siState = typeof si.state === 'string' ? si.state : 'idle';
    const siRunning = siState === 'checkpoint' || siState === 'swarm' || siState === 'testing' || siState === 'building';
    const siBusy = siRunning || siState === 'applying';
    const siAwaiting = siState === 'awaiting_restart';
    const siFailed = siState === 'failed';
    const siLabel = ({
      idle: t('selfImprove.state.idle', 'Ready'),
      checkpoint: t('selfImprove.state.checkpoint', 'Creating checkpoint…'),
      swarm: t('selfImprove.state.swarm', 'Running Swarm…'),
      testing: t('selfImprove.state.testing', 'Running tests…'),
      building: t('selfImprove.state.building', 'Building…'),
      awaiting_restart: t('selfImprove.state.awaiting_restart', 'Ready to restart'),
      applying: t('selfImprove.state.applying', 'Applying update…'),
      failed: t('selfImprove.state.failed', 'Failed'),
      done: t('selfImprove.state.done', 'Ready'),
    })[siState] ?? t('selfImprove.state.idle', 'Ready');
    const siSummary = uiLang() === 'pt-BR' ? (si.summaryPt || si.summary || '') : (si.summaryEn || si.summary || '');
    const siErr = si.lastError && si.lastError !== 'cancelled' ? si.lastError : '';
    const selfImproveCard = el('div', {
      className: `px native-int-card${!siFailed ? ' on' : ''}`,
      'data-self-improve': 'card',
      'data-self-improve-state': siState,
    },
      el('div', { className: 'native-int-head' },
        el('span', { className: 'native-int-title' },
          el('span', { className: `led${siBusy ? ' busy' : !siFailed ? ' on' : ''}`, 'aria-hidden': 'true' }),
          t('selfImprove.title', 'Self-Improvement'),
          el('span', {
            className: `native-int-badge${!siFailed && !siBusy ? ' ok' : ''}`,
            'data-self-improve': 'status',
            textContent: siLabel,
          })),
        (siAwaiting || siRunning) ? el('span', { className: 'native-int-actions' },
          siAwaiting ? btn(t('selfImprove.applyNow', 'Apply and restart now'), () => act('selfimprove:apply'), {
            kind: 'primary mini', k: 'selfimprove:apply',
            aria: t('selfImprove.applyNowAria', 'Apply pending self-improvement update and restart Jarvis now'),
          }) : null,
          btn(t('selfImprove.cancel', 'Cancel'), () => act('selfimprove:cancel'), {
            kind: 'ghost mini', k: 'selfimprove:cancel',
            aria: t('selfImprove.cancelAria', 'Cancel the running self-improvement update'),
          })) : null),
      el('p', { className: 'native-int-desc', textContent: t('selfImprove.desc', 'Talk to Jarvis to fix bugs or add features to itself via Swarm, with mandatory tests and automatic rollback.') }),
      toggle(
        t('selfImprove.autoRestart', 'Restart automatically after passing tests'),
        t('selfImprove.autoRestartHint', 'When off, Jarvis asks before applying the new build and restarting.'),
        si.autoRestart !== false,
        () => act('selfimprove:auto_restart'),
        'selfimprove:auto_restart',
      ),
      siErr
        ? el('p', { className: 'why wrap late', 'data-self-improve': 'error', textContent: t('selfImprove.lastError', 'Error: {error}', { error: siErr }) })
        : siSummary
          ? el('p', { className: 'why wrap', 'data-self-improve': 'summary', textContent: t('selfImprove.lastSummary', 'Last update: {text}', { text: siSummary }) })
          : null);

    const soonCard = (id, name, desc) => el('div', { className: 'px native-int-card soon', 'data-native-int': id, 'aria-disabled': 'true' },
      el('div', { className: 'native-int-head' },
        el('span', { className: 'native-int-title' },
          el('span', { className: 'led', 'aria-hidden': 'true' }),
          name),
        el('span', { className: 'native-int-badge soon', textContent: t('int.comingSoon', 'Coming soon') })),
      el('p', { className: 'native-int-desc', textContent: desc }));

    return group(t('int.nativeTitle', 'Native integrations'), t('int.nativeDesc', 'Import projects, skills, MCP servers, memories, and chats directly from your AI coding tools.'), null,
      el('div', { className: 'native-int-list', 'data-native-integrations': 'list' },
        agyCard,
        selfImproveCard,
        soonCard('claude-code', 'Claude Code', t('int.claudeCodeDesc', 'Native import of projects, skills, and MCPs from Claude Code.')),
        soonCard('codex', 'Codex', t('int.codexDesc', 'Native import of projects, skills, and MCPs from Codex.'))));
  }
  function connectionsTab() {
    const list = state.connections ?? [];
    const rows = list.length ? el('ul', { className: 'list', 'aria-label': t('int.otherMcpTitle', 'Other MCP connections') }, list.map((x) => {
      const bad = x.state === 'error' || x.state === 'needs-key' || x.state === 'needs-login';
      return el('li', { className: 'acct' }, el('div', { className: 'setting' },
        el('span', { id: `lbl-mcp-${x.name}` }, el('span', { className: 'acct-name' }, x.name, x.state === 'connected' ? el('span', { className: 'led on', role: 'img', 'aria-label': t('conn.connected', 'Connected'), 'data-tip': t('conn.connected', 'Connected') }) : null),
          el('small', { className: bad ? 'late' : '', textContent: (CONN_STATE[x.state] ?? CONN_STATE.idle)(x), title: x.where })),
        el('span', { className: 'row-btns' },
          x.state === 'needs-login' ? link('Sign in', () => act(`mcp:login:${x.name}`, true), { k: `mcp:login:${x.name}`, aria: t('conn.signInAria', 'Sign in to {name}', { name: x.name }) }) : null,
          armed('Remove', 'Confirm', `mcp:remove:${x.name}`, `mcp:remove:${x.name}`, t('conn.removeAria', 'Remove the {name} connection and its keys', { name: x.name })),
          el('button', { className: 'px switch', type: 'button', role: 'switch', 'aria-checked': String(!!x.enabled), 'aria-labelledby': `lbl-mcp-${x.name}`, 'data-k': `mcp:sw:${x.name}`,
            on: { click: () => act(`mcp:${x.enabled ? 'off' : 'on'}:${x.name}`) } }))));
    })) : el('p', { className: 'empty', textContent: t('conn.empty', 'No apps connected yet.') });
    return {
      body: [
        nativeIntegrationsGroup(),
        group(t('int.otherMcpTitle', 'Other MCP connections'), t('conn.desc', 'Apps like Linear and Notion I can use for you.'), list.length || null, rows),
      ],
      foot: foot(btn(t('conn.connectApp', 'Connect an app'), () => act('askconnect', true), { k: 'askconnect' }), null),
    };
  }
  // What I may do, and when I start.
  function generalPage() {
    const langOpts = (I18N()?.LANG_OPTIONS ?? [{ id: 'pt-BR', label: 'Português (Brasil)' }, { id: 'en', label: 'English' }]).map((o) => [o.id, o.label]);
    return [
      group(t('lang.title', 'Language'), t('lang.hint', 'Switch between Portuguese and English.'), null,
        picks(t('lang.aria', 'Interface language'), langOpts, uiLang(), (x) => applyLanguage(x, { notifySidecar: true, focusKey: `uilang-gen:${x}` }), 'uilang-gen')),
      group('General', 'What I may do, and when I start.', null,
        toggle('Sound effects', null, state.sound, () => act('sound'), 'sound'),
        state.notch != null ? group('Where I appear', 'Beside your cursor, or from the top of the screen.', null,
          picks('Where I appear', [['off', 'Beside the cursor'], ['drop', 'Capsule'], ...(state.notchReal ? [['spread', 'Notch']] : [])], state.notch, (x) => act(`notch_${x}`), 'notch',
            { off: 'Everything beside your cursor, as usual.', spread: 'Everything in the notch, widening sideways.', drop: state.notchReal ? 'Everything in a capsule that drops from the notch.' : 'Everything in a capsule at the top of the screen.' })) : null,
        state.gameMode != null ? toggle('Game mode', 'In a fullscreen game, I move to a panel at the edge of the screen.', state.gameMode, () => act('gamemode'), 'gamemode') : null,
        toggle('Allow file edits and commands', 'Change files and run commands', state.actions, () => act('actions'), 'actions'),
        state.actions ? toggle('Skip Allow prompts', 'Go ahead without asking first. Blocked steps stay blocked.', state.skipAllow, () => act('skipallow'), 'skipallow') : null,
        state.learnSkills != null ? toggle('Learn skills', 'After a long task that worked, I keep the how-to for next time.', state.learnSkills, () => act('learnskills'), 'learnskills') : null,
        state.login ? toggle('Open at login', null, state.login.on, () => act('login'), 'login') : null,
        state.sync ? el('div', { className: 'setting' },
          el('span', {}, t('general.syncMemory', 'Sync memory'), el('small', { title: state.sync.dir, textContent: !state.sync.dir ? t('general.syncHint', 'Share reminders and memory with your other computer') : state.sync.error ? t('general.syncNotSyncing', 'Not syncing: {error}', { error: state.sync.error }) : `${t('general.syncVia', 'Via {folder}', { folder: state.sync.dir.split(/[\\/]/).filter(Boolean).pop() })}${state.sync.at ? ` · ${new Date(state.sync.at).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit', timeZone: DEFAULT_TIME_ZONE })}` : ''}` })),
          state.sync.dir ? [state.sync.paused ? link('Sync anyway', () => act('syncallow'), { k: 'syncallow', danger: true, aria: t('general.syncAnywayAria', 'Sync anyway, removing those items on every computer') }) : null,
            link('Stop', () => act('syncstop'), { k: 'syncstop', aria: t('general.syncStopAria', 'Stop syncing memory') })] : link('Set up', () => act('syncsetup'), { k: 'syncsetup', aria: t('general.syncSetupAria', 'Set up memory sync') })) : null,
        el('div', { className: 'setting' },
          el('span', {}, t('general.onboardingTitle', 'Initial setup'), el('small', { className: 'wrap', textContent: t('general.onboardingHint', 'Walk through setup again from Step 1 (“Hi, I’m JARVIS”).') })),
          btn(t('general.redoOnboarding', 'Redo onboarding'), () => act('setup:restart', true), { kind: 'ghost', k: 'setup:restart', aria: t('general.redoOnboardingAria', 'Restart the onboarding setup guide from step 1') }))),
      // Help (it was on the About page): the setup guide, the logs and a diagnostics file to send.
      group('Help', null, null,
        el('div', { className: 'links' },
          link(t('general.setupGuide', 'Setup guide'), () => act('setup', true), { k: 'setup' }),
          link('Show logs', () => act('logs'), { k: 'logs' }),
          link('Save diagnostics', () => act('diagnostics'), { k: 'diagnostics', aria: t('general.saveDiagnosticsAria', 'Save a diagnostics file to send when something goes wrong') }),
          // Only once there is one: the latest error anyone saw, in full, for pasting into a report.
          state.problem ? link('Copy last error', copyProblem, { k: 'copy-problem' }) : null)),
    ];
  }
  // ---------------------------------------------------------------- Permissions
  // Live macOS system permissions (Microphone, Screen recording, Control apps, Your files, Full Disk Access)
  // plus action permissions and Antigravity CLI authorization, accessible any time from the panel.
  const perms = {
    sys: { mic: 'unknown', speech: 'granted', speechNeeded: false, screen: 'unknown', accessibility: 'unknown', input: null },
    files: { Desktop: 'unknown', Documents: 'unknown', Downloads: 'unknown' },
    asked: {},
    waiting: null,
    resetting: null,
    shot: 'idle', // idle | checking | ok | failed
    loaded: false,
    checking: false,
    poll: 0,
    guiding: null,
    guideAt: 0,
  };
  const PERM_SNAP = () => JSON.stringify({ sys: perms.sys, files: perms.files, shot: perms.shot, loaded: perms.loaded, waiting: perms.waiting, resetting: perms.resetting });
  const PERM_LABELS = { granted: 'Allowed', denied: 'Denied', relaunch: 'Needs reopen', checking: 'Checking…', unknown: 'Not set' };
  function permStatus(id) {
    if (id === 'files') {
      const vals = Object.values(perms.files);
      if (vals.length && vals.every((s) => s === 'granted')) return 'granted';
      if (vals.some((s) => s === 'denied')) return 'denied';
      return 'unknown';
    }
    if (id === 'screen' && perms.sys.screen === 'granted') {
      if (perms.shot === 'failed') return 'relaunch';
      if (perms.shot === 'ok') return 'granted';
      return 'checking';
    }
    return perms.sys[id] ?? 'unknown';
  }
  function guidePerms(kind) {
    if (!kind || state?.os !== 'mac') return;
    perms.guiding = kind;
    perms.guideAt = Date.now();
    invoke('perm_guide', { kind, lang: uiLang() }).catch(() => {});
  }
  function unguidePerms(force = false) {
    if (!perms.guiding) return;
    if (!force && Date.now() - perms.guideAt < 3000) return;
    perms.guiding = null;
    perms.guideAt = 0;
    invoke('perm_guide', { kind: null }).catch(() => {});
  }
  function openPermSettings(kind, pane) {
    invoke('open_settings', { pane }).catch(() => {});
    if (state?.os === 'mac' && (kind === 'screen' || kind === 'accessibility')) guidePerms(kind);
  }
  function applyPermRes(res) {
    if (!res || res.unsupported || res.error) return false;
    for (const k of ['mic', 'speech', 'screen', 'accessibility']) if (res[k]) perms.sys[k] = res[k];
    if ('speechNeeded' in res) perms.sys.speechNeeded = !!res.speechNeeded;
    if (typeof res.input === 'boolean') perms.sys.input = res.input;
    perms.loaded = true;
    if (perms.sys.screen !== 'granted') perms.shot = 'idle';
    if (perms.guiding && permStatus(perms.guiding) === 'granted') unguidePerms(true);
    return true;
  }
  async function checkScreenCapture(manual = false) {
    if (state?.os !== 'mac') return;
    if (!manual && (perms.shot !== 'idle' || perms.sys.screen !== 'granted')) return;
    perms.shot = 'checking';
    if (tab === 'permissions') render();
    const res = await invoke('screen_check').catch(() => null);
    perms.shot = res?.seen || res?.unsupported ? 'ok' : 'failed';
    if (perms.guiding === 'screen' && perms.shot === 'ok') unguidePerms(true);
    if (manual) note(perms.shot === 'ok' ? t('perm.noteCaptureOk', 'Screen capture is working.') : t('perm.noteCaptureFail', "Screen capture isn't active yet. Reopen Jarvis to apply it."), perms.shot !== 'ok');
    if (tab === 'permissions') render();
  }
  async function refreshPerms({ manual = false, retestScreen = false } = {}) {
    if (perms.checking && !manual) return;
    const before = PERM_SNAP();
    if (manual) { perms.checking = true; if (tab === 'permissions') render(); }
    try {
      const res = await invoke('perm_status').catch(() => null);
      applyPermRes(res);
      if (state?.os === 'mac') {
        if (perms.sys.screen === 'granted' && (perms.shot === 'idle' || retestScreen)) await checkScreenCapture(false);
        if (perms.asked.files || state.filesAsked) send({ type: 'panel_files', request: false });
      }
    } finally {
      perms.checking = false;
    }
    if (tab === 'permissions' && (manual || PERM_SNAP() !== before)) render();
    else if (state) head();
  }
  function refreshAllPerms() {
    refreshPerms({ manual: true, retestScreen: true });
    act('agy:refresh');
  }
  function startPermPoll() {
    if (tab !== 'permissions') return;
    refreshPerms();
    if (!perms.poll) perms.poll = setInterval(() => { if (tab === 'permissions' && !document.hidden) refreshPerms(); }, 2000);
  }
  function stopPermPoll() {
    if (perms.poll) { clearInterval(perms.poll); perms.poll = 0; }
  }
  function relaunchApp() {
    stopPermPoll();
    unguidePerms(true);
    note(t('perm.noteReopening', 'Reopening Jarvis…'));
    setTimeout(() => invoke('relaunch').catch(() => {}), 250);
  }
  async function resetPerm(kind) {
    if (state?.os !== 'mac' || (kind !== 'screen' && kind !== 'accessibility') || perms.resetting === kind) return;
    const pane = kind === 'screen' ? 'Privacy_ScreenCapture' : 'Privacy_Accessibility';
    perms.resetting = kind;
    perms.asked[kind] = true;
    if (kind === 'screen') perms.shot = 'idle';
    if (tab === 'permissions') render();
    try {
      const res = await invoke('perm_reset', { kind }).catch(() => null);
      openPermSettings(kind, pane);
      if (res && res.ok === false) note(t('perm.noteResetFail', "Couldn't reset automatically. Remove Jarvis with the − button in Settings and add it again."), true);
      else note(t('perm.noteResetOk', 'Permission entry reset. Enable Jarvis in Settings, then reopen the app if needed.'));
      await refreshPerms({ manual: false, retestScreen: false });
    } finally {
      if (perms.resetting === kind) perms.resetting = null;
      if (tab === 'permissions') render();
    }
  }
  async function requestPerm(kind) {
    perms.asked[kind] = true;
    if (kind === 'files') {
      perms.waiting = 'files';
      if (tab === 'permissions') render();
      send({ type: 'panel_files', request: true });
      note(t('perm.noteFilesOk', 'Click OK when macOS asks for folder access.'));
      return;
    }
    if (kind === 'screen') {
      perms.waiting = 'screen';
      if (tab === 'permissions') render();
      // Register Jarvis in macOS Screen Recording (CGRequestScreenCaptureAccess) before opening Settings + drag guide.
      const res = await invoke('perm_request', { kind: 'screen' }).catch(() => null);
      applyPermRes(res);
      perms.waiting = null;
      if (perms.sys.screen === 'granted') {
        await checkScreenCapture(false);
      } else {
        openPermSettings('screen', 'Privacy_ScreenCapture');
        note(t('perm.noteScreenSwitch', 'Switch Jarvis on in Screen Recording, then click Reopen Jarvis.'));
      }
      if (tab === 'permissions') render();
      return;
    }
    if (kind === 'accessibility') {
      perms.waiting = 'accessibility';
      if (tab === 'permissions') render();
      // Trigger macOS's native Accessibility prompt and open System Settings + drag guide if still not granted.
      const res = await invoke('perm_request', { kind: 'accessibility' }).catch(() => null);
      applyPermRes(res);
      perms.waiting = null;
      if (perms.sys.accessibility !== 'granted') {
        openPermSettings('accessibility', 'Privacy_Accessibility');
        note(t('perm.noteAxSwitch', 'Switch Jarvis on in Accessibility (or drag Jarvis into the list).'));
      }
      if (tab === 'permissions') render();
      return;
    }
    // Microphone or Speech recognition (native macOS authorization prompt).
    const pane = kind === 'speech' ? 'Privacy_SpeechRecognition' : 'Privacy_Microphone';
    const wasDenied = permStatus(kind) === 'denied';
    perms.waiting = kind;
    if (tab === 'permissions') render();
    const res = await invoke('perm_request', { kind }).catch(() => null);
    applyPermRes(res);
    perms.waiting = null;
    if (permStatus(kind) === 'denied') {
      if (wasDenied) openPermSettings(kind, pane);
      note(t('perm.noteDenied', '{what} is denied in macOS. Enable Jarvis in System Settings.', { what: kind === 'speech' ? t('perm.speech', 'Speech recognition') : t('perm.mic', 'Microphone') }), true);
    }
    if (tab === 'permissions') render();
  }
  function permBadge(st, waiting) {
    const label = waiting ? t('perm.waiting', 'Waiting…') : t(`perm.${st}`, PERM_LABELS[st] ?? 'Not set');
    const cls = st === 'granted' ? 'ok' : (st === 'denied' || st === 'relaunch') ? 'late' : '';
    return el('span', { className: `perm-st${cls ? ` ${cls}` : ''}`, 'aria-live': 'polite' },
      st === 'granted' ? el('span', { className: 'led on', 'aria-hidden': 'true' }) : null,
      label);
  }
  function permRow({ id, title, desc, descBad = false, status, waiting = false, actions = [] }) {
    return el('li', { className: 'perm-row', 'data-perm': id },
      el('div', { className: 'perm-info' },
        el('div', { className: 'perm-head' },
          el('span', { className: 'perm-title', id: `lbl-perm-${id}`, textContent: tr(title) }),
          status ? permBadge(status, waiting) : null),
        desc ? el('p', { className: `perm-desc${descBad ? ' late' : ''}`, textContent: tr(desc) }) : null),
      el('div', { className: 'perm-acts' }, actions));
  }
  function permissionsPage() {
    const mac = state.os === 'mac';
    const sysRows = [];
    if (mac) {
      const micSt = permStatus('mic');
      sysRows.push(permRow({
        id: 'mic', title: t('perm.mic', 'Microphone'), desc: t('perm.micDesc', 'So you can talk to me.'), status: micSt, waiting: perms.waiting === 'mic',
        actions: [
          micSt !== 'granted' ? btn('Allow', () => requestPerm('mic'), { kind: 'primary mini', k: 'perm-allow-mic', disabled: perms.waiting === 'mic', aria: `${t('perm.allow', 'Allow')}: ${t('perm.mic', 'Microphone')}` }) : null,
          link('Settings', () => openPermSettings('mic', 'Privacy_Microphone'), { k: 'perm-set-mic', aria: `${t('perm.settings', 'Settings')}: ${t('perm.mic', 'Microphone')}` }),
        ],
      }));
      if (perms.sys.speechNeeded) {
        const spSt = permStatus('speech');
        sysRows.push(permRow({
          id: 'speech', title: t('perm.speech', 'Speech recognition'), desc: t('perm.speechDesc', 'Turns your voice into text.'), status: spSt, waiting: perms.waiting === 'speech',
          actions: [
            spSt !== 'granted' ? btn('Allow', () => requestPerm('speech'), { kind: 'primary mini', k: 'perm-allow-speech', disabled: perms.waiting === 'speech', aria: `${t('perm.allow', 'Allow')}: ${t('perm.speech', 'Speech recognition')}` }) : null,
            link('Settings', () => openPermSettings('speech', 'Privacy_SpeechRecognition'), { k: 'perm-set-speech', aria: `${t('perm.settings', 'Settings')}: ${t('perm.speech', 'Speech recognition')}` }),
          ],
        }));
      }
      const scrSt = permStatus('screen');
      const scrResetBtn = btn(perms.resetting === 'screen' ? t('perm.resetting', 'Resetting…') : t('perm.reset', 'Reset'), () => resetPerm('screen'), {
        kind: 'ghost mini', k: 'perm-reset-screen', disabled: perms.resetting === 'screen' || scrSt === 'checking',
        aria: t('perm.resetAria', 'Reset macOS permission for {what}', { what: t('perm.screen', 'Screen recording') }),
        title: t('perm.resetTip', 'Clear stale macOS permission entry and request it again.'),
      });
      sysRows.push(permRow({
        id: 'screen', title: t('perm.screen', 'Screen recording'), status: scrSt, waiting: perms.waiting === 'screen' || perms.resetting === 'screen', descBad: scrSt === 'relaunch',
        desc: scrSt === 'relaunch' ? t('perm.screenRelaunch', 'Enabled in macOS, but capture needs a reopen to take effect.')
          : scrSt === 'checking' ? t('perm.screenChecking', 'Taking a quick test screenshot…')
          : t('perm.screenDesc', 'So I can see your screen and read windows.'),
        actions: scrSt === 'relaunch' ? [
          btn('Reopen', relaunchApp, { kind: 'primary mini', k: 'perm-reopen-screen', aria: `${t('perm.reopenJarvis', 'Reopen Jarvis')}: ${t('perm.screen', 'Screen recording')}` }),
          scrResetBtn,
          link('Test capture', () => checkScreenCapture(true), { k: 'perm-test-screen', aria: t('perm.testCapture', 'Test capture') }),
          link('Settings', () => openPermSettings('screen', 'Privacy_ScreenCapture'), { k: 'perm-set-screen', aria: `${t('perm.settings', 'Settings')}: ${t('perm.screen', 'Screen recording')}` }),
        ] : scrSt === 'granted' ? [
          link('Test capture', () => checkScreenCapture(true), { k: 'perm-test-screen', aria: t('perm.testCapture', 'Test capture') }),
          link('Settings', () => openPermSettings('screen', 'Privacy_ScreenCapture'), { k: 'perm-set-screen', aria: `${t('perm.settings', 'Settings')}: ${t('perm.screen', 'Screen recording')}` }),
        ] : [
          btn('Allow', () => requestPerm('screen'), { kind: 'primary mini', k: 'perm-allow-screen', disabled: perms.waiting === 'screen' || perms.resetting === 'screen' || scrSt === 'checking', aria: `${t('perm.allow', 'Allow')}: ${t('perm.screen', 'Screen recording')}` }),
          perms.asked.screen ? btn('Reopen', relaunchApp, { kind: 'ghost mini', k: 'perm-reopen-screen', aria: t('perm.reopenJarvis', 'Reopen Jarvis') }) : null,
          scrResetBtn,
          link('Settings', () => openPermSettings('screen', 'Privacy_ScreenCapture'), { k: 'perm-set-screen', aria: `${t('perm.settings', 'Settings')}: ${t('perm.screen', 'Screen recording')}` }),
        ],
      }));
      const axSt = permStatus('accessibility');
      sysRows.push(permRow({
        id: 'accessibility', title: t('perm.accessibility', 'Control apps'), desc: t('perm.accessibilityDesc', 'Accessibility: click, type, and read windows for you.'), status: axSt, waiting: perms.waiting === 'accessibility' || perms.resetting === 'accessibility',
        actions: [
          axSt !== 'granted' ? btn('Allow', () => requestPerm('accessibility'), { kind: 'primary mini', k: 'perm-allow-accessibility', disabled: perms.waiting === 'accessibility' || perms.resetting === 'accessibility', aria: `${t('perm.allow', 'Allow')}: ${t('perm.accessibility', 'Control apps')}` }) : null,
          axSt !== 'granted' ? btn(perms.resetting === 'accessibility' ? t('perm.resetting', 'Resetting…') : t('perm.reset', 'Reset'), () => resetPerm('accessibility'), {
            kind: 'ghost mini', k: 'perm-reset-accessibility', disabled: perms.resetting === 'accessibility',
            aria: t('perm.resetAria', 'Reset macOS permission for {what}', { what: t('perm.accessibility', 'Control apps') }),
            title: t('perm.resetTip', 'Clear stale macOS permission entry and request it again.'),
          }) : null,
          link('Settings', () => openPermSettings('accessibility', 'Privacy_Accessibility'), { k: 'perm-set-accessibility', aria: `${t('perm.settings', 'Settings')}: ${t('perm.accessibility', 'Control apps')}` }),
        ],
      }));
      const filesSt = permStatus('files');
      const deniedFolders = Object.entries(perms.files).filter(([, v]) => v === 'denied').map(([k]) => k);
      sysRows.push(permRow({
        id: 'files', title: t('perm.files', 'Your files'), status: filesSt, waiting: perms.waiting === 'files', descBad: deniedFolders.length > 0,
        desc: deniedFolders.length ? t('perm.filesDenied', 'Denied: {folders}. Enable Jarvis in Files & Folders.', { folders: deniedFolders.join(', ') }) : t('perm.filesDesc', 'Desktop, Documents, Downloads.'),
        actions: [
          filesSt !== 'granted' ? btn('Allow', () => requestPerm('files'), { kind: 'primary mini', k: 'perm-allow-files', disabled: perms.waiting === 'files', aria: `${t('perm.allow', 'Allow')}: ${t('perm.files', 'Your files')}` }) : null,
          link('Settings', () => openPermSettings('files', 'Privacy_FilesAndFolders'), { k: 'perm-set-files', aria: `${t('perm.settings', 'Settings')}: ${t('perm.files', 'Your files')}` }),
        ],
      }));
      sysRows.push(permRow({
        id: 'allfiles', title: t('perm.allFiles', 'Full Disk Access (optional)'),
        desc: t('perm.allFilesDesc', 'Helpful for project folders outside Desktop, Documents, and Downloads (like ~/Applications/Apps).'),
        actions: [
          btn('Open Settings', () => openPermSettings('allfiles', 'Privacy_AllFiles'), { kind: 'ghost mini', k: 'perm-open-allfiles', aria: `${t('perm.openSettings', 'Open Settings')}: ${t('perm.allFiles', 'Full Disk Access (optional)')}` }),
        ],
      }));
    } else {
      const micSt = perms.sys.input === false ? 'denied' : permStatus('mic');
      sysRows.push(permRow({
        id: 'mic', title: t('perm.mic', 'Microphone'), status: micSt, descBad: perms.sys.input === false,
        desc: perms.sys.input === false ? t('perm.micNoInput', 'No microphone found yet. Plug one in.') : t('perm.micDesc', 'So you can talk to me.'),
        actions: state.os === 'win' ? [link('Settings', () => invoke('open_settings', { pane: 'privacy-microphone' }).catch(() => {}), { k: 'perm-set-mic', aria: `${t('perm.settings', 'Settings')}: ${t('perm.mic', 'Microphone')}` })] : [],
      }));
    }
    const ag = state.subagents?.antigravity;
    const agOk = !!ag?.ok, agModels = ag?.models?.length ?? 0;
    const agChecking = !agOk && /checking|verificando/i.test(ag?.reason ?? '');
    const agLine = agOk
      ? (agModels === 1 ? t('perm.agyConnectedOne', 'Connected · v{version} · {count} model', { version: ag.version ?? '?', count: agModels }) : t('perm.agyConnectedMany', 'Connected · v{version} · {count} models', { version: ag.version ?? '?', count: agModels }))
      : (ag?.reason ? tr(ag.reason) : t('perm.agyNotChecked', 'Not checked yet.'));
    return [
      group(t('perm.title', 'System permissions'), mac ? t('perm.descMac', 'macOS access Jarvis needs to hear you, see your screen, control apps, and read files.') : t('perm.descOther', 'System permissions on this computer.'), null,
        el('ul', { className: 'perm-list', 'aria-label': t('perm.title', 'System permissions') }, sysRows),
        mac ? el('p', { className: 'why wrap', 'data-perm-hint': 'tcc', textContent: t('perm.staleTccHint', 'Already enabled in Settings and still blocked? Click Reset (or remove Jarvis with the − button and add it again) and reopen the app.') }) : null),
      group(t('perm.actionsGroup', 'Actions & Antigravity'), t('perm.actionsGroupDesc', 'What Jarvis and Antigravity subagents are authorized to do.'), null,
        toggle('Allow file edits and commands', t('perm.allowActionsAgyHint', 'Authorizes Jarvis and Antigravity subagents to edit files and run commands. Off: Antigravity runs read-only.'), state.actions, () => act('actions'), 'perm-actions'),
        state.actions ? toggle('Skip Allow prompts', 'Go ahead without asking first. Blocked steps stay blocked.', state.skipAllow, () => act('skipallow'), 'perm-skipallow') : null,
        el('div', { className: 'setting', 'data-perm': 'antigravity' },
          el('span', { id: 'lbl-perm-agy' },
            el('span', { className: 'acct-name' }, t('perm.agyTitle', 'Antigravity CLI (agy)'), agOk ? el('span', { className: 'led on', role: 'img', 'aria-label': t('conn.connected', 'Connected'), 'data-tip': t('conn.connected', 'Connected') }) : null),
            el('small', { className: `wrap${agOk ? ' ok' : agChecking ? '' : ' late'}`, textContent: agLine, role: !agOk && !agChecking ? 'status' : null })),
          el('span', { className: 'perm-acts' },
            link('Refresh', () => act('agy:refresh'), { k: 'agy-refresh', aria: `${t('perm.refresh', 'Refresh')}: Antigravity CLI` }),
            btn('Sign in', () => act('agy:login'), { kind: agOk ? 'ghost mini' : 'primary mini', k: 'agy-login', aria: `${t('model.signIn', 'Sign in')}: Antigravity CLI` })))),
      foot(el('div', { className: 'perm-foot' },
        btn(perms.checking ? t('perm.refreshing', 'Refreshing…') : t('perm.refresh', 'Refresh'), refreshAllPerms, { kind: 'ghost mini', k: 'perm-refresh', disabled: perms.checking, aria: t('perm.refresh', 'Refresh') }),
        btn(t('general.redoOnboarding', 'Redo onboarding'), () => act('setup:restart', true), { kind: 'ghost mini', k: 'perm-restart', aria: t('general.redoOnboardingAria', 'Restart the onboarding setup guide from step 1') }),
        link(t('general.setupGuide', 'Setup guide'), () => act('setup', true), { k: 'perm-setup' }),
        link('Reopen Jarvis', relaunchApp, { k: 'perm-relaunch', aria: t('perm.reopenJarvis', 'Reopen Jarvis') })), null),
    ];
  }
  // ---------------------------------------------------------------- Second brain
  // A folder of their notes the chat works from (secondbrain.mjs): an existing one, its locations found by name and
  // any of them chosen by hand, or a new one made from a parent folder and a name. The sidecar checks every path
  // (inside the home folder) and says what's there; folders are chosen in the system's dialog (pick_folder, main.rs).
  const SB_LOCS = [
    ['root', 'Root', 'Its rules (AGENTS.md); relative file paths start here'],
    ['raw', 'Raw evidence', 'Unedited proof: I read it, never change it', '_raw'],
    ['context', 'Context (wiki)', 'Summarised memory, words only', '_context'],
    ['research', 'Research', 'Write-ups built from the context', '_research'],
    ['projects', 'Projects', 'Each one self-contained', 'projects'],
    ['agents', 'Agents folder', 'Its skills/ folder is listed beside your skills', '.agents'],
  ];
  const SB_STATUS = { found: 'Found', missing: 'Missing', 'will create': 'Will create' };
  const sepOf = (p) => (/^[a-z]:\\/i.test(p) || (p.includes('\\') && !p.includes('/')) ? '\\' : '/');
  const joinPath = (dir, name) => (dir && name ? `${dir.replace(/[\\/]+$/, '')}${sepOf(dir)}${name}` : '');
  // The page's own copy of what's being set: the mode, the locations typed or found, the ones chosen by hand (never
  // refilled), the new one's parent and name, and the sidecar's last check (seq: only the latest answer counts).
  function sbInit() {
    const b = state.secondBrain ?? {}, saved = b.saved ?? {}, using = b.using ?? {};
    const form = Object.fromEntries(SB_LOCS.map(([k]) => [k, saved[k] || using[k] || '']));
    // A new one starts as ~/Desktop/<First> OS (the sidecar's name for it, the setup guide's default too); both can be changed.
    ui.sb = { savedKey: JSON.stringify(b.saved ?? null), mode: 'existing', form, over: new Set(SB_LOCS.map(([k]) => k).filter((k) => k !== 'root' && saved[k])), parent: b.home ? joinPath(b.home, 'Desktop') : '', name: b.name || 'Second Brain', status: null, found: {}, seq: 0, fill: false };
    if (form.root) sbCheck();
  }
  function sbCheck(fill = false) {
    const sb = ui.sb;
    sb.seq += 1; if (fill) sb.fill = true;
    send({ type: 'secondbrain', op: 'check', mode: sb.mode, form: sb.form, seq: sb.seq });
  }
  // Create: root is parent + name, and each location not chosen by hand is its default name in it.
  function sbDefaults() {
    const sb = ui.sb, root = joinPath(sb.parent, sb.name.trim());
    sb.form.root = root;
    for (const [k, , , name] of SB_LOCS) if (k !== 'root' && !sb.over.has(k)) sb.form[k] = root ? joinPath(root, name) : '';
  }
  function sbMode(m) {
    const sb = ui.sb;
    if (sb.mode === m) return;
    sb.mode = m; sb.over.clear(); sb.status = null;
    if (m === 'create') sbDefaults(); else { const b = state.secondBrain ?? {}; for (const [k] of SB_LOCS) sb.form[k] = b.saved?.[k] || b.using?.[k] || ''; }
    render(`sbmode:${m}`);
    if (sb.form.root) sbCheck(m === 'existing');
  }
  const pickFor = (title, start) => invoke('pick_folder', { title, start: start || state.secondBrain?.using?.root || null }).catch(() => null);
  async function sbChoose(k) {
    const sb = ui.sb, label = tr(SB_LOCS.find(([x]) => x === k)[1]);
    const dir = await pickFor(k === 'root' ? tr('Choose your second brain folder') : `${t('sb.chooseFolder', 'Choose folder…')} (${label})`, sb.form[k] || sb.form.root);
    if (!dir) return;
    sb.form[k] = dir;
    if (k === 'root') { for (const [x] of SB_LOCS) if (x !== 'root' && !sb.over.has(x)) sb.form[x] = ''; } else sb.over.add(k);
    render(`sbpick:${k}`); sbCheck(k === 'root');
  }
  async function sbParent() {
    const dir = await pickFor(tr('Choose where to make your second brain'), ui.sb.parent);
    if (!dir) return;
    ui.sb.parent = dir; sbDefaults(); render('sbparent'); sbCheck();
  }
  // Back to what's found in the root (existing) or the default name (create).
  function sbAuto(k) {
    const sb = ui.sb;
    sb.over.delete(k);
    if (sb.mode === 'create') sbDefaults(); else sb.form[k] = sb.found?.[k] || '';
    render(`sbpick:${k}`); sbCheck();
  }
  let sbTimer = 0;
  function onBrain(m) {
    const sb = ui.sb;
    if (!sb) return;
    if (m.op === 'created') { ui.sb = null; return; } // the new state brings it in as the one in use
    if (m.op !== 'check' || m.seq !== sb.seq) return;
    sb.status = m.status; sb.found = m.found ?? {};
    if (sb.fill && sb.mode === 'existing') {
      sb.fill = false;
      for (const [k] of SB_LOCS) if (k !== 'root' && !sb.over.has(k)) sb.form[k] = sb.found[k] || '';
      return sbCheck();
    }
    if (tab === 'secondbrain') render();
  }
  function sbRow(k, label, hint) {
    const sb = ui.sb, st = sb.status?.[k], p = sb.form[k];
    const create = sb.mode === 'create', over = sb.over.has(k);
    const lbl = t(`sb.${k}`, label), h = t(`sb.${k}Hint`, hint);
    const stText = st ? (st.status === 'found' ? t('sb.found', 'Found') : st.status === 'missing' ? t('sb.missing', 'Missing') : st.status === 'will create' ? t('sb.willCreate', 'Will create') : '') : '';
    const line = !p ? (k === 'root' ? (create ? t('sb.chooseParentName', 'Choose a parent folder and a name') : t('sb.chooseOne', 'Choose a folder')) : create ? t('sb.notMade', 'Not made') : t('sb.noneInRoot', 'None found in the root. I look again at each new chat.'))
      : st ? (st.status === 'bad' ? tr(st.why) : `${stText}${over ? ` · ${t('sb.chosenByHand', 'chosen by hand')}` : ''}`) : t('perm.checking', 'Checking…');
    const bad = st && p && (st.status === 'bad' || st.status === 'missing');
    return el('div', { className: 'setting' },
      el('span', { id: `lbl-sb-${k}` }, lbl, el('small', { title: p || h, textContent: p || h }),
        el('small', { className: `wrap${bad ? ' late' : st?.status === 'found' || st?.status === 'will create' ? ' ok' : ''}`, textContent: line }),
        st?.warn && p ? el('small', { className: 'wrap late', textContent: tr(st.warn) }) : null),
      el('span', { className: 'links' },
        over ? link(create ? t('sb.default', 'Default') : t('sb.auto', 'Auto'), () => sbAuto(k), { k: `sbauto:${k}`, aria: `${lbl}: ${create ? t('sb.default', 'Default') : t('sb.auto', 'Auto')}` }) : null,
        create && k === 'root' ? null : link(t('sb.chooseFolder', 'Choose folder…'), () => sbChoose(k), { k: `sbpick:${k}`, aria: `${t('sb.chooseFolder', 'Choose folder…')} (${lbl})` })));
  }
  function secondBrainPage() {
    // Saved, cleared or made (the saved setting changed): start again from it.
    if (!ui.sb || ui.sb.savedKey !== JSON.stringify(state.secondBrain?.saved ?? null)) sbInit();
    const sb = ui.sb, b = state.secondBrain ?? {}, create = sb.mode === 'create';
    const nameField = el('span', { className: 'px field' }, el('input', {
      id: 'sb-name', value: sb.name, placeholder: t('sb.title', 'Second brain'), 'aria-label': t('sb.title', 'Second brain'), type: 'text', autocomplete: 'off', spellcheck: false, maxLength: 80,
      on: { input: (e) => { sb.name = e.target.value.replace(/[\\/:]/g, ''); sbDefaults(); clearTimeout(sbTimer); sbTimer = setTimeout(() => sbCheck(), 250); } } }));
    const using = b.using?.root;
    const save = () => send({ type: 'secondbrain', op: create ? 'create' : 'save', form: sb.form });
    return [
      antigravityContextCard('sb'),
      group('Second brain', 'A folder of your notes I work from: its rules, files and skills.', null,
        el('div', { className: 'setting' },
          el('span', {}, t('sb.inUse', 'In use'), el('small', { title: using || '', textContent: using || (b.missing ? t('sb.cantFind', "Can't find {path}", { path: b.saved?.root }) : t('sb.noneYet', 'None yet')) }),
            b.found?.length ? el('small', { className: 'wrap', textContent: t('sb.foundList', 'Found: {items}', { items: b.found.map((x) => tr(x)).join(', ') }) }) : null),
          b.saved ? link(t('sb.clear', 'Clear'), () => act('secondbrainclear'), { k: 'secondbrainclear', aria: t('sb.clearAria', 'Stop using the second brain folder') }) : null),
        picks('How to start', [['existing', 'Use an existing folder'], ['create', 'Create a new one']], sb.mode, sbMode, 'sbmode',
          { existing: 'Choose its folder; I find the rest by name.', create: 'Pick where and a name; I make the folders and starter files.' })),
      create ? group('New one', 'Made with AGENTS.md and the index files. Nothing there already is written over.', null,
        el('div', { className: 'setting' },
          el('span', {}, t('sb.parentFolder', 'Parent folder'), el('small', { title: sb.parent, textContent: sb.parent || t('sb.parentHint', 'Where to make it') })),
          link(t('sb.chooseFolder', 'Choose folder…'), sbParent, { k: 'sbparent', aria: t('sb.parentFolder', 'Parent folder') })),
        el('div', { className: 'keyform' }, nameField)) : null,
      group('Locations', 'Outside the root is fine while it is in your home folder.', null, SB_LOCS.map(([k, label, hint]) => sbRow(k, label, hint))),
      foot(el('span', { className: 'links' },
        btn(create ? t('sb.createBtn', 'Create') : t('model.save', 'Save'), save, { k: 'sbsave', kind: 'primary', disabled: !sb.form.root || SB_LOCS.some(([k]) => sb.status?.[k]?.status === 'bad') })), null),
    ];
  }
  // ---------------------------------------------------------------- What's new
  // One change per row, from whatsnew.json (written with each commit): this update's first, lit, then the rest.
  // This update: everything since the version they updated from (whatsNewFrom), else this version's own.
  let news = null;
  fetch('whatsnew.json').then((r) => r.json()).then((d) => { news = Array.isArray(d?.updates) ? d.updates : []; })
    .catch(() => { news = []; }).finally(() => { if (state && tab === 'whatsnew') render(); });
  const KIND = { new: 'New', improved: 'Improved', fixed: 'Fixed', removed: 'Removed' };
  const later = (a, b) => {
    const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
    return false;
  };
  function whatsNewPage() {
    if (!news) return [];
    const from = state.whatsNewFrom, now = state.version;
    const fresh = (u) => u.version == null || (from ? later(u.version, from) && !later(u.version, now) : u.version === now);
    const all = news.flatMap((u) => (u.items ?? []).map((it) => ({ ...it, version: u.version, date: u.date, fresh: fresh(u) })));
    all.sort((a, b) => b.fresh - a.fresh);
    const lit = all.filter((r) => r.fresh).length;
    const day = (d) => new Date(`${d}T12:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: 'numeric', timeZone: DEFAULT_TIME_ZONE });
    const { box, nav } = paged('whatsnew', all, (r) => el('li', { className: `item wn${r.fresh ? ' fresh' : ''}` },
        el('div', { className: 'wn-top' },
          el('span', { className: 'wn-title', textContent: uiLang() === 'pt-BR' ? (r.titlePt || r.title) : r.title }),
          el('span', { className: `wn-kind k-${r.kind}`, textContent: t(`wn.${r.kind}`, KIND[r.kind] ?? r.kind) })),
        el('span', { className: 'wn-date', textContent: `${day(r.date)} · ${r.version ? `v${r.version}` : t('wn.notOutYet', 'Not out yet')}` }),
        el('p', { className: 'wn-text', textContent: uiLang() === 'pt-BR' ? (r.textPt || r.text) : r.text }),
        r.fresh ? el('span', { className: 'sr-only', textContent: t('wn.inUpdate', 'In this update.') }) : null),
    { label: t('wn.title', "What's new"), empty: t('wn.empty', 'Nothing here yet.') });
    return [
      el('div', { className: 'group paged' }, el('div', { className: 'ghead' },
        el('h2', {}, t('wn.title', "What's new"), el('span', { className: 'n', textContent: `v${now}` })),
        el('p', { textContent: lit ? (lit === 1 ? t('wn.litOne', "The lit one is what's new in this update.") : t('wn.litMany', "The lit {count} are what's new in this update.", { count: lit })) : t('wn.allRecent', 'Everything I changed lately, newest first.') })), box),
      foot(null, nav),
    ];
  }

  // ---------------------------------------------------------------- render
  const PANES = { home, memory, abilities: abilitiesPage, model: modelPage, appearance: appearancePage, speaking: speakingPage, listening: listeningPage, shortcuts: shortcutsPage, general: generalPage, permissions: permissionsPage, secondbrain: secondBrainPage, whatsnew: whatsNewPage };
  // focusKey: what to focus after (a data-k, or an element id); otherwise whatever had focus keeps it.
  function render(focusKey, animate = false) {
    if (!state) return;
    const active = document.activeElement;
    // Never rebuild under someone typing a key: catch up when they leave the field.
    if (!focusKey && !animate && active?.tagName === 'INPUT' && active.closest('.pane')) { deferred = true; return; }
    deferred = false;
    const keep = focusKey ?? active?.dataset?.k ?? (active?.id?.startsWith('key-') ? active.id : null);
    hideTip();
    const scroll = $('pane-' + tab).closest('.body').scrollTop;
    head();
    const pane = $(`pane-${tab}`);
    const same = render.tab === tab; render.tab = tab;
    const before = new Set([...pane.querySelectorAll('[data-anim]')].filter(shown).map((n) => n.dataset.anim));
    // A page with a list fits it to the room left and pages it; any other page scrolls.
    const draw = () => {
      openVoiceDd = null; voiceDds.clear();
      pane.replaceChildren(...PANES[tab]().flat().filter(Boolean));
      pane.classList.toggle('paged', !!pane.querySelector('.pagebox')); keepGone();
    };
    draw();
    // Lists show as many rows as fit: drawn once to measure, again if a different number fits.
    if (fit()) draw();
    pane.closest('.body').scrollTop = scroll;
    if (same && !animate) for (const n of pane.querySelectorAll('[data-anim]')) if (shown(n) && !before.has(n.dataset.anim)) grow(n, true);
    // Rows fill in one after another (a page's worth; the rest come with the last), only when it opens or
    // the tab changes, never on the updates that arrive while it's open.
    pane.classList.toggle('enter', animate);
    if (animate) {
      let i = 0;
      for (const n of pane.children) { n.style.setProperty('--i', Math.min(i++, 10)); for (const li of n.querySelectorAll('.list > li')) li.style.setProperty('--i', Math.min(i++, 10)); }
      clearTimeout(render.t); render.t = setTimeout(() => pane.classList.remove('enter'), 600);
    }
    if (keep) (document.querySelector(`.pane [data-k="${CSS.escape(keep)}"]`) ?? document.querySelector(`[data-k="${CSS.escape(keep)}"]`) ?? document.getElementById(keep))?.focus();
  }
  document.addEventListener('focusout', (e) => { if (deferred && e.target.tagName === 'INPUT') setTimeout(() => deferred && render(), 0); });
  // The window changes size with the screen it opens on: as many rows as fit there.
  let resizeTimer = 0;
  addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => state && render(), 120); });

  // copy: the app has the full error behind this line; Copy details puts it on the clipboard (and the note stays
  // up longer, to leave time to press it).
  const copyProblem = () => send({ type: 'copy_problem', from: 'panel' });
  let noteTimer = 0;
  function note(text, bad = false, copy = false) {
    const n = $('note'), msg = tr(text);
    n.replaceChildren(el('span', { textContent: msg, title: msg }), ...(copy ? [link('Copy details', copyProblem, { k: 'note-copy' })] : []));
    n.removeAttribute('title'); n.className = `note${bad ? ' bad' : ''}`; n.hidden = false;
    clearTimeout(noteTimer); noteTimer = setTimeout(() => { n.hidden = true; }, copy ? 20000 : bad ? 9000 : 5000);
  }

  // ---------------------------------------------------------------- sidebar and keys
  const TABS = Object.keys(PANES);
  const navi = (tTab) => $(`nav-${tTab}`);
  function show(name, focus = false) {
    // Pages that became Abilities tabs (and Memory's old Skills tab) open that tab.
    if (ABILITY_TABS.some(([id]) => id === name)) { ui.tabs.abilities = name; name = 'abilities'; }
    if (!PANES[name]) name = name === 'settings' ? 'model' : 'home';
    const changed = name !== tab;
    if (!changed && !focus) return;
    if (changed && tab === 'permissions') { stopPermPoll(); unguidePerms(true); }
    tab = name;
    disarm(); ui.key = null; ui.rec = null; closeOpenVoiceDd(false);
    for (const tTab of TABS) {
      if (tTab === name) navi(tTab).setAttribute('aria-current', 'page'); else navi(tTab).removeAttribute('aria-current');
      $(`pane-${tTab}`).hidden = tTab !== name;
    }
    $('pane-' + name).closest('.body').scrollTop = 0;
    render(null, changed);
    if (changed && name === 'permissions') startPermPoll();
    const tEl = navi(name);
    if (changed) { tEl.classList.remove('ping'); void tEl.offsetWidth; tEl.classList.add('ping'); }
    if (focus) tEl.focus();
  }
  document.querySelector('.side').addEventListener('animationend', (e) => e.target.classList.remove('ping'));
  for (const tTab of TABS) navi(tTab).addEventListener('click', () => show(tTab));
  for (const b of document.querySelectorAll('#side-lang [data-lang]')) {
    b.addEventListener('click', () => { if (b.dataset.lang !== uiLang()) applyLanguage(b.dataset.lang, { notifySidecar: true, focusKey: b.dataset.k }); });
  }
  // Up and down walk the sidebar (Home and End jump to its ends); Tab goes on into the page.
  document.querySelector('.side').addEventListener('keydown', (e) => {
    const i = TABS.indexOf(e.target.dataset?.page);
    if (i < 0) return;
    const n = TABS.length;
    const j = e.key === 'ArrowDown' ? (i + 1) % n : e.key === 'ArrowUp' ? (i + n - 1) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1;
    if (j >= 0) { e.preventDefault(); show(TABS[j], true); }
  });
  // Changing a shortcut on the Shortcuts page: the next key with Control, Option (Alt) or Command (Win) is the new one.
  const KEY_CODE = /^(Key[A-Z]|Digit\d|F\d{1,2}|Space|Backquote|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash)$/;
  document.addEventListener('keydown', (e) => {
    const which = ui.rec;
    if (!which) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.key === 'Escape') { ui.rec = null; render(`rec-${which}`); return; }
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key) || !KEY_CODE.test(e.code)) return;
    const mods = [e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Command'].filter(Boolean);
    if (!mods.some((x) => x !== 'Shift')) { note(state.os === 'mac' ? t('shortcuts.holdModMac', 'Hold Control, Option or Command too.') : t('shortcuts.holdModPc', 'Hold Ctrl or Alt too.'), true); return; }
    ui.rec = null;
    act(`shortcut:${which}:${[...mods, e.code].join('+')}`);
    render(`rec-${which}`);
  }, true);
  // Radio groups: arrows move the choice, like the setup guide's.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented && openVoiceDd) { e.preventDefault(); openVoiceDd.close(true); return; }
    if (e.key === 'Escape' && !e.defaultPrevented && tipFor) { e.preventDefault(); hideTip(); return; }
    if (e.key === 'Escape' && !e.defaultPrevented) { const was = ui.arm; if (ui.key) closeKey(); else if (disarm()) render(was ?? undefined); else hide(); return; }
    const tl = e.target.closest?.('[role="tablist"]');
    if (tl && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      e.preventDefault();
      const all = [...tl.querySelectorAll('[role="tab"]')], i = all.indexOf(e.target);
      all[(i + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length]?.click();
      return;
    }
    const g = e.target.closest?.('[role="radiogroup"]');
    if (!g || !['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const all = [...g.querySelectorAll('[role="radio"]')], i = all.indexOf(e.target);
    const next = all[(i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length];
    next?.click();
    // Focus follows the choice (the group may be redrawn when the new state arrives).
    const k = next?.dataset.k;
    if (k) { next.focus(); setTimeout(() => document.querySelector(`[data-k="${CSS.escape(k)}"]`)?.focus(), 200); }
  });
  // The recent list's "2m ago" stays true while it's open.
  setInterval(() => { if (tab === 'home' && !document.hidden) render(); }, 30000);

  // Switching on and off. main.rs calls these as it shows the window and before it hides it. One listener, and it
  // only acts on the animation that's playing now: a close cut short (the window hides on the last frame, which
  // pauses it) must never finish later and blank the panel it just reopened.
  const body = $('frame');
  body.addEventListener('animationend', (e) => {
    if (e.target !== body) return;
    if (e.animationName === 'crt-on' && body.classList.contains('opening')) body.classList.remove('opening');
    else if (e.animationName === 'crt-off' && body.classList.contains('shutting')) { body.classList.remove('shutting'); body.classList.add('shut'); }
  });
  window.__panelOpen = (fromBottom = false) => {
    body.classList.remove('shut', 'shutting', 'opening');
    // Jarvis switches on with the panel, and waves if it's been a while.
    if (avatar) { avatar.kit.vanish(null, true); setTimeout(() => { avatar.appear(); if (Date.now() - seen.opened > 10 * 60e3) setTimeout(() => avatar.act('wave'), 500); seen.opened = Date.now(); }, REDUCED.matches ? 0 : 120); }
    body.classList.toggle('from-bottom', !!fromBottom);
    if (tab === 'permissions') startPermPoll();
    if (REDUCED.matches) return render(null, false);
    void body.offsetWidth;
    body.classList.add('opening');
    render(null, true);
  };
  window.__panelShut = (why = 'panel') => {
    stopPermPoll();
    // Keep the System Settings drag helper alive when the panel blurs right after opening Settings;
    // any explicit close/hide (Esc, icon, away action, or later blur) tears it down immediately.
    const openingSettings = why === 'blur' && perms.guiding && Date.now() - perms.guideAt < 3000;
    if (!openingSettings) unguidePerms(true);
    disarm(); ui.key = null; unarmQuit(); closeOpenVoiceDd(false);
    body.classList.remove('opening');
    if (REDUCED.matches) { body.classList.add('shut'); return; }
    body.classList.add('shutting');
  };
  addEventListener('pagehide', () => { stopPermPoll(); unguidePerms(true); });
  addEventListener('beforeunload', () => { stopPermPoll(); unguidePerms(true); });
  // A click anywhere else puts an armed Confirm back and closes any open voice dropdown.
  document.addEventListener('pointerdown', (e) => {
    if (openVoiceDd && !openVoiceDd.root.contains(e.target)) openVoiceDd.close(false);
    if (!e.target.closest?.('#head-quit')) unarmQuit();
    if (ui.arm && !e.target.closest?.('.arm[aria-pressed="true"], .ibtn[aria-pressed="true"]')) {
      const text = document.querySelector('.pane .arm[aria-pressed="true"]');
      disarm(); calmIcons(); if (text) render(); // a tick or X goes back in place, so it can ease back
    }
  }, true);
  document.querySelector('.body')?.addEventListener('scroll', () => closeOpenVoiceDd(false), { passive: true });
  for (const pEl of document.querySelectorAll('.pane')) {
    pEl.addEventListener('scroll', () => closeOpenVoiceDd(false), { passive: true });
  }

  window.__panel = (m) => {
    if (m.kind === 'state') {
      const first = !state; state = m.state;
      if (state.uiLang) I18N()?.setLang(state.uiLang);
      I18N()?.applyDom(document);
      syncLangPills();
      if (state.filePerms) perms.files = { ...perms.files, ...state.filePerms };
      if (state.filesAsked) perms.asked.files = true;
      if (ui.arm && !document.querySelector(`[data-k="${CSS.escape(ui.arm)}"]`)) ui.arm = null;
      render(null, first);
      if (m.state.tab) show(m.state.tab, true); // opened for a reason (asked with nothing signed in: the Model page)
      else if (first && tab === 'permissions') startPermPoll();
    }
    else if (m.kind === 'files') {
      const wasWaiting = perms.waiting === 'files';
      if (m.status) perms.files = { ...perms.files, ...m.status };
      if (m.asked) perms.asked.files = true;
      if (wasWaiting) {
        perms.waiting = null;
        const st = permStatus('files');
        if (st === 'granted') note(t('perm.noteFilesAllowed', 'Folder access is allowed.'));
        else if (st === 'denied') note(t('perm.noteFilesDenied', 'Folder access is denied in macOS. Click Settings to enable Jarvis in Files & Folders.'), true);
      }
      if (tab === 'permissions') render();
      else if (state) head();
    }
    else if (m.kind === 'note') note(m.text, m.bad, m.copy);
    else if (m.kind === 'voice_preview') onPanelVoicePreview(m);
    else if (m.kind === 'brain') onBrain(m);
    else if (m.kind === 'copied' && m.which === 'problem') note(m.ok ? t('note.copiedProblem', 'Copied the error details. Paste them into your report.') : t('note.copyProblemFail', "Couldn't copy the error details. Try Save diagnostics."), !m.ok);
    else if (m.kind === 'copied') {
      if (!m.ok && state?.bind?.[m.which]) { ui.bindShown.add(m.which); render(`bind-${m.which}`); }
      note(m.ok ? t('note.copiedBind', 'Copied. Paste it into a new custom shortcut.') : t('note.copyBindFail', "Couldn't copy it. Select the command and copy it instead."), !m.ok);
    }
  };
  I18N()?.applyDom(document);
  syncLangPills();
  send({ type: 'panel_open' });
  // The first show: the window was made hidden, so the switch-on is played here (main.rs's call may land
  // before this script has run).
  window.__panelOpen();

  // ---------------------------------------------------------------- browser preview
  function preview() {
    const at = Date.now(), q = new URLSearchParams(location.search);
    if (q.get('lang') && I18N()) I18N().setLang(q.get('lang'));
    document.title = t('panel.previewTitle', 'Jarvis panel (preview with sample data)');
    const CLAUDE_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
    const s = {
      version: '0.9.0', uiLang: uiLang(), os: /Win/.test(navigator.platform) ? 'win' : 'mac',
      status: { state: 'ready', text: 'Ready' }, busy: false, canNew: true,
      provider: 'anthropic',
      model: { provider: 'anthropic', id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', providerLabel: 'Anthropic' },
      antigravity: {
        ok: q.get('agy') !== 'out', version: '1.5.24', defaultModel: 'gemini-4-carbon-medium',
        reason: q.get('agy') === 'out' ? 'Antigravity is signed out. Run agy in a terminal to sign in.' : null,
        models: q.get('agy') !== 'out' ? [{ id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' }, { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }, { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' }] : [],
      },
      providers: [
        {
          id: 'antigravity', label: 'Antigravity', on: q.get('agy') !== 'out', method: 'cli', key: false, signedIn: q.get('agy') !== 'out', keySaved: false, kinds: null,
          version: '1.5.24', reason: q.get('agy') === 'out' ? 'Antigravity is signed out. Run agy in a terminal to sign in.' : null, defaultModel: 'gemini-4-carbon-medium',
          models: q.get('agy') !== 'out' ? [{ id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)', levels: [] }, { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', levels: [] }, { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)', levels: [] }] : [],
        },
        { id: 'anthropic', label: 'Anthropic', on: true, method: 'oauth', key: true, signedIn: true, models: [{ id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', levels: CLAUDE_LEVELS }, { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', levels: CLAUDE_LEVELS }] },
        { id: 'openai', label: 'OpenAI', on: false, method: 'oauth', key: true, models: [] },
        { id: 'gemini', label: 'Gemini', on: true, method: 'key', key: true, keySaved: true, models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', levels: ['high'] }] },
        { id: 'moonshot', label: 'Kimi (Moonshot)', on: false, method: 'key', models: [], kinds: [
          { id: 'kimi-code', label: 'Kimi Code', billing: 'Uses your Kimi Code plan. Create the key in the Kimi Code Console.' },
          { id: 'moonshot', label: 'Moonshot', billing: 'Pay-per-token from platform.moonshot.ai.' }] },
        { id: 'local', label: 'Local models', on: q.has('local'), method: 'local', models: q.has('local') ? [{ id: 'local/ollama/qwen3-vl:8b', name: 'qwen3-vl:8b (Ollama)', levels: [] }] : [] },
        ...['xAI', 'GLM (Z.ai)', 'MiniMax', 'Xiaomi', 'DeepSeek', 'Sakana', 'OpenRouter', 'Hugging Face'].map((label) => ({ id: label.toLowerCase().replace(/\W/g, ''), label, on: false, method: 'key', models: [] })),
      ],
      // ?local: Ollama connected, LM Studio not running, and an added server whose models can't see images.
      localServers: [
        { id: 'ollama', label: 'Ollama', custom: false, baseUrl: null, on: q.has('local'), note: '' },
        { id: 'lmstudio', label: 'LM Studio', custom: false, baseUrl: null, on: q.has('local'), note: q.has('local') ? "LM Studio isn't running." : '' },
        ...(q.has('local') ? [{ id: 'gpu-box', label: 'GPU box', custom: true, baseUrl: 'http://192.168.1.40:8000/v1', on: true, note: 'None marked as seeing images. Re-add to change.' }] : []),
      ],
      loggingIn: null,
      recent: [
        { at: at - 20e3, kind: 'did', text: 'Saved to memory' },
        { at: at - 25e3, kind: 'did', text: 'Searched the web' },
        { at: at - 30e3, kind: 'ask', text: "what's a good name for the new release?" },
        { at: at - 9 * 60e3, kind: 'bad', text: "Couldn't finish: read budget.xlsx" },
        { at: at - 9.2 * 60e3, kind: 'did', text: 'Looked at your screen' },
        { at: at - 9.4 * 60e3, kind: 'ask', text: 'what does this error mean' },
      ],
      usage: { requests: 14, tokens: 31240 },
      facts: [{ id: 'f1', text: 'Prefers short answers in the morning' }, { id: 'f2', text: 'Working on the Jarvis 1.0 launch, due end of month' }, { id: 'f3', text: 'Has a cat called Miso' }],
      commitments: [{ id: 'c1', text: 'Send the launch email', when: 'Fri 7 Nov, 10:00', overdue: false }, { id: 'c2', text: 'Book the dentist', when: 'Mon 3 Nov, 09:00', overdue: true }],
      jobs: [{ id: 'j1a2b3c', title: 'Tech news', paused: false, next: 'Thu 6 Nov, 08:00', repeat: 'weekdays', last: 'Last: Summed up 6 stories on AI chips and a Mac update', bad: false },
        { id: 'j4d5e6f', title: 'Tidy Downloads', paused: true, next: 'Paused', repeat: 'Fri', last: "Didn't run: Allow File Edits & Commands is off", bad: true }],
      skills: [
        { slug: 'swarm', name: 'swarm', description: 'Coordinate multiple specialist agents on a shared board.', source: 'antigravity', readonly: true, readOnly: true },
        { slug: 'export-figma-frames', name: 'Export Figma frames', description: 'When they want frames out of Figma as PNGs at 2x.', source: 'jarvis', readonly: false },
        { slug: 'weekly-invoice', name: 'Weekly invoice', description: 'When making the Friday invoice in Numbers from the hours sheet.', source: 'jarvis', readonly: false },
      ], learnSkills: true,
      antigravityContext: {
        enabled: true, syncedAt: new Date(at - 60e3).toISOString(), syncing: false,
        stats: { projects: 8, skills: 116, mcps: 4, memories: 15, chats: 12, rulesChars: 1327 },
        projects: [{ name: 'jarvis-antigravity', path: '/Users/you/Apps/jarvis-antigravity', chats: 9 }, { name: 'glow-web', path: '/Users/you/Apps/glow-web', chats: 4 }],
        mcps: [{ name: 'context7', type: 'http', enabled: true, isSelf: false }, { name: 'supabase', type: 'stdio', enabled: true, isSelf: false }, { name: 'jarvis', type: 'stdio', enabled: true, isSelf: true }],
      },
      selfImprove: {
        state: 'idle', running: false, phase: null, autoRestart: true,
        summary: null, summaryPt: null, summaryEn: null, lastError: null, pendingApply: false,
      },
      connections: [{ name: 'linear', remote: true, where: 'https://mcp.linear.app/mcp', enabled: true, state: 'connected', toolCount: 23, error: null },
        { name: 'notion', remote: true, where: 'https://mcp.notion.com/mcp', enabled: true, state: 'needs-login', toolCount: 0, error: 'Requires login.' },
        { name: 'everything', remote: false, where: 'npx -y @modelcontextprotocol/server-everything', enabled: true, state: 'error', toolCount: 0, error: 'spawn npx ENOENT' },
        { name: 'files', remote: false, where: 'npx -y @modelcontextprotocol/server-filesystem ~/Desktop', enabled: false, state: 'off', toolCount: 0, error: null }],
      name: 'JARVIS', look: 'jarvis', looks: [['jarvis', 'JARVIS'], ['glayos', 'GlayOS'], ['ultren', 'Ultren'], ['sarah', 'Sarah'], ['adrian', 'Adrian'], ['rita', 'Rita X']],
      size: 'default', sizes: [['default', 'Default'], ['small', 'Small'], ['cursor', 'Cursor']],
      voiceMode: q.get('voicemode') === 'live' ? 'live' : 'classic',
      liveOpen: false,
      liveProvider: q.get('liveprov') === 'apikey' ? 'apikey' : 'antigravity',
      liveDuplex: q.get('duplex') === '1',
      liveAgyVoice: q.get('agyvoice') || '',
      liveAgyVoices: ['Fola', 'Arlo', 'Cleo', 'Finn', 'Gero', 'Lora', 'Neno', 'Olin', 'Tari'],
      liveBuffer: q.get('buf') || 'ready',
      rnnoise: true, rnnoiseThreshold: 0.65, liveSpeed: 1, liveSpeedChoices: [1, 1.25, 1.5, 1.75, 2], liveIdleSecs: 45, liveIdleChoices: [30, 45, 60, 120, 0],
      replies: 'voice', fishKey: true, fishModel: 'drama-3', fishFree: false,
      // ?tts=gemini|macos: Gemini or free local macOS voice.
      tts: q.get('tts') === 'gemini' ? 'gemini' : q.get('tts') === 'macos' ? 'macos' : 'fish',
      voiceProvider: q.get('tts') === 'gemini' ? 'gemini' : q.get('tts') === 'macos' ? 'macos' : 'fish',
      geminiKey: q.get('tts') === 'gemini', geminiVoice: 'Kore',
      geminiVoices: [['Zephyr', 'Bright'], ['Puck', 'Upbeat'], ['Charon', 'Informative'], ['Kore', 'Firm']].map(([id, style]) => ({ id, style })),
      macosVoice: {
        available: !/Win/.test(navigator.platform), voice: 'Luciana',
        voices: [
          { id: 'Luciana', name: 'Luciana (pt-BR)', locale: 'pt_BR' },
          { id: 'Eddy (Português (Brasil))', name: 'Eddy (Português (Brasil))', locale: 'pt_BR' },
          { id: 'Samantha', name: 'Samantha (en-US)', locale: 'en_US' },
        ],
      },
      speaking: {
        provider: q.get('tts') === 'gemini' ? 'gemini' : q.get('tts') === 'macos' ? 'macos' : 'fish',
        replies: 'voice', macosAvailable: !/Win/.test(navigator.platform), macosVoice: 'Luciana',
        macosVoices: [
          { id: 'Luciana', name: 'Luciana (pt-BR)', locale: 'pt_BR' },
          { id: 'Eddy (Português (Brasil))', name: 'Eddy (Português (Brasil))', locale: 'pt_BR' },
          { id: 'Samantha', name: 'Samantha (en-US)', locale: 'en_US' },
        ],
      },
      // &shared: speaking with the AI's Gemini key, none saved for the voice.
      geminiShared: new URLSearchParams(location.search).has('shared'), geminiModel: 'gemini-3.8-flash-lite-tts',
      geminiModels: [{ id: 'gemini-3.8-flash-lite-tts', name: 'Flash Lite', per10s: 0.0015 }, { id: 'gemini-3.8-flash-tts', name: 'Flash', per10s: 0.00225 }],
      fishModels: [{ id: 'drama-3', name: 'Drama 3', perM: 50, promo: { perM: 10, until: '2026-12-01T08:00:00Z' } }, { id: 's2.1-pro', name: 'S2.1 Pro', perM: 15 }],
      // Hybrid models: a job on a model picked here (the sidecar sends these; active is the one a heavy job is on right now).
      hybrid: { on: true, jobs: [
        { kind: 'code', label: 'Coding and commands', value: '' },
        { kind: 'computer', label: 'Computer use', value: 'anthropic:claude-sonnet-5' },
        { kind: 'web', label: 'Web research', value: '' },
        { kind: 'draw', label: 'Drawing', value: '' },
        { kind: 'agents', label: 'Background agents', value: '' } ], active: '' },
      // Subagents: Scout has its own model, Builder follows hybrid's coding model (none set here, so it is off the crew).
      subagents: { on: true, delegate: 'auto',
        antigravity: { ok: true, version: '1.5.24', models: [{ id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' }, { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' }] },
        codex: { ok: false, reason: 'Codex CLI not found.' },
        crew: [
        { id: 'scout', label: 'Scout', hint: 'Web research.', value: 'gemini:gemini-3.8-flash', via: 'own', uses: 'gemini:gemini-3.8-flash' },
        { id: 'builder', label: 'Builder', hint: 'Code, pages and scripts.', value: '', via: 'hybrid', uses: 'anthropic:claude-sonnet-5' },
        { id: 'writer', label: 'Writer', hint: 'Documents, slides and copy.', value: '', via: '', uses: '' } ] },
      // If a limit is reached: backups 1 and 2 (the Gemini model is free while Claude is at its limit, so it's in use).
      fallbacks: { on: true, slots: ['gemini:gemini-3.8-flash', ''], limited: [{ label: 'Claude', until: at + 40 * 60e3 }], using: 'gemini:gemini-3.8-flash' },
      // Effort per slot: '' is automatic (low); computer use is set to High, and backup 1 (Gemini, which only thinks at High) too.
      efforts: { default: '', computer: 'high', code: '', agents: '', draw: '', web: '', backup1: 'high', backup2: '' },
      voice: { on: true, keys: '⌃⌥', ready: true, mac: true, lang: 'auto', langOnline: null, studioSpeak: 'short', mute: true, rnnoise: true, rnnoiseThreshold: 0.65, liveIdleSecs: 45, liveIdleChoices: [30, 45, 60, 120, 0], wakeQuestion: true, autoListen: q.has('listen'), listenEvery: false, listenSecs: 8, listenChoices: [3, 5, 8, 10, 15], mics: [{ id: 'BuiltIn', name: 'MacBook Pro Microphone' }, { id: 'airpods', name: 'AirPods Pro' }], mic: '', micAuto: 'MacBook Pro Microphone', wake: !q.has('nowake'), wakeWord: false, wakeName: 'Jarvis', download: null }, askKeys: '⌥⌘', brief: { on: true, todoist: false, canTodoist: true }, focus: { until: null, task: '', list: ['YouTube', 'Reddit', 'X', 'Steam', 'Netflix'], custom: false }, sync: { dir: '', at: null, error: null, paused: false }, secondBrain: { saved: null, using: null, missing: false, found: [], home: '/Users/you' }, shortcuts: { talk: { value: 'control+option', pairs: [['control+option', 'Control+Option'], ['option+command', 'Option+Command'], ['control+command', 'Control+Command'], ['control+shift', 'Control+Shift'], ['option+shift', 'Option+Shift']] }, keys: [{ id: 'summon', words: 'Control+Option+S' }, { id: 'snap', words: 'Control+Option+A' }, { id: 'list', words: 'Control+Option+L' }] }, writeKeys: { value: 'option+command', pairs: [['option+command', 'Option+Command'], ['control+command', 'Control+Command'], ['control+shift', 'Control+Shift'], ['option+shift', 'Option+Shift']] },
      sound: true, notch: q.has('notch') || q.has('capsule') ? 'drop' : null, notchReal: q.has('notch'), actions: false, skipAllow: false, login: { on: true },
      filePerms: /Win/.test(navigator.platform) ? { Desktop: 'granted', Documents: 'granted', Downloads: 'granted' } : { Desktop: 'granted', Documents: 'granted', Downloads: q.get('perms') === 'all' ? 'granted' : 'unknown' },
      filesAsked: q.get('perms') === 'all',
      update: { available: new URLSearchParams(location.search).has('update') && new URLSearchParams(location.search).get('update') !== 'failed' ? '0.9.1' : null, installing: false, checking: false, result: null },
      intro: false,
    };
    if (q.has('busy')) Object.assign(s, { busy: true, status: { state: 'busy', text: 'Reading notes.md' } });
    if (q.has('empty')) Object.assign(s, { recent: [], facts: [], commitments: [], jobs: [], skills: [], connections: [], usage: null });
    if (q.has('many')) {
      const things = ['Prefers short answers', 'Drinks oat flat whites', 'Works late on Thursdays', 'Has a cat called Miso', 'Training for a 10k in March', 'Learning Japanese', 'Uses Figma for design', 'Ships on Fridays', 'Allergic to peanuts', 'Sister is called Ana'];
      s.facts = Array.from({ length: 100 }, (_, i) => ({ id: `f${i}`, text: `${things[i % things.length]}${i >= things.length ? ` (${Math.floor(i / things.length) + 1})` : ''}` }));
      s.commitments = Array.from({ length: 14 }, (_, i) => ({ id: `c${i}`, text: `Follow up on item ${i + 1}`, when: 'Fri 7 Nov, 10:00', overdue: i < 2 }));
      s.recent = Array.from({ length: 30 }, (_, i) => ({ ...s.recent[i % s.recent.length], at: at - i * 70e3 }));
    }
    // ?problem: an error was shown earlier (General's Help gets Copy last error). ?note=bad: a failed save, with Copy details.
    // ?update=failed: the last check for updates failed (the button's tooltip says why).
    if (q.has('problem') || q.get('note') === 'bad') s.problem = { code: 'E30', at };
    if (q.get('note') === 'bad') setTimeout(() => window.__panel({ kind: 'note', text: "That key didn't save (E30). Try again.", bad: true, copy: true }), 400);
    if (q.get('update') === 'failed') s.update.result = { ok: false, error: "Couldn't check for updates. Check your internet." };
    if (q.has('checking')) s.update.checking = true;
    // ?studio: VoiceStudio is the voice provider (?studio=off: it isn't running; ?studio=engine: its engine isn't ready; ?studio=empty: no saved voices).
    const STUDIO = {
      on: { ok: true, engine: 'OmniVoice', voices: [{ id: 'a642d572', name: 'Ben' }, { id: 'fa08aff1', name: 'British · Female · Young Adult · High' }], voice: 'fa08aff1' },
      empty: { ok: true, engine: 'KittenTTS', voices: [], voice: null },
      off: { ok: false, reason: 'offline', message: 'Run VoiceStudio first.' },
      engine: { ok: false, reason: 'engine', message: "VoiceStudio's voice engine isn't ready (CosyVoice): not installed. Pick or install an engine in VoiceStudio, then press Check again." },
    };
    if (q.has('studio')) Object.assign(s, { tts: 'voicestudio', studio: STUDIO[q.get('studio')] ?? STUDIO.on });
    if (q.has('uptodate')) s.update.result = { ok: true, at: Date.now() + 60e3 };
    // ?v=0.1.36&from=0.1.35: What's new as it looks just after updating from one version to the other.
    if (q.get('v')) s.version = q.get('v');
    if (q.get('from')) s.whatsNewFrom = q.get('from');
    if (q.get('agy') === 'out') s.subagents.antigravity = { ok: false, reason: 'Antigravity is signed out. Run agy in a terminal to sign in.', models: [] };
    if (q.get('tab')) setTimeout(() => { if (q.get('mtab')) ui.mtab = q.get('mtab'); if (q.get('atab')) ui.tabs.abilities = q.get('atab'); show(q.get('tab')); }, 0);
    setTimeout(() => window.__panel({ kind: 'state', state: s }), 0);
    const sys = {
      mic: q.get('perms') === 'denied' ? 'denied' : q.get('perms') === 'none' ? 'unknown' : 'granted',
      speech: 'granted', speechNeeded: false,
      screen: q.get('perms') === 'all' || q.get('shot') === 'fail' ? 'granted' : 'unknown',
      accessibility: q.get('perms') === 'all' ? 'granted' : 'unknown',
      input: true,
    };
    return async (cmd, args) => {
      if (cmd === 'pick_folder') return '/Users/you/Documents/Notes';
      if (cmd === 'perm_status') return { type: 'perms', ...sys };
      if (cmd === 'perm_request') {
        console.log('[preview] would invoke', cmd, JSON.stringify(args ?? {}));
        if (args?.kind === 'mic' || args?.kind === 'speech') sys[args.kind] = 'granted';
        return { type: 'perms', ...sys };
      }
      if (cmd === 'perm_reset') {
        console.log('[preview] would invoke', cmd, JSON.stringify(args ?? {}));
        if (args?.kind && args.kind in sys) sys[args.kind] = 'unknown';
        return { ok: true, service: args?.kind === 'screen' ? 'ScreenCapture' : 'Accessibility', stderr: '', status: 0 };
      }
      if (cmd === 'screen_check') return { ok: true, seen: q.get('shot') !== 'fail' };
      if (cmd === 'open_settings' || cmd === 'perm_guide' || cmd === 'relaunch') {
        console.log('[preview] would invoke', cmd, JSON.stringify(args ?? {}));
        return null;
      }
      if (cmd !== 'sidecar_send') return null;
      console.log('[preview] would send', JSON.stringify(args.msg));
      // A look change comes back as new state, as from the sidecar, so Jarvis's reaction can be seen.
      if (args.msg?.type === 'copy_problem') setTimeout(() => window.__panel({ kind: 'copied', which: 'problem', ok: q.get('copy') !== 'fail' }), 150);
      if (args.msg?.type === 'panel_files') {
        if (args.msg.request) { s.filesAsked = true; s.filePerms = { Desktop: 'granted', Documents: 'granted', Downloads: 'granted' }; }
        setTimeout(() => window.__panel({ kind: 'files', status: { ...s.filePerms }, asked: s.filesAsked }), 80);
      }
      const id = args.msg?.id ?? '';
      if (id.startsWith('uilang:')) { s.uiLang = I18N() ? I18N().normalizeLang(id.slice(7)) : id.slice(7); setTimeout(() => window.__panel({ kind: 'state', state: s }), 40); }
      if (id === 'actions') { s.actions = !s.actions; setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id === 'skipallow') { s.skipAllow = !s.skipAllow; setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id === 'agy:refresh') {
        const ag = s.subagents.antigravity;
        setTimeout(() => {
          window.__panel({ kind: 'state', state: s });
          window.__panel({ kind: 'note', text: ag.ok ? `Antigravity connected (v${ag.version} · ${ag.models.length} models).` : ag.reason, bad: !ag.ok });
        }, 80);
      }
      if (id === 'provider:antigravity' && s.antigravity?.ok) {
        const m0 = s.antigravity.models[0];
        s.provider = 'antigravity';
        s.model = { provider: 'antigravity', id: m0.id, name: m0.name, providerLabel: 'Antigravity' };
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 80);
      }
      if (id.startsWith('model:')) {
        const spec = id.slice(6), idx = spec.indexOf(':');
        if (idx > 0) {
          const prov = spec.slice(0, idx), mid = spec.slice(idx + 1);
          const pObj = s.providers.find((x) => x.id === prov);
          const mObj = pObj?.models.find((x) => x.id === mid);
          if (pObj && mObj) { s.provider = prov; s.model = { provider: prov, id: mid, name: mObj.name, providerLabel: pObj.label }; }
        }
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 80);
      }
      if (id === 'agy:login') setTimeout(() => window.__panel({ kind: 'note', text: 'Opened Terminal to sign in to Antigravity. Click Refresh once signed in.' }), 80);
      if (id === 'live:toggle') { s.liveOpen = !s.liveOpen; s.status = s.liveOpen ? { state: 'busy', text: 'Live · Listening…' } : { state: 'ready', text: 'Ready' }; setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (/^voicemode_(classic|live)$/.test(id)) { s.voiceMode = id.slice(10); setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id.startsWith('liveprov:')) { s.liveProvider = id.slice(9) === 'apikey' ? 'apikey' : 'antigravity'; setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id === 'liveduplex') { s.liveDuplex = !s.liveDuplex; setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id === 'liveduplex:off' || id === 'liveduplex:on') { s.liveDuplex = id === 'liveduplex:on'; setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id.startsWith('liveagyvoice:')) { s.liveAgyVoice = id.slice(13); setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id.startsWith('geminivoice:')) { s.geminiVoice = id.slice(12); setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id.startsWith('preview:')) {
        if (id === 'preview:stop') setTimeout(() => window.__panel({ kind: 'voice_preview', provider: '', voice: '', state: 'done' }), 20);
        else {
          const [, kind, ...rest] = id.split(':');
          const provider = kind === 'agy' ? 'antigravity' : kind;
          const voice = rest.join(':');
          setTimeout(() => window.__panel({ kind: 'voice_preview', provider, voice, state: 'loading' }), 20);
          setTimeout(() => window.__panel({ kind: 'voice_preview', provider, voice, state: 'playing' }), 160);
          setTimeout(() => window.__panel({ kind: 'voice_preview', provider, voice, state: 'done' }), 1200);
        }
      }
      if (id === 'rnnoise') { s.rnnoise = !(s.rnnoise !== false); if (s.voice) s.voice.rnnoise = s.rnnoise; setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id.startsWith('rnnoisethresh:')) { const th = Number(id.slice(14)); s.rnnoiseThreshold = th; if (s.voice) s.voice.rnnoiseThreshold = th; setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id.startsWith('liveidle:')) { const secs = Number(id.slice(9)); s.liveIdleSecs = secs; if (s.voice) s.voice.liveIdleSecs = secs; setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id.startsWith('livespeed:')) { const spd = Number(id.slice(10)); s.liveSpeed = spd; setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id === 'wakequestion' && s.voice) { s.voice.wakeQuestion = !(s.voice.wakeQuestion !== false); setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id === 'agy:context_toggle' && s.antigravityContext) { s.antigravityContext.enabled = !s.antigravityContext.enabled; setTimeout(() => window.__panel({ kind: 'state', state: s }), 80); }
      if (id === 'agy:context_sync' && s.antigravityContext) {
        s.antigravityContext.syncing = true;
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 20);
        setTimeout(() => { s.antigravityContext.syncing = false; s.antigravityContext.syncedAt = new Date().toISOString(); window.__panel({ kind: 'state', state: s }); }, 200);
      }
      if (id === 'agy:import_mcps') {
        setTimeout(() => window.__panel({ kind: 'note', text: uiLang() === 'pt-BR' ? 'MCPs do Antigravity importados.' : 'Imported Antigravity MCP servers.' }), 80);
      }
      if (id === 'selfimprove:auto_restart' && s.selfImprove) {
        s.selfImprove.autoRestart = s.selfImprove.autoRestart === false;
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 60);
      }
      if (id === 'selfimprove:apply' && s.selfImprove) {
        s.selfImprove.state = 'applying';
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 60);
      }
      if (id === 'selfimprove:cancel' && s.selfImprove) {
        s.selfImprove.state = 'idle';
        s.selfImprove.running = false;
        s.selfImprove.pendingApply = false;
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 60);
      }
      if (id.startsWith('size:')) { s.size = id.slice(5); setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      if (id.startsWith('tts:') || id.startsWith('voiceprov:')) {
        const pv = id.startsWith('tts:') ? id.slice(4) : id.slice(10);
        s.tts = pv; s.voiceProvider = pv; if (s.speaking) s.speaking.provider = pv;
        s.studio = s.tts === 'voicestudio' ? STUDIO[q.get('studio')] ?? STUDIO.on : null;
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      if (id.startsWith('macosvoice:')) {
        const mv = id.slice(11);
        if (s.macosVoice) s.macosVoice.voice = mv;
        if (s.speaking) s.speaking.macosVoice = mv;
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      if (id.startsWith('studiovoice:') && s.studio) { s.studio.voice = id.slice(12) === 'default' ? null : id.slice(12); setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      if (id === 'secondbrainclear') { s.secondBrain = { saved: null, using: null, missing: false, found: [] }; setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      // The Second brain page's checks and saves, answered with sample results (everything there, or to be made).
      const sbm = args.msg;
      if (sbm?.type === 'secondbrain' && sbm.op === 'check') {
        const status = Object.fromEntries(Object.entries(sbm.form).map(([k, v]) => [k, v ? { path: v, status: sbm.mode === 'create' ? 'will create' : 'found' } : { path: '', status: 'unset' }]));
        const r = sbm.form.root, found = r && sbm.mode !== 'create' ? { raw: `${r}/_raw`, context: `${r}/_context`, research: '', projects: `${r}/projects`, agents: `${r}/.agents` } : {};
        setTimeout(() => window.__panel({ kind: 'brain', op: 'check', seq: sbm.seq, status, found }), 80);
      }
      if (sbm?.type === 'secondbrain' && (sbm.op === 'save' || sbm.op === 'create')) {
        s.secondBrain = { saved: { ...sbm.form }, using: { ...sbm.form }, missing: false, found: ['raw', 'context (wiki)', 'projects', 'skills'] };
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      if (id === 'lite') { s.lite = !s.lite; setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      if (id === 'hybrid') { s.hybrid.on = !s.hybrid.on; setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      if (id === 'backups') { s.fallbacks.on = !s.fallbacks.on; setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      if (id.startsWith('effort_')) { const at = id.indexOf(':'); s.efforts[id.slice(7, at)] = id.slice(at + 1); setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      if (s.voice && ['autolisten', 'listenevery'].includes(id)) { const k = id === 'autolisten' ? 'autoListen' : 'listenEvery'; s.voice[k] = !s.voice[k]; setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      if (s.voice && id.startsWith('speechlang:')) { s.voice.lang = id.slice(11); s.voice.langOnline = ['ar-SA', 'he-IL'].includes(s.voice.lang) ? true : null; setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      if (s.voice && id.startsWith('listensecs:')) { s.voice.listenSecs = Number(id.slice(11)); setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      // Removing a row (a skill, connection, job, fact or commitment) comes back as new state, as from the sidecar.
      const gone = [[/^skill:forget:(.+)$/, 'skills', (x, v) => x.slug === v], [/^mcp:remove:(.+)$/, 'connections', (x, v) => x.name === v], [/^job:remove:(.+)$/, 'jobs', (x, v) => x.id === v],
        [/^forget:(.+)$/, 'facts', (x, v) => x.id === v], [/^(?:done|drop):(.+)$/, 'commitments', (x, v) => x.id === v]].find(([re]) => re.test(id));
      if (gone) { const v = id.match(gone[0])[1]; s[gone[1]] = s[gone[1]].filter((x) => !gone[2](x, v)); setTimeout(() => window.__panel({ kind: 'state', state: s }), Number(q.get('lag') ?? 120)); }
      if (id.startsWith('look:')) { s.look = id.slice(5); s.name = s.looks.find(([v]) => v === s.look)?.[1] ?? s.name; setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      return null;
    };
  }
})();
