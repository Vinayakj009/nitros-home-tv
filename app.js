// TV Remote PWA: talks straight to a Samsung Tizen TV from the browser.
// Keys go over wss://<tv>:8002/api/v2/channels/samsung.remote.control (token auth).
// No backend. Settings and the pairing token live in localStorage on this device only.
'use strict';

const $ = (s) => document.querySelector(s);
const DEFAULT_NAME = 'TV Remote PWA';

// ---------- settings ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem('tvr.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('tvr.' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('tvr.' + k); } catch {} },
};
const cfg = {
  get ip() { return store.get('ip', ''); },
  get name() { return store.get('name', '') || DEFAULT_NAME; },
  get wake() { return store.get('wake', true); },
  get haptic() { return store.get('haptic', true); },
  tokenKey() { return 'token:' + this.ip + ':' + this.name; },
  get token() { return store.get(this.tokenKey(), ''); },
  set token(t) { t ? store.set(this.tokenKey(), t) : store.del(this.tokenKey()); },
};

const b64 = (s) => btoa(unescape(encodeURIComponent(s)));
const validIp = (ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ip.split('.').every((n) => +n <= 255);

// ---------- status UI ----------
function setStatus(kind, text) {
  $('#dot').className = 'dot ' + (kind || '');
  $('#statusText').textContent = text;
  document.body.classList.toggle('disconnected', kind !== 'on');
}
let toastTimer;
function toast(text) {
  const t = $('#toast');
  t.textContent = text; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 5000);
}
function setupMsg(text, kind) {
  const m = $('#setupMsg');
  m.textContent = text || '';
  m.className = 'msg ' + (kind || '');
}

// ---------- TV connection ----------
const tv = {
  ws: null,
  ready: null,

  url(withToken) {
    let u = `wss://${cfg.ip}:8002/api/v2/channels/samsung.remote.control?name=${encodeURIComponent(b64(cfg.name))}`;
    if (withToken && cfg.token) u += `&token=${encodeURIComponent(cfg.token)}`;
    return u;
  },

  close() {
    if (this.ws) { try { this.ws.onclose = null; this.ws.close(); } catch {} }
    this.ws = null; this.ready = null;
  },

  // Opens (or reuses) the socket. Resolves when the TV sends ms.channel.connect.
  // pairing=true allows the 30 s Allow/Deny prompt on the TV.
  connect({ pairing = false } = {}) {
    if (!validIp(cfg.ip)) return Promise.reject(new Error('Set the TV IP address first.'));
    if (!pairing && !cfg.token) return Promise.reject(new Error('Not paired yet. Open settings and press Pair.'));
    if (this.ready && this.ws && this.ws.readyState === WebSocket.OPEN) return this.ready;
    this.close();

    setStatus('busy', pairing ? 'Waiting for Allow on the TV…' : 'Connecting…');
    this.ready = new Promise((resolve, reject) => {
      const started = Date.now();
      let opened = false, settled = false;
      let ws;
      try { ws = new WebSocket(this.url(true)); } catch (e) { reject(e); return; }
      this.ws = ws;

      const done = (err) => {
        if (settled) return; settled = true;
        clearTimeout(timer);
        if (err) {
          if (this.ws === ws) this.close();
          setStatus('off', 'Not connected');
          reject(err);
        } else {
          setStatus('on', 'Connected');
          resolve(ws);
        }
      };
      const timer = setTimeout(() => done(new Error(pairing
        ? 'The TV did not answer. If no prompt appeared, turn the TV off and on, or change the name under Advanced, and pair again.'
        : 'The TV did not answer. Is it on?')), pairing ? 40000 : 8000);

      ws.onopen = () => { opened = true; };
      ws.onmessage = (e) => {
        let msg; try { msg = JSON.parse(e.data); } catch { return; }
        if (msg.event === 'ms.channel.connect') {
          const token = msg.data && msg.data.token;
          if (token) cfg.token = String(token);
          done();
        } else if (msg.event === 'ms.channel.unauthorized') {
          cfg.token = '';
          done(new Error('The TV refused this remote. On the TV: Settings > General > External Device Manager > Device Connection Manager > Device List, remove or allow it, then pair again.'));
        } else if (msg.event === 'ms.channel.timeOut') {
          done(new Error('Nobody pressed Allow on the TV in time. Press Pair and try again.'));
        }
      };
      ws.onerror = () => {};
      ws.onclose = (e) => {
        if (this.ws === ws) { this.ws = null; this.ready = null; }
        if (!settled) {
          // Closed before the TV said anything. With no TLS handshake (cert not accepted)
          // this happens within a few hundred ms and the browser gives no detail.
          const quick = Date.now() - started < 3000 && !opened;
          done(new Error(quick
            ? 'Could not open a secure connection to the TV. Accept the TV certificate (step 1 in settings) and check the TV is on.'
            : `The TV closed the connection (code ${e.code}).`));
        } else {
          setStatus('off', 'Disconnected');
        }
      };
    });
    this.ready.catch(() => {});
    return this.ready;
  },

  async sendKey(key, cmd = 'Click') {
    const ws = await this.connect();
    ws.send(JSON.stringify({
      method: 'ms.remote.control',
      params: { Cmd: cmd, DataOfCmd: key, Option: 'false', TypeOfRemote: 'SendRemoteKey' },
    }));
  },
};

