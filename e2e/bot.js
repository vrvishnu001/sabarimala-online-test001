// bot.js - config-driven booking bot (driven by the UI via server.js).
// server.js creates one INDEPENDENT instance per bot with createBot(id), so Bot 1..4
// never share a browser, config, stop flag or log.

const { chromium } = require('playwright');

const os = require('os');
const fs = require('fs');

const MB = 1024 * 1024;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Keeps the debug/ folder small (8+ bots would fill the disk with screenshots): only the newest `keep` files stay. */
function pruneDebugFolder(keep) {
    try {
        const files = fs.readdirSync('debug').map((f) => ({ f, t: fs.statSync(`debug/${f}`).mtimeMs })).sort((a, b) => b.t - a.t);
        files.slice(keep).forEach((x) => { try { fs.unlinkSync(`debug/${x.f}`); } catch (e) { /* ignore */ } });
    } catch (e) { /* no folder yet */ }
}

// ---------------------------------------------------------------------------------------------
// Built for a SMALL server (e.g. 1 GB RAM) running many bots at once.
//
//  1. ONE shared Chromium for ALL bots. Every bot session is an isolated browser CONTEXT inside it
//     (own cookies / storage / login = exactly like a brand-new browser), so extra bots do not start
//     extra Chrome processes ("spawn ... EAGAIN") and cost far less memory.
//  2. LITE mode (default): images and analytics trackers are not downloaded. The booking flow does not
//     need them, and they are a large part of a page's memory. Set LITE_MODE=0 to turn this off.
//  3. MEMORY GUARD: a new browser session only starts while there is free memory and a free slot.
//     Extra bots wait in line (and say so in their console) instead of getting the whole server
//     killed by the operating system for running out of memory. A session holds its slot only
//     while it is open, so bots that are waiting out a cool-down use no memory.
//  4. STAGGERED starts: sessions open ~1 s apart, so 10 bots starting together do not spike memory/CPU.
//
// Tune with environment variables:  MAX_BROWSER_SESSIONS, MIN_FREE_MB, OPEN_GAP_MS, LITE_MODE
// ---------------------------------------------------------------------------------------------
const LITE_MODE = process.env.LITE_MODE !== '0';
const LEAN_BROWSER_ARGS = [
    '--disable-dev-shm-usage',   // Docker/Railway have a tiny /dev/shm; use normal temp files instead
    '--disable-gpu',
    '--disable-software-rasterizer',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-translate',
    '--disable-default-apps',
    '--disable-breakpad',
    '--no-first-run',
    '--mute-audio',
    '--metrics-recording-only',
    ...(process.env.LOW_MEM_FLAGS === '0' ? ['--disable-features=IsolateOrigins,site-per-process'] : []), // fewer renderer processes
    ...(LITE_MODE ? ['--blink-settings=imagesEnabled=false'] : []),
    ...(process.env.LOW_MEM_FLAGS !== '0' ? [
        '--enable-low-end-device-mode',        // Chromium's own small-memory mode: smaller caches and buffers
        '--js-flags=--max-old-space-size=160', // a page's JavaScript heap may not grow beyond 160 MB
        '--disable-features=IsolateOrigins,site-per-process,BackForwardCache,TranslateUI,AutofillServerCommunication',
    ] : []),
];
const ANALYTICS_RE = /(google-analytics|googletagmanager|doubleclick|facebook\.net|hotjar|clarity\.ms)/i;

// ---- memory reading (works inside Docker/Railway: reads the container limit, not the host's RAM) ----
function readNumber(file) {
    try {
        const text = fs.readFileSync(file, 'utf8').trim();
        if (text === 'max') return Infinity;
        const n = Number(text);
        return Number.isFinite(n) ? n : null;
    } catch (e) { return null; }
}
function readStat(file, key) {
    try {
        const m = new RegExp(`^${key}\\s+(\\d+)`, 'm').exec(fs.readFileSync(file, 'utf8'));
        return m ? Number(m[1]) : 0;
    } catch (e) { return 0; }
}
function memoryInfo() {
    let limit = os.totalmem();
    let used = os.totalmem() - os.freemem();

    const v2Limit = readNumber('/sys/fs/cgroup/memory.max');
    const v1Limit = readNumber('/sys/fs/cgroup/memory/memory.limit_in_bytes');
    const cgLimit = v2Limit != null ? v2Limit : v1Limit;
    if (cgLimit && Number.isFinite(cgLimit) && cgLimit < limit) {
        limit = cgLimit;
        if (v2Limit != null) {
            const current = readNumber('/sys/fs/cgroup/memory.current');
            if (current != null) used = Math.max(0, current - readStat('/sys/fs/cgroup/memory.stat', 'inactive_file'));
        } else {
            const usage = readNumber('/sys/fs/cgroup/memory/memory.usage_in_bytes');
            if (usage != null) used = Math.max(0, usage - readStat('/sys/fs/cgroup/memory/memory.stat', 'total_inactive_file'));
        }
    }
    return { limitMB: Math.round(limit / MB), usedMB: Math.round(used / MB), freeMB: Math.max(0, Math.round((limit - used) / MB)) };
}

// ---- how many browser sessions may be open at once ----
const BASE_MB = Number(process.env.BASE_MB) || 220;          // Node + the shared Chromium itself
const SESSION_MB = Number(process.env.SESSION_MB) || 65;     // one open bot session (measured: 4 bots = about 500 MB)
const MIN_FREE_MB = Number(process.env.MIN_FREE_MB) || 110;
// The first GUARANTEED_SESSIONS bots NEVER wait in a queue (the memory check below is skipped for them).
// Only bots beyond that wait for free memory. The safety valve (CRITICAL_FREE_MB) still protects the server.
const GUARANTEED_SESSIONS = Number(process.env.GUARANTEED_SESSIONS) || 8;
const MAX_SESSIONS = Number(process.env.MAX_BROWSER_SESSIONS)
    || Math.max(GUARANTEED_SESSIONS, Math.min(30, Math.floor((memoryInfo().limitMB - BASE_MB) / SESSION_MB))); // never fewer than 8 bots at once
let sessionsActive = 0;
let sessionsWaiting = 0;

/** Waits (politely) until a session slot AND enough free memory exist. Returns a function that gives the slot back. */
async function acquireSessionSlot(isStopped, onFirstWait) {
    let counted = false;
    try {
        for (;;) {
            if (isStopped()) throw new Error('Stopped');
            const mem = memoryInfo();
            if (sessionsActive < MAX_SESSIONS && (sessionsActive < GUARANTEED_SESSIONS || mem.freeMB >= MIN_FREE_MB)) {
                sessionsActive++;
                let released = false;
                return () => { if (!released) { released = true; sessionsActive--; } };
            }
            if (!counted) {
                counted = true;
                sessionsWaiting++;
                if (onFirstWait) onFirstWait({ active: sessionsActive, max: MAX_SESSIONS, freeMB: mem.freeMB });
            }
            await wait(2000);
        }
    } finally {
        if (counted) sessionsWaiting--;
    }
}

/** Live numbers for the page header. */
function getSystemStats() {
    return { ...memoryInfo(), sessions: sessionsActive, maxSessions: MAX_SESSIONS, waiting: sessionsWaiting, nodeMB: Math.round(process.memoryUsage().rss / MB) };
}

// ---- safety valve: if memory is almost gone, close the OLDEST browser session instead of letting the
// operating system kill the whole server. That bot reopens its session when memory is free again. ----
const CRITICAL_FREE_MB = Number(process.env.CRITICAL_FREE_MB) || 45;
const liveSessions = new Set();
setInterval(() => {
    if (!liveSessions.size) return;
    const mem = memoryInfo();
    if (mem.freeMB >= CRITICAL_FREE_MB) return;
    let oldest = null;
    for (const sess of liveSessions) if (!oldest || sess.startedAt < oldest.startedAt) oldest = sess;
    if (oldest) oldest.kill(`only ${mem.freeMB} MB free`);
}, 5000).unref();

// ---- open sessions ~1 s apart ----
const OPEN_GAP_MS = Number(process.env.OPEN_GAP_MS) || 1200;
let nextOpenAt = 0;
async function staggerOpen() {
    const now = Date.now();
    const at = Math.max(now, nextOpenAt);
    nextOpenAt = at + OPEN_GAP_MS;
    if (at > now) await wait(at - now);
}

// ---- the one shared Chromium ----
// Chromium slowly grows over many hours. When every bot is idle (waiting out a cool-down) and the browser is
// older than BROWSER_RECYCLE_MS, it is closed; the next session starts a fresh, small one.
const BROWSER_RECYCLE_MS = (Number(process.env.BROWSER_RECYCLE_MIN) || 30) * 60 * 1000;
const sharedBrowsers = new Map(); // "headless|chrome" -> { browser } or { launching }

setInterval(() => {
    if (sessionsActive > 0 || sessionsWaiting > 0 || liveSessions.size > 0) return;
    for (const [key, e] of sharedBrowsers) {
        if (e.browser && Date.now() - e.startedAt > BROWSER_RECYCLE_MS) {
            sharedBrowsers.delete(key); // removed first, so the next session launches a new one
            e.browser.close().catch(() => {});
        }
    }
}, 60000).unref();

// Logins of all bots go through one line, a few seconds apart (a burst of simultaneous logins from one IP looks like an attack).
const LOGIN_GAP_MS = Number(process.env.LOGIN_GAP_MS) || 2500;
let lastLoginAt = 0;
let loginLine = Promise.resolve();
function waitLoginTurn() {
    const turn = loginLine.then(async () => {
        const pause = lastLoginAt + LOGIN_GAP_MS - Date.now();
        if (pause > 0) await new Promise((r) => setTimeout(r, pause));
        lastLoginAt = Date.now();
    });
    loginLine = turn.catch(() => {});
    return turn;
}

async function getSharedBrowser(headless, useInstalledChrome) {
    const key = `${headless ? 'headless' : 'window'}|${useInstalledChrome ? 'chrome' : 'chromium'}`;
    const entry = sharedBrowsers.get(key);
    if (entry && entry.browser && entry.browser.isConnected()) return entry.browser;
    if (entry && entry.launching) return entry.launching;

    const launching = (async () => {
        const opts = { headless, args: LEAN_BROWSER_ARGS };
        if (useInstalledChrome) opts.channel = 'chrome';
        const browser = await chromium.launch(opts);
        browser.on('disconnected', () => {
            const cur = sharedBrowsers.get(key);
            if (cur && cur.browser === browser) sharedBrowsers.delete(key); // crashed: the next session relaunches it
        });
        sharedBrowsers.set(key, { browser, startedAt: Date.now() });
        return browser;
    })();
    sharedBrowsers.set(key, { launching });
    try {
        return await launching;
    } catch (e) {
        sharedBrowsers.delete(key);
        throw e;
    }
}

