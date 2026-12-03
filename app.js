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
  // The token is stored per remote name, not per IP, so it survives the TV getting a new IP
  // from the router. (The TV's serial/DUID is only readable from the TV's own pages, not from
  // a web app, so we can't key on it.) A token from another TV just makes that TV ask for Allow.
  tokenKey() { return 'tok:' + this.name; },
  get token() { return store.get(this.tokenKey(), ''); },
  set token(t) { t ? store.set(this.tokenKey(), t) : store.del(this.tokenKey()); },
};

// One-time: move tokens saved under the old per-IP key.
(() => {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const m = k && k.match(/^tvr\.token:[^:]*:(.*)$/);
      if (m && !localStorage.getItem('tvr.tok:' + m[1])) localStorage.setItem('tvr.tok:' + m[1], localStorage.getItem(k));
    }
  } catch {}
})();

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

// ---------- TV connection ----------
const tv = {
  ws: null,
  ready: null,
  listeners: new Set(),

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
    if (!pairing && !cfg.token) return Promise.reject(new Error('Not connected to a TV yet. Tap the status at the top to set up.'));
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
          setTimeout(() => autoLoadApps(), 300);
        }
      };
      const timer = setTimeout(() => done(new Error(pairing
        ? 'The TV did not answer. If no prompt appeared, tap your TV again. If it still doesn\'t appear, turn the TV off and on.'
        : 'The TV did not answer. Is it on?')), pairing ? 40000 : 8000);

      ws.onopen = () => { opened = true; };
      ws.onmessage = (e) => {
        let msg; try { msg = JSON.parse(e.data); } catch { return; }
        for (const l of this.listeners) { try { l(msg); } catch {} }
        if (msg.event === 'ms.channel.connect') {
          const token = msg.data && msg.data.token;
          if (token) cfg.token = String(token);
          done();
        } else if (msg.event === 'ms.channel.unauthorized') {
          cfg.token = '';
          done(new Error('The TV refused this remote. On the TV: Settings > General > External Device Manager > Device Connection Manager > Device List, remove or allow it, then try again.'));
        } else if (msg.event === 'ms.channel.timeOut') {
          done(new Error('Nobody pressed Allow on the TV in time. Tap your TV to try again.'));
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
            ? 'Could not open a secure connection to the TV. Check it is on, then open setup and try again.'
            : `The TV closed the connection (code ${e.code}).`));
        } else {
          setStatus('off', 'Disconnected');
        }
      };
    });
    this.ready.catch(() => {});
    return this.ready;
  },

  async send(obj) {
    const ws = await this.connect();
    ws.send(JSON.stringify(obj));
  },

  // Ask the TV for its installed apps. Older models answer ed.installedApp.get, 2020+ "Eden"
  // models may answer ed.edenApp.get instead; we ask both and take the first real list.
  async installedApps(timeoutMs = 6000) {
    await this.connect();
    const parse = (msg) => {
      const d = msg.data || {};
      const arr = Array.isArray(d) ? d : Array.isArray(d.data) ? d.data : Array.isArray(d.apps) ? d.apps : [];
      return arr.map((a) => ({ id: String(a.appId || a.id || ''), name: a.name || a.title || a.appName || '' }))
        .filter((a) => a.id && a.name);
    };
    return new Promise((resolve, reject) => {
      const done = (fn, v) => { clearTimeout(t); this.listeners.delete(l); fn(v); };
      const t = setTimeout(() => done(reject, new Error('This TV did not send its app list.')), timeoutMs);
      const l = (msg) => {
        if (msg.event !== 'ed.installedApp.get' && msg.event !== 'ed.edenApp.get') return;
        const list = parse(msg);
        if (list.length) done(resolve, list);
      };
      this.listeners.add(l);
      for (const event of ['ed.installedApp.get', 'ed.edenApp.get']) {
        this.send({ method: 'ms.channel.emit', params: { event, to: 'host' } }).catch(() => {});
      }
    });
  },

  // Open an app by ID. The REST call (POST :8001) is what worked on this TV; the TV sends no
  // CORS headers so we can't read the answer, only fire it. The websocket launch is a fallback
  // that other models accept.
  async launch(appId) {
    let restOk = false;
    try {
      await fetch(`http://${cfg.ip}:8001/api/v2/applications/${encodeURIComponent(appId)}`,
        { method: 'POST', mode: 'no-cors', targetAddressSpace: 'local', cache: 'no-store' });
      restOk = true;
    } catch {}
    if (!restOk) {
      await this.send({ method: 'ms.channel.emit',
        params: { event: 'ed.apps.launch', to: 'host', data: { appId, action_type: 'DEEP_LINK' } } });
    }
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
  recorder.add({ type: 'key', key });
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
  if (document.querySelector('dialog[open]') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '')) return;
  if (currentTab !== 'remote') return;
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
// Chrome asks "Access other devices on your local network?" on the first request;
// targetAddressSpace:'local' lets an https page make these http requests.
// Samsung TVs send no CORS headers, so we only learn that something answered (opaque response).
async function reach(url, ms, local = true) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const opts = { signal: ctl.signal, mode: 'no-cors', cache: 'no-store' };
    if (local) opts.targetAddressSpace = 'local'; // lets an https page call http:// on the LAN
    await fetch(url, opts);
    return true;
  } catch { return false; } finally { clearTimeout(t); }
}
const probe = (ip, ms = 3000) => reach(`http://${ip}:8001/api/v2/`, ms);
// True once this browser trusts the TV's self-signed certificate (needed for the wss remote).
const certOk = (ip) => reach(`https://${ip}:8002/api/v2/`, 5000, false);

async function lnaState() {
  try { return (await navigator.permissions.query({ name: 'local-network-access' })).state; }
  catch { return 'unknown'; }
}

