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
  if ($('#setup').open || $('#apps').open || e.metaKey || e.ctrlKey || e.altKey) return;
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
        await tv.launch(app.id);
        $('#apps').close();
      } catch (e) { appsMsg(e.message); }
    };
    tile.onclick = open;
    tile.onkeydown = (e) => { if (e.key === 'Enter') open(); };
    grid.appendChild(tile);
  });
}

$('#appsBtn').addEventListener('click', () => {
  if (!validIp(cfg.ip) || !cfg.token) { openSetup(); return; }
  appsMsg(store.get('appsFromTv', false) ? 'Apps installed on your TV.' : 'Your TV doesn\'t share its app list, so these are apps known to be on it. Add others by ID.', true);
  $('#appGrid').classList.remove('editing');
  $('#appsEdit').textContent = 'Edit';
  renderApps();
  $('#apps').showModal();
});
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
  } catch { store.set('appsFromTv', false); }
}

$('#loadApps').addEventListener('click', async () => {
  const btn = $('#loadApps');
  btn.disabled = true; appsMsg('Asking the TV for its apps…', true);
  try {
    const list = await tv.installedApps();
    list.sort((a, b) => a.name.localeCompare(b.name));
    saveApps(list);
    renderApps();
    appsMsg(`Loaded ${list.length} apps from the TV.`, true);
  } catch (e) { appsMsg(e.message + ' Showing apps known to be on it instead.'); }
  finally { btn.disabled = false; }
});

// ---------- start ----------
refreshStatus();
updateWakeLock();
if (!validIp(cfg.ip) || !cfg.token) openSetup();
else tv.connect().catch(() => {});

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