function createBot(botId) {
    let LOG = (line) => process.stdout.write(`[Bot ${botId}] ${line}\n`);
    const console = {
        log: (...a) => LOG(a.join(' ')),
        error: (...a) => LOG(a.map(x => (x && x.message) || x).join(' ')),
    };
    let STOPPED = false;
    let killedForMemory = ''; // set when the memory safety valve closed this bot's session
    let activeContext = null; // this bot's current browser context (its own session inside the shared Chromium)

    // ---- Live booking progress (shown at the top of the console in the UI) ----
    // One entry per pilgrim row: status = 'pending' | 'booking' | 'booked'.
    let progressFn = () => {};
    let progress = { items: [], step: '', round: 0, session: 0 };
    let lastDate = '';   // date picked in the current round, e.g. "Nov 24 2026"
    let lastSlot = '';   // slot picked in the current round, e.g. "05:00 - 06:00"
    const emitProgress = () => { try { progressFn(JSON.parse(JSON.stringify(progress))); } catch (e) { /* never break the bot */ } };
    const setStep = (text) => { progress.step = text; emitProgress(); };
    // One-line status printed INTO the console log, so it is visible even if the page has no status panel.
    const logSummary = () => {
        const items = progress.items;
        if (!items.length) return;
        const lm = progress.lastMessage;
        const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour12: false });
        const booked = items.filter((i) => i.status === 'booked');
        const going = items.filter((i) => i.status === 'booking');
        const waiting = items.filter((i) => i.status === 'pending');
        console.log(`📊 STATUS: Booked ${booked.length}/${items.length}` +
            (booked.length ? ` [${booked.map((i) => `row ${i.row} at ${clock(i.bookedAt)}, ${i.date || '-'}, slot ${i.slot || '-'}${i.txnId ? ', txn ' + i.txnId : ''}`).join(' | ')}]` : '') +
            ` | In progress: ${going.length ? going.map((i) => 'row ' + i.row).join(', ') : 'none'}` +
            ` | Remaining: ${waiting.length + going.length ? [...going, ...waiting].map((i) => 'row ' + i.row).join(', ') : 'none'}` +
            (items.some((i) => i.skipped && i.status !== 'booked') ? ` | Skipped (retry later): ${items.filter((i) => i.skipped && i.status !== 'booked').map((i) => 'row ' + i.row + (i.note ? ` - site said: "${i.note.split('"')[1] || ''}"` : '')).join(', ')}` : '') +
            (lm ? ` | Last site message: "${lm.text}" -> ${lm.action}` : ''));
    };
    // Remembers the last message the SITE showed (and what the bot did about it), per pilgrim and overall,
    // so it is visible in the status panel at the top of the console.
    const noteSiteMessage = (kind, text, rows, action) => {
        const at = new Date().toISOString();
        progress.lastMessage = { kind, text, action, at, rows };
        for (const it of progress.items) {
            if (rows.includes(it.row)) it.note = `${action}: "${text}"`;
        }
        emitProgress();
        logSummary();
    };
    const setStatus = (rows, status, extra) => {
        for (const it of progress.items) {
            if (rows.includes(it.row)) {
                Object.assign(it, { status }, extra || {});
                if (status !== 'pending' && !(extra && 'note' in extra)) it.note = ''; // moving on: the old message no longer applies
            }
        }
        emitProgress();
        logSummary();
    };
    let slotApiDiagnostics = [];
    let cartCalls = [];          // this session's cart / wishlist API calls: { path, status, body } (what the site really answered)
    let wishlistExpected = false; // an Add to Wishlist was accepted and the item has not been booked/cleared yet
    let wishlistExpectTries = 0;
    const FRESH_START_TRIES = 3;       // how many fresh starts (after a pause) are tried when the expected item is not shown
    const FRESH_START_WAIT_MS = 10000; // the pause before such a fresh start
    let wishlistAddOk = 0;       // number of accepted "Add to Wishlist" calls in this bot's life
    let wishlistTouched = false; // "Add to Wishlist" succeeded earlier: after a restart the wishlist is checked MORE patiently

    // Set these as environment variables, or replace the placeholders below.
    //   Windows (cmd):        set SABARI_USER=xxxx && set SABARI_PASS=xxxx && node uthai.js
    //   Windows (PowerShell): $env:SABARI_USER="xxxx"; $env:SABARI_PASS="xxxx"; node uthai.js
    let USERNAME = process.env.SABARI_USER || '';
    let PASSWORD = process.env.SABARI_PASS || '';

    // -------------------------------------------------------------------------
    // --- 1. CONFIGURATION CONSTANTS ---
    // -------------------------------------------------------------------------

    // Dates to check (use 3-letter month format: Jan, Feb, Mar, Apr, May, Jun, Jul, Aug, Sep, Oct, Nov, Dec)
    // Put your most preferred date FIRST. The first one found available is selected.
    let TARGET_DATES = [
        { label: 'Nov 24', day: '24', month: 'Nov', year: '2026' },
        { label: 'Dec 17', day: '17', month: 'Dec', year: '2026' },
        // { label: 'Jan 14', day: '14', month: 'Jan', year: '2027' },
    ];

    // Pilgrim rows to tick on the pilgrim selection page (row numbers, starting from 1).
    // Example: [1, 3] selects the 1st and 3rd pilgrim rows.
    let PILGRIM_ROWS = [2,3,4,5];

    // Nominee details. The site has one nominee row per selected pilgrim, and this
    // SAME nominee is filled in EVERY row (2, 3, 4, 5 pilgrims... any count).
    //   name:     letters and spaces only, max 32 characters
    //   age:      digits only, max 3 digits
    //   relation: Father, Mother, Son, Daughter, Brother, Sister, Spouse
    let DEFAULT_NOMINEE = { name: 'Example Nominee', age: '30', relation: 'Father' };

    // Optional: use a different nominee for a specific pilgrim row (row number starts at 1).
    // Rows not listed here use DEFAULT_NOMINEE.
    let NOMINEE_OVERRIDES = {
        // 2: { name: 'Kumar', age: '28', relation: 'Brother' },
    };

    // Relation name -> dropdown option value on the site
    const RELATION_VALUES = {
        father: '1',
        mother: '2',
        son: '3',
        daughter: '4',
        brother: '5',
        sister: '6',
        spouse: '11',
    };

    // The specific Route option value for "Pamba - Marakkoottam - 4 Kms"
    let ROUTE_VALUE = '1';
    const ROUTE_SELECTOR = 'select[name="reportingPlace"]';

    // Selector for any available time slot div (used to check if slots loaded)
    const AVAILABLE_SLOT_SELECTOR = 'div.slot-dar-5:has-text("Availability:")';

    // Selector for the clickable parent element of the time slot
    const TIME_SLOT_CLICK_PARENT = '.slot-media:has(.slot-dar-5:has-text("Availability:"))';

    // Slot selection mode:
    //   1 = AUTO       -> script picks the slot itself (first slot that fits all pilgrims,
    //                     otherwise the slot with the most seats).
    //   0 = PARTICULAR -> script picks only from SLOT_PREFERENCES below.
    let AUTO_SLOT_SELECTION = 1;

    // Used only when AUTO_SLOT_SELECTION = 0. Write the time exactly as the site shows it.
    // Put your most preferred slot FIRST; the first one that has seats is selected.
    // If none of them has seats, the round restarts (it will NOT fall back to another slot).
    let SLOT_PREFERENCES = [
        '05:00 - 06:00',
        // '10:00 - 11:00',
        // '11:00 - 12:00',
    ];

    const MONTH_NAMES = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

    // --- Timeout settings ---
    // Every click / fill / wait / navigation gives up after this many ms (Playwright's default is 30000).
    const ACTION_TIMEOUT_MS = 10000;
    // Only two waits stay longer, because the site can be slow there: the slot cards
    // loading after the route is picked, and the payment page loading after "Proceed".
    const SLOW_WAIT_MS = 30000;

    // --- Never-stop retry settings ---
    // If a round fails (no slot, page error, booking not confirmed...), the whole flow restarts
    // from the first step (the wishlist is cleared again) and the same pilgrims are retried.
    //   * MAX_RETRIES retries (default 5), RETRY_DELAY_MS apart, reuse the same browser.
    //   * If the retries are used up, the browser is closed, the bot waits COOLDOWN_MS
    //     (default 1 minute) and then starts again from a FRESH browser and a fresh LOGIN.
    //   * The bot NEVER gives up. It ends only when every pilgrim is booked, or you press Stop.
    let MAX_RETRIES = 5;
    let RETRY_DELAY_MS = 5000;
    let COOLDOWN_MS = 60000;

    // Wishlist check: how long to wait for the "Clear Wishlist" button before the wishlist is
    // judged empty. If WISHLIST_DOUBLE_CHECK is true, the page is reloaded ONCE and checked again
    // before trusting "empty" (costs a few seconds per round; set to false to skip it).
    const WISHLIST_WAIT_MS = 3000;
    const WISHLIST_RELOADS = 2;          // the page is reloaded and checked again this many times before the wishlist is called empty
    const WISHLIST_DOUBLE_CHECK = false; // fresh browser every attempt, so no extra reload is needed

    // How many times to click "Add to Wishlist" if the Proceed popup does not appear.
    const ADD_TO_WISHLIST_ATTEMPTS = 3;
    // The site books at most 5 pilgrims at a time ("Others (Upto 5 Pilgrims)"). With more pilgrims than that, each round
    // books up to 5 (or fewer if the slot has fewer seats) and the next round takes the next ones.
    const MAX_PILGRIMS_PER_BOOKING = 5;

    // --- Booking success check ---
    // A round counts as BOOKED ONLY when the "Booking Confirmation" popup appears after the final
    // "Proceed" and it says the transaction is successful, e.g.:
    //   <div class="feedback_form"> Booking Confirmation ... Your transaction is successful with
    //   Transaction ID:1928712499 ... Please rate Us ... <button id="regi_continue"> OK </button>
    // If a popup appears but does NOT say that, or nothing appears, the round FAILED and the whole
    // flow restarts from a fresh browser and a fresh login.
    const FEEDBACK_WAIT_MS = 60000; // how long to wait for the popup after the final "Proceed"
    const CONFIRM_POPUP_SELECTOR = '.feedback_form';
    const CONFIRM_OK_SELECTOR = '.feedback_form button#regi_continue, .feedback_form button.btn-addto-pop';
    const CONFIRM_SUCCESS_REGEX = /transaction is successful|transaction id\s*:?\s*\d+/i;
    let lastTransactionId = ''; // Transaction ID read from the popup of the latest confirmed booking

    // Remembers who each pilgrim row is (by its text), so after some pilgrims are booked
    // and the list changes, the remaining ones are still found correctly.
    const pilgrimIdentity = {};

    // -------------------------------------------------------------------------
    // --- 2. MAIN EXECUTION FUNCTION ---
    // -------------------------------------------------------------------------

    const hostOf = (url) => { try { return new URL(url).hostname || 'unknown host'; } catch (e) { return 'unknown host'; } };

    /** Waits ms milliseconds but returns early if Stop is pressed. */
    async function sleep(ms) {
        const end = Date.now() + ms;
        while (!STOPPED && Date.now() < end) {
            await new Promise((r) => setTimeout(r, Math.max(0, Math.min(500, end - Date.now()))));
        }
    }

    // ---- request diagnostics (the "Slot API activity" / "recent requests" lines in the log) ----
    // IMPORTANT: Playwright keeps one object in Node's memory for EVERY request it reports to a
    // listener, until the browser context is closed. The date-waiting loop reloads the page every
    // ~7 s for hours, so permanent 'response'/'requestfailed' listeners made Node grow by ~100 MB per
    // bot per 40 minutes and eventually crashed the whole server. So the listeners are ON only during the
    // short phases that use them (login, route/slot, checkout) and OFF during the date loop.
    let diagListeners = null;
    const apiNote = (method, url, status) => {
        let where = hostOf(url);
        try {
            const u = new URL(url);
            // Keep the path for failures and for wishlist calls, so the log shows exactly what failed.
            if (status === 'failed' || status >= 400 || /wish|cart/i.test(u.pathname)) where = u.hostname + u.pathname;
        } catch (e) { /* keep host only */ }
        if (/addToWishlist/i.test(url) && String(status).startsWith('2')) { wishlistTouched = true; wishlistAddOk++; wishlistExpected = true; wishlistExpectTries = 0; } // an item may now sit in the wishlist
        slotApiDiagnostics.push(`${method} ${where} ${status}`);
        if (slotApiDiagnostics.length > 30) slotApiDiagnostics.shift();
    };
    function diagOn(page) {
        if (diagListeners) return;
        const onResponse = (response) => {
            const request = response.request();
            if (request.resourceType() !== 'xhr' && request.resourceType() !== 'fetch') return;
            apiNote(request.method(), response.url(), response.status());
            if (/tofcart|wishlist|cart/i.test(response.url())) {
                let path = response.url();
                try { path = new URL(response.url()).pathname; } catch (e) { /* keep */ }
                const entry = { path, status: response.status(), body: '' };
                cartCalls.push(entry);
                if (cartCalls.length > 8) cartCalls.shift();
                response.text().then((t) => {
                    try { const j = JSON.parse(t); if (j && typeof j.cartId === 'number') entry.cartId = j.cartId; } catch (e) { /* not JSON (e.g. an HTML 403 page) */ }
                    entry.body = t.replace(/\s+/g, ' ').slice(0, 300);
                }).catch(() => {});
            }
        };
        const onFailed = (request) => {
            if (request.resourceType() !== 'xhr' && request.resourceType() !== 'fetch') return;
            apiNote(request.method(), request.url(), 'failed');
            if (/tofcart|wishlist|cart/i.test(request.url())) {
                let path = request.url();
                try { path = new URL(request.url()).pathname; } catch (e) { /* keep */ }
                cartCalls.push({ path, status: 'failed', body: '' });
                if (cartCalls.length > 8) cartCalls.shift();
            }
        };
        page.on('response', onResponse);
        page.on('requestfailed', onFailed);
        diagListeners = { page, onResponse, onFailed };
    }
    function diagOff() {
        if (!diagListeners) return;
        const { page, onResponse, onFailed } = diagListeners;
        page.off('response', onResponse);
        page.off('requestfailed', onFailed);
        diagListeners = null;
    }

    /**
     * Opens a brand-new, fully isolated browser session (own cookies / storage, so the next step is a
     * fresh login) inside the shared Chromium.
     */
    async function openSession() {
        cartCalls = []; // a new browser session: only its own cart/wishlist answers count
        diagListeners = null; // the old page is gone: the new page needs its OWN request listeners
        // Browser choice:
        //  * "Use my installed Google Chrome" ticked -> your real Chrome (same as the original test.js).
        //  * otherwise Playwright's own Chromium.
        await staggerOpen();
        const browser = await getSharedBrowser(HEADLESS, USE_INSTALLED_CHROME);
        if (STOPPED) throw new Error('Stopped');

        let context = null;
        let page;
        let liveSession = null;
        try {
            // Same browser identity as the old, working bot: a fixed Windows Chrome user agent.
            // (This also avoids the "HeadlessChrome" name that makes the site load a blank page.)
            context = await browser.newContext({
                viewport: { width: 1366, height: 850 },
                userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                serviceWorkers: 'block',   // no background service worker (saves memory)
                reducedMotion: 'reduce',   // fewer animation frames to render
                acceptDownloads: false,
            });
            if (LITE_MODE) await context.route(ANALYTICS_RE, (route) => route.abort()); // trackers are not needed
            activeContext = context;
            page = await context.newPage();
            liveSession = {
                startedAt: Date.now(),
                kill: (reason) => {
                    killedForMemory = reason;
                    console.log(`⚠️ Memory is almost full (${reason}). Closing this browser session so the server does not crash; it restarts when memory is free.`);
                    context.close().catch(() => {});
                },
            };
            liveSessions.add(liveSession);
        } catch (e) {
            if (liveSession) liveSessions.delete(liveSession);
            if (context) await context.close().catch(() => {}); // never leave a session open if setup fails
            activeContext = null;
            throw e;
        }

        // All actions and navigations time out after ACTION_TIMEOUT_MS instead of 30 s.
        page.setDefaultTimeout(ACTION_TIMEOUT_MS);
        page.setDefaultNavigationTimeout(ACTION_TIMEOUT_MS);

        diagOn(page); // request diagnostics (switched OFF during the long date-waiting loop, see selectDateOnly)
        page.on('pageerror', (error) => console.error(`Browser page error: ${error.message}`));

        return { context, page, liveSession };
    }

    async function runBookingBot() {
        let remaining = [...PILGRIM_ROWS]; // pilgrim rows still NOT confirmed booked
        for (const k of Object.keys(pilgrimIdentity)) delete pilgrimIdentity[k];
        progress = { items: PILGRIM_ROWS.map((row) => ({ row, status: 'pending' })), step: 'Starting', round: 0, session: 0 };
        emitProgress();
        let failures = 0;   // failed attempts in a row (reset after a success or after the cool-down)
        // Pilgrims the site refused with "You cannot make transaction until you avail previous booking".
        // They are skipped while other pilgrims are still waiting, and tried again when those are done.
        let skipped = [];
        let retryingSkipped = false;        // true while the previously skipped pilgrims are being tried again
        let skippedGroup = [];              // the pilgrims that were skipped, when this second phase started
        // How many times each pilgrim's Photo ID was changed. Every time the blocked message comes back
        // the Photo ID is changed again (new random Voter ID), up to MAX_EDITS_PER_PILGRIM times.
        const MAX_EDITS_PER_PILGRIM = 3;
        const editCounts = new Map();
        let forceCooldown = false;
        let nextWaitMs = 0; // set by an error that wants a longer pause before the next fresh start
        let pendingStreak = 0;              // the "pending booking / quota" message in a row
        const PENDING_STREAK_MAX = 3;       // after this many in a row: restart from login instead of retrying here // true when only skipped pilgrims are left (wait before trying them again)
        const syncSkipped = () => {
            for (const it of progress.items) it.skipped = skipped.includes(it.row);
            emitProgress();
        };
        let round = 0;
        let session = 0;

        // Outer loop = one browser session per pass. It only ends when everyone is booked or Stop is pressed.
        while (remaining.length > 0 && !STOPPED) {
            session++;
            progress.session = session;
            setStep(`Session ${session}: opening a fresh browser and logging in`);
            let context = null;
            let liveSessionRef = null;
            let releaseSlot = null;
            try {
                // Memory guard: wait here if the server is full (other bots are using the memory).
                releaseSlot = await acquireSessionSlot(() => STOPPED, ({ active, max, freeMB }) => {
                    console.log(`⏳ Waiting for a free browser slot (${active}/${max} in use, ${freeMB} MB free). This bot starts as soon as another bot closes its browser.`);
                    setStep(`Session ${session}: waiting for a free browser slot (${active}/${max} in use)`);
                });
                console.log(`\n######## SESSION ${session}: opening a fresh browser, login starts from scratch ########`);
                setStep(`Session ${session}: opening a fresh browser and logging in`);
                const opened = await openSession();
                context = opened.context;
                liveSessionRef = opened.liveSession;
                const page = opened.page;
                let nextFromDate = false; // true -> next round skips login and starts at date selection

                while (remaining.length > 0 && !STOPPED) {
                    round++;
                    progress.round = round;
                    lastDate = ''; lastSlot = '';

                    // Pilgrims to book now = everyone not booked and not skipped. When only skipped
                    // pilgrims are left, they are tried again.
                    let pending = remaining.filter((r) => !skipped.includes(r));
                    if (pending.length === 0 && skipped.length > 0) {
                        console.log(`\n🔄 All other pilgrims are done. Trying the skipped pilgrim(s) again: rows ${skipped.join(', ')}`);
                        retryingSkipped = true;
                        skippedGroup = [...skipped];
                        skipped = [];
                        syncSkipped();
                        pending = [...remaining];
                    }

                    console.log(`\n==================== ROUND ${round} ====================`);
                    console.log(`Pilgrims to book now (rows): ${pending.join(', ')}${skipped.length ? `   |   Skipped for later: ${skipped.join(', ')}` : ''}`);
                    logSummary();

                    try {
                        // Returns rows only after the booking was CONFIRMED (see verifyBookingSuccess).
                        const fromDate = nextFromDate;
                        nextFromDate = false;
                        const bookedRows = await runOneRound(page, pending, fromDate);

                        if (!bookedRows || bookedRows.length === 0) {
                            throw new Error('No pilgrim could be booked in this round.');
                        }

                        // Confirmed booked -> remove them from the remaining list.
                        remaining = remaining.filter((r) => !bookedRows.includes(r));
                        skipped = skipped.filter((r) => remaining.includes(r));
                        failures = 0;
                        pendingStreak = 0;
                        forceCooldown = false;
                        setStatus(bookedRows, 'booked', { bookedAt: new Date().toISOString(), date: lastDate, slot: lastSlot, txnId: lastTransactionId });
                        setStep(remaining.length ? `Booked ${bookedRows.length}. Waiting to book the remaining ${remaining.length}` : 'All pilgrims booked');
                        console.log(`✅ Booked row(s): ${bookedRows.join(', ')}. Remaining: ${remaining.length ? remaining.join(', ') : 'none'}`);
                        if (remaining.length > 0) {
                            console.log('ℹ️ Some pilgrims are still left. Next round starts from a fresh browser and a fresh login.');
                            break;
                        }
                    } catch (err) {
                        if (STOPPED) break;

                        // The memory safety valve closed this browser to keep the server alive: not a booking
                        // failure, just open a new session (it waits for free memory first).
                        if (killedForMemory) {
                            console.log(`♻️ Browser session closed to free memory (${killedForMemory}). Starting a new session when memory is free.`);
                            killedForMemory = '';
                            break;
                        }

                        // Site said "pending booking for the same slot / quota not available":
                        // stay in this browser and retry from date selection (no new login).
                        if (err && err.restartFromDate) pendingStreak++; else pendingStreak = 0;
                        if (err && err.restartFromDate && pendingStreak >= PENDING_STREAK_MAX) {
                            console.log(`🔄 The same site message came ${pendingStreak} times in a row. Restarting from LOGIN with a fresh session instead of retrying the same page.`);
                            pendingStreak = 0; // continue below as a normal failure (fresh browser + login)
                            err.restartFromDate = false;
                        }
                        if (err && err.restartFromDate) {
                            setStatus(remaining, 'pending', { slot: '', date: '' });
                            noteSiteMessage('pending-slot', err.siteMessage || '', (err.rows && err.rows.length) ? err.rows : pending, 'Retry from date selection');
                            setStep(`Round ${round}: site said "${err.siteMessage || ''}". Retrying from date selection`);
                            console.log(`🔁 Retrying from DATE SELECTION in ${RETRY_DELAY_MS / 1000}s (same browser, no new login)...`);
                            nextFromDate = true;
                            await sleep(RETRY_DELAY_MS);
                            continue;
                        }

                        // Site said "You cannot make transaction until you avail previous booking":
                        // skip THESE pilgrims for now, carry on with the others, retry the skipped ones last.
                        // The skipped pilgrims are blocked AGAIN: change their pilgrim details (Photo ID),
                        // then restart from login and book them.
                        if (err && err.skipUser) {
                            // Edit RIGHT AWAY on the first "previous booking" message (no skipping first): only the pilgrims
                            // the site blocked in this attempt are edited, then booking restarts for them + everyone left.
                            const blockedNow = (err.rows && err.rows.length) ? err.rows : pending.slice(0, 1);
                            const toEdit = blockedNow.filter((r) => remaining.includes(r) && (editCounts.get(r) || 0) < MAX_EDITS_PER_PILGRIM);
                            if (toEdit.length > 0) {
                                console.log(`\n🛠 The skipped pilgrim(s) are still blocked. Changing the pilgrim details (Photo ID -> new Voter ID) of rows: ${toEdit.map((r) => `${r} (edit ${(editCounts.get(r) || 0) + 1}/${MAX_EDITS_PER_PILGRIM})`).join(', ')}`);
                                setStep(`Changing pilgrim details (Photo ID) of row(s) ${toEdit.join(', ')}`);
                                try {
                                    const res = await changePilgrimDetails(page, toEdit);
                                    res.edited.forEach((r) => editCounts.set(r, (editCounts.get(r) || 0) + 1));
                                    res.failed.forEach((r) => editCounts.set(r, (editCounts.get(r) || 0) + 1)); // a failed edit also uses up one of the tries
                                    if (res.removed.length) {
                                        remaining = remaining.filter((r) => !res.removed.includes(r));
                                        setStatus(res.removed, 'removed', { note: 'No Edit button on the Pilgrim List (already booked). Removed from this booking.', slot: '', date: '' });
                                        console.log(`🗑 Removed from the booking list: rows ${res.removed.join(', ')}`);
                                    }
                                    console.log(`🛠 Details changed for rows: ${res.edited.length ? res.edited.join(', ') : 'none'}${res.failed.length ? `   |   could not change rows: ${res.failed.map((r) => `${r} [${(res.reasons && res.reasons[r]) || 'unknown'}]`).join('; ')}` : ''}`);
                                    if (res.failed.length) noteSiteMessage('edit-failed', Object.values(res.reasons || {}).join(' ; ').slice(0, 300), res.failed, 'Edit failed');
                                } catch (editErr) {
                                    if (STOPPED) break;
                                    console.log(`⚠️ Changing the pilgrim details stopped: ${editErr.message.split('\n')[0]}`);
                                }
                                retryingSkipped = false;
                                skipped = [];
                                skippedGroup = [];
                                syncSkipped();
                                setStatus(remaining, 'pending', { slot: '', date: '' });
                                logSummary();
                                forceCooldown = false; // no waiting: book straight away with the updated details
                                setStep('Pilgrim details changed. Restarting from login to book them');
                                console.log('🔁 Closing the browser and restarting from LOGIN to book these pilgrim(s)...');
                                break;
                            }
                            // every one of them already had its details changed the maximum number of times:
                            console.log(`ℹ️ These pilgrims already had their details changed ${MAX_EDITS_PER_PILGRIM} times and are still blocked. Not editing again; they stay skipped and are retried later.`);
                            // fall through to the normal skip handling below
                        }

                        if (err && err.skipUser) {
                            const rows = (err.rows && err.rows.length) ? err.rows : pending.slice(0, 1);
                            skipped = [...new Set([...skipped, ...rows])];
                            setStatus(remaining, 'pending', { slot: '', date: '' });
                            syncSkipped();
                            noteSiteMessage('blocked', err.siteMessage || '', rows, 'Skipped for now');
                            const others = remaining.filter((r) => !skipped.includes(r));
                            console.log(`⏭ Skipping pilgrim row(s) ${rows.join(', ')} for now (previous booking not availed). ` +
                                (others.length
                                    ? `Continuing with rows ${others.join(', ')}; the skipped ones are tried again after those are done.`
                                    : 'No other pilgrims are left, so the skipped ones will be tried again after a short wait.'));
                            logSummary();
                            if (others.length === 0) forceCooldown = true;
                            setStep(`Skipped row(s) ${rows.join(', ')} - site said: "${err.siteMessage || ''}". Restarting from login`);
                            console.log('🔁 Closing the browser and restarting from LOGIN...');
                            break;
                        }

                        failures++;
                        nextWaitMs = (err && err.coolDownMs) || 0;
                        // Pilgrims that were "in progress" in this round go back to waiting.
                        setStatus(remaining, 'pending', { slot: '', date: '' });
                        if (err && err.skipUser) setStep(`Round ${round}: previous booking not availed. Restarting from login`);
                        setStep(`Round ${round} failed. Retrying from login...`);
                        console.error(`⚠️ Round ${round} failed: ${String(err && err.message || err).split('\n')[0]}`);
                        console.log(`Still not booked: rows ${remaining.join(', ')}`);

                        // EVERY failure ends this browser session. The browser is closed in the
                        // `finally` below (cookies, login, Angular form state are all thrown away)
                        // and the next attempt opens a brand-new browser and logs in again.
                        // Reusing the old page was the bug: goto('#/darshan') on a page that is
                        // already on #/darshan does not reload it, so the old, half-filled form
                        // (Select Route invalid) was reused.
                        if (failures <= MAX_RETRIES) {
                            console.log(`🔁 Retry ${failures}/${MAX_RETRIES} in ${Math.max(RETRY_DELAY_MS, nextWaitMs) / 1000}s: closing the browser, clearing the session, restarting from LOGIN...`);
                        }
                        break;
                    }
                }
            } catch (err) {
                // Browser could not be launched / crashed outside a round. Count it like a failed attempt.
                if (!STOPPED) {
                    failures++;
                    const why = String(err && err.message || err).split('\n')[0];
                    console.error(`⚠️ Browser session problem: ${why}`);
                    if (/EAGAIN|ENOMEM|spawn/i.test(why)) {
                        console.error('ℹ️ The server could not start a browser process (process or memory limit). All bots share ONE Chromium now, so this should be rare; if it keeps happening, the server needs more memory.');
                    }
                }
            } finally {
                activeContext = null;
                if (liveSessionRef) liveSessions.delete(liveSessionRef);
                if (context) await context.close().catch(() => {}); // closes this session only (cookies/login gone)
                if (releaseSlot) releaseSlot();                      // give the slot (and its memory) to a waiting bot
            }

            if (STOPPED || remaining.length === 0) break;

            if (failures > MAX_RETRIES || forceCooldown) {
                console.log(forceCooldown
                    ? `\n⏳ Only skipped pilgrims are left. Waiting ${COOLDOWN_MS / 1000}s, then trying them again from LOGIN with a fresh browser...`
                    : `\n⏳ ${MAX_RETRIES} retries did not work. Waiting ${COOLDOWN_MS / 1000}s, then restarting from LOGIN with a fresh browser...`);
                await sleep(COOLDOWN_MS);
                failures = 0;
                forceCooldown = false;
            } else {
                await sleep(Math.max(RETRY_DELAY_MS, nextWaitMs));
            }
            nextWaitMs = 0;
        }

        if (STOPPED) {
            console.log('\n⏹ Stopped by user.');
        } else {
            const removedCount = progress.items.filter((i) => i.status === 'removed').length;
            console.log(removedCount
                ? `\n🎉 Automation finished. Booked: ${progress.items.filter((i) => i.status === 'booked').length}, removed (already booked): ${removedCount}.`
                : '\n🎉 ALL PILGRIMS ARE BOOKED. Automation finished.');
        }
    }

    /**
     * One full booking pass (login -> clear wishlist -> date -> route/slot -> pilgrims -> nominees -> checkout)
     * for as many of the remaining pilgrims as the chosen slot has room for.
     * Returns the list of pilgrim rows ONLY if the booking was confirmed; otherwise it throws.
     */
    async function runOneRound(page, remaining, fromDate) {
        if (fromDate) {
            // Same browser and same login: just reload the booking page and start at the date.
            console.log('--- RETRY FROM DATE SELECTION (same browser, no new login) ---');
            setStep(`Round ${progress.round}: reloading the page and selecting the date again`);

            // "Pending booking" usually means an item is sitting in the wishlist. The page is already showing
            // it, so look at it RIGHT NOW (before the reload) and continue or clear it.
            let wl = await quickWishlistCheck(page, remaining, 0);
            if (wl && wl.resumed) return wl.resumed;

            // Reload, and watch whether the site actually answers its wishlist request. If the site REFUSES
            // that request (HTTP 403 ...), this session can never see or clear the wishlist, and retrying here
            // would repeat the same message forever: restart from a fresh login instead.
            const cartAnswer = page.waitForResponse((r) => /getCartDetails/i.test(r.url()), { timeout: 12000 }).catch(() => null);
            await page.reload();
            await page.waitForSelector(ROUTE_SELECTOR, { state: 'visible', timeout: ACTION_TIMEOUT_MS });
            const cart = await cartAnswer;
            if (cart && cart.status() >= 400) {
                console.log(`⚠️ The site refused the wishlist request (HTTP ${cart.status()}), so the wishlist could not be read this time. Continuing.`);
            }
            wl = await quickWishlistCheck(page, remaining, cart ? 4000 : WISHLIST_WAIT_MS);
            if (wl && wl.resumed) return wl.resumed;
            if (!wl) {
                console.log('ℹ️ The site says a booking is already pending / quota is not available, but the wishlist is empty. That slot probably has no free quota for this many pilgrims right now, or an unpaid booking exists in Transaction History.');
            }
        } else {
            console.log('--- STARTING LOGIN & NAVIGATION ---');
            setStep(`Round ${progress.round}: logging in and checking the wishlist`);
            const resumedRows = await loginAndOpenBookingPage(page, remaining);
            if (resumedRows) return resumedRows; // the wishlist item was booked directly (slot was available)
        }

        // Date selection (loops/refreshes until the target date is available)
        setStep(`Round ${progress.round}: waiting for the date to open`);
        const dateSelected = await selectDateOnly(page, remaining);
        if (dateSelected && dateSelected.resumedRows) return dateSelected.resumedRows; // booked from the wishlist
        if (!dateSelected) {
            throw new Error('Failed to select a date.');
        }

        // Route + slot. The slot's availability decides how many pilgrims we can book now.
        setStep(`Round ${progress.round}: selecting route and time slot`);
        const slot = await selectRouteAndSlot(page, Math.min(remaining.length, MAX_PILGRIMS_PER_BOOKING));
        if (!slot.ok) {
            throw new Error('Failed to select a slot after route selection.');
        }

        const countThisRound = Math.min(slot.availability, remaining.length, MAX_PILGRIMS_PER_BOOKING);
        const rowsThisRound = remaining.slice(0, countThisRound);
        lastSlot = slot.time || '';
        setStatus(rowsThisRound, 'booking', { slot: lastSlot, date: lastDate });
        setStep(`Round ${progress.round}: booking ${rowsThisRound.length} pilgrim(s) in slot ${lastSlot || '?'}`);

        if (countThisRound < remaining.length) {
            const why = slot.availability < Math.min(remaining.length, MAX_PILGRIMS_PER_BOOKING)
                ? `only ${slot.availability} seat(s) available`
                : `at most ${MAX_PILGRIMS_PER_BOOKING} pilgrims can be booked at a time (${slot.availability} seat(s) available)`;
            console.log(`ℹ️ ${remaining.length} pilgrim(s) remain, but ${why}. Booking ${countThisRound} now (rows ${rowsThisRound.join(', ')}), the next ones in the next round.`);
        } else {
            console.log(`ℹ️ Enough seats (${slot.availability}) for all ${remaining.length} remaining pilgrim(s).`);
        }

        // Select "Others (Upto 5 Pilgrims)"
        try {
            await page.locator('mat-radio-button:has-text("Others")').first().locator('label').click({ timeout: 3000 });
        } catch (e) {
            await page.click('#mat-radio-3'); // fallback to the original selector
        }
        console.log('Selected "Others" group option.');

        // Click Select Pilgrim Button
        await Promise.all([
            page.waitForURL('**/piligrimServiceMaster', { timeout: ACTION_TIMEOUT_MS }),
            page.click('button:has-text("Select Pilgrim")')
        ]);
        console.log('Clicked "Select Pilgrim" and navigated to selection page.');

        // Select only the pilgrims that fit
        const picked = await selectPilgrims(page, rowsThisRound);
        if (picked.length === 0) {
            throw new Error('No pilgrim could be ticked on the selection page.');
        }
        for (const it of progress.items) {
            if (pilgrimIdentity[it.row]) it.label = pilgrimIdentity[it.row].slice(0, 40);
        }
        emitProgress();

        // Submit on pilgrim page
        await Promise.all([
            page.waitForURL('**/darshan', { timeout: ACTION_TIMEOUT_MS }),
            page.click('button#regi_continue:has-text("Submit")')
        ]);
        console.log('Clicked Submit on Pilgrim page and returned to darshan page.');

        // Nominee details (every nominee row on the page)
        setStep(`Round ${progress.round}: filling nominee details`);
        await fillNominees(page, picked);

        // "No" for both contribution options
        await selectContributionNo(page);

        // Wishlist & checkout steps (throws if the booking is not confirmed)
        setStep(`Round ${progress.round}: checkout and payment`);
        try {
            await handleFinalSteps(page);
        } catch (e) {
            if (e && (e.skipUser || e.restartFromDate)) e.rows = picked.map((p) => p.row); // which pilgrims this message is about
            throw e;
        }

        return picked.map((p) => p.row);
    }

    // -------------------------------------------------------------------------
    // --- 3. HELPER FUNCTIONS ---
    // -------------------------------------------------------------------------

    /**
     * Initial steps: open the site, login if needed, go to the Virtual-Q booking page,
     * then clear the wishlist if it has an item. Runs at the start of EVERY round.
     */
    async function loginAndOpenBookingPage(page, remaining) {
        await waitLoginTurn(); // serialize login attempts across bots
        await page.goto('https://sabarimalaonline.org/#/darshan', {
            waitUntil: 'domcontentloaded',
            timeout: 60000
        });

        // Detect the actual page state. A missing login form does NOT mean the
        // user is authenticated: the site may be showing a human-verification page.
        const readPageState = async () => page.evaluate(() => {
            const visible = (el) => !!el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
            const bodyText = (document.body?.innerText || '').toLowerCase();
            const challenge = /confirm you are human|security check|verify you are human|checking your browser/.test(bodyText);
            const loginVisible = visible(document.querySelector('#email')) && visible(document.querySelector('#password'));
            const bookingVisible = visible(document.querySelector('select[name="reportingPlace"]'));
            const homeVisible = visible(document.querySelector('#container'));
            return {
                challenge,
                loginVisible,
                bookingVisible,
                homeVisible,
                url: location.href,
                title: document.title,
                text: (document.body?.innerText || '').slice(0, 700)
            };
        });

        // Complete any security check manually in the visible browser. This code
        // deliberately does not attempt to solve or bypass verification challenges.
        const waitForManualVerification = async () => {
            console.log('Human verification is displayed. Complete it manually in the browser; waiting up to 180 seconds.');
            await page.waitForFunction(() => {
                const text = (document.body?.innerText || '').toLowerCase();
                return !/confirm you are human|security check|verify you are human|checking your browser/.test(text);
            }, null, { timeout: 180000, polling: 1000 });
            await page.waitForTimeout(1000);
        };

        let state = await readPageState();
        if (state.challenge) {
            await waitForManualVerification();
            state = await readPageState();
        }

        if (state.loginVisible) {
            if (!USERNAME || !PASSWORD) {
                throw new Error('Login form is visible, but SABARI_USER or SABARI_PASS is not configured.');
            }

            await page.locator('#email').fill(USERNAME);
            await page.locator('#password').fill(PASSWORD);
            const loginButton = page.locator('button#regi_continue');
            await loginButton.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT_MS });
            await page.waitForFunction(() => {
                const button = document.querySelector('button#regi_continue');
                return !!button && !button.disabled;
            }, null, { timeout: ACTION_TIMEOUT_MS });
            await loginButton.click();

            // Wait for a meaningful state change instead of assuming a specific URL.
            await page.waitForFunction(() => {
                const visible = (el) => !!el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
                const text = (document.body?.innerText || '').toLowerCase();
                const challenge = /confirm you are human|security check|verify you are human|checking your browser/.test(text);
                return challenge || visible(document.querySelector('#email')) ||
                    visible(document.querySelector('#container')) ||
                    visible(document.querySelector('select[name="reportingPlace"]'));
            }, null, { timeout: ACTION_TIMEOUT_MS * 3, polling: 500 });

            state = await readPageState();
            if (state.challenge) {
                await waitForManualVerification();
                state = await readPageState();
            }
            if (state.loginVisible) {
                throw new Error('Login did not complete. The login form is still visible; check credentials or the site response.');
            }
            console.log('Login state changed; checking the authenticated page.');
        } else if (state.bookingVisible || state.homeVisible) {
            console.log('Existing session detected from visible page elements.');
        } else {
            throw new Error(`Unrecognized page state; refusing to assume the session is logged in. URL: ${state.url}. Page text: ${state.text}`);
        }

        state = await readPageState();
        if (!state.bookingVisible) {
            if (state.homeVisible) {
                await page.locator('#container').click();
            } else if (!page.url().includes('/darshan')) {
                throw new Error(`Authenticated page was detected, but the Virtual-Q navigation control was not found. URL: ${state.url}`);
            }
            await page.waitForSelector(ROUTE_SELECTOR, { state: 'visible', timeout: ACTION_TIMEOUT_MS * 3 });
        }

        console.log('Virtual-Q booking page is visible.');

        // Wishlist check: if an item is there and its slot is still available,
        // finish that booking. Otherwise clear it and continue the normal flow.
        const resumedRows = await clearWishlistIfPresent(page, () => resumeFromWishlistIfSlotAvailable(page, remaining));
        if (resumedRows) return resumedRows;

        await page.waitForSelector(ROUTE_SELECTOR, { state: 'visible', timeout: ACTION_TIMEOUT_MS });
        console.log('Booking page elements are stable. Starting checks.');
    }

    // --- Resume from an existing wishlist item ---
    // After login: if the wishlist already holds an item AND its slot is still available
    // (the red #slotMsg text beside "Virtual-Q" is blank), click the wishlist's "Proceed" and finish the
    // booking from there. If the slot is NOT available (a message is shown), clear the wishlist.
    const SLOT_MSG_SETTLE_MS = 1500; // the slot message is filled in a moment after the box appears
    let resumeFailedBefore = false;  // if resuming failed once, the next round clears the wishlist instead

    /**
     * Compares the wishlist date (shown as dd-mm-yyyy, e.g. "26-11-2026") with the dates set for this bot
     * (TARGET_DATES). Returns the matching target date, or null if it is different / cannot be read.
     */
    function matchWishlistDate(wishlistDate) {
        const m = String(wishlistDate || '').match(/(\d{1,2})\D+(\d{1,2})\D+(\d{4})/);
        if (!m) return null;
        const day = parseInt(m[1], 10), month = parseInt(m[2], 10), year = parseInt(m[3], 10);
        return TARGET_DATES.find((t) =>
            parseInt(t.day, 10) === day &&
            MONTH_NAMES.indexOf(String(t.month).toUpperCase()) + 1 === month &&
            parseInt(t.year, 10) === year
        ) || null;
    }

    async function resumeFromWishlistIfSlotAvailable(page, remaining) {
        if (resumeFailedBefore) {
            console.log('ℹ️ The previous attempt to continue from the wishlist failed, so the wishlist will be cleared this time.');
            resumeFailedBefore = false;
            return null;
        }

        await page.waitForTimeout(SLOT_MSG_SETTLE_MS);
        const box = page.locator('#wishlist-box').first();
        const slotMsg = await box.locator('#slotMsg').first().innerText({ timeout: 1500 })
            .then((t) => t.replace(/\s+/g, ' ').trim()).catch(() => '');
        const details = await box.evaluate((el) => {
            const out = {};
            el.querySelectorAll('.wishlist-list li').forEach((li) => {
                const label = (li.querySelector('b') || {}).innerText;
                const value = (li.querySelector('.entry') || {}).innerText;
                if (label) out[label.trim()] = (value || '').replace(/\s+/g, ' ').trim();
            });
            return out;
        }).catch(() => ({}));

        const wlDate = details['Date'] || '';
        const wlTime = details['Time'] || '';
        const wlPilgrims = parseInt(details['No. of Pilgrims'], 10);
        console.log(`Wishlist has an item: date ${wlDate || '?'}, time ${wlTime || '?'}, pilgrims ${Number.isNaN(wlPilgrims) ? '?' : wlPilgrims}. Slot message: "${slotMsg || '(none)'}"`);
        if (slotMsg) {
            console.log(`❌ WISHLIST ERROR: "${slotMsg}"  (wishlist item: date ${wlDate || '?'}, time ${wlTime || '?'}, pilgrims ${Number.isNaN(wlPilgrims) ? '?' : wlPilgrims})`);
            setStep(`Wishlist says: "${slotMsg}"`);
            noteSiteMessage('wishlist', slotMsg, remaining, 'Wishlist item cannot be used');
        }

        // 1) The wishlist date must be one of the dates set in the bot (the time slot is NOT compared).
        const matchedDate = matchWishlistDate(wlDate);
        if (!matchedDate) {
            console.log(`Wishlist date "${wlDate || 'unreadable'}" is not one of the bot's dates (${TARGET_DATES.map((t) => `${t.label} ${t.year}`).join(', ')}). Clearing the wishlist.`);
            return null; // caller clears it
        }
        console.log(`✅ Wishlist date ${wlDate} matches the bot's date ${matchedDate.label} ${matchedDate.year}.`);

        // 2) The slot of that wishlist item must still be available.
        if (slotMsg) {
            console.log('Slot is NOT available for the wishlist item. Clearing the wishlist.');
            return null; // caller clears it
        }

        console.log('✅ Slot is available for the wishlist item. Clicking "Proceed" in the wishlist.');
        const count = Number.isNaN(wlPilgrims) || wlPilgrims < 1 ? Math.min(remaining.length, MAX_PILGRIMS_PER_BOOKING) : Math.min(wlPilgrims, remaining.length, MAX_PILGRIMS_PER_BOOKING);
        const rows = remaining.slice(0, count);
        lastDate = `${matchedDate.label} ${matchedDate.year}`; lastSlot = wlTime;
        setStatus(rows, 'booking', { slot: lastSlot, date: lastDate });
        setStep(`Round ${progress.round}: continuing from the wishlist (slot ${wlTime || '?'})`);

        try {
            const wishlistProceed = box.locator('button:has-text("Proceed")').first();
            const TRIES = 3;
            for (let n = 1; n <= TRIES; n++) {
                if (STOPPED) throw new Error('Stopped');
                if (n > 1) {
                    console.log(`🔄 Reloading the page and looking for the wishlist Proceed button again (${n}/${TRIES})...`);
                    await reloadAndReport(page).catch((e) => console.log(`⚠️ Reload problem: ${e.message.split('\n')[0]}`));
                    await page.waitForSelector('#wishlist-box', { state: 'attached', timeout: 15000 }).catch(() => {});
                    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
                }
                try {
                    await wishlistProceed.waitFor({ state: 'visible', timeout: n === 1 ? ACTION_TIMEOUT_MS : 15000 });
                    // The slot message can arrive a moment late: look once more right before clicking.
                    await page.waitForTimeout(800);
                    const lateMsg = await box.locator('#slotMsg').first().innerText({ timeout: 1000 })
                        .then((t) => t.replace(/\s+/g, ' ').trim()).catch(() => '');
                    if (lateMsg) {
                        console.log(`❌ WISHLIST ERROR (appeared before Proceed): "${lateMsg}". Not clicking Proceed; clearing the wishlist.`);
                        setStep(`Wishlist says: "${lateMsg}"`);
                        noteSiteMessage('wishlist', lateMsg, rows, 'Wishlist item cannot be used');
                        setStatus(rows, 'pending', { slot: '', date: '' });
                        return null; // caller clears it
                    }
                    await clickFirstProceed(page, wishlistProceed);
                    break;
                } catch (e) {
                    if (e && (e.restartFromDate || e.skipUser)) throw e; // a known site message
                    if (n === TRIES) throw e;
                    console.log(`⚠️ Wishlist Proceed not usable (${e.message.split('\n')[0]}).`);
                }
            }
            await checkoutFromProceed(page, null, true);
        } catch (err) {
            resumeFailedBefore = true; // next round: clear the wishlist and book normally
            err.fromResume = true;
            throw err;
        }
        return rows;
    }

    /** Clicks "Clear Wishlist", confirms with "Yes" and waits until the item is really gone. */
    async function clearWishlistNow(page, clearBtn) {
        let step = 'closing any open dialog';
        try {
            // An open date picker (or any dialog) puts an overlay over the page that swallows clicks.
            await page.keyboard.press('Escape').catch(() => {});
            await page.locator('.cdk-overlay-backdrop').first().waitFor({ state: 'detached', timeout: 2000 }).catch(() => {});

            // Confirmation popup: "Are you sure you want to clear the Wishlist?" -> Yes
            const yesBtn = page.locator('button.btn-addto-pop:has-text("Yes")').first();
            let confirmed = false;
            for (let attempt = 1; attempt <= 2 && !confirmed; attempt++) {
                step = 'clicking "Clear Wishlist"';
                try { await clearBtn.click({ timeout: 4000 }); } catch (e) { await clearBtn.evaluate((el) => el.click()); }
                console.log(`Clicked "Clear Wishlist"${attempt > 1 ? ` (try ${attempt})` : ''}.`);
                step = 'waiting for the "Yes" confirmation popup';
                const shown = await yesBtn.waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false);
                if (!shown) {
                    const msg = await visibleSiteMessage(page);
                    console.log(`⚠️ The "Yes" confirmation did not appear.${msg ? ` Page says: ${msg}` : ''}`);
                    continue;
                }
                step = 'clicking "Yes"';
                try { await yesBtn.click({ timeout: 4000 }); } catch (e) { await yesBtn.evaluate((el) => el.click()); }
                confirmed = true;
            }
            if (!confirmed) throw new Error('the "Yes" confirmation popup never appeared');

            // The item must really be gone (several signals, not only the button).
            step = 'waiting for the wishlist to disappear';
            let gone = false;
            for (let i = 0; i < 25 && !gone; i++) {
                if (!(await wishlistShowsItem(page))) gone = true; else await page.waitForTimeout(400);
            }
            if (!gone) {
                console.log('⚠️ The wishlist box still shows the item. Reloading the page to check...');
                cartCalls = [];
                await reloadAndReport(page).catch(() => {});
                await page.waitForSelector('#wishlist-box', { state: 'attached', timeout: 15000 }).catch(() => {});
                await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
                await page.waitForTimeout(1500);
                gone = !(await wishlistShowsItem(page));
            }
            if (!gone) throw new Error('the wishlist is still there after pressing Yes');
            console.log('✅ Wishlist cleared.');
            wishlistExpected = false;
        } catch (e) {
            throw new Error(`Clearing the wishlist failed at step "${step}": ${e.message.split('\n')[0]}`);
        }
    }

    /**
     * QUICK wishlist check, used while the bot is already running (date loop, pending-booking message).
     * It only LOOKS at the page: waitMs = 0 means "check right now, wait for nothing".
     *   - no item                                   -> returns null
     *   - item, date matches and slot available     -> books it (Proceed ...) and returns { resumed: rows }
     *   - item otherwise                            -> clears it and returns { cleared: true }
     */
    async function quickWishlistCheck(page, remaining, waitMs) {
        const clearBtn = page.locator('#wishlist-box button:has-text("Clear Wishlist")').first();
        let found = false;
        if (waitMs > 0) {
            // Several signals (Clear button, item lines, "My Wishlist" title), not only the Clear button.
            const end = Date.now() + waitMs;
            while (Date.now() < end && !found) {
                if (STOPPED) throw new Error('Stopped');
                found = await wishlistShowsItem(page);
                if (!found) await page.waitForTimeout(300);
            }
        } else {
            found = await wishlistShowsItem(page);
        }
        if (!found) return null;

        console.log('⚠️ A wishlist item is on the page. Checking it (continue it if the date matches, otherwise clear it).');
        const resumedRows = await resumeFromWishlistIfSlotAvailable(page, remaining);
        if (resumedRows) return { resumed: resumedRows };

        await clearWishlistNow(page, clearBtn);
        return { cleared: true };
    }

    /**
     * If the wishlist box has an item (the "Clear Wishlist" button is visible),
     * clears it and confirms the popup. Does nothing when the wishlist is empty.
     */
    async function describeWishlist(page, when) {
        const info = await page.locator('#wishlist-box').first().evaluate((el) => ({
            text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 220),
            items: el.querySelectorAll('.wishlist-list li').length,
            tag: !!el.querySelector('.wishlist-tag'),
            border: el.style.border || '',
        }), undefined, { timeout: 1500 }).catch(() => null);
        console.log(`   [wishlist diagnostics, ${when}] url=${page.url()}`);
        console.log(`   [wishlist diagnostics, ${when}] box: ${info ? `text="${info.text || '(nothing)'}" | item lines=${info.items} | "My Wishlist" title=${info.tag} | border="${info.border}"` : 'no #wishlist-box element on the page'}`);
        console.log(`   [wishlist diagnostics, ${when}] site cart/wishlist answers: ${cartCalls.length ? cartCalls.slice(-4).map((c) => `${c.path} -> ${c.status} ${c.body ? `"${c.body.slice(0, 160)}"` : ''}`).join(' || ') : 'NONE (the page never asked the site for the wishlist)'}`);
        console.log(`   [wishlist diagnostics, ${when}] recent requests: ${slotApiDiagnostics.slice(-8).join(' | ') || 'none seen'}`);
    }

    /** True when the wishlist box shows an item: the Clear button, the item lines or the "My Wishlist" title. */
    async function wishlistShowsItem(page) {
        return page.locator('#wishlist-box').first().evaluate((el) => {
            const vis = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length));
            const clear = [...el.querySelectorAll('button')].some((b) => /clear wishlist/i.test(b.innerText) && vis(b));
            return clear || el.querySelectorAll('.wishlist-list li').length > 0 || vis(el.querySelector('.wishlist-tag'));
        }, undefined, { timeout: 1500 }).catch(() => false);
    }

    async function clearWishlistIfPresent(page, beforeClear) {
        console.log('--- CHECKING WISHLIST ---');
        try {
            // The wishlist box is part of the booking page. If it never appears, the page itself did
            // not load (blank page / blocked), which is NOT the same as an empty wishlist.
            try {
                await page.waitForSelector('#wishlist-box', { state: 'attached', timeout: 10000 });
            } catch (e) {
                const title = await page.title().catch(() => '');
                const text = await page.locator('body').innerText({ timeout: 3000 })
                    .then((t) => t.replace(/\s+/g, ' ').trim().slice(0, 200)).catch(() => '');
                throw new Error(`The booking page did not load (no wishlist box). Page title: "${title}". Page text: "${text || 'blank'}". The site may be blocking this browser.`);
            }

            // Same selector as the original script (.first() only guards against duplicates).
            const clearBtn = page.locator('#wishlist-box button:has-text("Clear Wishlist")').first();
            const appears = async (ms) => {
                try { await clearBtn.waitFor({ state: 'visible', timeout: ms }); return true; } catch (e) { return false; }
            };

            // After a restart that follows "Add to Wishlist", the item may take a few seconds to load: be patient.
            const patient = wishlistTouched;
            if (patient) {
                console.log('ℹ️ An item was added to the wishlist earlier, so the wishlist is checked patiently (waiting for the page to finish loading).');
                await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
            }
            const lookMs = patient ? 9000 : WISHLIST_WAIT_MS;

            // The site's own answer to its cart call is the best evidence: cartId 0 means the wishlist is EMPTY.
            const latestCart = () => cartCalls[cartCalls.length - 1];
            const serverSaysEmpty = () => { const c = latestCart(); return !!(c && c.status === 200 && c.cartId === 0); };
            const serverRefused = () => { const c = latestCart(); return !!(c && (c.status === 'failed' || c.status >= 400)); };
            const lookFor = async (ms) => {
                const start = Date.now();
                while (Date.now() - start < ms) {
                    if (STOPPED) throw new Error('Stopped');
                    if (await wishlistShowsItem(page)) return true;
                    if (serverSaysEmpty() && Date.now() - start > 1200) return false; // the site said "empty": no need to wait longer
                    if (serverRefused() && Date.now() - start > 1200) return false;  // the site refused: waiting longer will not help
                    await page.waitForTimeout(400);
                }
                return wishlistShowsItem(page);
            };

            let found = await lookFor(lookMs);

            const handleRefused = () => {
                const c = latestCart();
                console.log(`⚠️ The site refused the wishlist request (${c.path} -> ${c.status}), so the wishlist could not be read this time. Continuing; it is checked again at date selection and after Add to Wishlist.`);
                wishlistExpected = false;
            };
            if (!found && serverRefused()) {
                await describeWishlist(page, 'refused');
                handleRefused();
                return;
            }

            // The page is Angular: the wishlist box sometimes does not load on the first visit. Reload and look again,
            // but only when the site has NOT already said "empty", and slowly if it is refusing requests.
            for (let r = 1; r <= WISHLIST_RELOADS && !found; r++) {
                if (serverSaysEmpty()) {
                    console.log('✅ The site itself says the wishlist is empty (getCartDetails answered cartId 0). No reload needed.');
                    break;
                }
                await describeWishlist(page, `look ${r}`);
                console.log(`Wishlist not shown. Reloading the page and checking again (${r}/${WISHLIST_RELOADS})...`);
                cartCalls = []; // only the site's answers to THIS reload count
                await reloadAndReport(page).catch((e) => console.log(`⚠️ Reload problem: ${e.message.split('\n')[0]}`));
                await page.waitForSelector('#wishlist-box', { state: 'attached', timeout: 15000 }).catch(() => {});
                await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
                found = await lookFor(Math.max(lookMs, 4000));
                if (!found && serverRefused()) break; // a refusal after the reload: handled below
            }
            wishlistTouched = false;
            if (found) wishlistExpected = false;
            if (found && !(await clearBtn.isVisible().catch(() => false))) {
                console.log('ℹ️ The wishlist shows an item; waiting for its "Clear Wishlist" button...');
                await appears(5000);
            }

            if (!found) {
                await describeWishlist(page, 'final');

                if (serverSaysEmpty()) {
                    wishlistExpected = false; // nothing is there (never added, already booked or already cleared)
                    console.log('Wishlist is empty (confirmed by the site). Continuing to date selection.');
                    return;
                }
                if (serverRefused()) {
                    handleRefused();
                    return;
                }
                if (!latestCart()) {
                    console.log('⚠️ The page never asked the site for the wishlist in this session, so "empty" is not certain.');
                }
                if (wishlistExpected && wishlistExpectTries < FRESH_START_TRIES) {
                    wishlistExpectTries++;
                    const e = new Error(`An item was added to the wishlist earlier (the site accepted it), but this browser session does not show it. Starting again like a first start after a ${FRESH_START_WAIT_MS / 1000}s pause (${wishlistExpectTries}/${FRESH_START_TRIES}).`);
                    e.coolDownMs = FRESH_START_WAIT_MS;
                    throw e;
                }
                if (wishlistExpected) {
                    console.log(`⚠️ The expected wishlist item was still not shown after ${FRESH_START_TRIES} fresh starts. Treating the wishlist as empty.`);
                    wishlistExpected = false;
                }
                console.log('Wishlist is empty. Continuing.');
                return;
            }

            // An item IS in the wishlist. The hook may decide to book it instead of clearing it.
            if (beforeClear) {
                const handled = await beforeClear();
                if (handled) return handled;
            }

            await clearWishlistNow(page, clearBtn);
        } catch (err) {
            if (!err.fromResume) console.log(`⚠️ Wishlist clear failed: ${err.message.split('\n')[0]}`);
            throw err; // restarts the round so we never continue with a stale wishlist
        }
    }

    /**
     * Builds an exact-match regex for a calendar cell's aria-label.
     * Matches: "Dec 20 2026", "Dec 20, 2026", "December 20, 2026", "December 20 2026", "Dec 020 2026" (leading zero)
     * Does NOT match "Dec 2 2026", "Dec 21 2026", etc.
     */
    function buildLabelRegex(targetDate) {
        const dayNum = String(parseInt(targetDate.day, 10));
        return new RegExp(
            `^${targetDate.month}[a-z]*\\.?\\s+0?${dayNum},?\\s+${targetDate.year}$`,
            'i'
        );
    }

    /** How long to wait for the date picker button after a page load (the site can be slow when busy). */
    const DATE_PAGE_WAIT_MS = 20000;
    /** After this many date-check errors in a row (any step), close the browser and restart from the LOGIN page. */
    const DATE_PAGE_MAX_FAILS = 10;

    /** Logs what the page really looks like (blank? error page? login?) when it does not load. */
    async function describePageState(page) {
        try {
            const title = await page.title().catch(() => '');
            const text = await page.locator('body').innerText({ timeout: 2000 })
                .then((t) => t.replace(/\s+/g, ' ').trim().slice(0, 160)).catch(() => '');
            const appRoot = await page.locator('app-root').count().catch(() => -1);
            console.log(`   [page state] url=${page.url()} | title="${title}" | text="${text || 'BLANK PAGE'}" | app-root elements=${appRoot} | recent requests: ${slotApiDiagnostics.slice(-5).join(' | ') || 'none'}`);
        } catch (e) {
            console.log(`   [page state] could not read the page: ${e.message.split('\n')[0]}`);
        }
    }

    /** Reloads the page and reports an HTTP error status (429 = too many requests, 403 = blocked, 5xx = site down). */
    async function reloadAndReport(page) {
        const resp = await page.reload();
        if (resp && resp.status() >= 400) {
            console.log(`⚠️ The site answered the page reload with HTTP ${resp.status()} ${resp.statusText()}. ${resp.status() === 429 ? 'The site is limiting how often this IP may load it.' : ''}`);
        }
    }

    /** 7 seconds plus a random 0-3 seconds, so several bots do not hit the site in lockstep. */
    const refreshPause = () => 7000 + Math.floor(Math.random() * 3000);

    /**
     * Dynamically navigates the Angular Material calendar to the exact month and year
     * specified in TARGET_DATES and selects the exact target day (only if it is enabled).
     */
    async function selectDateOnly(page, remaining) {
        diagOff(); // no request listeners while waiting for the date (see the note above diagOn)
        try {
            return await selectDateLoop(page, remaining);
        } finally {
            diagOn(page); // the next phases (route/slot, checkout) use the diagnostics again
        }
    }

    async function selectDateLoop(page, remaining) {
        console.log('--- STARTING DATE CHECK LOOP (Dynamic Month/Year Navigation) ---');

        const nextMonthBtn = page.locator('button.mat-calendar-next-button[aria-label="Next month"]');
        const prevMonthBtn = page.locator('button.mat-calendar-previous-button[aria-label="Previous month"]');
        const periodHeader = page.locator('.mat-calendar-period-button');
        const calendarToggleButton = page.locator('mat-datepicker-toggle button').first();
        const calendarBody = page.locator('.mat-calendar-body');

        let pickerFails = 0; // consecutive date-check errors (reset as soon as the calendar loads normally)

        while (true) {
            if (STOPPED) throw new Error('Stopped');
            let dateFound = false;
            let stage = 'waiting for the date picker button';
            try {
                await calendarToggleButton.waitFor({ state: 'visible', timeout: DATE_PAGE_WAIT_MS });

                // Instant wishlist look (no waiting) while the calendar is still CLOSED. The open calendar
                // covers the page with an overlay that blocks clicks, so "Clear Wishlist" must never be
                // clicked while it is open.
                stage = 'checking the wishlist';
                const wl1 = await quickWishlistCheck(page, remaining, 0);
                if (wl1 && wl1.resumed) return { resumedRows: wl1.resumed };

                stage = 'opening the date picker';
                if (!await calendarBody.isVisible()) {
                    await calendarToggleButton.click({ timeout: ACTION_TIMEOUT_MS });
                }
                stage = 'waiting for the calendar grid';
                await calendarBody.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT_MS });
                console.log('Calendar loaded. Checking available dates...');
            pickerFails = 0; // the page works again, so the error streak is over
                stage = 'checking target dates';

                for (const targetDate of TARGET_DATES) {
                    const targetMonthIndex = MONTH_NAMES.indexOf(targetDate.month.toUpperCase());
                    const targetYear = parseInt(targetDate.year, 10);

                    if (targetMonthIndex === -1) {
                        console.log(`⚠️ Invalid month format in TARGET_DATES: "${targetDate.month}". Use 3-letter format (e.g., Nov, Dec, Jan).`);
                        continue;
                    }

                    // Navigate forward or backward up to 12 months until header matches target month & year
                    for (let step = 0; step < 12; step++) {
                        const headerText = (await periodHeader.innerText()).trim().toUpperCase();
                        const currentMonthIndex = MONTH_NAMES.findIndex(m => headerText.includes(m));
                        const yearMatch = headerText.match(/\d{4}/);
                        const currentYear = yearMatch ? parseInt(yearMatch[0], 10) : targetYear;

                        // Stop navigating once calendar displays the target month and year
                        if (currentMonthIndex === targetMonthIndex && currentYear === targetYear) {
                            break;
                        }

                        const isTargetAhead =
                            targetYear > currentYear ||
                            (targetYear === currentYear && targetMonthIndex > currentMonthIndex);

                        if (isTargetAhead) {
                            if (await nextMonthBtn.isDisabled()) {
                                console.log(`⚠️ Cannot navigate further forward to ${targetDate.month} ${targetDate.year} (Next button disabled).`);
                                break;
                            }
                            await nextMonthBtn.click();
                        } else {
                            if (await prevMonthBtn.isDisabled()) {
                                console.log(`⚠️ Cannot navigate further backward to ${targetDate.month} ${targetDate.year} (Previous button disabled).`);
                                break;
                            }
                            await prevMonthBtn.click();
                        }

                        // Brief pause so Angular re-renders the month grid before reading the header again
                        await page.waitForTimeout(250);
                    }

                    // Confirm the calendar really landed on the target month/year before looking for the day
                    const finalHeader = (await periodHeader.innerText()).trim().toUpperCase();
                    const finalYearMatch = finalHeader.match(/\d{4}/);
                    const onTargetMonth =
                        finalHeader.includes(MONTH_NAMES[targetMonthIndex]) &&
                        finalYearMatch &&
                        parseInt(finalYearMatch[0], 10) === targetYear;

                    if (!onTargetMonth) {
                        console.log(`⚠️ Calendar is showing "${finalHeader}", not ${targetDate.month} ${targetDate.year}. Skipping.`);
                        continue;
                    }

                    // Find the exact day cell in the month currently displayed.
                    // The calendar is already on the target month/year (checked above), so the
                    // visible day number is the most reliable thing to match. aria-label is a fallback.
                    const dayNum = String(parseInt(targetDate.day, 10));
                    const labelRegex = buildLabelRegex(targetDate);
                    const cells = page.locator('td.mat-calendar-body-cell');
                    // Read ALL calendar cells with ONE browser call (the old way made ~4 calls per cell,
                    // ~170 calls per pass, which is a lot of CPU when many bots run together).
                    const cellData = await page.$$eval('td.mat-calendar-body-cell', (els) => els.map((el) => ({
                        text: (el.innerText || '').trim(),
                        label: (el.getAttribute('aria-label') || '').trim(),
                        cls: el.getAttribute('class') || '',
                        ariaDisabled: el.getAttribute('aria-disabled'),
                    })));
                    let dateCell = null;
                    let dayExistsButUnavailable = false;
                    const debugRows = [];

                    for (let i = 0; i < cellData.length; i++) {
                        const { text, label, cls, ariaDisabled } = cellData[i];

                        debugRows.push(`text="${text}" | label="${label}" | disabled=${ariaDisabled} | class="${cls}"`);

                        const dayMatches = text === dayNum || labelRegex.test(label);
                        if (!dayMatches) continue;

                        const isDisabled = ariaDisabled === 'true' || cls.includes('mat-calendar-body-disabled');
                        const isAvailable = cls.includes('example-custom-date-class');

                        if (isAvailable && !isDisabled) {
                            dateCell = cells.nth(i);
                            break;
                        } else {
                            dayExistsButUnavailable = true;
                        }
                    }

                    if (!dateCell) {
                        if (dayExistsButUnavailable) {
                            console.log(`ℹ️ ${targetDate.label} ${targetDate.year} is in the calendar but not available yet.`);
                        } else {
                            console.log(`⚠️ Could not find a cell for ${targetDate.label} ${targetDate.year}. Cells seen:`);
                            debugRows.forEach(r => console.log('   ' + r));
                        }
                    }

                    if (dateCell && await dateCell.isVisible()) {
                        console.log(`✅ Date Available: ${targetDate.label} ${targetDate.year}. Selecting...`);
                        lastDate = `${targetDate.label} ${targetDate.year}`;

                        await Promise.all([
                            page.waitForSelector('.mat-calendar-body', { state: 'hidden', timeout: ACTION_TIMEOUT_MS }),
                            dateCell.click({ force: true, timeout: ACTION_TIMEOUT_MS })
                        ]);

                        dateFound = true;
                        break;
                    }
                }

                if (dateFound) {
                    console.log('--- ✅ DATE SELECTED. Proceeding to Route Selection. ---');
                    return true;
                } else {
                    // Close the calendar with Escape (clicking the toggle again can be blocked by the overlay)
                    await page.keyboard.press('Escape').catch(() => {});

                    // Second instant wishlist look: the calendar is closed again and the wishlist has had
                    // the whole pass to load, so an item that showed up late is caught here.
                    stage = 'checking the wishlist';
                    const wl2 = await quickWishlistCheck(page, remaining, 0);
                    if (wl2 && wl2.resumed) return { resumedRows: wl2.resumed };
                    if (wl2 && wl2.cleared) continue; // wishlist is clean: check the dates again right away

                    console.log('No available dates. Refreshing in about 7 seconds...');
                    await page.waitForTimeout(refreshPause());
                    await reloadAndReport(page);
                }

            } catch (err) {
                if (STOPPED) throw new Error('Stopped');
                if (err && err.fromResume) throw err; // continuing from the wishlist failed: restart from login
                console.log(`Error while checking dates (${stage}): ${err.message.split('\n')[0]}`);
                if (page.isClosed()) throw new Error('The page was closed.');
                if (await page.locator('#email').isVisible().catch(() => false)) {
                    throw new Error('Logged out while waiting for a date (login form is showing). Restarting from login.');
                }
                pickerFails++;
                if (pickerFails === 1 || pickerFails % 5 === 0) await describePageState(page);
                console.log(`   (date-check error ${pickerFails}/${DATE_PAGE_MAX_FAILS} in a row)`);
                if (pickerFails >= DATE_PAGE_MAX_FAILS) {
                    // The round fails -> this browser is closed -> a NEW browser opens at the login page,
                    // logs in again and runs every step from the beginning.
                    throw new Error(`The date page failed ${pickerFails} times in a row (last step: ${stage}). Closing this browser and restarting from the login page.`);
                }
                await page.waitForTimeout(refreshPause());
                await reloadAndReport(page);
            }
        }
    }

    /**
     * Selects the route and then picks a slot based on its "Availability: N" number.
     *  - Prefers the first slot that has enough seats for ALL pilgrims still needed.
     *  - If no slot is big enough, picks the slot with the MOST seats (partial booking).
     * Returns { ok, availability } where availability is the seat count of the chosen slot.
     */
    async function selectRouteAndSlot(page, neededCount) {
        console.log('--- STARTING ROUTE SELECTION ---');
        slotApiDiagnostics = [];

        await page.waitForSelector(`${ROUTE_SELECTOR}:not([disabled])`, {
            state: 'visible',
            timeout: ACTION_TIMEOUT_MS,
        });

        await page.selectOption(ROUTE_SELECTOR, ROUTE_VALUE);

        const finalValue = await page.$eval(ROUTE_SELECTOR, el => el.value);

        if (finalValue !== ROUTE_VALUE) {
            console.log(`⚠️ Expected route value "${ROUTE_VALUE}" but got: ${finalValue}. Cannot proceed.`);
            return { ok: false, availability: 0 };
        } else {
            console.log('✅ Route selected: Pamba - Marakkoottam - 4 Kms');
        }

        console.log('--- STARTING SLOT SELECTION ---');

        let slotStage = 'waiting for slot availability';
        try {
            await page.waitForSelector(AVAILABLE_SLOT_SELECTOR, { timeout: SLOW_WAIT_MS });
            slotStage = 'reading slot details';
            await page.waitForTimeout(500); // let all slot cards finish rendering

            const slots = page.locator(TIME_SLOT_CLICK_PARENT);
            const slotCount = await slots.count();

            // Read the time and seat count of every slot
            const slotInfo = [];
            for (let i = 0; i < slotCount; i++) {
                const slot = slots.nth(i);
                const time = ((await slot.locator('.slot-dar-3').first().innerText()) || '').trim();
                const text = (await slot.locator('.slot-dar-5').first().innerText()) || '';
                const m = text.match(/Availability:\s*(\d+)/i);
                const seats = m ? parseInt(m[1], 10) : null; // null = could not read the number
                slotInfo.push({ index: i, time, seats });
            }
            console.log('Slots found: ' + slotInfo.map(s => `${s.time}=${s.seats === null ? '?' : s.seats}`).join(' | '));

            // Ignore slots that clearly have 0 seats
            const usable = slotInfo.filter(s => s.seats === null || s.seats > 0);
            if (usable.length === 0) {
                console.log('⚠️ Route selected, but every slot has 0 seats.');
                return { ok: false, availability: 0 };
            }

            let chosen = null;

            if (AUTO_SLOT_SELECTION === 1) {
                // AUTO: first slot that fits everyone; otherwise the slot with the most seats
                chosen = usable.find(s => s.seats === null || s.seats >= neededCount);
                if (!chosen) {
                    chosen = usable.reduce((best, s) => (s.seats > best.seats ? s : best), usable[0]);
                }
                console.log('Slot mode: AUTO');
            } else {
                // PARTICULAR: only the slots listed in SLOT_PREFERENCES, in priority order
                console.log(`Slot mode: PARTICULAR (${SLOT_PREFERENCES.join(', ')})`);
                const norm = (t) => String(t).replace(/\s+/g, '');
                for (const wanted of SLOT_PREFERENCES) {
                    const match = usable.find(s => norm(s.time) === norm(wanted));
                    if (match) {
                        chosen = match;
                        break;
                    }
                    console.log(`ℹ️ Slot "${wanted}" is not available (missing or 0 seats).`);
                }
                if (!chosen) {
                    console.log('⚠️ None of the preferred slots is available. Round will restart.');
                    return { ok: false, availability: 0 };
                }
            }

            const target = slots.nth(chosen.index);
            if (await target.isVisible()) {
                slotStage = 'clicking the selected slot';
                await target.click();
                const availability = chosen.seats === null ? neededCount : chosen.seats;
                console.log(`✅ Selected slot ${chosen.time} (seats: ${chosen.seats === null ? 'unknown, assuming enough' : chosen.seats}).`);
                return { ok: true, availability, time: chosen.time };
            } else {
                console.log('⚠️ Route selected, but the chosen time slot is not visible.');
                return { ok: false, availability: 0 };
            }

        } catch (e) {
            const [slotCardCount, slotDetailCount] = await Promise.all([
                page.locator('.slot-media').count(),
                page.locator('.slot-dar-5').count(),
            ]);
            console.log(`Slot diagnostics: .slot-media=${slotCardCount}, .slot-dar-5=${slotDetailCount}`);
            console.log(`Slot API activity: ${slotApiDiagnostics.length ? slotApiDiagnostics.join(' | ') : 'no XHR/fetch responses observed'}`);
            console.log(`⚠️ Slot selection failed (${slotStage}): ${e.message.split('\n')[0]}`);
            return { ok: false, availability: 0 };
        }
    }

    const normalizeText = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();

    // ---------------------------------------------------------------------
    // Changing a pilgrim's Photo ID (used for skipped pilgrims that the site keeps blocking with
    // "You cannot make transaction until you avail previous booking").
    // Flow: account menu -> Pilgrim List -> Edit -> Photo ID Type = Voter ID -> random Voter ID number
    //       -> Update -> OK on the success popup.
    // ---------------------------------------------------------------------
    const VOTER_ID_VALUE = '10007'; // <option value="10007">Voter ID</option>

    /** Voter ID: 3 random capital letters followed by 7 random digits (10 characters), e.g. KTR4821937. */
    function randomVoterId() {
        const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
        let id = '';
        for (let i = 0; i < 3; i++) id += letters[Math.floor(Math.random() * letters.length)];
        for (let i = 0; i < 7; i++) id += Math.floor(Math.random() * 10);
        return id;
    }

    /** Waits until the page address (hash route) matches, e.g. /editPilgrim. */
    const waitForRoute = (page, re, ms) => page.waitForFunction(
        (src) => new RegExp(src, 'i').test(location.href), re.source, { timeout: ms || ACTION_TIMEOUT_MS });

    /** Clicks normally; if the element is covered / has no size, clicks it directly inside the page. */
    async function clickOrForce(locator, ms) {
        try {
            await locator.click({ timeout: ms || 3500 });
        } catch (e) {
            await locator.evaluate((el) => el.click());
        }
    }

    /** Collects what the page is showing when a step fails: address, visible messages, invalid fields. */
    async function editFailureDiagnostics(page, row, step) {
        try {
            const info = await page.evaluate(() => {
                const vis = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
                const texts = [...document.querySelectorAll('.error-msg, .text-danger, .alert, .mat-error, .invalid-feedback, .feedback_form .content')]
                    .filter(vis).map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter((t) => t && t !== '*');
                const invalid = [...document.querySelectorAll('input.ng-invalid, select.ng-invalid')]
                    .map((e) => `${e.name || e.id || e.tagName}${e.value ? '' : ' (empty)'}`);
                const upd = [...document.querySelectorAll('button')].find((b) => /^\s*update\s*$/i.test(b.innerText));
                const idBox = document.querySelector('input[name="proofIdNum"]');
                return {
                    url: location.href,
                    texts: [...new Set(texts)].slice(0, 6),
                    invalid,
                    update: upd ? `disabled=${upd.disabled}` : 'not on this page',
                    idBox: idBox ? `value="${idBox.value}" pattern="${idBox.getAttribute('pattern') || ''}" maxlength="${idBox.getAttribute('maxlength') || ''}"` : 'not on this page',
                };
            });
            console.log(`   [edit diagnostics row ${row}, step "${step}"] page: ${info.url}`);
            console.log(`   [edit diagnostics row ${row}] messages on screen: ${info.texts.length ? info.texts.join(' || ') : 'none'}`);
            console.log(`   [edit diagnostics row ${row}] invalid fields: ${info.invalid.length ? info.invalid.join(', ') : 'none'} | Update button: ${info.update} | Photo ID Number box: ${info.idBox}`);
            fs.mkdirSync('debug', { recursive: true });
            const file = `debug/bot${botId}-editfail-row${row}-${Date.now()}.png`;
            await page.screenshot({ path: file, fullPage: false, timeout: 5000 });
            pruneDebugFolder(40);
            console.log(`   [edit diagnostics row ${row}] screenshot saved: ${file}`);
            return info.texts.join(' || ');
        } catch (e) {
            console.log(`   [edit diagnostics] could not collect: ${e.message.split('\n')[0]}`);
            return '';
        }
    }

    // The Pilgrim List page contains TWO copies of the table: a mobile one (<mat-row>, hidden on a PC) and a
    // desktop one (<tr class="mat-row">). Only rows that are really visible may be used.
    const PILGRIM_ROW_SEL = 'tr.mat-row:visible, mat-row:visible, tr.mat-mdc-row:visible';

    /** Opens the account menu and clicks "Pilgrim List" (the page only opens this way, not by address). */
    async function openPilgrimList(page, mark) {
        if (!/pilgrimList/i.test(page.url())) {
            mark('opening the account menu');
            const menu = page.locator('span.nav-link.logout-name').first();
            await menu.waitFor({ state: 'attached', timeout: ACTION_TIMEOUT_MS });
            const item = page.locator('div[routerlink="/pilgrimList"]').first();

            // The menu icon is an empty span, so a normal click can miss. Try three ways, checking each time
            // that the "Pilgrim List" entry really appeared.
            let opened = false;
            for (let attempt = 1; attempt <= 3 && !opened; attempt++) {
                try {
                    if (attempt === 1) await clickOrForce(menu, 3000);
                    else if (attempt === 2) await menu.evaluate((el) => el.click());
                    else await menu.evaluate((el) => (el.parentElement || el).click());
                } catch (e) { /* try the next way */ }
                opened = await item.waitFor({ state: 'visible', timeout: 2500 }).then(() => true).catch(() => false);
                if (!opened) console.log(`⚠️ "Pilgrim List" did not show after menu click ${attempt}/3.`);
            }
            if (!opened && (await item.count()) === 0) throw new Error('The "Pilgrim List" entry never appeared in the account menu.');

            mark('clicking Pilgrim List');
            await clickOrForce(item, 3500);
            await waitForRoute(page, /pilgrimList/, ACTION_TIMEOUT_MS);
        }
        mark('reading the Pilgrim List');
        await page.locator(PILGRIM_ROW_SEL).first().waitFor({ state: 'visible', timeout: ACTION_TIMEOUT_MS });
        await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
        console.log('Opened the Pilgrim List page.');
    }

    /**
     * Finds the row of a pilgrim (original row number) on the Pilgrim List page.
     * The pilgrim is recognised by name / age / gender words remembered from the selection page.
     * Photo ID words and numbers are IGNORED on purpose: the Pilgrim List shows the Photo ID type and a
     * masked number, and after an edit the type is "Voter ID" instead of "Aadhaar", so they never match.
     * Returns a locator or null.
     */
    async function findPilgrimListRow(page, originalRow) {
        const rows = page.locator(PILGRIM_ROW_SEL);
        const count = await rows.count();
        const texts = [];
        for (let i = 0; i < count; i++) texts.push(normalizeText(await rows.nth(i).innerText().catch(() => '')));

        const identity = pilgrimIdentity[originalRow];
        if (!identity) {
            if (originalRow - 1 < count) {
                console.log(`ℹ️ No saved details for pilgrim row ${originalRow}; using row ${originalRow} of the Pilgrim List.`);
                return rows.nth(originalRow - 1);
            }
            return null;
        }

        const IGNORE = new Set(['edit', 'delete', 'view', 'action', 'actions', 'aadhaar', 'aadhar', 'adhar', 'voter', 'passport', 'id', 'photo', 'type', 'number', 'select',
            'full', 'name', 'age', 'gender', 'star', 'phone', 'proof', 'card', 'no', 'sno', 'mobile', 'label']);
        const wordsOf = (t) => [...new Set(String(t).split(/[^a-z0-9]+/).filter((w) =>
            w.length >= 2 && !IGNORE.has(w) && !(/\d/.test(w) && w.length >= 6) && !/^x+\d*$/.test(w)))];
        const identWords = wordsOf(identity);

        const scoreOf = (t) => {
            const rowWords = wordsOf(t);
            const matched = rowWords.filter((w) => identWords.includes(w));
            const denom = Math.min(rowWords.length, identWords.length);
            const hasName = matched.some((w) => w.length >= 3 && /[a-z]/.test(w));
            return denom && hasName ? matched.length / denom : 0;
        };

        const scores = texts.map(scoreOf);
        const bestScore = Math.max(0, ...scores);
        if (bestScore < 0.5) {
            console.log(`⚠️ No Pilgrim List row matches pilgrim row ${originalRow}. Saved text: "${identity.slice(0, 80)}"`);
            texts.slice(0, 8).forEach((t, i) => console.log(`   list row ${i + 1}: "${t.slice(0, 80)}" (match ${Math.round(scores[i] * 100)}%)`));
            return null;
        }
        const winners = scores.map((sc, i) => (sc === bestScore ? i : -1)).filter((i) => i >= 0);
        const best = winners.includes(originalRow - 1) ? originalRow - 1 : winners[0];
        console.log(`Pilgrim row ${originalRow} is row ${best + 1} on the Pilgrim List (match ${Math.round(bestScore * 100)}%).`);
        return rows.nth(best);
    }

    /** Text of the visible error messages on the edit page (empty string if none). */
    async function visibleEditErrors(page) {
        return page.evaluate(() => {
            const vis = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
            return [...new Set([...document.querySelectorAll('.error-msg, .text-danger, .mat-error, .invalid-feedback')]
                .filter(vis).map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter((t) => t && t !== '*'))].join(' || ');
        }).catch(() => '');
    }

    /** On the edit page: Photo ID Type = Voter ID, a new random Voter ID number, Update, OK. */
    async function changePhotoIdToVoterId(page, mark) {
        mark('selecting Voter ID');
        const typeSelect = page.locator('select[name="proofId"]').first();
        await typeSelect.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT_MS });

        try {
            await typeSelect.selectOption(VOTER_ID_VALUE);
        } catch (e) {
            await typeSelect.selectOption({ label: 'Voter ID' });
        }
        const chosen = await typeSelect.evaluate((el) => (el.options[el.selectedIndex] && el.options[el.selectedIndex].text.trim()) || '');
        console.log(`Photo ID Type selected: ${chosen}`);
        if (!/voter/i.test(chosen)) throw new Error(`Photo ID Type is still "${chosen || 'empty'}" after selecting Voter ID.`);
        await page.waitForTimeout(700); // the page re-draws the number box after the type changes

        // Up to 3 tries: the site may refuse a number (already used / not valid); each try uses a NEW random number.
        let lastPopup = '';
        for (let attempt = 1; attempt <= 3; attempt++) {
            mark('typing the Voter ID number');
            const voterId = randomVoterId();
            const numberInput = page.locator('input[name="proofIdNum"]').first();
            await numberInput.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT_MS });
            await numberInput.click({ timeout: 3000 }).catch(() => {});
            await numberInput.fill('');
            await numberInput.fill(voterId);
            let typed = (await numberInput.inputValue()).toUpperCase();
            if (typed !== voterId) {
                await numberInput.fill('');
                await numberInput.pressSequentially(voterId, { delay: 40 });
                typed = (await numberInput.inputValue()).toUpperCase();
            }
            if (typed !== voterId) throw new Error(`The Photo ID Number box did not accept "${voterId}" (it shows "${typed}").`);
            await numberInput.press('Tab'); // blur so the page validates the new number
            console.log(`Photo ID Number entered: ${voterId} (try ${attempt}/3)`);

            mark('clicking Update');
            const updateBtn = page.locator('button#regi_continue:has-text("Update")').first();
            await updateBtn.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT_MS });
            await updateBtn.scrollIntoViewIfNeeded().catch(() => {});
            for (let w = 0; w < 10 && (await updateBtn.isDisabled().catch(() => false)); w++) await page.waitForTimeout(300);
            if (await updateBtn.isDisabled().catch(() => false)) {
                throw new Error(`The Update button stays disabled. Site says: ${(await visibleEditErrors(page)) || 'nothing visible'}`);
            }
            await clickOrForce(updateBtn, 3500);

            // Popup: "Pilgrim Details has been updated successfully."  -> OK
            mark('waiting for the Update result popup');
            const popup = page.locator('.feedback_form').first();
            const deadline = Date.now() + SLOW_WAIT_MS;
            let shown = false;
            while (Date.now() < deadline) {
                if (STOPPED) throw new Error('Stopped');
                if (await popup.isVisible().catch(() => false)) { shown = true; break; }
                await page.waitForTimeout(300);
            }
            if (!shown) {
                throw new Error(`No popup appeared ${SLOW_WAIT_MS / 1000}s after Update. Messages on screen: ${(await visibleEditErrors(page)) || 'none'}`);
            }
            const text = ((await popup.innerText()) || '').replace(/\s+/g, ' ').trim();
            const okBtn = popup.locator('button:has-text("OK")').filter({ hasText: /^\s*ok\s*$/i }).first();

            if (/updated successfully/i.test(text)) {
                console.log(`✅ ${text.slice(0, 100)}`);
                mark('clicking OK');
                await clickOrForce(okBtn, ACTION_TIMEOUT_MS);
                await popup.waitFor({ state: 'hidden', timeout: ACTION_TIMEOUT_MS }).catch(() => {});
                return voterId;
            }

            lastPopup = text.slice(0, 200);
            console.log(`⚠️ The site did not accept the update (try ${attempt}/3). Popup says: "${lastPopup}"`);
            await clickOrForce(okBtn, ACTION_TIMEOUT_MS).catch(() => {});
            await popup.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
        }
        throw new Error(`The site refused the Voter ID update 3 times. Last popup: "${lastPopup}"`);
    }

    /**
     * Changes the Photo ID of every given pilgrim (original row numbers).
     * Returns { edited: [rows], removed: [rows], failed: [rows], reasons: { row: "step: message" } }
     *   edited  - Photo ID changed to a new Voter ID
     *   removed - NO Edit button on the Pilgrim List (that pilgrim is already booked / has a transaction):
     *             not edited, and to be dropped from this bot's booking list
     *   failed  - something went wrong for this pilgrim; reasons[row] says at WHICH STEP and why
     */
    async function changePilgrimDetails(page, rows) {
        const result = { edited: [], removed: [], failed: [], reasons: {} };
        for (const row of rows) {
            if (STOPPED) throw new Error('Stopped');
            let step = 'starting';
            const mark = (s) => { step = s; setStep(`Editing pilgrim row ${row}: ${s}`); };
            try {
                console.log(`--- CHANGING DETAILS OF PILGRIM ROW ${row} ---`);
                await openPilgrimList(page, mark);

                mark('finding the pilgrim on the list');
                const listRow = await findPilgrimListRow(page, row);
                if (!listRow) {
                    console.log(`⚠️ Pilgrim row ${row} was not found on the Pilgrim List. Not edited.`);
                    result.failed.push(row);
                    result.reasons[row] = 'finding the pilgrim on the list: no matching row';
                    continue;
                }

                const editButton = listRow.locator('.btn-edit').first();
                if (!(await editButton.isVisible().catch(() => false))) {
                    console.log(`🗑 Pilgrim row ${row} has no Edit button (already booked). Not edited; it will be removed from the booking list.`);
                    result.removed.push(row);
                    continue;
                }

                // The edit page only opens by clicking Edit (it cannot be opened by address).
                mark('clicking Edit');
                await editButton.scrollIntoViewIfNeeded().catch(() => {});
                await clickOrForce(editButton, 4000);
                let onEditPage = await waitForRoute(page, /editPilgrim/, 6000).then(() => true).catch(() => false);
                if (!onEditPage) {
                    console.log('⚠️ The Edit page did not open after the first click. Clicking Edit directly in the page...');
                    await editButton.evaluate((el) => el.click());
                    await waitForRoute(page, /editPilgrim/, ACTION_TIMEOUT_MS);
                }
                console.log('Opened the Edit Pilgrim page.');

                await changePhotoIdToVoterId(page, mark);
                result.edited.push(row);
            } catch (e) {
                const why = e.message.split('\n')[0];
                console.log(`❌ EDIT FAILED for pilgrim row ${row} at step "${step}": ${why}`);
                const onScreen = await editFailureDiagnostics(page, row, step);
                result.failed.push(row);
                result.reasons[row] = `${step}: ${why}${onScreen ? ` | page shows: ${onScreen}` : ''}`;
                // go back to a known page so the next pilgrim starts clean
                await page.goto('https://sabarimalaonline.org/#/darshan').catch(() => {});
            }
        }
        return result;
    }

    /**
     * Selects the given pilgrim rows (original row numbers from PILGRIM_ROWS).
     * Each pilgrim is remembered by the text of its row, so if the list changes after
     * earlier pilgrims are booked, the right person is still found.
     * Returns [{ row, index }] for the pilgrims actually ticked (original row + current list position).
     */
    async function selectPilgrims(page, rowsToSelect) {
        console.log('--- STARTING PILGRIM SELECTION ---');

        await page.waitForSelector('mat-row', { timeout: ACTION_TIMEOUT_MS });
        const rows = page.locator('mat-row');

        // Read the current list of row texts
        const readRowTexts = async () => {
            const n = await rows.count();
            const texts = [];
            for (let i = 0; i < n; i++) {
                texts.push(normalizeText(await rows.nth(i).innerText()));
            }
            return texts;
        };

        // First time on this page: remember who is in each configured row
        let currentTexts = await readRowTexts();
        for (const rowIndex of PILGRIM_ROWS) {
            if (!(rowIndex in pilgrimIdentity) && currentTexts[rowIndex - 1]) {
                pilgrimIdentity[rowIndex] = currentTexts[rowIndex - 1];
            }
        }

        const selectedRows = [];

        for (const originalRow of rowsToSelect) {
            // Find where this pilgrim is on the page right now
            let currentIndex = originalRow; // default: same row number
            const identity = pilgrimIdentity[originalRow];

            if (identity) {
                const found = currentTexts.findIndex(t => t && (t === identity || t.includes(identity) || identity.includes(t)));
                if (found === -1) {
                    console.log(`⚠️ Pilgrim of original row ${originalRow} is not on the list now. Skipping.`);
                    continue;
                }
                currentIndex = found + 1;
            }

            const checkboxSelector = `//mat-row[${currentIndex}]//mat-checkbox`;
            const inputSelector = `//mat-row[${currentIndex}]//mat-checkbox//input[@type="checkbox"]`;
            const checkbox = page.locator(checkboxSelector);
            const inputElement = page.locator(inputSelector);

            try {
                await inputElement.waitFor({ state: 'attached', timeout: 3000 });

                const isChecked = (await inputElement.getAttribute('aria-checked')) === 'true';

                if (!isChecked) {
                    await checkbox.click();
                    selectedRows.push({ row: originalRow, index: currentIndex });
                    console.log(`✅ Selected Pilgrim (original row ${originalRow}, currently row ${currentIndex})`);
                } else {
                    console.log(`Pilgrim at row ${currentIndex} was already selected or unavailable.`);
                }

            } catch (e) {
                console.log(`⚠️ Pilgrim at row ${currentIndex} not available or failed to click. Error: ${e.message.split('\n')[0]}`);
            }
        }
        console.log(`Total pilgrims selected: ${selectedRows.length}`);
        return selectedRows;
    }

    /**
     * Fills the nominee table. The site shows one nominee row per selected pilgrim,
     * so this loops over every row on the page and fills each one with DEFAULT_NOMINEE
     * (or a per-row entry from NOMINEE_OVERRIDES). Works for any number of pilgrims.
     */
    async function fillNominees(page, picked) {
        console.log('--- STARTING NOMINEE DETAILS ---');

        // The nominee table lists the ticked pilgrims in list order, so table row i belongs to ordered[i].
        const ordered = [...picked].sort((a, b) => a.index - b.index);

        const ROW_SELECTOR = '#nominee-table-wrapper tbody tr';
        const NAME_INPUT = 'input[placeholder="Enter Nominee Name"]';
        const AGE_INPUT = 'input[placeholder="Enter Age"]';

        // Wait for the first nominee row to appear
        await page.waitForSelector(`${ROW_SELECTOR} ${NAME_INPUT}`, { state: 'visible', timeout: ACTION_TIMEOUT_MS });

        // Rows can render one by one, so wait until the row count stops changing
        const rows = page.locator(ROW_SELECTOR);
        let rowCount = await rows.count();
        for (let attempt = 0; attempt < 10; attempt++) {
            await page.waitForTimeout(300);
            const current = await rows.count();
            if (current === rowCount) break;
            rowCount = current;
        }
        console.log(`Found ${rowCount} nominee row(s). Filling all of them.`);

        for (let i = 0; i < rowCount; i++) {
            const rowNumber = i + 1;
            const owner = ordered[i]; // the pilgrim this nominee row belongs to
            const nominee = (owner && NOMINEE_OVERRIDES[owner.row]) || DEFAULT_NOMINEE;
            const row = rows.nth(i);

            const name = String(nominee.name).trim();
            const age = String(nominee.age).trim();
            const relationValue = RELATION_VALUES[String(nominee.relation).trim().toLowerCase()];

            // Validate against the site's own rules before typing
            if (!/^[a-zA-Z ]+$/.test(name) || name.length > 32) {
                console.log(`⚠️ Row ${rowNumber}: name "${name}" must be letters/spaces only, max 32 chars. Skipping this row.`);
                continue;
            }
            if (!/^[0-9]{1,3}$/.test(age)) {
                console.log(`⚠️ Row ${rowNumber}: age "${age}" must be 1 to 3 digits. Skipping this row.`);
                continue;
            }
            if (!relationValue) {
                console.log(`⚠️ Row ${rowNumber}: unknown relation "${nominee.relation}". Use: ${Object.keys(RELATION_VALUES).join(', ')}. Skipping this row.`);
                continue;
            }

            await row.scrollIntoViewIfNeeded();
            await row.locator(NAME_INPUT).fill(name);
            await row.locator(AGE_INPUT).fill(age);
            await row.locator('select').selectOption(relationValue);

            // Blur the last field so Angular marks the row as touched/valid
            await row.locator(AGE_INPUT).press('Tab');

            console.log(`✅ Row ${rowNumber}${owner ? ` (pilgrim row ${owner.row})` : ''} filled: ${name}, ${age}, ${nominee.relation}`);
        }

        console.log('--- ✅ NOMINEE DETAILS DONE ---');
    }

    /**
     * Selects "No" in both contribution sections:
     *   1. Contribute for Pilgrim Relief fund   (radio group name="contribute")
     *   2. Clean Sabarimala Project (Optional)  (radio group name="sanityYesOrNo")
     * Radio ids like #mat-radio-12 change between page loads, so we find each group by its
     * name and pick the "no" option inside it.
     */
    async function selectContributionNo(page) {
        console.log('--- STARTING CONTRIBUTION OPTIONS ---');

        const groups = [
            { name: 'contribute', label: 'Pilgrim Relief fund', required: true },
            { name: 'sanityYesOrNo', label: 'Clean Sabarimala Project', required: false },
        ];

        for (const group of groups) {
            const noButton = page.locator(`mat-radio-group[name="${group.name}"] mat-radio-button[value="no"]`);

            try {
                await noButton.waitFor({ state: 'visible', timeout: group.required ? ACTION_TIMEOUT_MS : 5000 });
            } catch (e) {
                if (group.required) {
                    throw new Error(`"${group.label}" contribution option not found on the page.`);
                }
                console.log(`ℹ️ "${group.label}" option not shown. Skipping.`);
                continue;
            }

            await noButton.scrollIntoViewIfNeeded();
            await noButton.locator('label').click();

            const cls = (await noButton.getAttribute('class')) || '';
            if (cls.includes('mat-radio-checked')) {
                console.log(`✅ Selected "No" for ${group.label}.`);
            } else {
                console.log(`⚠️ Clicked "No" for ${group.label}, but it does not look selected. Check the page.`);
            }
        }

        console.log('--- ✅ CONTRIBUTION OPTIONS DONE ---');
    }

    /**
     * Reads any validation message / toast / popup text currently on the page,
     * so the log shows WHY "Add to Wishlist" did not open the Proceed popup.
     */
    async function pageProblemText(page) {
        try {
            const texts = await page.evaluate(() => {
                const selectors = [
                    'mat-error', '.mat-error', '.error', '.text-danger', '.invalid-feedback',
                    '.alert', '.toast', '.toast-message', '.snack-bar-container', 'simple-snack-bar',
                    '.mat-snack-bar-container', '.swal2-popup', '.mat-dialog-container', '.modal-body',
                    '.ng-invalid:not(form)'
                ];
                const out = [];
                for (const sel of selectors) {
                    document.querySelectorAll(sel).forEach((el) => {
                        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
                        if (t) out.push(`${sel}: ${t.slice(0, 150)}`);
                        else if (sel === '.ng-invalid:not(form)') out.push(`invalid field: ${el.tagName.toLowerCase()}${el.getAttribute('placeholder') ? ' [' + el.getAttribute('placeholder') + ']' : ''}`);
                    });
                }
                return out.slice(0, 8);
            });
            return texts.length ? texts.join(' || ') : 'no message found on page';
        } catch (e) {
            return 'could not read page messages';
        }
    }

    /**
     * Looks (in the page and all its frames) for the booking popup (.feedback_form).
     * Returns { success, text, okButton } or null when no popup is showing.
     * success = the popup says "Your transaction is successful ... Transaction ID".
     */
    async function findConfirmationPopup(page) {
        for (const frame of page.frames()) {
            try {
                const popup = frame.locator(CONFIRM_POPUP_SELECTOR).first();
                if (!(await popup.isVisible().catch(() => false))) continue;
                const text = ((await popup.innerText({ timeout: 2000 })) || '').replace(/\s+/g, ' ').trim();
                if (!text) continue;
                return {
                    success: CONFIRM_SUCCESS_REGEX.test(text),
                    text,
                    okButton: frame.locator(CONFIRM_OK_SELECTOR).filter({ hasText: /^\s*ok\s*$/i }).first(),
                };
            } catch (e) { /* frame not readable yet, try the next one */ }
        }
        return null;
    }

    /**
     * Waits (up to FEEDBACK_WAIT_MS) for the booking popup. This is the ONLY success signal:
     *   - popup saying "transaction is successful"  -> booked (Transaction ID is logged, OK is clicked)
     *   - a popup saying anything else              -> failed right away (its text is logged)
     *   - no popup at all                           -> failed after the wait
     * Returns true only for a confirmed booking.
     */
    async function verifyBookingSuccess(page) {
        console.log('--- VERIFYING BOOKING (waiting for the "Booking Confirmation" popup) ---');
        lastTransactionId = '';
        const deadline = Date.now() + FEEDBACK_WAIT_MS;

        while (Date.now() < deadline) {
            if (STOPPED) throw new Error('Stopped');

            const popup = await findConfirmationPopup(page);
            if (popup && popup.success) {
                const idMatch = popup.text.match(/transaction id\s*:?\s*(\d+)/i);
                lastTransactionId = idMatch ? idMatch[1] : '';
                console.log(`✅ Booking Confirmation popup appeared: ${popup.text.slice(0, 160)}`);
                console.log(`✅ Booking confirmed. Transaction ID: ${lastTransactionId || 'not found in popup'}`);
                try {
                    await popup.okButton.click({ timeout: 5000 });
                    console.log('Clicked "OK" on the Booking Confirmation popup.');
                } catch (e) {
                    console.log(`ℹ️ Could not click OK on the popup (booking is still counted): ${e.message.split('\n')[0]}`);
                }
                return true;
            }
            if (popup && !popup.success) {
                console.log(`⚠️ A popup appeared but it does NOT confirm the booking. Popup says: ${popup.text.slice(0, 300)}`);
                return false;
            }

            await page.waitForTimeout(1000);
        }

        const url = page.url();
        const text = normalizeText(await page.locator('body').innerText().catch(() => '')).slice(0, 300);
        console.log(`Final page URL: ${url}`);
        console.log(`Final page text: ${text || 'could not read'}`);
        console.log('⚠️ The Booking Confirmation popup never appeared, so this booking is treated as FAILED.');
        return false;
    }

    /**
     * Prints everything needed to tell a BOT problem from a WEBSITE problem when
     * "Add to Wishlist" does nothing: which form fields the site itself marks invalid,
     * the state of the button, the slot cards, and the latest wishlist requests.
     * Also saves a screenshot in ./debug/.
     */
    async function dumpWishlistDiagnostics(page, label) {
        try {
            const info = await page.evaluate(() => {
                const clean = (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim().slice(0, 40);
                const invalid = [...document.querySelectorAll('.ng-invalid:not(form)')].map((el) =>
                    `${el.tagName.toLowerCase()}[name=${el.getAttribute('name') || ''}|formcontrolname=${el.getAttribute('formcontrolname') || ''}|placeholder=${el.getAttribute('placeholder') || ''}] value="${clean(el.value)}"`);
                const route = document.querySelector('select[name="reportingPlace"]');
                const addBtn = [...document.querySelectorAll('button#regi_continue')].find((b) => /add to wishlist/i.test(b.innerText));
                const slots = [...document.querySelectorAll('.slot-media')].slice(0, 6).map((el) => `${clean(el.innerText)} => class="${el.className}"`);
                const dateInput = document.querySelector('input.mat-datepicker-input, input[matinput]');
                return {
                    invalid,
                    route: route ? `value="${route.value}" class="${route.className}"` : 'no route select on page',
                    date: dateInput ? `"${dateInput.value}"` : 'no date input found',
                    addBtn: addBtn ? `disabled=${addBtn.disabled} class="${addBtn.className}"` : 'Add to Wishlist button not found',
                    slots,
                    errors: [...document.querySelectorAll('.text-danger, mat-error')].map((el) => clean(el.innerText)).filter(Boolean).length,
                };
            });
            console.log(`   [wishlist diagnostics: ${label}] route: ${info.route}`);
            console.log(`   [wishlist diagnostics: ${label}] date input: ${info.date}`);
            console.log(`   [wishlist diagnostics: ${label}] Add to Wishlist button: ${info.addBtn}`);
            console.log(`   [wishlist diagnostics: ${label}] fields the SITE marks invalid: ${info.invalid.length ? info.invalid.join(' || ') : 'none'}`);
            console.log(`   [wishlist diagnostics: ${label}] slot cards: ${info.slots.length ? info.slots.join(' || ') : 'none on page'}`);
            console.log(`   [wishlist diagnostics: ${label}] last requests: ${slotApiDiagnostics.slice(-8).join(' | ') || 'none seen'}`);
            const fs = require('fs');
            fs.mkdirSync('debug', { recursive: true });
            const file = `debug/bot${botId}-wishlist-${Date.now()}.png`;
            await page.screenshot({ path: file, fullPage: true, timeout: 5000 });
            console.log(`   [wishlist diagnostics: ${label}] screenshot saved: ${file}`);
        } catch (e) {
            console.log(`   [wishlist diagnostics] could not collect: ${e.message.split('\n')[0]}`);
        }
    }

    // Messages the site shows (in a .error-msg box) right after "Add to Wishlist":
    //  - PENDING_SLOT: the slot cannot be booked right now  -> retry from DATE SELECTION (same browser)
    //  - BLOCKED:      a previous booking was not availed   -> skip this attempt, close the browser, restart from LOGIN
    // If neither message shows up, the checkout continues with the Proceed button as usual.
    const MSG_PENDING_SLOT = /already having pending booking|sufficient quota is not available/i;
    const MSG_BLOCKED = /cannot make transaction until you avail previous booking/i;

    /**
     * After "Add to Wishlist": waits up to 8 s for the Proceed popup or one of the site's messages.
     * Returns { type: 'popup' | 'pending-slot' | 'blocked' | 'none', text }.
     */
    async function waitForPopupOrMessage(page, proceedButton) {
        const deadline = Date.now() + 12000; // if the box has not shown the item by then, the page is refreshed (see continueFromWishlistBox)
        const wishlistProceed = page.locator('#wishlist-box button:has-text("Proceed")').first();
        while (Date.now() < deadline) {
            if (STOPPED) throw new Error('Stopped');
            const texts = await page.locator('.error-msg:visible').allInnerTexts().catch(() => []);
            const text = texts.join(' ').replace(/\s+/g, ' ').trim();
            if (text && MSG_PENDING_SLOT.test(text)) return { type: 'pending-slot', text };
            if (text && MSG_BLOCKED.test(text)) return { type: 'blocked', text };

            // A Proceed popup that is NOT the wishlist box's own button.
            if (await proceedButton.isVisible().catch(() => false)) {
                const inWishlistBox = await proceedButton.evaluate((el) => !!el.closest('#wishlist-box')).catch(() => false);
                if (!inWishlistBox) return { type: 'popup', text: '' };
            }
            // No error, and the item now shows in the wishlist box (right corner) with its Proceed button.
            // (the box's Proceed button counts even if the page marks it hidden: it is clicked directly later)
            if ((await page.locator('#wishlist-box button:has-text("Proceed")').count()) > 0 && (await wishlistShowsItem(page))) {
                return { type: 'wishlist', text: '' };
            }

            await page.waitForTimeout(250);
        }
        return { type: 'none', text: '' };
    }

    /**
     * Handles the wishlist and proceed steps, then CONFIRMS the booking.
     * Throws a normal error if anything is not confirmed, so the round restarts,
     * the wishlist is cleared, and the same pilgrims are tried again.
     */
    async function handleFinalSteps(page) {
        console.log('--- STARTING FINAL CHECKOUT STEPS ---');

        const firstProceedButton = page.locator('button:visible:has-text("Proceed")').first();

        // An item already in the wishlist (added by hand / loaded late) must not get a second one on top.
        // Restart from login: the wishlist check there continues it (date matches) or clears it.
        if (await page.locator('#wishlist-box button:has-text("Clear Wishlist")').first().isVisible().catch(() => false)) {
            throw new Error('A wishlist item is on the page before Add to Wishlist. Restarting from login so it is continued or cleared first.');
        }

        // ---- Phase 1: Add to Wishlist -> wait for the Proceed popup (retry the click if needed) ----
        let popupShown = false;
        let viaWishlist = false; // true when the item must be continued with the wishlist box's Proceed button
        for (let attempt = 1; attempt <= ADD_TO_WISHLIST_ATTEMPTS && !popupShown; attempt++) {
            if (STOPPED) throw new Error('Stopped');
            const addOkBefore = wishlistAddOk;
            try {
                const addBtn = page.locator('button#regi_continue:has-text("Add to Wishlist")');
                await addBtn.scrollIntoViewIfNeeded();
                await addBtn.click({ timeout: ACTION_TIMEOUT_MS });
                console.log(`Clicked "Add to Wishlist" (attempt ${attempt}/${ADD_TO_WISHLIST_ATTEMPTS}).`);
            } catch (e) {
                console.log(`⚠️ Could not click "Add to Wishlist" (attempt ${attempt}): ${e.message.split('\n')[0]}`);
                continue;
            }

            const outcome = await waitForPopupOrMessage(page, firstProceedButton);

            if (outcome.type === 'popup') {
                popupShown = true;
                break;
            }

            if (outcome.type === 'wishlist') {
                console.log('✅ Add to Wishlist worked: the item is in the wishlist box and the site showed no error.');
                viaWishlist = true;
                popupShown = true;
                break;
            }

            if (outcome.type === 'pending-slot') {
                console.log(`⚠️ Site message: ${outcome.text}`);
                const e = new Error('Pending booking for the same slot / quota not available. Retrying from date selection.');
                e.restartFromDate = true;
                e.siteMessage = outcome.text;
                throw e;
            }

            if (outcome.type === 'blocked') {
                console.log(`🚫 Site message: ${outcome.text}`);
                const e = new Error('Previous booking not availed, so these pilgrim(s) cannot be booked now. Skipping them for now.');
                e.skipUser = true;
                e.siteMessage = outcome.text;
                throw e;
            }

            // No message, no popup, no item in the box yet. If the site ACCEPTED the add (the form was reset), the item is
            // in the wishlist but the box has not refreshed: refresh the page and continue from the wishlist box.
            if (wishlistAddOk > addOkBefore) {
                console.log('ℹ️ The site accepted Add to Wishlist and showed no error, but the wishlist box has not shown the item yet. Will refresh the page and click Proceed in the wishlist box.');
                viaWishlist = true;
                popupShown = true;
                break;
            }

            // Neither message and no popup: unknown problem.
            console.log(`⚠️ Proceed popup did not appear after attempt ${attempt}. Page says: ${await pageProblemText(page)}`);
            await dumpWishlistDiagnostics(page, 'popup missing');
            // Do NOT click again or touch the form: after a successful "Add to Wishlist" the site
            // resets the booking form (empty route/date, disabled button), so retrying here is useless
            // and the wishlist is not cleared. Restart from the login page instead; the wishlist check
            // right after login either finishes this booking (date matches + slot available) or clears it.
            const siteAccepted = wishlistAddOk > addOkBefore;
            throw new Error(siteAccepted
                ? 'The site accepted Add to Wishlist but the Proceed popup did not open (the item may be in the wishlist). Restarting from the login page; the wishlist is checked there.'
                : 'Add to Wishlist did not open the Proceed popup. Restarting from the login page.');
        }

        if (!popupShown) {
            const visibleButtons = (await page.locator('button:visible').allInnerTexts())
                .map((text) => text.trim())
                .filter(Boolean)
                .slice(0, 10);
            console.log(`Current URL: ${page.url()}`);
            console.log(`Visible buttons: ${visibleButtons.join(' | ') || 'none'}`);
            throw new Error('Could not click Add to Wishlist. Restarting from the login page.');
        }

        if (viaWishlist) {
            await continueFromWishlistBox(page);   // waits for the item, clicks its Proceed, refreshes the page and retries if needed
            await checkoutFromProceed(page, null, true);
        } else {
            await checkoutFromProceed(page, null);
        }
    }

    const WISHLIST_REFRESH_TRIES = 3;

    /**
     * After "Add to Wishlist" was accepted with no error: waits for the item and its Proceed button in the wishlist box
     * (right corner) and clicks Proceed. If the box does not show the item, or Proceed cannot be clicked, the page is
     * REFRESHED and it is tried again (up to WISHLIST_REFRESH_TRIES times) before giving up and restarting from login.
     */
    async function continueFromWishlistBox(page) {
        const box = page.locator('#wishlist-box').first();
        let lastWhy = 'The wishlist box did not show the item';
        for (let n = 1; n <= WISHLIST_REFRESH_TRIES; n++) {
            if (STOPPED) throw new Error('Stopped');
            if (n > 1) {
                console.log(`🔄 ${lastWhy}. Refreshing the page and trying again (${n}/${WISHLIST_REFRESH_TRIES})...`);
                cartCalls = []; // only the site's answers to THIS refresh count
                await reloadAndReport(page).catch((e) => console.log(`⚠️ Refresh problem: ${e.message.split('\n')[0]}`));
                await page.waitForSelector('#wishlist-box', { state: 'attached', timeout: 15000 }).catch(() => {});
                await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
            }

            // The item is in the wishlist box (right side of the page). Its Proceed button counts whether the page
            // shows it or hides it: hidden / disabled buttons are handled when clicking (see clickFirstProceed).
            const proceedInBox = box.locator('button:has-text("Proceed")');
            const deadline = Date.now() + (n === 1 ? 8000 : 15000);
            let ready = false;
            while (Date.now() < deadline) {
                if (STOPPED) throw new Error('Stopped');
                const msg = await visibleSiteMessage(page);
                const known = msg && siteMessageError(msg);
                if (known) { console.log(`⚠️ Site message: ${msg}`); throw known; }
                if ((await proceedInBox.count()) > 0) { ready = true; break; }
                await page.waitForTimeout(300);
            }
            if (!ready) {
                const c = cartCalls[cartCalls.length - 1];
                if (c && (c.status === 'failed' || c.status >= 400)) {
                    console.log(`ℹ️ The site refused ${c.path} (${c.status}), which is why the wishlist box shows nothing.`);
                }
                lastWhy = 'The wishlist box does not show the item or its Proceed button';
                continue;
            }

            // Slot check: the red slot message ("Slot Unavailable") means the slot cannot be booked -> clear the wishlist.
            await page.waitForTimeout(SLOT_MSG_SETTLE_MS); // the message is filled in a moment after the box appears
            const slotMsg = await box.locator('#slotMsg').first().innerText({ timeout: 1500 })
                .then((t) => t.replace(/\s+/g, ' ').trim()).catch(() => '');
            if (slotMsg) {
                console.log(`❌ WISHLIST ERROR: "${slotMsg}" (shown in the wishlist box). Not clicking Proceed; clearing the wishlist.`);
                setStep(`Wishlist says: "${slotMsg}"`);
                noteSiteMessage('wishlist', slotMsg, [], 'Wishlist item cannot be used');
                await clearWishlistNow(page, box.locator('button:has-text("Clear Wishlist")').first())
                    .catch((e) => console.log(`⚠️ Could not clear the wishlist: ${e.message.split('\n')[0]}`));
                const e = new Error(`Wishlist says "${slotMsg}". Retrying from date selection.`);
                e.restartFromDate = true; e.siteMessage = slotMsg;
                throw e;
            }

            console.log(`Slot is available. Clicking Proceed in the wishlist box (try ${n}/${WISHLIST_REFRESH_TRIES}).`);
            try {
                await clickFirstProceed(page, null);
                return;
            } catch (e) {
                if (e && (e.restartFromDate || e.skipUser)) throw e; // a known site message
                lastWhy = `Proceed could not be clicked (${e.message.split('\n')[0]})`;
            }
        }
        await dumpWishlistDiagnostics(page, 'wishlist Proceed not usable');
        const giveUp = new Error(`The wishlist Proceed could not be used after ${WISHLIST_REFRESH_TRIES} tries with page refresh (${lastWhy}). Restarting from login after a ${FRESH_START_WAIT_MS / 1000}s pause; the wishlist is checked there.`);
        giveUp.coolDownMs = FRESH_START_WAIT_MS;
        throw giveUp;
    }

    /** A known site message (see MSG_PENDING_SLOT / MSG_BLOCKED) turned into the error the retry loop understands. */
    function siteMessageError(text) {
        if (MSG_PENDING_SLOT.test(text)) {
            const e = new Error('Pending booking for the same slot / quota not available. Retrying from date selection.');
            e.restartFromDate = true; e.siteMessage = text;
            return e;
        }
        if (MSG_BLOCKED.test(text)) {
            const e = new Error('Previous booking not availed, so these pilgrim(s) cannot be booked now. Skipping them for now.');
            e.skipUser = true; e.siteMessage = text;
            return e;
        }
        return null;
    }
    async function visibleSiteMessage(page) {
        const texts = await page.locator('.error-msg:visible').allInnerTexts().catch(() => []);
        return texts.join(' ').replace(/\s+/g, ' ').trim();
    }

    /**
     * Clicks the FIRST "Proceed" and makes sure the page really moved on.
     * There can be several "Proceed" buttons at once (the wishlist box on the page AND the popup that sits
     * on top of it behind a dark backdrop). A click on a covered button never reaches it, so the buttons are
     * tried in a sensible order (popup first), a covered one is clicked directly in the page, and every try is
     * checked: did the page move on, did the site show a message, or is it stuck?
     */
    async function clickFirstProceed(page, preferredButton) {
        const startUrl = page.url();
        const all = page.locator('button:has-text("Proceed")'); // visible AND hidden ones

        // Describe every Proceed button on the page (this is what the log shows if something goes wrong).
        const infos = await all.evaluateAll((els) => els.map((el, index) => ({
            index,
            id: el.id || '',
            visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
            disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
            inPopup: !!el.closest('.cdk-overlay-container, mat-dialog-container, .modal, [role="dialog"], .feedback_form, .pop-up'),
            inWishlist: !!el.closest('#wishlist-box'),
        })));
        console.log(`"Proceed" button(s) on the page: ${infos.length ? infos.map((i) => `#${i.index}${i.inPopup ? ' popup' : ''}${i.inWishlist ? ' wishlist-box' : ''}${i.visible ? '' : ' HIDDEN'}${i.disabled ? ' DISABLED' : ''}${i.id ? ' id=' + i.id : ''}`).join(' | ') : 'none'}`);

        // Order: enabled + visible buttons first (popup, then other, the wishlist box last), then enabled HIDDEN
        // buttons, then disabled ones. Later in the page first inside each group.
        const rank = (i) => (i.disabled ? 6 : 0) + (i.visible ? 0 : 3) + (i.inPopup ? 0 : (i.inWishlist ? 2 : 1));
        const order = infos.slice().sort((x, y) => rank(x) - rank(y) || y.index - x.index).map((i) => ({ button: all.nth(i.index), visible: i.visible }));
        if (preferredButton) order.unshift({ button: preferredButton, visible: await preferredButton.isVisible().catch(() => false) });
        if (order.length === 0) throw new Error('No "Proceed" button was found on the page.');

        const attempts = Math.min(order.length, 4);
        for (let n = 0; n < attempts; n++) {
            const { button, visible } = order[n];
            let how;
            if (visible) {
                how = 'clicked';
                try {
                    await button.click({ timeout: 3500 });
                } catch (e) {
                    how = 'clicked directly in the page (it was covered)'; // covered by another element
                    await button.evaluate((el) => el.click()).catch(() => {});
                }
            } else {
                how = 'was hidden, so it was clicked directly in the page';
                await button.evaluate((el) => el.click()).catch(() => {});
            }
            console.log(`Proceed button ${n + 1}/${attempts} ${how}. Checking that the page moves on...`);

            const deadline = Date.now() + 12000;
            while (Date.now() < deadline) {
                if (STOPPED) throw new Error('Stopped');
                const msg = await visibleSiteMessage(page);
                const known = msg && siteMessageError(msg);
                if (known) { console.log(`⚠️ Site message after Proceed: ${msg}`); throw known; }

                const moved = page.url() !== startUrl
                    || (await page.locator(ROUTE_SELECTOR).count()) === 0
                    || (visible && !(await button.isVisible().catch(() => false)));
                if (moved) { console.log('Clicked first "Proceed". The page moved on.'); return; }
                await page.waitForTimeout(300);
            }
            console.log(`⚠️ The page did not react to Proceed button ${n + 1}.${n + 1 < attempts ? ' Trying the next one...' : ''}`);
        }
        throw new Error('Proceed was clicked but the page did not move on.');
    }

    /** After the first Proceed: waits for the payment page's Proceed button, watching for the site's messages. */
    async function waitForPaymentProceed(page) {
        const deadline = Date.now() + SLOW_WAIT_MS;
        const target = page.locator('button#regi_continue:has-text("Proceed")').first();
        while (Date.now() < deadline) {
            if (STOPPED) throw new Error('Stopped');
            const msg = await visibleSiteMessage(page);
            const known = msg && siteMessageError(msg);
            if (known) { console.log(`⚠️ Site message while waiting for the payment page: ${msg}`); throw known; }
            if (await target.isVisible().catch(() => false)) return;
            await page.waitForTimeout(300);
        }
        throw new Error(`the payment page's Proceed button did not appear within ${SLOW_WAIT_MS / 1000}s`);
    }

    /**
     * first "Proceed" (the Add-to-Wishlist popup OR the wishlist box) -> payment gateway page
     * -> its single "Proceed" button -> "Booking Confirmation" popup.
     * Throws unless the booking is confirmed by that popup.
     */
    async function checkoutFromProceed(page, preferredButton, firstProceedDone) {
        // ---- Phase 2: first Proceed -> payment page -> final Proceed ----
        try {
            if (!firstProceedDone) await clickFirstProceed(page, preferredButton);

            await waitForPaymentProceed(page);
            console.log('Payment page Proceed button is visible.');

            // Click the final "Proceed" button on the payment gateway
            await page.click('button#regi_continue:has-text("Proceed")');
            console.log('Clicked final "Proceed" button on Payment Gateway.');
        } catch (error) {
            if (error && (error.restartFromDate || error.skipUser)) throw error; // the site gave a known message
            const visibleButtons = (await page.locator('button:visible').allInnerTexts())
                .map((text) => text.trim())
                .filter(Boolean)
                .slice(0, 10);
            console.log(`Payment page Proceed button did not appear. Current URL: ${page.url()}`);
            console.log(`Visible buttons: ${visibleButtons.join(' | ') || 'none'}`);
            console.log(`Page says: ${await pageProblemText(page)}`);
            await dumpWishlistDiagnostics(page, 'Proceed did not lead to the payment page');
            throw new Error(`Checkout did not reach the payment step: ${error.message.split('\n')[0]}`);
        }

        // ---- Phase 3: confirm the booking really happened ----
        const confirmed = await verifyBookingSuccess(page);
        if (!confirmed) {
            throw new Error('Booking not confirmed: the Booking Confirmation popup ("transaction is successful") did not appear. These pilgrims stay in the remaining list and will be booked again.');
        }

        wishlistExpected = false;
        console.log('--- ✅ BOOKING CONFIRMED FOR THIS ROUND ---');
    }


    // -------------------------------------------------------------------------
    // --- 4. EXECUTION ---
    // -------------------------------------------------------------------------

    let HEADLESS = true;
    let USE_INSTALLED_CHROME = false;

    /** Called by server.js. cfg comes from the UI. */
    async function run(cfg, logFn, progFn) {
        LOG = logFn;
        progressFn = progFn || (() => {});
        console.log(`Build: low-memory v4 (bot.js). Up to ${MAX_SESSIONS} browser sessions at once, lite mode ${LITE_MODE ? 'on' : 'off'}.`);
        {
            const m = memoryInfo();
            const need = BASE_MB + Math.min(MAX_SESSIONS, GUARANTEED_SESSIONS) * SESSION_MB;
            console.log(`Memory: ${m.limitMB} MB total, ${m.usedMB} MB used. The first ${GUARANTEED_SESSIONS} bots start without waiting (about ${need} MB when all are open). If memory ever runs out, the oldest browser session is closed and reopened, so the server does not crash.`);
        }
        STOPPED = false;
        // The same bot object is reused for every Start, so everything left over from the previous run is cleared here:
        // a Start after a Stop behaves exactly like the very first start.
        wishlistExpected = false;
        wishlistExpectTries = 0;
        wishlistAddOk = 0;
        wishlistTouched = false;
        cartCalls = [];
        slotApiDiagnostics = [];
        diagListeners = null;
        resumeFailedBefore = false;
        killedForMemory = '';
        lastTransactionId = '';
        lastDate = ''; lastSlot = '';
        USERNAME = cfg.username; PASSWORD = cfg.password;
        TARGET_DATES = cfg.dates;
        PILGRIM_ROWS = cfg.pilgrimRows;
        DEFAULT_NOMINEE = cfg.nominee;
        NOMINEE_OVERRIDES = cfg.overrides || {};
        ROUTE_VALUE = cfg.routeValue || '1';
        AUTO_SLOT_SELECTION = cfg.slotMode === 'auto' ? 1 : 0;
        SLOT_PREFERENCES = cfg.slots || [];
        MAX_RETRIES = cfg.maxRetries || 5;
        RETRY_DELAY_MS = (cfg.retryDelaySec || 5) * 1000;
        COOLDOWN_MS = (cfg.cooldownSec || 60) * 1000;
        HEADLESS = cfg.headless !== false;
        USE_INSTALLED_CHROME = !!cfg.useInstalledChrome;
        await runBookingBot();
    }

    function stop() {
        STOPPED = true;
        if (activeContext) activeContext.close().catch(() => {});
    }

    return { run, stop };
}

module.exports = { createBot, getSystemStats };