// Returns a list of IPs answering like a Samsung TV. status(text) reports progress.
// Sweeping a subnet we're not on is costly: every probe hangs until the browser gives up and
// ties up a connection, which starves the real sweep. So first find which subnet we're on by
// asking each candidate router (x.x.x.1, port 80) and only sweep the one(s) that answer.
async function scan(status) {
  const known = validIp(cfg.ip) ? cfg.ip : '';
  if (known && await probe(known, 3000)) return [known];

  const candidates = [...new Set([known && known.split('.').slice(0, 3).join('.'),
    '192.168.1', '192.168.0', '192.168.29', '192.168.31', '192.168.2', '192.168.10',
    '192.168.100', '10.0.0', '10.0.1', '10.1.1'].filter(Boolean))];
  status('Looking for your Wi-Fi network…');
  const answers = await Promise.all(candidates.map((b) => reach(`http://${b}.1/`, 2500)));
  let bases = candidates.filter((_, i) => answers[i]);
  if (!bases.length) bases = [candidates[0]];

  const found = [];
  for (const base of bases) {
    status(`Looking for Samsung TVs on your Wi-Fi… (${base}.x)`);
    const ips = Array.from({ length: 254 }, (_, i) => `${base}.${i + 1}`);
    let idx = 0;
    const worker = async () => {
      while (idx < ips.length) {
        const ip = ips[idx++];
        if (await probe(ip)) found.push(ip);
      }
    };
    await Promise.all(Array.from({ length: 32 }, worker));
    if (found.length) break;
  }
  return found.sort((a, b) => +a.split('.')[3] - +b.split('.')[3]);
}

// ---------- setup flow ----------
// Search -> (found) tap a TV -> trust check -> Allow on TV -> done
//        -> (none)  type IP  -> same
let lastList = 'stManual';
function show(id) {
  document.querySelectorAll('#setup .state').forEach((el) => (el.hidden = el.id !== id));
  if (id === 'stFound' || id === 'stManual') lastList = id;
}
function setupMsg(text) { $('#setupMsg').textContent = text || ''; }

// Step 0: local network permission. Asked on a tap, before any scanning.
async function askPermission() {
  setupMsg('');
  const btn = $('#askPermission');
  btn.disabled = true; btn.textContent = 'Waiting for your answer…';
  // Any local request makes Chrome show the prompt; it is held until answered.
  await probe(validIp(cfg.ip) ? cfg.ip : '192.168.1.1', 60000);
  btn.disabled = false; btn.textContent = 'Allow local network access';
  const st = await lnaState();
  if (st === 'granted' || st === 'unknown') return startSearch();
  $('#ip').value = cfg.ip;
  show('stManual');
  $('#manualWhy').textContent = 'Local network access was not allowed, so the app can\'t search.';
  setupMsg(st === 'denied' ? 'To search later, allow it in site settings (the icon left of the address bar).' : '');
}

async function startSearch() {
  setupMsg('');
  const st = await lnaState();
  if (st === 'prompt') { show('stPermission'); return; }
  if (st === 'denied') {
    $('#ip').value = cfg.ip;
    show('stManual');
    $('#manualWhy').textContent = 'Local network access is blocked for this site, so the app can\'t search.';
    setupMsg('Allow it in site settings (the icon left of the address bar), or type the IP.');
    return;
  }
  show('stSearch');
  $('#scanStatus').textContent = 'Looking for Samsung TVs on your Wi-Fi…';
  let found = [];
  try { found = await scan((t) => ($('#scanStatus').textContent = t)); }
  catch (e) { setupMsg(e.message); }
  if (!found.length) {
    $('#ip').value = cfg.ip;
    $('#manualWhy').textContent = 'No TV found on this network.';
    show('stManual');
    return;
  }
  const list = $('#tvList');
  list.innerHTML = '';
  found.forEach((ip) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = '<span class="tv-ico">📺</span><span><span class="t"></span><small>Samsung TV</small></span>';
    b.querySelector('.t').textContent = ip;
    b.onclick = () => connectTo(ip);
    list.appendChild(b);
  });
  show('stFound');
}

async function connectTo(ip) {
  setupMsg('');
  if (!validIp(ip)) { setupMsg('That doesn\'t look like an IP address, e.g. 192.168.1.4.'); return; }
  if (ip !== cfg.ip) { tv.close(); store.set('ip', ip); }
  $('#certLink').href = `https://${ip}:8002/`;
  if (!(await certOk(ip))) {
    if (!(await probe(ip, 3000)) && !(await reach(`https://${ip}:8002/`, 3000, false).catch(() => false))) { show(lastList); setupMsg(`No TV answered at ${ip}. Is it on?`); return; }
    show('stCert');
    return;
  }
  show(cfg.token ? 'stSearch' : 'stPairing');
  if (cfg.token) $('#scanStatus').textContent = 'Connecting…';
  try {
    tv.close();
    await tv.connect({ pairing: true });
    $('#doneText').textContent = `Connected to the TV at ${ip}.`;
    show('stDone');
  } catch (e) {
    show(lastList);
    setupMsg(e.message);
  }
}

function openSetup() {
  setupMsg('');
  $('#name').value = store.get('name', '');
  $('#wakeOpt').checked = cfg.wake;
  $('#hapticOpt').checked = cfg.haptic;
  if (!$('#setup').open) $('#setup').showModal();
  if (validIp(cfg.ip) && cfg.token) {
    $('#doneText').textContent = `Paired with the TV at ${cfg.ip}.`;
    show('stDone');
  } else {
    startSearch();
  }
}

function refreshStatus() {
  if (!validIp(cfg.ip) || !cfg.token) setStatus('', 'Not connected · tap to set up');
  else if (!(tv.ws && tv.ws.readyState === WebSocket.OPEN)) setStatus('off', 'Not connected');
}

