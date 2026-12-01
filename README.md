# TV Remote (PWA prototype)

A phone remote for Samsung Smart TVs (Tizen, 2016+) that runs entirely in the browser. No server.

- D-pad, OK, Back, Home, Play, Pause, Volume −/+, Mute. Arrow and volume keys repeat while held.
- Keeps the screen awake while the app is open (Screen Wake Lock API).
- Setup asks for Chrome's local network access first, then searches the Wi-Fi (port 8001 on the local /24) for Samsung TVs. Tap a TV to pair. The IP box only appears if no TV is found.
- **Apps**: one-tap launch for common apps (YouTube, Netflix, Prime Video, JioHotstar…), add your own by app ID, or "Load list from TV" on models that report installed apps.
- Installable (manifest + service worker). Pairing is stored in this browser only.

Desktop keys: arrows, Enter, Backspace/Esc = Back, H = Home, P = Play, K = Pause.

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