// ---------- buttons ----------
async function press(key) {
  if (cfg.haptic && navigator.vibrate) navigator.vibrate(12);
  try { await tv.sendKey(key); }
  catch (e) { toast(e.message); stopRepeat(); }
}

let repeatDelay, repeatTimer, repeatBtn;
function stopRepeat() {
  clearTimeout(repeatDelay); clearInterval(repeatTimer);
  if (repeatBtn) repeatBtn.classList.remove('pressed');
  repeatBtn = null;
}
document.querySelectorAll('.key[data-key]').forEach((btn) => {
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    stopRepeat();
    repeatBtn = btn; btn.classList.add('pressed');
    press(btn.dataset.key);
    if (btn.hasAttribute('data-repeat')) {
      repeatDelay = setTimeout(() => { repeatTimer = setInterval(() => press(btn.dataset.key), 160); }, 450);
    }
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => btn.addEventListener(ev, stopRepeat));
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
});

// Keyboard (desktop): arrows, Enter, Backspace/Esc = Back, H = Home, P = Play, K = Pause.
const keyMap = { ArrowUp: 'KEY_UP', ArrowDown: 'KEY_DOWN', ArrowLeft: 'KEY_LEFT', ArrowRight: 'KEY_RIGHT',
  Enter: 'KEY_ENTER', Backspace: 'KEY_RETURN', Escape: 'KEY_RETURN', h: 'KEY_HOME', p: 'KEY_PLAY', k: 'KEY_PAUSE' };
document.addEventListener('keydown', (e) => {
  if ($('#setup').open || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = keyMap[e.key];
  if (k) { e.preventDefault(); press(k); }
});

// ---------- screen wake lock ----------
let wakeLock = null;
async function updateWakeLock() {
  const want = cfg.wake && document.visibilityState === 'visible';
  if (!('wakeLock' in navigator)) { $('#wakeBadge').hidden = true; return; }
  if (want && !wakeLock) {
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      $('#wakeBadge').hidden = false;
      wakeLock.addEventListener('release', () => { wakeLock = null; $('#wakeBadge').hidden = true; });
    } catch { /* needs a user gesture on some browsers; retried on next tap */ }
  } else if (!want && wakeLock) {
    try { await wakeLock.release(); } catch {}
    wakeLock = null;
  }
}
document.addEventListener('visibilitychange', () => {
  updateWakeLock();
  if (document.visibilityState === 'visible' && cfg.token) tv.connect().catch(() => {});
});
document.addEventListener('pointerdown', () => { if (cfg.wake && !wakeLock) updateWakeLock(); }, { passive: true });

// ---------- finding the TV ----------
// Browsers can't do mDNS, so we probe http://<x>:8001/api/v2/ across the /24.
// In Chrome this triggers the "Access other devices on your local network" permission
// prompt; targetAddressSpace:'local' lets an https page make these http requests.
async function probe(ip, ms = 1500) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  const url = `http://${ip}:8001/api/v2/`;
  try {
    try {
      const r = await fetch(url, { signal: ctl.signal, targetAddressSpace: 'local', cache: 'no-store' });
      const j = await r.json();
      const d = j.device || {};
      return { ip, name: d.name || j.name || 'Samsung TV', model: d.modelName || '', samsung: true };
    } catch (e) {
      if (ctl.signal.aborted) return null;
      // CORS blocked the readable request; an opaque answer still means something is there.
      await fetch(url, { signal: ctl.signal, mode: 'no-cors', targetAddressSpace: 'local', cache: 'no-store' });
      return { ip, name: 'Device answering on port 8001 (probably a Samsung TV)', samsung: false };
    }
  } catch { return null; } finally { clearTimeout(t); }
}