document.querySelectorAll('#setup .rescan').forEach((b) => b.addEventListener('click', startSearch));
$('#askPermission').addEventListener('click', askPermission);
$('#manualConnect').addEventListener('click', () => connectTo($('#ip').value.trim()));
$('#ip').addEventListener('keydown', (e) => { if (e.key === 'Enter') connectTo($('#ip').value.trim()); });
$('#certRetry').addEventListener('click', () => connectTo(cfg.ip));
$('#changeTv').addEventListener('click', () => { cfg.token = ''; tv.close(); refreshStatus(); startSearch(); });
$('#doneClose').addEventListener('click', () => $('#setup').close());
$('#closeSetup').addEventListener('click', () => $('#setup').close());
$('#name').addEventListener('change', () => { tv.close(); store.set('name', $('#name').value.trim()); refreshStatus(); });
$('#wakeOpt').addEventListener('change', () => { store.set('wake', $('#wakeOpt').checked); updateWakeLock(); });
$('#hapticOpt').addEventListener('change', () => store.set('haptic', $('#hapticOpt').checked));
$('#setupBtn').addEventListener('click', openSetup);
$('#statusBtn').addEventListener('click', () => {
  if (validIp(cfg.ip) && cfg.token) tv.connect().catch((e) => toast(e.message));
  else openSetup();
});
$('#setup').addEventListener('close', () => { refreshStatus(); if (cfg.token) tv.connect().catch(() => {}); });


// ---------- apps ----------
// Fallback list for TVs that don't report their apps. Every ID here was checked against the
// user's TV (GET :8001/api/v2/applications/<id> returned 200) on 2026-12-01.
const COMMON_APPS = [
  { id: '111299001912', name: 'YouTube' },
  { id: '3201907018807', name: 'Netflix' },
  { id: '3201910019365', name: 'Prime Video' },
  { id: '3201810017104', name: 'Zee5' },
  { id: '3201807016597', name: 'Apple TV' },
  { id: '3201606009684', name: 'Spotify' },
  { id: '3201908019041', name: 'Apple Music' },
  { id: '3202302030097', name: 'Crunchyroll' },
  { id: '3201907018784', name: 'Internet' },
  { id: '3201711015117', name: 'JioHotstar' },
];
const appList = () => store.get('apps2', null) || COMMON_APPS;
// One-time: add JioHotstar to lists saved before it was known.
if (!store.get('mig.jio', false)) {
  const saved = store.get('apps2', null);
  if (saved && !saved.some((a) => a.id === '3201711015117')) store.set('apps2', [...saved, { id: '3201711015117', name: 'JioHotstar' }]);
  store.set('mig.jio', true);
}
const saveApps = (list) => store.set('apps2', list);
const APP_COLORS = ['#e11d48', '#dc2626', '#2563eb', '#0891b2', '#7c3aed', '#16a34a', '#475569', '#d97706', '#0ea5e9'];
function appColor(name) { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0; return APP_COLORS[h % APP_COLORS.length]; }
function appsMsg(text, good) { const m = $('#appsMsg'); m.textContent = text || ''; m.className = 'msg' + (good ? ' good' : ' bad'); }

function renderApps() {
  const grid = $('#appGrid');
  grid.innerHTML = '';
  appList().forEach((app) => {
    const tile = document.createElement('div');
    tile.className = 'app-tile';
    tile.setAttribute('role', 'button');
    tile.tabIndex = 0;
    tile.innerHTML = '<span class="badge-ico"></span><span class="nm"></span><button type="button" class="del" aria-label="Remove">✕</button>';
    tile.querySelector('.badge-ico').textContent = app.name.trim().charAt(0).toUpperCase();
    tile.querySelector('.badge-ico').style.background = appColor(app.name);
    tile.querySelector('.nm').textContent = app.name;
    tile.querySelector('.del').onclick = (e) => {
      e.stopPropagation();
      saveApps(appList().filter((a) => a.id !== app.id));
      renderApps();
    };
    const open = async () => {
      if (grid.classList.contains('editing')) return;
      if (cfg.haptic && navigator.vibrate) navigator.vibrate(12);
      appsMsg(`Opening ${app.name}…`, true);
      try {
        recorder.add({ type: 'app', appId: app.id, name: app.name });
        await tv.launch(app.id);
        $('#apps').close();
      } catch (e) { appsMsg(e.message); }
    };
    tile.onclick = open;
    tile.onkeydown = (e) => { if (e.key === 'Enter') open(); };
    grid.appendChild(tile);
  });
}

$('#appsEdit').addEventListener('click', () => {
  const on = $('#appGrid').classList.toggle('editing');
  $('#appsEdit').textContent = on ? 'Done' : 'Edit';
});
$('#closeApps').addEventListener('click', () => $('#apps').close());
$('#addAppBtn').addEventListener('click', () => {
  const name = $('#newAppName').value.trim();
  const id = $('#newAppId').value.trim();
  if (!name || !id) { appsMsg('Enter a name and an app ID.'); return; }
  saveApps([...appList().filter((a) => a.id !== id), { id, name }]);
  store.set('customApps', [...(store.get('customApps', []) || []).filter((a) => a.id !== id), { id, name }]);
  $('#newAppName').value = ''; $('#newAppId').value = '';
  $('#addAppBox').open = false;
  renderApps();
  appsMsg(`Added ${name}.`, true);
});
// Right after connecting, ask the TV for its app list once per app start.
let appsAsked = false;
async function autoLoadApps() {
  if (appsAsked) return;
  appsAsked = true;
  try {
    const list = await tv.installedApps();
    list.sort((a, b) => a.name.localeCompare(b.name));
    // Keep apps the user added by hand.
    const custom = (store.get('customApps', []) || []).filter((c) => !list.some((a) => a.id === c.id));
    saveApps([...list, ...custom]);
    store.set('appsFromTv', true);
    if ($('#apps').open) renderApps();
    renderAppBar();
  } catch { store.set('appsFromTv', false); }
}

