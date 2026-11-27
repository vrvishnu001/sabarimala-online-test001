# Sabarimala booking console

1. `npm install`
2. `npx playwright install chromium`   (one time; this is the hidden/headless browser)
3. `npm start`  ->  open http://localhost:3000
4. Fill the form, press **Start automation**. Watch the log. **Stop** closes the hidden browser.

`e2e/bot.js` is your `test.js` made config-driven. Your old scripts are untouched.
Credentials are typed in the UI; they are not stored in any file.

## Docker

The `Dockerfile` uses the Playwright 1.56.1 Jammy image and listens on
`0.0.0.0`. Set `APP_PASSWORD` to a secret of at least 16 characters when
running the container; the server will refuse to start on a network interface
without it. The optional `APP_USERNAME` defaults to `admin`. Basic
authentication protects the UI and all API endpoints.

On Railway, set the service's **Root Directory** to `app` and add
`APP_PASSWORD` (and optionally `APP_USERNAME`) under **Variables**. Railway
provides `PORT`; the Dockerfile's `3000` value is only a fallback. Keep
`APP_PASSWORD` out of the repository.

Local development defaults to `127.0.0.1` and does not require app
authentication. If you set `APP_PASSWORD` locally, open the page and enter
`admin` (or your configured `APP_USERNAME`) and that password in the browser's
authentication prompt.

## Running 8 or more bots (memory)

All bots share **one Chromium**; every bot session is its own isolated browser context (own cookies and login).
Measured here with 8 real bots waiting for a date (page reloading every 7-10 s): about **450-520 MB in total**
(Chromium ~330-400 MB + the server ~120 MB) on a light test page. The real booking page is heavier, so plan for
roughly **250 MB + 85 MB per bot**: about **1 GB for 8 bots**, 1.5 GB to be comfortable.

What keeps memory under control:

* `--js-flags=--optimize-for-size` stops V8 piling up the garbage of every page reload. Without it 8 waiting bots
  grew from 0.6 GB to 1.9 GB within minutes; with it they stay flat.
* **Memory guard:** a bot only opens its browser while there is a free slot and enough free memory (sessions that
  are still warming up reserve memory too). Extra bots wait in line and say so in their console; they start as
  soon as another bot closes its browser. Nothing is killed by the operating system.
* **Safety valve:** if memory is nearly gone, the oldest *waiting* session is closed (that bot reopens it later).
  A session that is in checkout/payment is never cut off, unless memory is truly gone.

Settings (environment variables, all optional): `MAX_BROWSER_SESSIONS` (hard limit, default from memory),
`SESSION_MB` (85), `BASE_MB` (250), `MIN_FREE_MB` (110), `CRITICAL_FREE_MB` (60), `OPEN_GAP_MS` (1200),
`LITE_MODE=0` (download images again), `SABARI_SITE` (use a staging/test copy of the site).

## Tests

* `npm run test:auth` - login protection of the control panel.
* `npm run test:bot` - Pilgrim List / edit pilgrim, wishlist check after a restart, memory guard (uses `tests/mock-site.js`, never the real site).
* `npm run test:8bots` - 8 real bots through the real server (about 2-3 minutes).

All three need `npx playwright install chromium`. Debug screenshots are written to `debug/` (newest 12 per bot).
