# TV Remote (PWA prototype)

A phone remote for Samsung Smart TVs (Tizen, 2016+) that runs entirely in the browser. No server.

- D-pad, OK, Back, Home, Play, Pause, Volume −/+, Mute. Arrow and volume keys repeat while held.
- Keeps the screen awake while the app is open (Screen Wake Lock API).
- "Find TV on my network" probes port 8001 on the local /24 and asks for Chrome's local network access permission. You can always type the IP instead.
- Installable (manifest + service worker). Pairing is stored in this browser only.

Desktop keys: arrows, Enter, Backspace/Esc = Back, H = Home, P = Play, K = Pause.

## How it talks to the TV

`wss://<tv>:8002/api/v2/channels/samsung.remote.control?name=<base64 name>[&token=<token>]`, then
`{"method":"ms.remote.control","params":{"Cmd":"Click","DataOfCmd":"KEY_HOME","Option":"false","TypeOfRemote":"SendRemoteKey"}}`.
First connect shows Allow/Deny on the TV; the token from `ms.channel.connect` is saved and reused.

## Setup on each phone or computer

1. Host these files on any **https** address (GitHub Pages, Netlify, Cloudflare Pages) and open it. `http://localhost` also works for testing on a computer.
2. Open `https://<tv-ip>:8002/` once in the same browser and accept the certificate warning (Advanced → Proceed). Without this the browser refuses the TV's secure connection. The settings sheet has a link to it.
3. Press **Pair** and choose **Allow** on the TV within about 30 seconds.
4. Add to home screen.

## Known limits

- Each browser must accept the TV's self-signed certificate once. Safari on iPhone may not offer a way to do this for WebSockets.
- Scanning needs Chrome with Local Network Access support. Other browsers: type the IP.
- The TV sends no acknowledgement for keys, so the app can't confirm a key did something.
- Any volume key unmutes a Samsung TV.

## Files

`index.html`, `style.css`, `app.js` (all logic), `manifest.webmanifest`, `sw.js`, icon files.