// ---------- helpers ----------
const uid = () => Math.random().toString(36).slice(2, 10);
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmtDur(ms) {
  const t = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function fmtWords(ms) {
  const t = Math.round(ms / 1000);
  if (t < 60) return `${t}s`;
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return [h && `${h}h`, m && `${m}m`, !h && s && `${s}s`].filter(Boolean).join(' ');
}
// A button that needs a second tap within 3 s to confirm (used for deletes).
function confirmTap(btn, label, action) {
  if (btn.dataset.armed) { action(); return; }
  const old = btn.textContent;
  btn.dataset.armed = '1'; btn.textContent = label; btn.classList.add('confirm');
  setTimeout(() => { delete btn.dataset.armed; btn.textContent = old; btn.classList.remove('confirm'); }, 3000);
}
const appName = (id) => (appList().find((a) => a.id === id) || COMMON_APPS.find((a) => a.id === id) || {}).name || id;

// ---------- tabs ----------
let currentTab = 'remote';
function showTab(name) {
  currentTab = name;
  document.querySelectorAll('.tab').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
  document.querySelectorAll('.panel').forEach((p) => (p.hidden = p.id !== 'tab-' + name));
  if (name !== 'remote') renderAll();
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));

// ---------- app bar (bottom of the remote) ----------
const FAVORITES = ['3202302030097', '3201907018807', '3201711015117', '111299001912', '3201910019365'];
function openApp(app) {
  if (cfg.haptic && navigator.vibrate) navigator.vibrate(12);
  recorder.add({ type: 'app', appId: app.id, name: app.name });
  return tv.launch(app.id);
}
function renderAppBar() {
  const bar = $('#appBar');
  bar.innerHTML = '';
  const apps = FAVORITES.map((id) => ({ id, name: appName(id) }));
  for (const app of apps) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'app-chip';
    b.innerHTML = '<span class="badge-ico"></span><span class="nm"></span>';
    b.querySelector('.badge-ico').textContent = app.name.charAt(0).toUpperCase();
    b.querySelector('.badge-ico').style.background = appColor(app.name);
    b.querySelector('.nm').textContent = app.name;
    b.onclick = () => openApp(app).catch((e) => toast(e.message));
    bar.appendChild(b);
  }
  const more = document.createElement('button');
  more.type = 'button'; more.className = 'app-chip';
  more.innerHTML = '<span class="badge-ico" style="background:#3a3f4c">▦</span><span class="nm">All apps</span>';
  more.onclick = () => {
    if (!validIp(cfg.ip) || !cfg.token) { openSetup(); return; }
    appsMsg('');
    $('#appGrid').classList.remove('editing');
    $('#appsEdit').textContent = 'Edit';
    renderApps();
    $('#apps').showModal();
  };
  bar.appendChild(more);
}

// ---------- routines: recording ----------
const routines = {
  all() { return store.get('routines', []); },
  save(list) { store.set('routines', list); renderAll(); },
  get(id) { return this.all().find((r) => r.id === id); },
};
const recorder = {
  on: false, steps: [], last: 0,
  add(action) {
    if (!this.on) return;
    const now = Date.now();
    this.steps.push({ ...action, wait: this.steps.length ? now - this.last : 0 });
    this.last = now;
    $('#recLabel').textContent = `Stop (${this.steps.length})`;
  },
  start() {
    this.on = true; this.steps = []; this.last = Date.now();
    document.body.classList.add('recording');
    $('#recBtn').classList.add('recording');
    $('#recBtn').setAttribute('aria-pressed', 'true');
    $('#recLabel').textContent = 'Stop';
    toast('Recording. Every tap is saved, with the pauses in between.');
  },
  stop() {
    this.on = false;
    document.body.classList.remove('recording');
    $('#recBtn').classList.remove('recording');
    $('#recBtn').setAttribute('aria-pressed', 'false');
    $('#recLabel').textContent = 'Record';
    if (!this.steps.length) { toast('Nothing was recorded.'); return; }
    const total = this.steps.reduce((t, s) => t + s.wait, 0);
    $('#saveRoutineInfo').textContent = `${this.steps.length} step${this.steps.length > 1 ? 's' : ''}, ${fmtWords(total)} long.`;
    $('#routineName').value = '';
    $('#saveRoutine').showModal();
    $('#routineName').focus();
  },
};
$('#recBtn').addEventListener('click', () => (recorder.on ? recorder.stop() : recorder.start()));
$('#saveRoutineForm').addEventListener('submit', (e) => {
  const name = $('#routineName').value.trim();
  if (!name) { e.preventDefault(); return; }
  routines.save([...routines.all(), { id: uid(), name, steps: recorder.steps }]);
  recorder.steps = [];
  toast(`Saved "${name}". Find it in the Routines tab.`);
});
$('#saveRoutineCancel').addEventListener('click', () => { recorder.steps = []; $('#saveRoutine').close(); });

// ---------- routines: playback ----------
function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('stopped'));
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('stopped')); }, { once: true });
  });
}
const player = {
  ctl: null, routine: null, step: 0,
  async play(r) {
    this.stop();
    const ctl = new AbortController();
    this.ctl = ctl; this.routine = r; this.step = 0;
    nowBar.update(); renderRoutines();
    try {
      await tv.connect();
      for (let i = 0; i < r.steps.length; i++) {
        const st = r.steps[i];
        await abortableSleep(st.wait, ctl.signal);
        this.step = i + 1; nowBar.update();
        if (st.type === 'key') await tv.sendKey(st.key);
        else if (st.type === 'app') await tv.launch(st.appId);
      }
    } catch (e) {
      if (!ctl.signal.aborted) toast(`Routine "${r.name}" stopped: ${e.message}`);
    } finally {
      if (this.ctl === ctl) { this.ctl = null; this.routine = null; nowBar.update(); renderRoutines(); }
    }
  },
  stop() { if (this.ctl) { this.ctl.abort(); this.ctl = null; this.routine = null; nowBar.update(); renderRoutines(); } },
};
const stepText = (st) => st.type === 'app' ? `Open ${st.name || appName(st.appId)}`
  : ({ KEY_UP: 'Up', KEY_DOWN: 'Down', KEY_LEFT: 'Left', KEY_RIGHT: 'Right', KEY_ENTER: 'OK', KEY_RETURN: 'Back',
    KEY_HOME: 'Home', KEY_PLAY: 'Play', KEY_PAUSE: 'Pause', KEY_VOLUP: 'Volume up', KEY_VOLDOWN: 'Volume down',
    KEY_MUTE: 'Mute', KEY_POWER: 'Power' }[st.key] || st.key);

