# TV Remote (PWA prototype)

A phone remote for Samsung Smart TVs (Tizen, 2016+) that runs entirely in the browser. No server.

- Three tabs: **Remote**, **Schedules**, **Routines**.
- Remote: Power, Back, Home, D-pad, OK, Play, Pause, Volume −/+, Mute, and a scrollable bar of apps (Crunchyroll, Netflix, JioHotstar, YouTube, Prime Video, plus All apps). Arrow and volume keys repeat while held.
- **Record** a routine: tap Record, use the remote, tap Stop and name it. Taps and the pauses between them are replayed. Routines can be played, renamed, trimmed (remove steps, change waits) or deleted.
- **Schedules**: any number of schedules, each a list of named timers that run one after another. Drag the ⠿ handle to reorder. When a timer ends it plays a sound (built-in beep or a voice clip you record) and can run a routine. Start, pause/resume and stop; the running timer shows on every tab and survives reopening the app.
- Keeps the screen awake while the app is open (Screen Wake Lock API). Timers only run while the app is open.
- Setup asks for Chrome's local network access, then searches the Wi-Fi for Samsung TVs. Tap one to pair. If the TV later gets a new IP, the app finds it again and reuses the pairing.
- Installable (manifest + service worker). Everything is stored in this browser only.

Desktop keys (Remote tab): arrows, Enter, Backspace/Esc = Back, H = Home, P = Play, K = Pause.

## How it talks to the TV

`wss://<tv>:8002/api/v2/channels/samsung.remote.control?name=<base64 name>[&token=<token>]`, then
`{"method":"ms.remote.control","params":{"Cmd":"Click","DataOfCmd":"KEY_HOME","Option":"false","TypeOfRemote":"SendRemoteKey"}}`.
First connect shows Allow/Deny on the TV; the token from `ms.channel.connect` is saved and reused.

## Setup on each phone or computer

Live at https://vinayakj009.github.io/nitros-home-tv/ (Chrome on Android or desktop).

1. Open the link. Tap **Allow local network access**, then **Allow** in Chrome's prompt.
2. The app searches and lists your TV. Tap it.
3. The first time on each device, the app asks you to open the TV's secure page and choose *Advanced → Proceed*, so the browser trusts the TV's self-signed certificate. Come back and tap *Try again*.
4. Choose **Allow** on the TV within about 30 seconds.
5. Add to home screen.

## Known limits

- Each browser must accept the TV's self-signed certificate once. Safari on iPhone may not offer a way to do this for WebSockets.
- Scanning needs Chrome with Local Network Access support. Other browsers: type the IP.
- The TV sends no acknowledgement for keys, so the app can't confirm a key did something.
- Any volume key unmutes a Samsung TV.

## Files

`index.html`, `style.css`, `app.js` (all logic), `manifest.webmanifest`, `sw.js`, icon files.