async function scan() {
  const out = $('#scanOut');
  const btn = $('#scanBtn');
  out.hidden = false; btn.disabled = true;
  const typed = $('#ip').value.trim();
  const bases = validIp(typed) ? [typed.split('.').slice(0, 3).join('.')] : ['192.168.1', '192.168.0', '10.0.0'];
  const found = [];
  try {
    for (const base of bases) {
      out.textContent = `Looking on ${base}.x … (allow local network access if your browser asks)`;
      const ips = Array.from({ length: 254 }, (_, i) => `${base}.${i + 1}`);
      let idx = 0;
      const worker = async () => {
        while (idx < ips.length) {
          const r = await probe(ips[idx++]);
          if (r) { found.push(r); render(); }
        }
      };
      await Promise.all(Array.from({ length: 32 }, worker));
      if (found.length) break;
    }
  } finally { btn.disabled = false; }

  function render() {
    out.innerHTML = '';
    found.sort((a, b) => b.samsung - a.samsung).forEach((r) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = `${r.ip}  ·  ${r.name}${r.model ? ' ' + r.model : ''}`;
      b.onclick = () => { $('#ip').value = r.ip; saveSetup(); out.hidden = true; };
      out.appendChild(b);
    });
  }
  if (!found.length) {
    out.textContent = 'No TV found. Your browser may not allow scanning, or local network access was blocked. Type the IP instead (on the TV: Settings > General > Network > Network Status > IP Settings).';
  } else render();
}

// ---------- setup dialog ----------
function fillSetup() {
  $('#ip').value = cfg.ip;
  $('#name').value = store.get('name', '');
  $('#wakeOpt').checked = cfg.wake;
  $('#hapticOpt').checked = cfg.haptic;
  updateCertLink();
}
function updateCertLink() {
  const ip = $('#ip').value.trim();
  const a = $('#certLink');
  a.href = validIp(ip) ? `https://${ip}:8002/` : '#';
  a.style.pointerEvents = validIp(ip) ? '' : 'none';
}
function saveSetup() {
  const ip = $('#ip').value.trim();
  const name = $('#name').value.trim();
  if (ip !== cfg.ip || (name || DEFAULT_NAME) !== cfg.name) tv.close();
  store.set('ip', ip);
  store.set('name', name);
  store.set('wake', $('#wakeOpt').checked);
  store.set('haptic', $('#hapticOpt').checked);
  updateCertLink();
  updateWakeLock();
  refreshStatus();
}
function refreshStatus() {
  if (!validIp(cfg.ip)) setStatus('', 'Not set up');
  else if (!cfg.token) setStatus('', 'Not paired');
  else if (!(tv.ws && tv.ws.readyState === WebSocket.OPEN)) setStatus('off', 'Not connected');
}

$('#ip').addEventListener('input', updateCertLink);
['#ip', '#name', '#wakeOpt', '#hapticOpt'].forEach((s) => $(s).addEventListener('change', saveSetup));
$('#scanBtn').addEventListener('click', scan);
$('#pairBtn').addEventListener('click', async () => {
  saveSetup();
  if (!validIp(cfg.ip)) return setupMsg('Enter the TV IP address first.', 'bad');
  tv.close();
  const btn = $('#pairBtn'); btn.disabled = true;
  setupMsg(cfg.token ? 'Connecting…' : 'Look at the TV and choose Allow (about 30 seconds)…');
  try {
    await tv.connect({ pairing: true });
    setupMsg('Paired. You can close this and use the remote.', 'good');
  } catch (e) { setupMsg(e.message, 'bad'); }
  finally { btn.disabled = false; }
});
$('#forgetBtn').addEventListener('click', () => {
  cfg.token = ''; tv.close(); refreshStatus();
  setupMsg('Pairing removed from this device.');
});
$('#setupBtn').addEventListener('click', () => { fillSetup(); setupMsg(''); $('#setup').showModal(); });
$('#statusBtn').addEventListener('click', () => {
  if (cfg.token) tv.connect().catch((e) => toast(e.message));
  else { fillSetup(); $('#setup').showModal(); }
});
$('#setup').addEventListener('close', () => { saveSetup(); if (cfg.token) tv.connect().catch(() => {}); });

// ---------- start ----------
fillSetup();
refreshStatus();
updateWakeLock();
if (!validIp(cfg.ip) || !cfg.token) $('#setup').showModal();
else tv.connect().catch(() => {});

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