function renderRoutines() {
  const list = $('#routineList');
  const all = routines.all();
  list.innerHTML = all.length ? '' : '<div class="empty">No routines yet. Tap Record on the Remote tab, use the remote, then tap Stop.</div>';
  for (const r of all) {
    const total = r.steps.reduce((t, s) => t + s.wait, 0);
    const card = document.createElement('div');
    card.className = 'card' + (player.routine && player.routine.id === r.id ? ' active' : '');
    card.innerHTML = `<div class="card-head"><div class="grow"><div class="card-title">${esc(r.name)}</div>
      <div class="card-sub">${r.steps.length} step${r.steps.length === 1 ? '' : 's'} · ${fmtWords(total)}</div></div>
      <button type="button" class="icon-sm play" aria-label="Play">▶</button>
      <button type="button" class="icon-sm edit" aria-label="Edit">✎</button>
      <button type="button" class="icon-sm del" aria-label="Delete">🗑</button></div>`;
    const playing = player.routine && player.routine.id === r.id;
    const pb = card.querySelector('.play');
    pb.textContent = playing ? '■' : '▶';
    pb.onclick = () => (playing ? player.stop() : player.play(r));
    card.querySelector('.edit').onclick = () => editRoutine(r.id);
    card.querySelector('.del').onclick = (e) => confirmTap(e.currentTarget, 'Delete?', () => {
      routines.save(routines.all().filter((x) => x.id !== r.id));
    });
    list.appendChild(card);
  }
}

let editingRoutine = null;
function editRoutine(id) {
  const r = routines.get(id);
  if (!r) return;
  editingRoutine = JSON.parse(JSON.stringify(r));
  $('#editRoutineName').value = r.name;
  drawSteps();
  $('#editRoutine').showModal();
}
function drawSteps() {
  const ol = $('#stepList');
  ol.innerHTML = '';
  editingRoutine.steps.forEach((st, i) => {
    const li = document.createElement('li');
    li.innerHTML = `<div class="step"><span class="what">${esc(stepText(st))}</span>
      <label class="check" style="gap:6px;color:var(--muted);font-size:13px">wait <input type="number" min="0" step="0.1" inputmode="decimal"></label>
      <button type="button" class="x" aria-label="Remove step">✕</button></div>`;
    const inp = li.querySelector('input');
    inp.value = (st.wait / 1000).toFixed(1);
    inp.onchange = () => { st.wait = Math.max(0, Math.round(parseFloat(inp.value || '0') * 1000)); };
    li.querySelector('.x').onclick = () => { editingRoutine.steps.splice(i, 1); drawSteps(); };
    ol.appendChild(li);
  });
  if (!editingRoutine.steps.length) ol.innerHTML = '<p class="hint">No steps left. Saving will keep an empty routine.</p>';
}
$('#editRoutineForm').addEventListener('submit', (e) => {
  const name = $('#editRoutineName').value.trim();
  if (!name) { e.preventDefault(); return; }
  editingRoutine.name = name;
  routines.save(routines.all().map((r) => (r.id === editingRoutine.id ? editingRoutine : r)));
});
$('#editRoutineCancel').addEventListener('click', () => $('#editRoutine').close());
$('#editRoutineDelete').addEventListener('click', (e) => confirmTap(e.currentTarget, 'Tap again to delete', () => {
  routines.save(routines.all().filter((r) => r.id !== editingRoutine.id));
  $('#editRoutine').close();
}));

// ---------- sounds ----------
// Voice clips are kept in IndexedDB (they're too big for localStorage); the names list is in localStorage.
const soundDb = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('tv-remote', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('sounds');
      r.onsuccess = () => { this.db = r.result; res(this.db); };
      r.onerror = () => rej(r.error);
    });
  },
  async op(mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction('sounds', mode);
      const req = fn(tx.objectStore('sounds'));
      tx.oncomplete = () => res(req && req.result);
      tx.onerror = () => rej(tx.error);
    });
  },
  put(id, blob) { return this.op('readwrite', (s) => s.put(blob, id)); },
  get(id) { return this.op('readonly', (s) => s.get(id)); },
  del(id) { return this.op('readwrite', (s) => s.delete(id)); },
};
const sounds = {
  all() { return store.get('sounds', []); },
  save(list) { store.set('sounds', list); renderAll(); },
};

let audioCtx = null;
function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch {}
}
document.addEventListener('pointerdown', unlockAudio, { passive: true });

function beep() {
  unlockAudio();
  if (!audioCtx) return Promise.resolve();
  const t0 = audioCtx.currentTime + 0.05;
  for (let r = 0; r < 3; r++) {
    for (let i = 0; i < 3; i++) {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = 'sine'; o.frequency.value = 880;
      const t = t0 + r * 1.2 + i * 0.25;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.5, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
      o.connect(g).connect(audioCtx.destination);
      o.start(t); o.stop(t + 0.2);
    }
  }
  return new Promise((r) => setTimeout(r, 3600));
}
async function playSound(id) {
  if (!id || id === 'none') return;
  if (id === 'beep') return beep();
  try {
    const blob = await soundDb.get(id);
    if (!blob) return beep();
    unlockAudio();
    if (audioCtx) {
      const buf = await audioCtx.decodeAudioData(await blob.arrayBuffer());
      const src = audioCtx.createBufferSource();
      src.buffer = buf; src.connect(audioCtx.destination); src.start();
      return new Promise((r) => (src.onended = r));
    }
    const a = new Audio(URL.createObjectURL(blob));
    await a.play();
  } catch { return beep(); }
}

