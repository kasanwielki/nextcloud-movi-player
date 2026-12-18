// ==UserScript==
// @name         Nextcloud Movi Player
// @namespace    nextcloud-movi-player
// @version      0.4.13
// @description  Replaces the Nextcloud file viewer video player with a native video + movi-player audio hybrid (MKV, HEVC, multi-audio tracks)
// @match        *://*/apps/files/*
// @match        *://*/apps/files*
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @inject-into  content
// @run-at       document-idle
// @require      https://cdn.jsdelivr.net/npm/movi-player@0.4.1/dist/element.global.js
// ==/UserScript==

(function () {
  'use strict';

  const LOG = '[nc-movi]';
  const VERSION = '0.4.13';
  const DEBUG_PANEL = false; // set to true to enable the debug panel and detailed logs
  const PREF_KEY = 'nc-movi-audio-pref';
  const MoviLib = (typeof Movi !== 'undefined' && Movi) ||
    (typeof globalThis !== 'undefined' && globalThis.Movi) ||
    null;

  if (!MoviLib || typeof MoviLib.MoviPlayer !== 'function') {
    console.error(LOG, 'Movi.MoviPlayer unavailable — userscript could not load movi-player');
    return;
  }

  // ---------------------------------------------------------------------------
  // Small helpers that are safe around Firefox's content-script Xray wrappers
  // ---------------------------------------------------------------------------
  function safe(fn, fallback = null) {
    try { return fn(); } catch { return fallback; }
  }
  function gmAddStyle(css) {
    try {
      if (typeof GM_addStyle === 'function') { GM_addStyle(css); return; }
      if (globalThis.GM_addStyle && typeof globalThis.GM_addStyle === 'function') {
        globalThis.GM_addStyle(css); return;
      }
    } catch { /* fallthrough */ }
    try {
      const style = document.createElement('style');
      style.textContent = css;
      (document.head || document.documentElement).appendChild(style);
    } catch { /* ignore */ }
  }
  function gmGet(key, def) {
    try {
      if (typeof GM_getValue === 'function') return GM_getValue(key, def);
      if (globalThis.GM_getValue && typeof globalThis.GM_getValue === 'function') {
        return globalThis.GM_getValue(key, def);
      }
    } catch { /* ignore */ }
    return def;
  }
  function gmSet(key, value) {
    try {
      if (typeof GM_setValue === 'function') { GM_setValue(key, value); return; }
      if (globalThis.GM_setValue && typeof globalThis.GM_setValue === 'function') {
        globalThis.GM_setValue(key, value);
      }
    } catch { /* ignore */ }
  }
  const numberSafe = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

  // ---------------------------------------------------------------------------
  // In-memory debug log and Movi logger hookup
  // ---------------------------------------------------------------------------
  const debugLines = [];
  const MAX_LINES = 320;
  function stringifyArg(a) {
    if (a instanceof Error) return a.name + ': ' + a.message + (a.stack ? ' (' + a.stack.split('\n')[1]?.trim() + ')' : '');
    if (typeof a === 'string') return a;
    if (typeof a === 'object' && a !== null) {
      try {
        const s = JSON.stringify(a, (k, v) => {
          if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
          if (v instanceof Error) return v.name + ': ' + v.message;
          if (typeof v === 'function') return '[fn]';
          return v;
        });
        return s.length > 1200 ? s.slice(0, 1200) + '…' : s;
      } catch { return String(a); }
    }
    return String(a);
  }
  function dbg(...args) {
    if (!DEBUG_PANEL) return;
    const line = new Date().toISOString().slice(11, 23) + ' ' + args.map(stringifyArg).join(' ');
    debugLines.push(line);
    if (debugLines.length > MAX_LINES) debugLines.shift();
    try { console.log(LOG, ...args); } catch { /* ignore */ }
  }

  let moviLogLevelName = 'WARN';
  function applyMoviLogLevel() {
    try {
      if (!MoviLib || !MoviLib.Logger || !MoviLib.LogLevel) return;
      const lvl = DEBUG_PANEL
        ? (MoviLib.LogLevel[moviLogLevelName] ?? MoviLib.LogLevel.WARN)
        : MoviLib.LogLevel.SILENT;
      MoviLib.Logger.setLevel(lvl);
    } catch { /* ignore */ }
  }
  applyMoviLogLevel();
  if (DEBUG_PANEL) {
    const moviSink = {
      error: (...a) => dbg('MOVI ERROR', ...a),
      warn: (...a) => dbg('MOVI WARN', ...a),
      info: (...a) => dbg('MOVI INFO', ...a),
      debug: (...a) => dbg('MOVI DEBUG', ...a),
      trace: (...a) => dbg('MOVI TRACE', ...a),
    };
    try { globalThis.__movilog = moviSink; } catch { /* ignore */ }
    try {
      if (typeof unsafeWindow !== 'undefined' && unsafeWindow && unsafeWindow !== globalThis) {
        unsafeWindow.__movilog = moviSink;
      }
    } catch { /* ignore */ }

    window.addEventListener('error', (e) => {
      dbg('WINDOW ERROR', e.message, (e.filename || '') + ':' + e.lineno + ':' + e.colno, e.error);
    });
    window.addEventListener('unhandledrejection', (e) => {
      dbg('UNHANDLED REJECTION', e.reason);
    });
    dbg('userscript loaded v' + VERSION, 'movi lib', MoviLib.VERSION || MoviLib.version || '?');
  }

  // ---------------------------------------------------------------------------
  // Page CSS: only touches the Nextcloud viewer wrapper layout
  // ---------------------------------------------------------------------------
  gmAddStyle(`
    .viewer__file.nc-movi-active {
      width: 100% !important;
      height: 100% !important;
      max-width: none !important;
      max-height: none !important;
      min-width: 0 !important;
      min-height: 0 !important;
      flex: 1 1 auto !important;
      align-self: stretch !important;
      position: relative !important;
      overflow: hidden !important;
      padding: 0 !important;
      margin: 0 !important;
      background: #000 !important;
    }
    .viewer__file-wrapper.nc-movi-wrapper {
      align-items: stretch !important;
      justify-content: stretch !important;
      padding: 0 !important;
      overflow: hidden !important;
    }
    .viewer__file.nc-movi-active .plyr,
    .viewer__file.nc-movi-active video,
    .viewer__file.nc-movi-active .video-js {
      display: none !important;
    }
  `);

  // ---------------------------------------------------------------------------
  // Player icons, styles and markup (all inside the shadow root)
  // ---------------------------------------------------------------------------
  const ICON_PLAY = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>';
  const ICON_PAUSE = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>';
  const ICON_VOL = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M3 9v6h4l5 4V5L7 9H3zm13.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>';
  const ICON_MUTE = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M3 9v6h4l5 4V5L7 9H3zm13.6.2L15.2 10.6 18 13.4l2.8-2.8 1.4 1.4-2.8 2.8 2.8 2.8-1.4 1.4-2.8-2.8-2.8 2.8-1.4-1.4 2.8-2.8-2.8-2.8z"/></svg>';
  const ICON_FS = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>';
  const ICON_FS_EXIT = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>';

  const PLAYER_CSS = `
    :host(:fullscreen) {
      width: 100vw !important;
      height: 100vh !important;
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    .wrap {
      position: relative;
      width: 100%;
      height: 100%;
      background: #000;
      color: #fff;
      overflow: hidden;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      user-select: none;
    }
    .stage {
      position: absolute;
      inset: 0;
      background: #000;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }
    canvas, .videoframe {
      display: block;
      width: 100%;
      height: 100%;
      object-fit: contain;
      background: #000;
    }
    .controls {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 6;
      display: flex;
      align-items: center;
      gap: 9px;
      padding: 28px 14px 10px;
      background: linear-gradient(to bottom, rgba(0, 0, 0, 0), rgba(0, 0, 0, 0.84));
      transition: opacity .18s ease;
    }
    .wrap.hide-controls .controls { opacity: 0; pointer-events: none; }
    .wrap.hide-controls .stage { cursor: none; }
    button {
      appearance: none;
      border: 0;
      background: transparent;
      color: #fff;
      padding: 6px;
      border-radius: 6px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      line-height: 0;
    }
    button:hover { background: rgba(255, 255, 255, 0.16); }
    button:focus-visible, select:focus-visible, input:focus-visible {
      outline: 2px solid #4da3ff;
      outline-offset: 2px;
    }
    .bigplay {
      position: absolute;
      left: 50%;
      top: 50%;
      transform: translate(-50%, -50%);
      z-index: 5;
      width: 74px;
      height: 74px;
      padding: 0;
      border-radius: 50%;
      background: rgba(0, 0, 0, 0.58);
      border: 1px solid rgba(255, 255, 255, 0.4);
    }
    .bigplay svg { width: 34px; height: 34px; margin-left: 4px; }
    .soundhint {
      position: absolute;
      left: 50%;
      top: calc(50% + 58px);
      transform: translateX(-50%);
      z-index: 5;
      max-width: min(90%, 440px);
      padding: 8px 12px;
      border-radius: 8px;
      background: rgba(0, 0, 0, 0.74);
      border: 1px solid rgba(255, 255, 255, 0.3);
      color: #fff;
      font-size: 13px;
      text-align: center;
      pointer-events: none;
    }
    .loading {
      position: absolute;
      inset: 0;
      z-index: 7;
      display: flex;
      align-items: center;
      justify-content: center;
      background: rgba(0, 0, 0, 0.45);
      color: #fff;
      font-size: 14px;
      pointer-events: none;
    }
    input[type=range] {
      appearance: none;
      -webkit-appearance: none;
      height: 18px;
      margin: 0;
      background: transparent;
      cursor: pointer;
      accent-color: #4da3ff;
    }
    input[type=range]:disabled { opacity: 0.45; cursor: default; }
    input[type=range]::-webkit-slider-runnable-track {
      height: 4px; background: rgba(255, 255, 255, 0.35); border-radius: 3px;
    }
    input[type=range]::-moz-range-track {
      height: 4px; background: rgba(255, 255, 255, 0.35); border-radius: 3px;
    }
    input[type=range]::-moz-range-progress {
      height: 4px; background: #4da3ff; border-radius: 3px;
    }
    input[type=range]::-webkit-slider-thumb {
      -webkit-appearance: none; appearance: none;
      width: 12px; height: 12px; margin-top: -4px;
      border: 0; border-radius: 50%; background: #fff;
    }
    input[type=range]::-moz-range-thumb {
      width: 12px; height: 12px; border: 0; border-radius: 50%; background: #fff;
    }
    .seek { flex: 1 1 auto; min-width: 60px; width: auto; }
    .volume { flex: 0 0 auto; width: 78px; }
    .time {
      flex: 0 0 auto;
      min-width: 92px;
      text-align: center;
      font-size: 12px;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      color: #f2f5f9;
    }
    select {
      appearance: none;
      -webkit-appearance: none;
      flex: 0 1 auto;
      max-width: 250px;
      min-width: 0;
      background: rgba(20, 24, 32, 0.88);
      color: #fff;
      border: 1px solid rgba(255, 255, 255, 0.3);
      border-radius: 6px;
      padding: 5px 8px;
      font-size: 12px;
      cursor: pointer;
    }
    select option { background: #12161f; color: #fff; }
    @media (max-width: 620px) {
      .controls { gap: 5px; padding-left: 8px; padding-right: 8px; }
      .time { min-width: 0; font-size: 11px; }
      .volume { width: 52px; }
      select { max-width: 145px; font-size: 11px; }
    }
  `;

  const PLAYER_HTML = `
    <div class="wrap" id="wrap">
      <div class="stage" id="stage"><video id="videoEl" class="videoframe" muted playsinline preload="auto"></video></div>
      <button type="button" class="bigplay" id="bigplay" hidden title="Play" aria-label="Play">${ICON_PLAY}</button>
      <div class="soundhint" id="soundhint" hidden>Click ▶ to play with sound</div>
      <div class="loading" id="loading">Loading…</div>
      <div class="controls" id="controls">
        <button type="button" id="play" title="Play / pause (Space)" aria-label="Play / pause">${ICON_PLAY}</button>
        <input type="range" id="seek" class="seek" min="0" max="1000" step="1" value="0" disabled aria-label="Position">
        <span class="time" id="time">0:00 / 0:00</span>
        <button type="button" id="mute" title="Mute (M)" aria-label="Mute">${ICON_VOL}</button>
        <input type="range" id="volume" class="volume" min="0" max="100" step="1" value="100" aria-label="Volume">
        <select id="audio" title="Audio track" aria-label="Audio track" hidden></select>
        <button type="button" id="fs" title="Fullscreen (F)" aria-label="Fullscreen">${ICON_FS}</button>
      </div>
    </div>
  `;

  // ---------------------------------------------------------------------------
  // Formatting and track helpers
  // ---------------------------------------------------------------------------
  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const total = Math.floor(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`;
  }
  function trackBrief(t) {
    if (!t) return null;
    return {
      id: t.id,
      type: t.type,
      language: t.language || t.lang,
      label: t.label,
      codec: t.codec || t.codecString,
      channels: t.channels,
      sampleRate: t.sampleRate,
      width: t.width,
      height: t.height,
    };
  }
  function trackLabel(t, i) {
    const parts = [];
    const lang = t.language || t.lang;
    if (lang) parts.push(String(lang).toUpperCase());
    if (t.label && String(t.label) !== String(lang || '')) parts.push(String(t.label));
    const codec = String(t.codec || t.codecString || '').toUpperCase();
    if (codec) parts.push(codec);
    if (t.channels) {
      const ch = t.channels === 1 ? 'mono' : t.channels === 2 ? 'stereo' : t.channels + 'ch';
      parts.push(ch);
    }
    return parts.length ? parts.join(' • ') : `Track ${i + 1}`;
  }
  function trackMatches(track, saved) {
    if (!track) return false;
    const s = String(saved || '').trim().toLowerCase();
    if (!s) return false;
    const vals = [track.language, track.lang, track.label, String(track.id)]
      .filter(Boolean).map(v => String(v).trim().toLowerCase());
    return vals.some(v => v === s || v.includes(s) || s.includes(v));
  }
  function rectStr(el) {
    if (!el) return 'null';
    return safe(() => {
      const r = el.getBoundingClientRect();
      return `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`;
    }, '?');
  }
  function attrStr(el) {
    if (!el) return 'null';
    return `<${String(el.tagName || '?').toLowerCase()}${el.id ? '#' + el.id : ''}${typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).join('.') : ''}>`;
  }

  // ---------------------------------------------------------------------------
  // Debug panel: shadow DOM, fixed, draggable and collapsible
  // ---------------------------------------------------------------------------
  const DEBUG_CSS = `
    :host {
      position: fixed;
      right: 8px;
      bottom: 64px;
      z-index: 2147483647;
      width: min(760px, calc(100vw - 16px));
      max-height: 46vh;
      display: flex;
      flex-direction: column;
      background: rgba(8, 10, 16, 0.94);
      color: #d7e1ef;
      border: 1px solid #3b4a63;
      border-radius: 8px;
      font: 11px/1.35 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      box-shadow: 0 8px 30px rgba(0, 0, 0, 0.55);
      resize: both;
      overflow: hidden;
    }
    :host(.collapsed) { max-height: 28px; width: 280px; resize: none; }
    .head {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 5px 8px;
      background: rgba(30, 41, 59, 0.95);
      cursor: move;
      user-select: none;
      font-weight: 700;
      color: #fff;
      flex: 0 0 auto;
    }
    .head button {
      margin-left: 0;
      width: auto;
      min-height: 20px;
      padding: 1px 8px;
      font-size: 10px;
      cursor: pointer;
      background: rgba(255, 255, 255, 0.12);
      color: #fff;
      border: 0;
      border-radius: 4px;
      font-family: inherit;
    }
    .head button:hover { background: rgba(255, 255, 255, 0.24); }
    pre {
      margin: 0;
      padding: 6px 8px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
      flex: 1 1 auto;
      user-select: text;
    }
    :host(.collapsed) pre { display: none; }
  `;

  let debugHost = null;
  let debugRoot = null;
  let debugPre = null;
  let debugBtn = null;
  let debugLogBtn = null;
  let debugPauseBtn = null;
  let debugMirror = null;
  let debugPaused = false;
  let lastDebugRender = 0;

  function ensureDebugPanel() {
    if (debugHost && debugHost.isConnected) return;
    debugHost = document.createElement('div');
    debugHost.setAttribute('data-nc-movi-debug', VERSION);
    debugHost.style.cssText = 'position:fixed;right:8px;bottom:64px;z-index:2147483647;';
    debugRoot = debugHost.attachShadow({ mode: 'open' });
    debugRoot.innerHTML = `<style>${DEBUG_CSS}</style>
      <div class="head"><span>NC Movi debug v${VERSION}</span><span style="flex:1 1 auto"></span><button id="loglvl" type="button"></button><button id="dbgpause" type="button">pause</button><button id="collapse" type="button">hide</button></div>
      <pre></pre>`;
    debugPre = debugRoot.querySelector('pre');
    debugBtn = debugRoot.querySelector('#collapse');
    debugLogBtn = debugRoot.querySelector('#loglvl');
    debugPauseBtn = debugRoot.querySelector('#dbgpause');
    const head = debugRoot.querySelector('.head');
    debugLogBtn.textContent = 'logs: ' + moviLogLevelName;
    debugLogBtn.title = 'Movi log level (WARN → INFO → DEBUG)';
    debugLogBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const order = ['WARN', 'INFO', 'DEBUG'];
      moviLogLevelName = order[(order.indexOf(moviLogLevelName) + 1) % order.length];
      applyMoviLogLevel();
      debugLogBtn.textContent = 'logs: ' + moviLogLevelName;
      dbg('movi log level ->', moviLogLevelName);
      updateDebugPanel(true);
    });
    debugPauseBtn.title = 'Pause panel updates and statistics collection';
    debugPauseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      debugPaused = !debugPaused;
      debugPauseBtn.textContent = debugPaused ? 'resume' : 'pause';
      if (!debugPaused) updateDebugPanel(true);
    });
    debugBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      debugHost.classList.toggle('collapsed');
      debugBtn.textContent = debugHost.classList.contains('collapsed') ? 'show' : 'hide';
    });
    let drag = null;
    head.addEventListener('pointerdown', (e) => {
      if (e.target === debugBtn || e.target === debugLogBtn || e.target === debugPauseBtn) return;
      const r = debugHost.getBoundingClientRect();
      drag = { ox: e.clientX - r.left, oy: e.clientY - r.top };
      debugHost.style.right = 'auto';
      debugHost.style.bottom = 'auto';
      debugHost.style.left = r.left + 'px';
      debugHost.style.top = r.top + 'px';
      try { head.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      e.preventDefault();
    });
    head.addEventListener('pointermove', (e) => {
      if (!drag) return;
      debugHost.style.left = Math.max(0, Math.min(innerWidth - 60, e.clientX - drag.ox)) + 'px';
      debugHost.style.top = Math.max(0, Math.min(innerHeight - 30, e.clientY - drag.oy)) + 'px';
    });
    const stopDrag = () => { drag = null; };
    head.addEventListener('pointerup', stopDrag);
    head.addEventListener('pointercancel', stopDrag);
    document.documentElement.appendChild(debugHost);
  }

  function ensureDebugMirror() {
    if (debugMirror && debugMirror.isConnected) return debugMirror;
    debugMirror = document.createElement('pre');
    debugMirror.id = 'nc-movi-debug-mirror';
    debugMirror.setAttribute('aria-hidden', 'true');
    debugMirror.style.cssText = 'display:none!important;position:absolute;width:0;height:0;overflow:hidden;';
    document.documentElement.appendChild(debugMirror);
    return debugMirror;
  }

  function activeInfo() {
    const out = [];
    out.push(`=== NC MOVI DEBUG v${VERSION} ===`);
    out.push(`movi lib: ${MoviLib.VERSION || MoviLib.version || '?'} | active: ${active ? 'yes' : 'no'} | viewer: ${!!document.querySelector('#viewer')}`);
    const st = active;
    if (!st) {
      const v = document.querySelector('#viewer video');
      out.push(`viewer video: ${v ? rectStr(v) + ' src=' + (sourceOf(v) || '').slice(-120) : 'none'}`);
      out.push(`userAct=${navigator.userActivation ? navigator.userActivation.hasBeenActive : '?'}`);
      out.push('--- log (tail) ---');
      out.push(...debugLines.slice(-80));
      return out.join('\n');
    }
    const p = st.player;
    const rt = st.refs || {};
    const wait = st.seekWait;
    if (wait) out.push(`seek: target=${wait.target.toFixed(3)} elapsed=${Date.now() - wait.start}ms done=${wait.done} audioStarted=${!!wait.startedAudio} videoStarting=${!!wait.startingVideo} play=${wait.play}`);
    const audioTracks = safe(() => p?.getAudioTracks?.(), []) || [];
    const videoTracks = safe(() => p?.getVideoTracks?.(), []) || [];
    const subTracks = safe(() => p?.getSubtitleTracks?.(), []) || [];
    const activeAudio = safe(() => p?.trackManager?.getActiveAudioTrack?.(), null);
    out.push(`src: ${st.src}`);
    out.push(`state: ${safe(() => p?.getState?.())} | mode=${st.mode} | intendedPlaying=${safe(() => p?.isPlaybackIntended?.())} | ready=${st.ready} | destroyed=${st.destroyed}`);
    out.push(`time=${safe(() => p?.getCurrentTime?.())} dur=${safe(() => p?.getDuration?.())} | vol=${safe(() => p?.getVolume?.())} muted=${safe(() => p?.getMuted?.())}`);
    out.push(`tracks: video=${videoTracks.length} audio=${audioTracks.length} subtitles=${subTracks.length} | lastError=${st.lastError ? stringifyArg(st.lastError) : 'none'}`);
    out.push(`audioTracks(${audioTracks.length}): ${JSON.stringify(audioTracks.map(trackBrief))}`);
    out.push(`activeAudio: ${JSON.stringify(trackBrief(activeAudio))} | select.value=${rt.audio ? rt.audio.value : '?'} hidden=${rt.audio ? rt.audio.hidden : '?'}`);
    out.push(`videoTracks: ${JSON.stringify(videoTracks.map(trackBrief))}`);
    const nv = st.videoEl;
    out.push(`nativeVideo: rect ${rectStr(nv)} dims=${nv ? nv.videoWidth + 'x' + nv.videoHeight : '?'} readyState=${nv ? nv.readyState : '?'} paused=${nv ? nv.paused : '?'} ended=${nv ? nv.ended : '?'} seeking=${nv ? nv.seeking : '?'} muted=${nv ? nv.muted : '?'} ct=${nv ? Number(nv.currentTime).toFixed(2) : '?'} dur=${nv ? nv.duration : '?'} err=${nv && nv.error ? nv.error.code + ':' + nv.error.message : 'none'}`);
    out.push(`native buffer: ${nv && nv.buffered ? Array.from({ length: nv.buffered.length }, (_, i) => nv.buffered.start(i).toFixed(1) + '-' + nv.buffered.end(i).toFixed(1) + 's').join(',') : '?'} | mode=${st.mode || '?'}`);
    out.push(`canvas: n/a (hybrid native video)`);
    out.push(`host: rect ${rectStr(st.host)} connected=${!!st.host?.isConnected}`);
    out.push(`fileEl: ${attrStr(st.fileEl)} rect ${rectStr(st.fileEl)} class="${st.fileEl?.className || ''}"`);
    out.push(`wrapper: ${attrStr(st.wrapperEl)} rect ${rectStr(st.wrapperEl)} class="${st.wrapperEl?.className || ''}"`);
    out.push(`video orig: ${rectStr(st.video)} src=${(st.video?.getAttribute('src') || st.video?.currentSrc || '').slice(-100)}`);
    out.push(`volume select: ${rt.volume ? rt.volume.value : '?'} | seek=${rt.seek ? rt.seek.value + ' disabled=' + rt.seek.disabled : '?'}`);
    const ar = safe(() => p?.audioRenderer, null);
    out.push(`audioRuntime: blocked=${safe(() => p?.isAudioBlockedSuspended?.(), 'n/a')} blockedNow=${isAudioBlocked(st)} blockedSince=${st.blockedSince || 0} everActivated=${safe(() => p?.wasAudioContextActivated?.(), 'n/a')} startRefused=${safe(() => p?.isAudioStartRefused?.(), 'n/a')} dropping=${safe(() => ar?.isDroppingAudio?.(), 'n/a')} audioPlaying=${safe(() => ar?.isAudioPlaying?.(), 'n/a')} ctx=${safe(() => ar?.audioContext?.state, 'n/a')} audioClock=${safe(() => ar?.getAudioClock?.(), 'n/a')} healthy=${safe(() => ar?.hasHealthyBuffer?.(), 'n/a')} buffered=${safe(() => { const v = ar?.getBufferedDuration?.(); return typeof v === 'number' ? +v.toFixed(2) : v; }, 'n/a')} underrun=${safe(() => ar?.isUnderrunning?.(), 'n/a')} waitingVideoSync=${safe(() => p?.waitingForVideoSync, 'n/a')} awaitingGesture=${st.awaitingGesture}`);
    const maxCh = safe(() => ar?.getMaxChannelCount?.(), 'n/a');
    const destCh = safe(() => ar?.audioContext?.destination?.channelCount, 'n/a');
    out.push(`audioOut: forcedStereo=${!!st.stereoForced} maxChannels=${maxCh} destChannels=${destCh} sourceChannels=${st.activeAudioChannels ?? '?'}`);
    const rh = safe(() => p?.getRenderHealth?.(), null);
    const cacheStats = safe(() => p?.getCacheStats?.(), null);
    const ranges = safe(() => p?.getCachedTimeRanges?.(), null);
    const rangeBrief = Array.isArray(ranges) ? ranges.slice(0, 4).map(r => `${r.start?.toFixed?.(1)}-${r.end?.toFixed?.(1)}s`) : ranges;
    out.push(`perf: decodeBound=${safe(() => p?.isDecodeBound?.(), 'n/a')} deviceBottleneck=${safe(() => p?.deviceIsBottleneck?.(), 'n/a')} deliveryStarved=${safe(() => p?.deliveryStarved?.(), 'n/a')} runway=${safe(() => { const v = p?.pictureRunwaySeconds?.(); return typeof v === 'number' ? v.toFixed(2) : v; }, 'n/a')}s swDecode=${safe(() => p?.isSoftwareDecoding?.(), 'n/a')} swReason=${safe(() => p?.softwareDecodeReason?.(), 'n/a')}`);
    out.push(`net: reqMbps=${safe(() => { const v = p?.requiredLinkBps?.(); return typeof v === 'number' ? (v / 1e6).toFixed(2) : v; }, 'n/a')} sustainedMbps=${safe(() => { const v = p?.sustainedDeliveryBps?.(); return typeof v === 'number' ? (v / 1e6).toFixed(2) : v; }, 'n/a')} deliveryMbps=${safe(() => { const v = p?.deliveryRateBps?.(); return typeof v === 'number' ? (v / 1e6).toFixed(2) : v; }, 'n/a')} ioBps=${safe(() => p?.getIOThroughput?.(), 'n/a')}`);
    out.push(`renderHealth: ${JSON.stringify(rh)} | cache: ${JSON.stringify(cacheStats)} | cachedRanges=${JSON.stringify(rangeBrief)}`);
    const stats = safe(() => p?.getStats?.(), null);
    if (stats) {
      let statsText = safe(() => JSON.stringify(stats), '');
      if (typeof statsText === 'string' && statsText.length > 1300) statsText = statsText.slice(0, 1300) + '…';
      out.push(`stats: ${statsText}`);
    }
    out.push(`userAct=${navigator.userActivation ? navigator.userActivation.hasBeenActive : '?'} | browserFullscreen=${!!document.fullscreenElement}`);
    out.push('--- layout chain ---');
    let el = st.host;
    for (let i = 0; i < 8 && el; i++) {
      const cs = safe(() => getComputedStyle(el), null);
      out.push(`${i}: ${attrStr(el)} ${rectStr(el)} disp=${cs?.display} pos=${cs?.position} w=${cs?.width} h=${cs?.height} maxW=${cs?.maxWidth} maxH=${cs?.maxHeight} overflow=${cs?.overflow} flex=${cs?.flex} inline="${(el.getAttribute && el.getAttribute('style')) || ''}"`);
      el = el.parentElement;
    }
    out.push('--- log (tail) ---');
    out.push(...debugLines.slice(-80));
    return out.join('\n');
  }

  function updateDebugPanel(force = false) {
    if (!DEBUG_PANEL) return;
    const viewer = document.querySelector('#viewer');
    if (!viewer && !active) {
      if (debugHost) debugHost.style.display = 'none';
      if (!force && debugPaused) return;
      const m = ensureDebugMirror();
      m.textContent = `=== NC MOVI DEBUG v${VERSION} ===\nno viewer | active: no`;
      return;
    }
    ensureDebugPanel();
    debugHost.style.display = '';
    if (debugPaused && !force) return;
    if (!force && debugHost.classList.contains('collapsed')) return;
    const playing = !!(active && active.ready && isPlaying(active));
    const now = Date.now();
    const minGap = playing ? 2500 : 1000;
    if (!force && now - lastDebugRender < minGap) return;
    lastDebugRender = now;
    const text = activeInfo();
    ensureDebugMirror().textContent = text;
    if (debugHost.classList.contains('collapsed')) return;
    debugPre.textContent = text;
  }
  if (DEBUG_PANEL) setInterval(() => updateDebugPanel(false), 1000);

  // ---------------------------------------------------------------------------
  // Player state and lifecycle
  // ---------------------------------------------------------------------------
  let active = null;

  function sourceOf(video) {
    if (!video) return '';
    let raw = safe(() => video.getAttribute('src'), '') || '';
    if (!raw) raw = safe(() => video.currentSrc, '') || '';
    if (!raw) {
      const source = safe(() => video.querySelector('source[src]'), null);
      if (source) raw = safe(() => source.getAttribute('src'), '') || '';
    }
    raw = String(raw || '').trim();
    if (!raw) return '';
    try { return new URL(raw, location.href).href; } catch { return raw; }
  }
  function getDuration(state) {
    if (state?.mode === 'hybrid' && state.videoEl) {
      const d = safe(() => Number(state.videoEl.duration), 0);
      if (Number.isFinite(d) && d > 0) return d;
    }
    const d = safe(() => Number(state.player?.getDuration?.()), 0);
    return Number.isFinite(d) && d > 0 ? d : 0;
  }
  function getCurrentTime(state) {
    if (state?.mode === 'hybrid' && state.videoEl) {
      const t = safe(() => Number(state.videoEl.currentTime), 0);
      if (Number.isFinite(t) && t >= 0) return t;
    }
    const t = safe(() => Number(state.player?.getCurrentTime?.()), 0);
    return Number.isFinite(t) && t >= 0 ? t : 0;
  }
  function isPlaying(state) {
    if (state?.mode === 'hybrid') {
      const v = state.videoEl;
      return !!(v && !v.paused && !v.ended && !state.awaitingGesture && state.ready);
    }
    const p = state?.player;
    if (!p) return false;
    return safe(() => {
      if (typeof p.isPlaybackIntended === 'function') return !!p.isPlaybackIntended();
      return p.getState() === 'playing';
    }, false);
  }

  function isPlayerPlaying(state) {
    const p = state?.player;
    if (!p) return false;
    return !!safe(() => {
      if (typeof p.isPlaybackIntended === 'function') return !!p.isPlaybackIntended();
      return p.getState() === 'playing';
    }, false);
  }

  // A suspended AudioContext can just mean a resume() is still in flight.
  // Firefox/Movi keep isBlockedSuspended true until that settles, so only
  // treat it as blocked after about 1.2s without activation.
  function isAudioBlocked(stateOrPlayer) {
    const st = stateOrPlayer && stateOrPlayer.player ? stateOrPlayer : null;
    const p = st ? st.player : stateOrPlayer;
    if (!p) return false;
    let suspended = false;
    try {
      suspended = typeof p.isAudioBlockedSuspended === 'function'
        ? !!p.isAudioBlockedSuspended()
        : !!(p.audioRenderer && p.audioRenderer.isBlockedSuspended && p.audioRenderer.isBlockedSuspended());
    } catch { suspended = false; }
    if (!suspended) { if (st) st.blockedSince = 0; return false; }
    if (safe(() => p.wasAudioContextActivated?.(), false)) { if (st) st.blockedSince = 0; return false; }
    if (st) {
      if (!st.blockedSince) st.blockedSince = Date.now();
      return Date.now() - st.blockedSince > 1200;
    }
    return false;
  }

  function updatePlayButton(state) {
    const r = state.refs;
    if (!r) return;
    const key = (state.isPlaying ? 'p' : 'r') + '|' + (state.ready ? 1 : 0) + '|' + (state.awaitingGesture ? 1 : 0);
    if (state._playBtnKey === key) return;
    state._playBtnKey = key;
    r.play.innerHTML = state.isPlaying ? ICON_PAUSE : ICON_PLAY;
    r.play.title = state.isPlaying ? 'Pause (Space)' : 'Play (Space)';
    r.play.setAttribute('aria-label', state.isPlaying ? 'Pause' : 'Play');
    r.bigPlay.hidden = state.isPlaying || !state.ready;
    if (r.soundHint) r.soundHint.hidden = !(state.awaitingGesture && !state.isPlaying && state.ready);
  }

  function updateVolumeUI(state) {
    const r = state.refs;
    if (!r) return;
    const p = state.player;
    const muted = safe(() => !!p?.getMuted?.(), false);
    const vol = state.seekWait?.volume ?? numberSafe(safe(() => p?.getVolume?.(), 1), 1);
    const quiet = muted || vol <= 0.001;
    r.mute.innerHTML = quiet ? ICON_MUTE : ICON_VOL;
    r.mute.title = quiet ? 'Unmute (M)' : 'Mute (M)';
    r.mute.setAttribute('aria-label', quiet ? 'Unmute' : 'Mute');
    r.volume.value = String(Math.round(Math.max(0, Math.min(1, vol)) * 100));
  }

  function updateTimeline(state, t, dur) {
    const r = state.refs;
    if (!r) return;
    state.lastTime = t;
    if (!dur || !Number.isFinite(dur) || dur <= 0) {
      r.seek.disabled = true;
      r.seek.value = '0';
      r.time.textContent = `${fmtTime(t)} / 0:00`;
      return;
    }
    r.seek.disabled = false;
    const frac = Math.max(0, Math.min(1, t / dur));
    if (!state.scrubbing) r.seek.value = String(Math.round(frac * 1000));
    r.time.textContent = `${fmtTime(state.scrubbing ? frac * dur : t)} / ${fmtTime(dur)}`;
  }

  function updateTick(state) {
    if (!state || state.destroyed || state !== active) return;
    const dur = getDuration(state);
    state.duration = dur;
    let t = getCurrentTime(state);
    if (state.pendingSeek != null) t = state.pendingSeek;
    updateTimeline(state, t, dur);
    // Keep the hidden Nextcloud <video> from being restarted by page shortcuts.
    try {
      if (state.video && !state.video.paused) state.video.pause();
    } catch { /* ignore */ }
    const playing = state.seekWait ? state.seekWait.play :
      isPlaying(state) || (state.mode === 'hybrid' && isPlayerPlaying(state) && !state.awaitingGesture);
    if (playing && isAudioBlocked(state)) {
      state.awaitingGesture = true;
      if (!state.audioBlockedLogged) {
        state.audioBlockedLogged = true;
        dbg('audioContext blocked by autoplay policy — paused, waiting for user gesture');
      }
      if (state.seekWait) return holdSeek(state);
      try { state.player.pause(); } catch (err) { dbg('pause blocked ERR', err); }
      if (state.mode === 'hybrid') {
        try { state.videoEl?.pause?.(); } catch (err) { dbg('pause native ERR', err); }
      }
      state.isPlaying = false;
      updatePlayButton(state);
      return;
    }
    if (playing) {
      state.awaitingGesture = false;
      state.audioBlockedLogged = false;
      if (!state.stereoForced) applyStereoDownmix(state);
    }
    if (state.mode === 'hybrid') {
      const now = Date.now();
      if (now - (state.lastAudioSync || 0) > 250) {
        state.lastAudioSync = now;
        if (playing) syncVideoToAudio(state);
      }
    }
    if (playing !== state.isPlaying) {
      state.isPlaying = playing;
      updatePlayButton(state);
      if (playing) scheduleHideControls(state);
      else showControlsNow(state);
    } else if (state.ready) {
      updatePlayButton(state);
    }
  }

  function refreshPlayState(state) {
    if (!state || state.destroyed || state !== active) return;
    state.isPlaying = state.seekWait?.play ?? isPlaying(state);
    updatePlayButton(state);
    if (state.isPlaying) scheduleHideControls(state);
    else showControlsNow(state);
  }

  function showControlsNow(state) {
    if (!state?.refs) return;
    state.refs.wrap.classList.remove('hide-controls');
    clearTimeout(state.hideTimer);
  }
  function scheduleHideControls(state) {
    if (!state?.refs) return;
    clearTimeout(state.hideTimer);
    if (!state.isPlaying) return;
    state.hideTimer = setTimeout(() => {
      if (state !== active || state.destroyed || !state.isPlaying || state.scrubbing) return;
      state.refs.wrap.classList.add('hide-controls');
    }, 2600);
  }

  function refreshTracks(state, silent = false) {
    if (!state || state.destroyed || state !== active) return;
    const p = state.player;
    const tracks = safe(() => p?.getAudioTracks?.(), []) || [];
    state.audioTracks = Array.isArray(tracks) ? tracks : [];
    const activeTrack = safe(() => p?.trackManager?.getActiveAudioTrack?.(), null);
    if (activeTrack) state.activeAudioId = activeTrack.id;
    else if (state.activeAudioId == null && state.audioTracks.length) state.activeAudioId = state.audioTracks[0].id;

    const sel = state.refs?.audio;
    if (sel) {
      if (state.audioTracks.length <= 1) {
        sel.hidden = true;
        if (sel.childElementCount) sel.innerHTML = '';
        state.audioSig = '';
      } else {
        sel.hidden = false;
        const sig = state.audioTracks.map(t => [t.id, t.language || t.lang || '', t.label || '', t.codec || '', t.channels || ''].join(':')).join('|');
        if (state.audioSig !== sig) {
          state.audioSig = sig;
          sel.innerHTML = '';
          state.audioTracks.forEach((t, i) => {
            const o = document.createElement('option');
            o.value = String(t.id);
            o.textContent = trackLabel(t, i);
            sel.appendChild(o);
          });
          if (!silent) dbg('audio tracks', state.audioTracks.map(trackBrief));
        }
        const showId = state.activeAudioId != null ? state.activeAudioId : state.audioTracks[0]?.id;
        if (showId != null) sel.value = String(showId);
      }
    }

    if (!state.prefApplied && state.audioTracks.length > 0) {
      state.prefApplied = true;
      if (state.audioTracks.length > 1) {
        const saved = String(gmGet(PREF_KEY, '') || '');
        if (saved) {
          const current = state.audioTracks.find(t => t.id === state.activeAudioId);
          if (!trackMatches(current, saved)) {
            const match = state.audioTracks.find(t => trackMatches(t, saved));
            if (match) {
              dbg('applying saved audio pref', saved, '-> track', match.id);
              chooseAudioTrack(state, match.id, false);
            }
          }
        }
      }
    }
  }

  function chooseAudioTrack(state, id, persist) {
    if (!state || state.destroyed || state !== active || !state.player) return;
    const track = state.audioTracks.find(t => t.id === id);
    let ok = false;
    try {
      ok = state.player.selectAudioTrack(id);
    } catch (err) {
      dbg('selectAudioTrack ERR', id, err);
      return;
    }
    dbg('selectAudioTrack', id, track ? trackLabel(track) : '', 'ok=' + ok);
    if (ok) {
      state.activeAudioId = id;
      if (state.refs?.audio) state.refs.audio.value = String(id);
      if (persist && track) {
        gmSet(PREF_KEY, track.language || track.label || String(track.id));
      }
      const selection = state.audioSelection = Symbol();
      let retries = 60;
      const finishSwitch = () => {
        if (state !== active || state.destroyed || state.audioSelection !== selection) return;
        // Movi configures the new decoder asynchronously and retains queued PCM.
        if (persist && state.player.audioDecoder?.configured === false && retries-- > 0) {
          setTimeout(finishSwitch, 25);
          return;
        }
        refreshTracks(state, true);
        applyStereoDownmix(state);
        if (persist && state.ready) {
          const ret = seekMovi(state, state.pendingSeek ?? getCurrentTime(state));
          ret?.catch?.(err => dbg('audio switch seek ERR', err));
        } else {
          syncVideoToAudio(state, true);
          kickSeekCompletion(state, getCurrentTime(state));
        }
      };
      setTimeout(finishSwitch, persist ? 0 : 300);
    }
  }

  function audioTimeOf(state) {
    const p = state?.player;
    const ar = safe(() => p?.audioRenderer, null);
    let t = safe(() => Number(ar?.getAudioClock?.()), NaN);
    if (!Number.isFinite(t) || t < 0) t = safe(() => Number(p?.getCurrentTime?.()), NaN);
    return Number.isFinite(t) && t >= 0 ? t : 0;
  }

  function kickSeekCompletion(state, target) {
    const p = state?.player;
    if (!p) return;
    const completion = state.seekCompletion = Symbol();
    const tryForce = () => {
      if (state.destroyed || state !== active || state.seekCompletion !== completion) return;
      const waiting = safe(() => !!p.waitingForVideoSync, false);
      if (!waiting) return;
      const startT = numberSafe(safe(() => Number(p.startTime), 0), 0);
      const ok = safe(() => (typeof p.notifySeekCompletion === 'function'
        ? p.notifySeekCompletion(target + startT, true)
        : false), false);
      dbg('force seek completion', { target: +Number(target).toFixed(2), ok, waiting });
    };
    setTimeout(tryForce, 120);
    setTimeout(tryForce, 500);
    setTimeout(tryForce, 1100);
  }

  function seekMovi(state, t) {
    const p = state?.player;
    if (!p) return null;
    let ret = null;
    try { ret = p.seek(t); } catch (err) { dbg('movi seek ERR', err); return null; }
    kickSeekCompletion(state, t);
    return ret;
  }

  function holdSeek(state, failed = false) {
    const wait = state.seekWait;
    wait.play = false;
    wait.failed = failed;
    clearInterval(wait.timer);
    const loading = state.refs.loading;
    loading.hidden = !failed;
    if (failed) loading.textContent = 'Playback failed. Press ▶ to retry.';
    safe(() => state.player.pause());
    state.videoEl.pause();
    refreshPlayState(state);
  }

  function checkSeek(state) {
    const wait = state.seekWait;
    if (!wait?.play || state.destroyed || state !== active) return;
    const elapsed = Date.now() - wait.start;
    const status = state.player.getState();
    // Error events have no seek ID. Only a terminal player state confirms failure.
    if (status === 'error' || elapsed >= 15000) return holdSeek(state, true);
    if (elapsed >= 500) state.refs.loading.hidden = false;
    const p = state.player;
    const v = state.videoEl;
    if (!wait.done || (!document.hidden && (wait.startingVideo || v.seeking || v.readyState < 3))) return;
    // Keep the audio clock stopped while the browser fetches the target frame.
    if (!wait.startedAudio) {
      wait.startedAudio = true;
      if (!isPlayerPlaying(state)) {
        try { p.play()?.catch(wait.fail); } catch (err) { wait.fail(err); }
        return;
      }
    }
    if (status !== 'playing' || !p.audioRenderer?.hasHealthyBuffer?.()) return;
    const clock = p.audioRenderer.getAudioClock();
    if (!Number.isFinite(clock) || clock < 0 || clock < wait.target - 0.35) return;
    // Establish the new audio position before allowing for time spent loading video.
    if (wait.audioReadyAt == null) {
      if (clock > wait.target + 0.35 || clock === wait.previousClock) return;
      wait.audioReadyAt = elapsed;
    }
    if (clock > wait.target + 0.35 + (elapsed - wait.audioReadyAt) / 1000 * (state.orig?.playbackRate || 1)) return;
    wait.startingVideo = true;
    const started = () => {
      if (state !== active || state.destroyed || state.seekWait !== wait || !wait.play) return;
      // play() can take seconds to settle. Recheck both clocks before opening audio.
      if (!document.hidden && (v.seeking || v.readyState < 3 || !p.audioRenderer.hasHealthyBuffer() ||
          Math.abs(v.currentTime - p.audioRenderer.getAudioClock()) > 0.15)) {
        wait.startingVideo = false;
        v.pause();
        return;
      }
      clearInterval(wait.timer);
      state.seekWait = null;
      state.pendingSeek = null;
      state.refs.loading.hidden = true;
      p.setVolume(wait.volume);
    };
    // Hidden tabs may stop presenting frames. Audio remains the master clock.
    if (document.hidden) return started();
    if (Math.abs(v.currentTime - clock) > 0.06) v.currentTime = clock;
    v.playbackRate = state.orig?.playbackRate || 1;
    state.videoRateAdj = 0;
    try {
      const result = v.play();
      if (result) result.then(started, wait.fail);
      else started();
    } catch (err) { wait.fail(err); }
  }

  function seekPlayback(state, target, play = state.seekWait?.play ??
    !!(state.starting || isPlaying(state) || isPlayerPlaying(state))) {
    if (state !== active || state.destroyed || !state.ready) return;
    const v = state.videoEl;
    clearInterval(state.seekWait?.timer);
    state.starting = null;
    state.pendingSeek = state.lastTime = target;
    updateTimeline(state, target, getDuration(state));
    if (!state.audioTracks.length) {
      state.seekWait = null;
      v.currentTime = target;
      seekMovi(state, target)?.catch?.(err => dbg('seek ERR', err));
      return;
    }
    const volume = state.seekWait?.volume ?? state.player.getVolume();
    const wait = state.seekWait = { target, play, volume, start: Date.now(), done: false };
    wait.previousClock = safe(() => state.player.audioRenderer?.getAudioClock?.());
    const current = () => state === active && !state.destroyed && state.seekWait === wait;
    const fail = wait.fail = err => {
      if (!current() || !wait.play) return;
      dbg('audio seek ERR', err);
      holdSeek(state, true);
    };
    state.refs.loading.hidden = true;
    state.refs.loading.textContent = 'Buffering audio…';
    // Movi drops audio if muted while the context is suspended. Keep decoding.
    state.player.setVolume(0);
    state.player.pause();
    v.pause();
    v.currentTime = target;
    refreshPlayState(state);
    if (play) wait.timer = setInterval(() => checkSeek(state), 50);
    const result = seekMovi(state, target);
    if (!result) return fail('seek failed');
    result.then(() => {
      if (!current() || !wait.play) return;
      wait.done = true;
      checkSeek(state);
    }, fail);
  }

  async function resumeAudioContext(p) {
    const ctx = safe(() => p?.audioRenderer?.audioContext, null);
    if (!ctx || ctx.state !== 'suspended') return;
    dbg('gesture — resuming AudioContext');
    const pr = safe(() => ctx.resume(), null);
    if (!pr || typeof pr.then !== 'function') return;
    await Promise.race([
      pr.then(() => dbg('gesture — AudioContext resumed', ctx.state))
        .catch((err) => dbg('AudioContext resume ERR', err)),
      new Promise((res) => setTimeout(() => { dbg('AudioContext resume timeout'); res(); }, 1200)),
    ]);
  }

  // Audio is the master clock in hybrid mode. Don't hard-seek Movi while it is
  // playing: in audioOnly mode, seeking waits for a video frame that never
  // arrives. Instead, keep the native <video> in step with Movi's audio clock.
  function syncVideoToAudio(state, force = false) {
    if (!state || state.destroyed || state !== active || state.mode !== 'hybrid') return;
    if (state.seekWait || state.starting || document.hidden) return;
    const v = state.videoEl;
    const p = state.player;
    if (!v || !p || state.awaitingGesture || !state.ready) return;
    if (v.seeking || v.readyState < 2) return;
    const pState = safe(() => p.getState?.(), '');
    if (pState === 'seeking' || pState === 'loading' || pState === 'buffering') return;
    const ar = safe(() => p.audioRenderer, null);
    if (!safe(() => ar?.hasHealthyBuffer?.(), true)) return;
    if (safe(() => ar?.isBlockedSuspended?.(), false)) return;
    const aTime = audioTimeOf(state);
    const vTime = numberSafe(v.currentTime, 0);
    const baseRate = numberSafe(state.orig?.playbackRate, 1) || 1;
    const diff = vTime - aTime;
    // On tab return even a healthy audio queue can report a stale clock.
    // Hold the picture until audio catches up instead of replaying frames.
    if (diff > (v.paused ? 0.06 : 0.35) && !v.ended && isPlayerPlaying(state)) {
      if (!v.paused) v.pause();
      return;
    }
    if (force || Math.abs(diff) > 0.35) {
      try { v.currentTime = Math.max(0, aTime); } catch (err) { dbg('align video ERR', err); }
      try { v.playbackRate = baseRate; } catch { /* ignore */ }
      state.videoRateAdj = 0;
      dbg('align video to audio', { video: +vTime.toFixed(3), audio: +aTime.toFixed(3), diff: +diff.toFixed(3), force: !!force });
    } else if (Math.abs(diff) > 0.06) {
      const want = diff > 0 ? 0.97 : 1.03;
      const rate = baseRate * want;
      if (Math.abs((state.videoRateAdj || baseRate) - rate) > 0.005) {
        try { v.playbackRate = rate; } catch { /* ignore */ }
        state.videoRateAdj = rate;
      }
    } else if (state.videoRateAdj && Math.abs(state.videoRateAdj - baseRate) > 0.001) {
      try { v.playbackRate = baseRate; } catch { /* ignore */ }
      state.videoRateAdj = 0;
    }
    if (!v.paused || v.ended || !isPlayerPlaying(state) || aTime <= 0) return;
    if (aTime - v.currentTime > 0.06) {
      try { v.currentTime = aTime; } catch { /* ignore */ }
    }
    const pr = safe(() => v.play(), null);
    if (pr && typeof pr.catch === 'function') pr.catch((err) => dbg('resume video ERR', err));
  }

  async function startHybridPlayback(state, userGesture = false) {
    if (!state || state.destroyed || state !== active || !state.ready || !state.player) return;
    const p = state.player;
    const v = state.mode === 'hybrid' ? state.videoEl : null;
    if (!v) {
      if (userGesture) await resumeAudioContext(p);
      await p.play();
      refreshPlayState(state);
      updateTick(state);
      return;
    }
    const start = state.starting = Symbol();
    const cancelled = () => state !== active || state.destroyed || state.starting !== start;
    state.awaitingGesture = false;
    state.audioBlockedLogged = false;
    state.blockedSince = 0;
    state.playWhenReady = false;
    state.gestureUnlockAt = Date.now();
    if (userGesture) await resumeAudioContext(p);
    if (cancelled()) return;
    try { v.pause(); } catch { /* ignore */ }
    const startTarget = numberSafe(safe(() => p.getCurrentTime?.(), 0), 0);
    kickSeekCompletion(state, startTarget);
    const pr = safe(() => p.play(), null);
    if (pr && typeof pr.catch === 'function') pr.catch((err) => dbg('audio play ERR', err));
    const t0 = Date.now();
    while (Date.now() - t0 < 2200) {
      if (cancelled()) return;
      if (isAudioBlocked(state)) break;
      const pState = safe(() => p.getState?.(), '');
      const healthy = safe(() => p.audioRenderer?.hasHealthyBuffer?.(), true);
      if (pState === 'playing' || isPlayerPlaying(state) || (pState !== 'seeking' && healthy)) {
        break;
      }
      await new Promise((res) => setTimeout(res, 80));
    }
    if (cancelled()) return;
    state.starting = null;
    if (isAudioBlocked(state)) {
      try { p.pause(); } catch { /* ignore */ }
      try { v.pause(); } catch { /* ignore */ }
      state.awaitingGesture = true;
      if (!state.audioBlockedLogged) {
        state.audioBlockedLogged = true;
        dbg('audioContext blocked by autoplay policy — paused, waiting for user gesture');
      }
      refreshPlayState(state);
      updateTick(state);
      return;
    }
    const aTime = audioTimeOf(state);
    try {
      if (aTime > 0.02) v.currentTime = Math.max(0, aTime - 0.05);
      else if (numberSafe(v.currentTime, 0) > 0.35) v.currentTime = 0;
      v.playbackRate = numberSafe(state.orig?.playbackRate, 1) || 1;
    } catch (err) { dbg('initial align ERR', err); }
    const prV = safe(() => v.play(), null);
    if (prV && typeof prV.catch === 'function') prV.catch((err) => dbg('native play ERR', err));
    dbg('hybrid playback start', {
      audioStarted: isPlayerPlaying(state),
      audioState: safe(() => p.getState?.()),
      audioTime: +audioTimeOf(state).toFixed(3),
      videoTime: +numberSafe(v.currentTime, 0).toFixed(3),
      userGesture: !!userGesture,
    });
    state.videoRateAdj = 0;
    refreshPlayState(state);
    updateTick(state);
  }

  function applyStereoDownmix(state) {
    if (!state || state.destroyed || state !== active || !state.player) return;
    const p = state.player;
    try {
      const dec = safe(() => p.audioDecoder, null);
      const ar = safe(() => p.audioRenderer, null);
      if (dec && typeof dec.setDownmix === 'function') dec.setDownmix(true);
      if (ar && typeof ar.setOutputChannelCount === 'function') ar.setOutputChannelCount(2);
      const changed = !state.stereoForced || state.stereoForcedTrack !== state.activeAudioId;
      state.stereoForced = true;
      state.stereoForcedTrack = state.activeAudioId;
      if (changed) {
        const info = state.audioTracks.find(t => t.id === state.activeAudioId);
        state.activeAudioChannels = info?.channels;
        dbg('audio forced stereo downmix', { track: state.activeAudioId, sourceChannels: info?.channels, maxChannels: safe(() => ar?.getMaxChannelCount?.(), 'n/a') });
      }
    } catch (err) { dbg('force stereo ERR', err); }
  }

  function updateFullscreenButton(state) {
    if (!state?.refs) return;
    const fs = !!safe(() => document.fullscreenElement === state.host, false);
    state.refs.fs.innerHTML = fs ? ICON_FS_EXIT : ICON_FS;
    state.refs.fs.title = fs ? 'Exit fullscreen' : 'Fullscreen (F)';
    state.refs.fs.setAttribute('aria-label', fs ? 'Exit fullscreen' : 'Fullscreen');
  }

  async function togglePlay(state) {
    if (!state || state.destroyed || state !== active || !state.player) return;
    const p = state.player;
    const v = state.mode === 'hybrid' ? state.videoEl : null;
    if (!state.ready) {
      state.playWhenReady = !state.playWhenReady;
      dbg('toggle before ready -> playWhenReady', state.playWhenReady);
      return;
    }
    if (state.seekWait) {
      if (state.seekWait.play) holdSeek(state);
      else {
        state.awaitingGesture = false;
        state.blockedSince = 0;
        void resumeAudioContext(p);
        seekPlayback(state, state.seekWait.target, true);
      }
      return;
    }
    if (state.starting || state.isPlaying || isPlaying(state) || isPlayerPlaying(state)) {
      state.starting = null;
      state.playWhenReady = false;
      try { p.pause(); } catch (err) { dbg('pause ERR', err); }
      if (v) {
        try { v.pause(); } catch (err) { dbg('pause native ERR', err); }
        try { v.playbackRate = numberSafe(state.orig?.playbackRate, 1) || 1; } catch { /* ignore */ }
      }
      state.videoRateAdj = 0;
      refreshPlayState(state);
      updateTick(state);
      return;
    }
    try {
      const dur = getDuration(state);
      const t = getCurrentTime(state);
      if (dur > 0 && t >= dur - 0.15) {
        state.pendingSeek = 0;
        if (v) { try { v.currentTime = 0; } catch { /* ignore */ } }
        seekMovi(state, 0);
      }
      if (v) {
        await startHybridPlayback(state, true);
      } else {
        state.awaitingGesture = false;
        state.audioBlockedLogged = false;
        state.blockedSince = 0;
        await resumeAudioContext(p);
        if (state !== active || state.destroyed) return;
        await p.play();
      }
    } catch (err) {
      dbg('play ERR', err);
      state.lastError = err;
    }
    if (state === active && !state.destroyed) {
      refreshPlayState(state);
      updateTick(state);
    }
  }

  async function attemptAutoplay(state) {
    if (!state || state.destroyed || state !== active || !state.ready) return;
    try {
      if (state.mode === 'hybrid') {
        await startHybridPlayback(state, false);
      } else {
        await state.player.play();
      }
    } catch (err) {
      dbg('autoplay play blocked/failed', err);
    }
    if (state === active && !state.destroyed) {
      refreshPlayState(state);
      updateTick(state);
      setTimeout(() => {
        if (state !== active || state.destroyed) return;
        const ar = safe(() => state.player?.audioRenderer, null);
        dbg('audio policy after autoplay', {
          blocked: isAudioBlocked(state),
          everActivated: safe(() => state.player?.wasAudioContextActivated?.(), 'n/a'),
          startRefused: safe(() => state.player?.isAudioStartRefused?.(), 'n/a'),
          ctx: safe(() => ar?.audioContext?.state, 'n/a'),
          dropping: safe(() => ar?.isDroppingAudio?.(), 'n/a'),
          userAct: safe(() => navigator.userActivation ? navigator.userActivation.hasBeenActive : 'n/a', 'n/a'),
        });
      }, 600);
    }
  }

  function teardown(state, opts = {}) {
    if (!state || state.destroyed) return;
    state.destroyed = true;
    if (active === state) active = null;
    clearInterval(state.tickTimer);
    clearInterval(state.seekWait?.timer);
    clearTimeout(state.hideTimer);
    for (const un of state.unsubs || []) {
      try { if (typeof un === 'function') un(); } catch { /* ignore */ }
    }
    try { state.player?.pause?.(); } catch { /* ignore */ }
    try { state.player?.removeAllListeners?.(); } catch { /* ignore */ }
    try {
      const ret = state.player?.destroy?.();
      if (ret && typeof ret.catch === 'function') ret.catch(() => {});
    } catch (err) { dbg('destroy ERR', err); }
    try {
      if (state.videoEl) {
        state.videoEl.pause?.();
        state.videoEl.removeAttribute?.('src');
        state.videoEl.load?.();
      }
    } catch { /* ignore */ }
    try { state.host?.remove(); } catch { /* ignore */ }
    try { state.fileEl?.classList.remove('nc-movi-active'); } catch { /* ignore */ }
    try { state.wrapperEl?.classList.remove('nc-movi-wrapper'); } catch { /* ignore */ }
    try {
      if (state.video) {
        state.video.muted = state.origMuted;
        state.video.volume = state.origVolume;
        if (opts.resumeVideo && state.video.isConnected) {
          if (Number.isFinite(opts.resumeTime) && opts.resumeTime > 0.25) {
            try { state.video.currentTime = opts.resumeTime; } catch { /* ignore */ }
          }
          const pr = state.video.play();
          if (pr && typeof pr.catch === 'function') pr.catch(() => {});
        }
      }
    } catch { /* ignore */ }
    dbg('teardown', state.src ? state.src.slice(-100) : '', opts.resumeVideo ? '(resume native)' : '');
  }

  function failPlayer(state, err) {
    if (!state || state.destroyed) return;
    state.lastError = err;
    dbg('fallback to native player:', err);
    try { if (state.video?.dataset) state.video.dataset.ncMoviFailed = state.src; } catch { /* ignore */ }
    const resume = !!(state.shouldAutoplay || state.wasPlaying);
    const resumeTime = state.pendingSeek != null ? state.pendingSeek : (state.lastTime || 0);
    teardown(state, { resumeVideo: resume, resumeTime });
    showToast('Movi could not play this file. Switching to the Nextcloud player.');
  }

  function showToast(message) {
    try {
      const t = document.createElement('div');
      t.textContent = message;
      t.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483646;background:rgba(20,24,32,.95);color:#fff;padding:10px 14px;border:1px solid #3b4a63;border-radius:8px;font:13px system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.5);pointer-events:none;';
      document.documentElement.appendChild(t);
      setTimeout(() => t.remove(), 4500);
    } catch { /* ignore */ }
  }

  function waitNativeMetadata(videoEl, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (!videoEl) { reject(new Error('native video element missing')); return; }
      if (videoEl.readyState >= 1 && videoEl.videoWidth > 0) { resolve(); return; }
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        videoEl.removeEventListener('loadedmetadata', onMeta);
        videoEl.removeEventListener('error', onErr);
        if (err) reject(err); else resolve();
      };
      const onMeta = () => {
        if (!videoEl.videoWidth) finish(new Error('native video has no video dimensions'));
        else finish();
      };
      const onErr = () => {
        const e = videoEl.error;
        finish(new Error('native video error ' + (e ? e.code + ' ' + (e.message || '') : 'unknown')));
      };
      const timer = setTimeout(() => finish(new Error('native video metadata timeout')), timeoutMs);
      videoEl.addEventListener('loadedmetadata', onMeta);
      videoEl.addEventListener('error', onErr);
    });
  }

  function initPlayer(video, src) {
    if (active) teardown(active);
    const fileEl = safe(() => video.closest('.viewer__file'), null) ||
      safe(() => video.closest('.viewer__file-wrapper'), null) ||
      safe(() => video.closest('#viewer'), null);
    if (!fileEl) return;
    const wrapperEl = safe(() => fileEl.closest('.viewer__file-wrapper'), null) || fileEl.parentElement || null;
    const orig = {
      muted: safe(() => !!video.muted, false),
      volume: numberSafe(safe(() => video.volume, 1), 1),
      playbackRate: numberSafe(safe(() => video.playbackRate, 1), 1),
      currentTime: numberSafe(safe(() => video.currentTime, 0), 0),
      wasPlaying: safe(() => !video.paused && !video.ended, false),
      autoplay: safe(() => !!(video.hasAttribute && video.hasAttribute('autoplay')), false),
    };
    const shouldAutoplay = orig.wasPlaying || orig.autoplay;

    const state = {
      video, src, fileEl, wrapperEl,
      orig,
      origMuted: orig.muted,
      origVolume: orig.volume,
      wasPlaying: orig.wasPlaying,
      shouldAutoplay,
      mode: 'hybrid',
      host: null, shadow: null, player: null, refs: null, videoEl: null,
      ready: false, destroyed: false, isPlaying: false, lastAudioSync: 0, blockedSince: 0, videoRateAdj: 0, playWhenReady: false,
      lastTime: orig.currentTime || 0, duration: 0,
      pendingSeek: null, scrubbing: false,
      audioTracks: [], activeAudioId: null, audioSig: '', prefApplied: false,
      awaitingGesture: false, audioBlockedLogged: false, stereoForced: false, stereoForcedTrack: null, activeAudioChannels: null,
      lastError: null, unsubs: [],
      tickTimer: null, hideTimer: null,
      failed: false,
    };
    active = state;
    dbg('init player', src, {
      startTime: orig.currentTime, wasPlaying: orig.wasPlaying, autoplay: orig.autoplay,
      muted: orig.muted, volume: orig.volume, fileEl: fileEl.className,
    });

    try {
      if (!video.paused) video.pause();
      video.muted = true;
      fileEl.classList.add('nc-movi-active');
      if (wrapperEl?.classList) wrapperEl.classList.add('nc-movi-wrapper');

      const host = document.createElement('div');
      host.className = 'nc-movi-host';
      host.setAttribute('tabindex', '0');
      host.setAttribute('aria-label', 'Movi player');
      host.setAttribute('data-nc-movi', VERSION);
      host.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;z-index:20;background:#000;outline:none;';
      state.host = host;
      fileEl.appendChild(host);
      const shadow = host.attachShadow({ mode: 'open' });
      state.shadow = shadow;
      shadow.innerHTML = `<style>${PLAYER_CSS}</style>${PLAYER_HTML}`;

      const refs = {
        wrap: shadow.getElementById('wrap'),
        stage: shadow.getElementById('stage'),
        videoEl: shadow.getElementById('videoEl'),
        bigPlay: shadow.getElementById('bigplay'),
        soundHint: shadow.getElementById('soundhint'),
        loading: shadow.getElementById('loading'),
        play: shadow.getElementById('play'),
        seek: shadow.getElementById('seek'),
        time: shadow.getElementById('time'),
        mute: shadow.getElementById('mute'),
        volume: shadow.getElementById('volume'),
        audio: shadow.getElementById('audio'),
        fs: shadow.getElementById('fs'),
      };
      state.refs = refs;
      const videoEl = refs.videoEl;
      state.videoEl = videoEl;
      try {
        videoEl.muted = true;
        videoEl.playsInline = true;
        videoEl.preload = 'auto';
        videoEl.src = src;
        videoEl.load();
      } catch (err) { dbg('native video init ERR', err); }

      const player = new MoviLib.MoviPlayer({
        source: { type: 'url', url: src },
        audioOnly: true,
        cache: { type: 'lru', maxSizeMB: 128 },
        enablePreviews: false,
      });
      state.player = player;
      player.setBackgroundPlay?.(true);

      const eventNames = [
        'stateChange', 'timeUpdate', 'durationChange', 'tracksChange', 'error',
        'seeking', 'seeked', 'ended', 'linearmode', 'autoplaymuted', 'loadStart', 'loadEnd',
      ];
      for (const ev of eventNames) {
        try {
          const un = player.on(ev, (data) => {
            if (state.destroyed || state !== active) return;
            if (ev === 'timeUpdate') {
              if (state.mode === 'hybrid') return; // timeline driven by native video + 250ms tick
              if (!state.scrubbing) updateTick(state);
              return;
            }
            if (ev === 'tracksChange' || ev === 'loadEnd') {
              refreshTracks(state);
              updateTick(state);
              return;
            }
            if (ev === 'stateChange') {
              dbg('EVENT stateChange', stringifyArg(data));
              refreshPlayState(state);
              updateTick(state);
              return;
            }
            if (ev === 'durationChange') {
              state.duration = getDuration(state);
              updateTick(state);
              return;
            }
            if (ev === 'error') {
              state.lastError = data instanceof Error ? data : new Error(stringifyArg(data));
              dbg('PLAYER ERROR', data);
              return;
            }
            if (ev === 'seeked') {
              state.pendingSeek = null;
              updateTick(state);
              dbg('EVENT seeked', stringifyArg(data));
              return;
            }
            dbg('EVENT', ev, stringifyArg(data));
            if (ev === 'ended') {
              state.pendingSeek = null;
              refreshPlayState(state);
              updateTick(state);
            }
          });
          if (typeof un === 'function') state.unsubs.push(un);
        } catch (err) {
          dbg('player.on failed', ev, err);
        }
      }

      // ---- Native video events (always muted; all sound comes from Movi) ----
      const onNative = (ev, fn) => {
        try {
          videoEl.addEventListener(ev, fn);
          state.unsubs.push(() => videoEl.removeEventListener(ev, fn));
        } catch (err) { dbg('native listener failed', ev, err); }
      };
      onNative('loadedmetadata', () => {
        if (state.destroyed) return;
        dbg('native metadata', { w: videoEl.videoWidth, h: videoEl.videoHeight, dur: videoEl.duration, readyState: videoEl.readyState });
        updateTick(state);
      });
      onNative('durationchange', () => { if (!state.destroyed) { state.duration = getDuration(state); updateTick(state); } });
      onNative('timeupdate', () => { if (!state.destroyed && !state.scrubbing) updateTick(state); });
      onNative('play', () => {
        if (state.destroyed) return;
        state.awaitingGesture = false;
        state.audioBlockedLogged = false;
        refreshPlayState(state);
      });
      onNative('pause', () => {
        if (state.destroyed || state.seekWait || !videoEl.paused) return;
        state.isPlaying = false;
        updatePlayButton(state);
        showControlsNow(state);
      });
      onNative('waiting', () => {
        if (state.destroyed) return;
        // Audio keeps playing from Movi's buffer; video catches up on 'playing'.
        dbg('native waiting', { video: +numberSafe(videoEl.currentTime, 0).toFixed(2), audioPlaying: isPlayerPlaying(state), seeking: videoEl.seeking });
      });
      onNative('playing', () => {
        if (state.destroyed) return;
        dbg('native playing');
        if (state.seekWait || state.awaitingGesture || !state.ready || state.starting || document.hidden) return;
        if (state.videoEl?.paused) return;
        syncVideoToAudio(state, false);
        if (!isPlayerPlaying(state) && !isAudioBlocked(state)) {
          const pr = state.player?.play?.();
          if (pr && typeof pr.catch === 'function') pr.catch((err) => dbg('resume audio after wait ERR', err));
        }
        refreshPlayState(state);
      });
      onNative('seeking', () => { if (!state.destroyed) updateTick(state); });
      onNative('seeked', () => { if (!state.destroyed) { state.pendingSeek = null; updateTick(state); } });
      onNative('ended', () => {
        if (state.destroyed) return;
        dbg('native ended');
        state.pendingSeek = null;
        try { state.player?.pause?.(); } catch { /* ignore */ }
        refreshPlayState(state);
        updateTick(state);
      });
      onNative('error', () => {
        if (state.destroyed) return;
        const e = videoEl.error;
        const err = new Error('native video error ' + (e ? e.code + ' ' + (e.message || '') : 'unknown'));
        dbg('NATIVE VIDEO ERROR', err.message);
        failPlayer(state, err);
      });

      // ---- UI events ----
      refs.play.addEventListener('click', () => togglePlay(state));
      refs.bigPlay.addEventListener('click', () => togglePlay(state));
      refs.stage.addEventListener('click', () => {
        try { host.focus({ preventScroll: true }); } catch { try { host.focus(); } catch { /* ignore */ } }
        togglePlay(state);
      });

      refs.mute.addEventListener('click', () => {
        const muted = safe(() => !!state.player.getMuted(), false);
        try { state.player.setMuted(!muted); } catch (err) { dbg('mute ERR', err); }
        updateVolumeUI(state);
      });
      refs.volume.addEventListener('input', () => {
        const v = Math.max(0, Math.min(1, Number(refs.volume.value) / 100));
        try {
          if (state.seekWait) state.seekWait.volume = v;
          else state.player.setVolume(v);
          if (v > 0 && state.player.getMuted()) state.player.setMuted(false);
        } catch (err) { dbg('volume ERR', err); }
        updateVolumeUI(state);
      });

      refs.seek.addEventListener('pointerdown', () => { state.scrubbing = true; });
      refs.seek.addEventListener('input', () => {
        state.scrubbing = true;
        const dur = getDuration(state);
        if (dur > 0) {
          const t = (Number(refs.seek.value) / 1000) * dur;
          refs.time.textContent = `${fmtTime(t)} / ${fmtTime(dur)}`;
        }
        showControlsNow(state);
      });
      const commitSeek = () => {
        const dur = getDuration(state);
        if (!(dur > 0)) { state.scrubbing = false; return; }
        const t = Math.max(0, Math.min(dur - 0.05, (Number(refs.seek.value) / 1000) * dur));
        state.scrubbing = false;
        seekPlayback(state, t);
        showControlsNow(state);
      };
      refs.seek.addEventListener('change', commitSeek);
      refs.seek.addEventListener('pointerup', () => { /* change normally follows; no-op */ });
      refs.seek.addEventListener('touchstart', () => { state.scrubbing = true; }, { passive: true });
      const endScrub = () => { setTimeout(() => { if (!state.destroyed) state.scrubbing = false; }, 0); };
      refs.seek.addEventListener('pointercancel', endScrub);
      refs.seek.addEventListener('touchend', endScrub, { passive: true });
      refs.seek.addEventListener('blur', () => { state.scrubbing = false; });

      refs.audio.addEventListener('change', () => {
        const id = Number(refs.audio.value);
        if (!Number.isFinite(id)) return;
        state.prefApplied = true;
        chooseAudioTrack(state, id, true);
      });

      refs.fs.addEventListener('click', () => {
        try {
          if (document.fullscreenElement === host) {
            const pr = document.exitFullscreen();
            if (pr && typeof pr.catch === 'function') pr.catch((err) => dbg('exitFullscreen ERR', err));
          } else {
            const pr = host.requestFullscreen();
            if (pr && typeof pr.catch === 'function') pr.catch((err) => dbg('requestFullscreen ERR', err));
          }
        } catch (err) { dbg('fullscreen ERR', err); }
      });

      // Keyboard shortcuts while our host or controls have focus
      host.addEventListener('keydown', (e) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
        const target = path && path[0];
        const tag = target && target.tagName ? String(target.tagName).toLowerCase() : '';
        const formControl = tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button';
        const key = e.key;
        if (key === 'Escape') return; // leave Escape alone so Nextcloud can close the viewer
        if (formControl) {
          // Let our controls handle their own keys without Nextcloud's global
          // shortcuts getting in the way. Don't preventDefault here so native
          // button, range and select behaviour still works.
          if ([' ', 'Enter', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) e.stopPropagation();
          return;
        }
        const lower = String(key).toLowerCase();
        if (key === ' ' || lower === 'k') {
          e.preventDefault(); e.stopPropagation(); togglePlay(state);
        } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
          e.preventDefault(); e.stopPropagation();
          if (!state.ready) return;
          const dur = getDuration(state);
          if (!(dur > 0)) return;
          const delta = key === 'ArrowRight' ? 5 : -5;
          const current = state.seekWait?.target ?? getCurrentTime(state);
          seekPlayback(state, Math.max(0, Math.min(dur - 0.05, current + delta)));
          showControlsNow(state);
        } else if (key === 'ArrowUp' || key === 'ArrowDown') {
          e.preventDefault(); e.stopPropagation();
          if (!state.ready) return;
          const cur = state.seekWait?.volume ?? numberSafe(safe(() => state.player.getVolume(), 1), 1);
          const next = Math.max(0, Math.min(1, cur + (key === 'ArrowUp' ? 0.05 : -0.05)));
          try {
            if (state.seekWait) state.seekWait.volume = next;
            else state.player.setVolume(next);
            if (next > 0 && state.player.getMuted()) state.player.setMuted(false);
          } catch (err) { dbg('volume key ERR', err); }
          updateVolumeUI(state);
          showControlsNow(state);
        } else if (lower === 'm') {
          e.preventDefault(); e.stopPropagation();
          const muted = safe(() => !!state.player.getMuted(), false);
          try { state.player.setMuted(!muted); } catch (err) { dbg('mute key ERR', err); }
          updateVolumeUI(state);
        } else if (lower === 'f') {
          e.preventDefault(); e.stopPropagation();
          refs.fs.click();
        }
      });

      const onActivity = () => showControlsNow(state);
      host.addEventListener('pointermove', onActivity, { passive: true });
      host.addEventListener('pointerdown', (e) => {
        showControlsNow(state);
        // Firefox may keep Movi's AudioContext suspended until a real gesture.
        // Resume it right here so the play() that follows actually has sound.
        try {
          const ctx = state.player?.audioRenderer?.audioContext;
          if (ctx && ctx.state === 'suspended' && state.player.getMuted?.() === false) {
            const pr = ctx.resume();
            if (pr && typeof pr.catch === 'function') pr.catch(() => {});
          }
        } catch { /* ignore */ }
      }, { passive: true, capture: true });
      host.addEventListener('pointerleave', () => {
        if (state.isPlaying) scheduleHideControls(state);
      });

      // The fullscreen button sits inside the host, so its clicks bubble here too.
      host.addEventListener('fullscreenchange', () => updateFullscreenButton(state));

      updatePlayButton(state);
      updateVolumeUI(state);

      // Start at the original volume but never muted. Nextcloud mutes its own
      // video for autoplay, and inheriting that would leave us with no sound.
      try {
        state.player.setVolume(orig.volume);
        state.player.setMuted(false);
      } catch (err) { dbg('initial volume ERR', err); }

      state.tickTimer = setInterval(() => {
        if (state === active && !state.destroyed) updateTick(state);
      }, 250);

      // ---- Initial load ----
      (async () => {
        try {
          const nativeReady = waitNativeMetadata(videoEl);
          const moviReady = state.player.load();
          const [nativeRes, moviRes] = await Promise.allSettled([nativeReady, moviReady]);
          if (state.destroyed || state !== active) return;
          if (nativeRes.status === 'rejected') throw nativeRes.reason;
          if (moviRes.status === 'rejected') throw moviRes.reason;
          state.ready = true;
          refs.loading.hidden = true;
          try {
            state.player.setVolume(orig.volume);
            state.player.setMuted(false);
          } catch (err) { dbg('post-load volume ERR', err); }
          if (orig.playbackRate && orig.playbackRate !== 1) {
            try { videoEl.playbackRate = orig.playbackRate; } catch { /* ignore */ }
            try { state.player.setPlaybackRate(orig.playbackRate); } catch (err) { dbg('rate ERR', err); }
          }
          state.duration = getDuration(state);
          refreshTracks(state);
          applyStereoDownmix(state);
          updateVolumeUI(state);
          if (orig.currentTime > 0.25) {
            state.pendingSeek = orig.currentTime;
            state.lastTime = orig.currentTime;
            updateTick(state);
            try { videoEl.currentTime = orig.currentTime; } catch { /* ignore */ }
            seekMovi(state, orig.currentTime);
          }
          updateTick(state);
          refreshPlayState(state);
          dbg('LOADED', {
            mode: state.mode,
            audioState: safe(() => state.player.getState()),
            duration: getDuration(state),
            videoTracks: safe(() => state.player.getVideoTracks()?.length),
            audioTracks: state.audioTracks.length,
            native: videoEl.videoWidth + 'x' + videoEl.videoHeight,
            nativeDuration: videoEl.duration,
            auto: shouldAutoplay,
          });
          try { host.focus({ preventScroll: true }); } catch { /* ignore */ }
          if (shouldAutoplay || state.playWhenReady) attemptAutoplay(state);
        } catch (err) {
          if (state.destroyed || state !== active) return;
          failPlayer(state, err);
        }
      })();
    } catch (err) {
      dbg('INIT FAILED', err);
      failPlayer(state, err);
    }
  }

  // ---------------------------------------------------------------------------
  // Viewer detection / sync
  // ---------------------------------------------------------------------------
  function sync() {
    const root = document.querySelector('#viewer') || document.querySelector('.modal-mask');
    if (!root) {
      if (active) teardown(active);
      return;
    }
    let videos = [];
    try {
      videos = Array.from(root.querySelectorAll('.viewer__file--active video'));
      if (!videos.length) videos = Array.from(root.querySelectorAll('video'));
    } catch { videos = []; }
    let candidate = null;
    for (const video of videos) {
      if (!video || !video.isConnected) continue;
      if (safe(() => !!video.closest('[data-movi-ignore]'), false)) continue;
      const src = sourceOf(video);
      if (!src) continue;
      candidate = { video, src };
      break;
    }
    if (!candidate) {
      if (active) teardown(active);
      return;
    }
    if (active) {
      if (active.video === candidate.video && active.src === candidate.src &&
          active.host && active.host.isConnected) {
        return;
      }
      teardown(active);
    }
    if (candidate.video.dataset && candidate.video.dataset.ncMoviFailed === candidate.src) {
      return;
    }
    initPlayer(candidate.video, candidate.src);
  }

  let syncTimer = null;
  function scheduleSync() {
    if (syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      sync();
    }, 80);
  }

  try {
    const observer = new MutationObserver(() => scheduleSync());
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src'],
    });
  } catch (err) { dbg('MutationObserver ERR', err); }

  document.addEventListener('fullscreenchange', () => {
    if (active) updateFullscreenButton(active);
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && active && isPlayerPlaying(active)) syncVideoToAudio(active);
  });

  // Safety net for when Nextcloud only toggles classes (for example the active slide).
  setInterval(() => {
    if (active) {
      if (!active.host || !active.host.isConnected) scheduleSync();
    } else if (document.querySelector('#viewer video') || document.querySelector('.modal-mask video')) {
      scheduleSync();
    }
  }, 1000);

  sync();
})();