function renderSounds() {
  const list = $('#soundList');
  list.innerHTML = '';
  const rows = [{ id: 'beep', name: 'Beep (built in)' }, ...sounds.all()];
  for (const snd of rows) {
    const row = document.createElement('div');
    row.className = 'simple-row';
    row.innerHTML = `<span class="grow">${esc(snd.name)}</span><button type="button" class="icon-sm" aria-label="Play">▶</button>` +
      (snd.id === 'beep' ? '' : '<button type="button" class="icon-sm del" aria-label="Delete">🗑</button>');
    row.querySelector('[aria-label=Play]').onclick = () => playSound(snd.id);
    const del = row.querySelector('.del');
    if (del) del.onclick = (e) => confirmTap(e.currentTarget, 'Delete?', async () => {
      await soundDb.del(snd.id).catch(() => {});
      sounds.save(sounds.all().filter((x) => x.id !== snd.id));
    });
    list.appendChild(row);
  }
}

// Voice recording
const mic = { rec: null, chunks: [], blob: null, stream: null, t0: 0, tick: null };
function micReset() {
  if (mic.rec && mic.rec.state === 'recording') mic.rec.stop();
  if (mic.stream) mic.stream.getTracks().forEach((t) => t.stop());
  clearInterval(mic.tick);
  Object.assign(mic, { rec: null, chunks: [], blob: null, stream: null });
  $('#micBtn').textContent = '● Start recording';
  $('#micTime').textContent = '';
  $('#micPreview').hidden = true;
  $('#soundSave').disabled = true;
  $('#soundMsg').textContent = '';
}
$('#addSound').addEventListener('click', () => { micReset(); $('#soundName').value = ''; $('#soundDlg').showModal(); });
$('#micBtn').addEventListener('click', async () => {
  if (mic.rec && mic.rec.state === 'recording') { mic.rec.stop(); return; }
  try {
    mic.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    $('#soundMsg').textContent = 'The microphone was blocked. Allow it in site settings and try again.';
    return;
  }
  mic.chunks = [];
  mic.rec = new MediaRecorder(mic.stream);
  mic.rec.ondataavailable = (e) => e.data.size && mic.chunks.push(e.data);
  mic.rec.onstop = () => {
    clearInterval(mic.tick);
    mic.stream.getTracks().forEach((t) => t.stop());
    mic.blob = new Blob(mic.chunks, { type: mic.rec.mimeType || 'audio/webm' });
    $('#micPreview').src = URL.createObjectURL(mic.blob);
    $('#micPreview').hidden = false;
    $('#micBtn').textContent = '● Record again';
    $('#soundSave').disabled = false;
  };
  mic.rec.start();
  mic.t0 = Date.now();
  $('#micBtn').textContent = '■ Stop';
  $('#micPreview').hidden = true;
  mic.tick = setInterval(() => {
    const ms = Date.now() - mic.t0;
    $('#micTime').textContent = fmtDur(ms);
    if (ms > 30000) mic.rec.stop(); // keep clips short
  }, 250);
});
$('#soundForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#soundName').value.trim();
  if (!name || !mic.blob) return;
  const id = 's_' + uid();
  try {
    await soundDb.put(id, mic.blob);
    sounds.save([...sounds.all(), { id, name }]);
    micReset();
    $('#soundDlg').close();
  } catch { $('#soundMsg').textContent = 'Could not save the recording on this device.'; }
});
$('#soundCancel').addEventListener('click', () => { micReset(); $('#soundDlg').close(); });

// ---------- schedules ----------
const schedules = {
  all() { return store.get('schedules', []); },
  save(list) { store.set('schedules', list); renderAll(); },
  get(id) { return this.all().find((s) => s.id === id); },
  update(id, fn) { this.save(this.all().map((s) => (s.id === id ? fn(JSON.parse(JSON.stringify(s))) || s : s))); },
};
const timerSummary = (t) => {
  const snd = t.sound === 'none' ? '' : t.sound === 'beep' ? 'Beep' : (sounds.all().find((x) => x.id === t.sound) || {}).name || 'Beep';
  const r = t.routine && routines.get(t.routine);
  return [snd && '🔔 ' + snd, r && '▶ ' + r.name].filter(Boolean).join(' · ') || 'Nothing at the end';
};

$('#addSchedule').addEventListener('click', () => {
  const n = schedules.all().length + 1;
  schedules.save([...schedules.all(), { id: uid(), name: `Schedule ${n}`, timers: [] }]);
  const inputs = document.querySelectorAll('#scheduleList .name-input');
  const last = inputs[inputs.length - 1];
  if (last) { last.focus(); last.select(); }
});

function renderSchedules() {
  const list = $('#scheduleList');
  const all = schedules.all();
  const run = runner.state;
  list.innerHTML = all.length ? '' : '<div class="empty">No schedules yet. Tap <b>+ New schedule</b> to make one.</div>';
  for (const sch of all) {
    const active = run && run.sid === sch.id;
    const total = sch.timers.reduce((t, x) => t + x.secs * 1000, 0);
    const card = document.createElement('div');
    card.className = 'card' + (active ? ' active' : '');
    card.innerHTML = `<div class="card-head">
        <input class="name-input" aria-label="Schedule name">
        <button type="button" class="icon-sm play" aria-label="Start"></button>
        <button type="button" class="icon-sm stop" aria-label="Stop" ${active ? '' : 'hidden'}>■</button>
        <button type="button" class="icon-sm del" aria-label="Delete schedule">🗑</button>
      </div>
      <div class="card-sub">${sch.timers.length} timer${sch.timers.length === 1 ? '' : 's'}${total ? ' · ' + fmtWords(total) + ' total' : ''}</div>
      <ul class="timer-list"></ul>
      <button type="button" class="add-timer">+ Add timer</button>`;
    const nameIn = card.querySelector('.name-input');
    nameIn.value = sch.name;
    nameIn.onchange = () => schedules.update(sch.id, (s) => { s.name = nameIn.value.trim() || s.name; return s; });
    nameIn.onkeydown = (e) => { if (e.key === 'Enter') nameIn.blur(); };

    const playBtn = card.querySelector('.play');
    playBtn.textContent = active ? (run.paused ? '▶' : '❚❚') : '▶';
    playBtn.setAttribute('aria-label', active ? (run.paused ? 'Resume' : 'Pause') : 'Start');
    playBtn.disabled = !sch.timers.length;
    playBtn.onclick = () => (active ? runner.togglePause() : runner.start(sch.id));
    card.querySelector('.stop').onclick = () => runner.stop();
    card.querySelector('.del').onclick = (e) => confirmTap(e.currentTarget, 'Delete?', () => {
      if (active) runner.stop();
      schedules.save(schedules.all().filter((s) => s.id !== sch.id));
    });
    card.querySelector('.add-timer').onclick = () => openTimer(sch.id, null);

    const ul = card.querySelector('.timer-list');
    const curIdx = active ? sch.timers.findIndex((t) => t.id === run.tid) : -1;
    sch.timers.forEach((t, i) => {
      const li = document.createElement('li');
      li.className = 'timer-row' + (i === curIdx ? ' current' : '') + (active && curIdx >= 0 && i < curIdx ? ' done' : '');
      li.dataset.id = t.id;
      li.innerHTML = `<button type="button" class="grip" aria-label="Drag to reorder">⠿</button>
        <button type="button" class="timer-main"><span class="t">${esc(t.name)}</span><small>${esc(timerSummary(t))}</small></button>
        <span class="timer-dur" data-tid="${t.id}">${fmtDur(t.secs * 1000)}</span>`;
      li.querySelector('.timer-main').onclick = () => openTimer(sch.id, t.id);
      enableDrag(li, ul, sch.id);
      ul.appendChild(li);
    });
    list.appendChild(card);
  }
  nowBar.update();
}

// Drag to reorder: hold the ⠿ handle and move. Works with touch and mouse.
function enableDrag(li, ul, sid) {
  const grip = li.querySelector('.grip');
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    li.classList.add('dragging');
    const move = (ev) => {
      const rows = [...ul.children].filter((r) => r !== li);
      const after = rows.find((r) => { const b = r.getBoundingClientRect(); return ev.clientY < b.top + b.height / 2; });
      if (after) { if (li.nextSibling !== after) ul.insertBefore(li, after); }
      else if (ul.lastChild !== li) ul.appendChild(li);
    };
    const end = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', end);
      document.removeEventListener('pointercancel', end);
      li.classList.remove('dragging');
      const order = [...ul.children].map((r) => r.dataset.id);
      schedules.update(sid, (s) => { s.timers.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)); return s; });
    };
    // Listen on the document: moving the row in the DOM would drop pointer capture on the handle.
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
  });
}

let editingTimer = null; // { sid, tid }
function fillSelect(sel, opts, value) {
  sel.innerHTML = '';
  for (const [v, label] of opts) {
    const o = document.createElement('option');
    o.value = v; o.textContent = label;
    sel.appendChild(o);
  }
  sel.value = opts.some(([v]) => v === value) ? value : opts[0][0];
}
function openTimer(sid, tid) {
  const sch = schedules.get(sid);
  const t = tid ? sch.timers.find((x) => x.id === tid) : null;
  editingTimer = { sid, tid };
  $('#timerDlgTitle').textContent = t ? 'Edit timer' : 'New timer';
  $('#timerName').value = t ? t.name : `Timer ${sch.timers.length + 1}`;
  const secs = t ? t.secs : 600;
  $('#timerH').value = Math.floor(secs / 3600);
  $('#timerM').value = Math.floor((secs % 3600) / 60);
  $('#timerS').value = secs % 60;
  fillSelect($('#timerSound'), [['beep', 'Beep'], ...sounds.all().map((s) => [s.id, '🎙 ' + s.name]), ['none', 'No sound']], t ? t.sound : 'beep');
  fillSelect($('#timerRoutine'), [['', 'No routine'], ...routines.all().map((r) => [r.id, r.name])], t ? t.routine || '' : '');
  $('#timerDelete').hidden = !t;
  $('#timerDlg').showModal();
}
$('#timerForm').addEventListener('submit', (e) => {
  const name = $('#timerName').value.trim();
  const secs = (+$('#timerH').value || 0) * 3600 + (+$('#timerM').value || 0) * 60 + (+$('#timerS').value || 0);
  if (!name || secs <= 0) { e.preventDefault(); toast(secs <= 0 ? 'Set a time longer than zero.' : 'Give the timer a name.'); return; }
  const { sid, tid } = editingTimer;
  const data = { name, secs, sound: $('#timerSound').value, routine: $('#timerRoutine').value };
  schedules.update(sid, (s) => {
    if (tid) s.timers = s.timers.map((t) => (t.id === tid ? { ...t, ...data } : t));
    else s.timers.push({ id: uid(), ...data });
    return s;
  });
});
$('#timerCancel').addEventListener('click', () => $('#timerDlg').close());
$('#timerDelete').addEventListener('click', (e) => confirmTap(e.currentTarget, 'Tap again to delete', () => {
  const { sid, tid } = editingTimer;
  if (runner.state && runner.state.tid === tid) runner.next();
  schedules.update(sid, (s) => { s.timers = s.timers.filter((t) => t.id !== tid); return s; });
  $('#timerDlg').close();
}));

// ---------- running a schedule ----------
// State is saved, so a running schedule survives closing and reopening the app.
// { sid, tid, endsAt, remaining, paused }
const runner = {
  state: null, tick: null,
  persist() { store.set('run', this.state); },
  timer() {
    const s = this.state && schedules.get(this.state.sid);
    return s && s.timers.find((t) => t.id === this.state.tid);
  },
  start(sid) {
    unlockAudio();
    player.stop();
    const sch = schedules.get(sid);
    if (!sch || !sch.timers.length) return;
    this.begin(sid, sch.timers[0]);
  },
  begin(sid, t) {
    this.state = { sid, tid: t.id, endsAt: Date.now() + t.secs * 1000, remaining: t.secs * 1000, paused: false };
    this.persist(); this.loop(); renderSchedules();
  },
  togglePause() {
    const s = this.state;
    if (!s) return;
    unlockAudio();
    if (s.paused) { s.endsAt = Date.now() + s.remaining; s.paused = false; }
    else { s.remaining = Math.max(0, s.endsAt - Date.now()); s.paused = true; }
    this.persist(); this.loop(); renderSchedules();
  },
  stop() {
    this.state = null; this.persist();
    clearInterval(this.tick); this.tick = null;
    renderSchedules();
  },
  // Move on to the timer after the current one (in the schedule's current order).
  next() {
    const s = this.state;
    const sch = s && schedules.get(s.sid);
    if (!sch) { this.stop(); return; }
    const i = sch.timers.findIndex((t) => t.id === s.tid);
    const nxt = sch.timers[i + 1];
    if (nxt) this.begin(sch.id, nxt);
    else { const name = sch.name; this.stop(); toast(`"${name}" is done.`); }
  },
  async finish(t) {
    nowBar.ring();
    if (t.routine) { const r = routines.get(t.routine); if (r) player.play(r); }
    playSound(t.sound || 'beep');
  },
  loop() {
    clearInterval(this.tick);
    this.tick = setInterval(() => this.check(), 250);
    this.check();
  },
  check() {
    const s = this.state;
    if (!s) { clearInterval(this.tick); return; }
    const t = this.timer();
    if (!t) { this.next(); return; }
    if (!s.paused && Date.now() >= s.endsAt) {
      this.finish(t);
      this.next();
      return;
    }
    nowBar.update();
  },
  restore() {
    this.state = store.get('run', null);
    if (this.state) this.loop();
  },
};

const nowBar = {
  ringTimer: null,
  ring() {
    const bar = $('#nowBar');
    bar.classList.add('ringing');
    clearTimeout(this.ringTimer);
    this.ringTimer = setTimeout(() => bar.classList.remove('ringing'), 6000);
    if (navigator.vibrate) navigator.vibrate([300, 150, 300, 150, 300]);
  },
  update() {
    const bar = $('#nowBar');
    const s = runner.state;
    const t = runner.timer();
    if (s && t) {
      const sch = schedules.get(s.sid);
      const idx = sch.timers.findIndex((x) => x.id === t.id);
      const left = s.paused ? s.remaining : s.endsAt - Date.now();
      bar.hidden = false;
      bar.classList.toggle('paused', s.paused);
      $('#nowTitle').textContent = t.name;
      $('#nowSub').textContent = `${sch.name} · timer ${idx + 1} of ${sch.timers.length}${s.paused ? ' · paused' : ''}` +
        (player.routine ? ` · running "${player.routine.name}"` : '');
      $('#nowTime').textContent = fmtDur(left);
      $('#nowPause').hidden = false;
      $('#nowPause').textContent = s.paused ? '▶' : '❚❚';
      $('#nowPause').setAttribute('aria-label', s.paused ? 'Resume' : 'Pause');
      const cell = document.querySelector(`.timer-dur[data-tid="${t.id}"]`);
      if (cell) cell.textContent = fmtDur(left);
    } else if (player.routine) {
      bar.hidden = false;
      bar.classList.remove('paused');
      $('#nowTitle').textContent = player.routine.name;
      $('#nowSub').textContent = `Routine · step ${player.step} of ${player.routine.steps.length}`;
      $('#nowTime').textContent = '';
      $('#nowPause').hidden = true;
    } else {
      bar.hidden = true;
    }
  },
};
$('#nowPause').addEventListener('click', () => runner.togglePause());
$('#nowStop').addEventListener('click', () => { if (runner.state) runner.stop(); else player.stop(); });

function renderAll() {
  renderSchedules();
  renderRoutines();
  renderSounds();
}

// ---------- finding the TV again after its IP changes ----------
// Runs quietly at start-up if the saved IP doesn't answer. The token is kept per remote name,
// so if the TV is found at a new address it connects without asking for Allow again.
let rediscovering = false;
async function rediscover() {
  if (rediscovering || !cfg.token || (await lnaState()) !== 'granted') return;
  rediscovering = true;
  try {
    if (await probe(cfg.ip, 3000)) return; // same IP, TV is just slow or off
    setStatus('busy', 'Looking for the TV…');
    const found = await scan(() => {});
    if (found.length === 1 && found[0] !== cfg.ip) {
      store.set('ip', found[0]);
      tv.close();
      await tv.connect();
      toast(`Found your TV at its new address, ${found[0]}.`);
    } else refreshStatus();
  } catch { refreshStatus(); } finally { rediscovering = false; }
}

// ---------- start ----------
refreshStatus();
updateWakeLock();
renderAppBar();
renderAll();
runner.restore();
if (!validIp(cfg.ip) || !cfg.token) openSetup();
else tv.connect().catch(() => rediscover());

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
