// bot.js - config-driven booking bot (driven by the UI via server.js).
// server.js creates one INDEPENDENT instance per bot with createBot(id), so Bot 1..4
// never share a browser, config, stop flag or log.

const { chromium } = require('playwright');

const os = require('os');
const fs = require('fs');

const MB = 1024 * 1024;
// The booking site. Only change this to point the bots at a staging copy or a local test copy.
const SITE = String(process.env.SABARI_SITE || 'https://sabarimalaonline.org').replace(/\/+$/, '');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    '--disable-features=IsolateOrigins,site-per-process', // fewer renderer processes
    // The date check reloads the page every ~7 s for hours. Without this flag V8 keeps the garbage of every
    // old page until memory is short: measured, 8 sessions grew from 0.6 GB to 1.9 GB in a few minutes.
    // With it they stay flat (~0.65 GB). It only changes the JavaScript engine, the site cannot see it.
    '--js-flags=--optimize-for-size',
    ...(LITE_MODE ? ['--blink-settings=imagesEnabled=false'] : []),
];
const ANALYTICS_RE = /(google-analytics|googletagmanager|doubleclick|facebook\.net|hotjar|clarity\.ms)/i;

/**
 * How many wishlist items does the site's own answer (getCartDetails) list? null = answer not readable.
 * Items are recognised by carrying a date (dd-mm-yyyy / dd/mm/yyyy / yyyy-mm-dd), whatever the field names are.
 */
function countServerItems(text) {
    let data;
    try { data = JSON.parse(text); } catch (e) { return null; }
    const dateRe = /\b(\d{2}[-/]\d{2}[-/]\d{4}|\d{4}-\d{2}-\d{2})\b/;
    let best = 0;
    const walk = (v, depth) => {
        if (v == null || depth > 6) return;
        if (Array.isArray(v)) {
            const withDate = v.filter((x) => x && typeof x === 'object' && Object.values(x).some((y) => typeof y === 'string' && dateRe.test(y))).length;
            best = Math.max(best, withDate);
            v.forEach((x) => walk(x, depth + 1));
        } else if (typeof v === 'object') {
            Object.values(v).forEach((x) => walk(x, depth + 1));
        }
    };
    walk(data, 0);
    return best;
}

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
const MIN_FREE_MB = Number(process.env.MIN_FREE_MB) || 110;
// Measured on a page with a few thousand DOM nodes: ~60-70 MB per open session, ~110 MB for the empty shared
// Chromium, plus Node itself. 85 MB per session leaves headroom for the heavier real page.
const SESSION_MB = Number(process.env.SESSION_MB) || 85;
const BASE_MB = Number(process.env.BASE_MB) || 250;
const MAX_SESSIONS = Number(process.env.MAX_BROWSER_SESSIONS)
    || Math.max(1, Math.min(30, Math.floor((memoryInfo().limitMB - BASE_MB) / SESSION_MB)));
let sessionsActive = 0;
let sessionsWaiting = 0;

// A session that was just opened is still growing (the page is loading), so the free-memory reading does not
// show its full cost yet. While it warms up, half of its expected size is reserved, so ten bots starting
// together cannot all see "plenty free" and then run out of memory a few seconds later.
const WARMUP_MS = 25000;
const recentOpens = [];
function warmupReserveMB() {
    const cutoff = Date.now() - WARMUP_MS;
    while (recentOpens.length && recentOpens[0] < cutoff) recentOpens.shift();
    return Math.round(recentOpens.length * SESSION_MB * 0.5);
}

/** Waits (politely) until a session slot AND enough free memory exist. Returns a function that gives the slot back. */
async function acquireSessionSlot(isStopped, onFirstWait) {
    let counted = false;
    try {
        for (;;) {
            if (isStopped()) throw new Error('Stopped');
            const mem = memoryInfo();
            if (sessionsActive < MAX_SESSIONS && mem.freeMB - warmupReserveMB() >= MIN_FREE_MB) {
                sessionsActive++;
                recentOpens.push(Date.now());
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
const CRITICAL_FREE_MB = Number(process.env.CRITICAL_FREE_MB) || 60;
const liveSessions = new Set();
/**
 * One check of the safety valve (runs every 5 s; freeOverride is only for tests).
 * Sessions that are in the middle of checkout/payment are marked `critical` and are spared: cutting one off
 * could leave a payment half done. Only if memory is truly gone (under half the limit) is one cut off too.
 */
function memoryValveTick(freeOverride) {
    if (!liveSessions.size) return null;
    const free = freeOverride != null ? freeOverride : memoryInfo().freeMB;
    if (free >= CRITICAL_FREE_MB) return null;
    const oldestOf = (onlyIdle) => {
        let oldest = null;
        for (const sess of liveSessions) {
            if (onlyIdle && sess.critical) continue;
            if (!oldest || sess.startedAt < oldest.startedAt) oldest = sess;
        }
        return oldest;
    };
    const victim = oldestOf(true) || (free < CRITICAL_FREE_MB / 2 ? oldestOf(false) : null);
    if (victim) victim.kill(`only ${free} MB free`);
    return victim;
}
setInterval(() => memoryValveTick(), 5000).unref();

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
const sharedBrowsers = new Map(); // "headless|chrome" -> { browser } or { launching }

async function getSharedBrowser(headless, useInstalledChrome) {
    const key = `${headless ? 'headless' : 'window'}|${useInstalledChrome ? 'chrome' : 'chromium'}`;
    const entry = sharedBrowsers.get(key);
    if (entry && entry.browser && entry.browser.isConnected()) return entry.browser;
    if (entry && entry.launching) return entry.launching;

    const launching = (async () => {
        const opts = { headless, args: LEAN_BROWSER_ARGS };
        if (useInstalledChrome) opts.channel = 'chrome';
        let browser;
        for (let attempt = 1; ; attempt++) {
            try { browser = await chromium.launch(opts); break; }
            catch (e) {
                // EAGAIN / ENOMEM = the system is out of processes or memory for a moment: wait and try again.
                if (attempt >= 4 || !/EAGAIN|ENOMEM|Resource temporarily unavailable/i.test(String(e && e.message))) throw e;
                await wait(attempt * 3000);
            }
        }
        browser.on('disconnected', () => {
            const cur = sharedBrowsers.get(key);
            if (cur && cur.browser === browser) sharedBrowsers.delete(key); // crashed: the next session relaunches it
        });
        sharedBrowsers.set(key, { browser });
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
    let currentLive = null;   // this bot's entry in liveSessions (so checkout can mark itself "do not cut off")
    const setCritical = (on) => { if (currentLive) currentLive.critical = !!on; };

    // Wishlist bookkeeping across browser sessions:
    //  - lastCart:            the latest answer of the site's wishlist request (getCartDetails) while on the booking page
    //  - bookingPageOpenedAt: when this session opened the booking page (only answers after that count)
    //  - wishlistMayExist:    "Add to Wishlist" was clicked and nothing has settled it yet (not booked, not cleared,
    //                         not seen empty after a double-check). While true, an "empty" wishlist is not trusted.
    let lastCart = null;
    let cartCalls = [];      // the last wishlist/cart requests of this session: { path, status, body, serverItems, at }
    let bookingPageOpenedAt = 0;
    let wishlistMayExist = false;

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
    const WISHLIST_DOUBLE_CHECK = false; // fresh browser every attempt, so no extra reload is needed

    // How many times to click "Add to Wishlist" if the Proceed popup does not appear.
    const ADD_TO_WISHLIST_ATTEMPTS = 3;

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
        slotApiDiagnostics.push(`${method} ${where} ${status}`);
        if (slotApiDiagnostics.length > 30) slotApiDiagnostics.shift();
    };
    /** Remembers every wishlist/cart request and what the site answered (used to check the wishlist against the SITE). */
    function noteCartCall(response, pageUrl) {
        let pathname = '';
        try { pathname = new URL(response.url()).pathname; } catch (e) { return; }
        if (!/cart|wish/i.test(pathname)) return;
        const entry = { at: Date.now(), path: pathname, status: response.status(), body: '', serverItems: null, onDarshan: /darshan/i.test(pageUrl) };
        entry.ready = response.text().then((text) => {
            entry.body = String(text).replace(/\s+/g, ' ').slice(0, 240);
            if (/getCartDetails/i.test(pathname)) entry.serverItems = countServerItems(text);
        }).catch(() => {});
        cartCalls.push(entry);
        if (cartCalls.length > 10) cartCalls.shift();
        if (/getCartDetails/i.test(pathname)) lastCart = entry;
    }

    function diagOn(page) {
        if (diagListeners) return;
        const onResponse = (response) => {
            const request = response.request();
            if (request.resourceType() !== 'xhr' && request.resourceType() !== 'fetch') return;
            apiNote(request.method(), response.url(), response.status());
            noteCartCall(response, page.url());
        };
        const onFailed = (request) => {
            if (request.resourceType() !== 'xhr' && request.resourceType() !== 'fetch') return;
            apiNote(request.method(), request.url(), 'failed');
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
            currentLive = liveSession;
            slotApiDiagnostics = []; // "recent requests" in the log must be THIS session's, not the previous one's
            lastCart = null;
            cartCalls = [];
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
                        wishlistMayExist = false;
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
                        if (err && err.skipUser && retryingSkipped) {
                            const toEdit = skippedGroup.filter((r) => remaining.includes(r) && (editCounts.get(r) || 0) < MAX_EDITS_PER_PILGRIM);
                            if (toEdit.length > 0) {
                                console.log(`\n🛠 The skipped pilgrim(s) are still blocked. Changing the pilgrim details (Photo ID -> new Voter ID) of rows: ${toEdit.map((r) => `${r} (edit ${(editCounts.get(r) || 0) + 1}/${MAX_EDITS_PER_PILGRIM})`).join(', ')}`);
                                setStep(`Changing pilgrim details (Photo ID) of row(s) ${toEdit.join(', ')}`);
                                try {
                                    const res = await changePilgrimDetails(page, toEdit);
                                    res.edited.forEach((r) => editCounts.set(r, (editCounts.get(r) || 0) + 1));
                                    if (res.removed.length) {
                                        remaining = remaining.filter((r) => !res.removed.includes(r));
                                        setStatus(res.removed, 'removed', { note: 'No Edit button on the Pilgrim List (already booked). Removed from this booking.', slot: '', date: '' });
                                        console.log(`🗑 Removed from the booking list: rows ${res.removed.join(', ')}`);
                                    }
                                    console.log(`🛠 Details changed for rows: ${res.edited.length ? res.edited.join(', ') : 'none'}${res.failed.length ? `   |   could not change rows: ${res.failed.join(', ')}` : ''}`);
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
                            console.log(`🔁 Retry ${failures}/${MAX_RETRIES} in ${RETRY_DELAY_MS / 1000}s: closing the browser, clearing the session, restarting from LOGIN...`);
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
                currentLive = null;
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
                await sleep(RETRY_DELAY_MS);
            }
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
                throw new Error(`The site refused to show the wishlist (HTTP ${cart.status()}), so it cannot be checked or cleared from this session. Restarting from login.`);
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
        const slot = await selectRouteAndSlot(page, remaining.length);
        if (!slot.ok) {
            throw new Error('Failed to select a slot after route selection.');
        }

        const countThisRound = Math.min(slot.availability, remaining.length);
        const rowsThisRound = remaining.slice(0, countThisRound);
        lastSlot = slot.time || '';
        setStatus(rowsThisRound, 'booking', { slot: lastSlot, date: lastDate });
        setStep(`Round ${progress.round}: booking ${rowsThisRound.length} pilgrim(s) in slot ${lastSlot || '?'}`);

        if (countThisRound < remaining.length) {
            console.log(`ℹ️ Only ${slot.availability} seat(s) available but ${remaining.length} pilgrim(s) remain. Booking ${countThisRound} now, the rest in the next round.`);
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
        bookingPageOpenedAt = Date.now();
        await page.goto(`${SITE}/#/darshan`);

        let needLogin = false;
        try {
            await page.waitForSelector('#email', { state: 'visible', timeout: 6000 });
            needLogin = true;
        } catch (e) {
            needLogin = false;
        }

        if (needLogin) {
            await page.fill('#email', USERNAME);
            await page.fill('#password', PASSWORD);
            await Promise.all([
                page.waitForURL('**/home', { timeout: ACTION_TIMEOUT_MS }),
                page.click('#regi_continue')
            ]);
            console.log('Login attempt successful.');
        } else {
            console.log('Already logged in.');
        }

        if (!page.url().includes('/darshan')) {
            await page.waitForSelector('#container', { state: 'visible', timeout: ACTION_TIMEOUT_MS });
            await Promise.all([
                page.waitForURL('**/darshan', { timeout: ACTION_TIMEOUT_MS }),
                page.click('#container')
            ]);
        }
        console.log('Navigated to Virtual-Q booking page.');

        // Wishlist check: if an item is there and its slot is still available, finish that booking
        // (click Proceed). Otherwise clear it and carry on with the normal flow.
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

    // ---- The wishlist box (real markup) ----
    // #wishlist-box > ... > .item_content  (ONE PER ITEM, several can be there at once)
    //     .sub-item-bg  <span id="slotMsg" class="red-clr">Slot Unavailable</span>   (only when the slot is not available)
    //     ul.wishlist-list > li > <b>Date</b> + .entry   (Date, Time, No. of Pilgrims, ...)
    // then ONE "Clear Wishlist" button (id="regi_continue") and ONE "Proceed" button for the whole wishlist.
    // The page can contain a hidden copy of the box, so only VISIBLE elements count. "Item present" = the
    // Clear Wishlist button is visible OR an item with its detail list is visible (two independent signals).
    const WL_CLEAR_VISIBLE = '#wishlist-box button:visible:has-text("Clear Wishlist")';
    const WL_CLEAR_ANY = '#wishlist-box button:has-text("Clear Wishlist")';
    const WL_ITEM_VISIBLE = '#wishlist-box .item_content:has(.wishlist-list li):visible';

    async function wishlistPresent(page) {
        if (await page.locator(WL_CLEAR_VISIBLE).first().isVisible().catch(() => false)) return true;
        return (await page.locator(WL_ITEM_VISIBLE).count().catch(() => 0)) > 0;
    }

    /** Waits up to ms for an item to show up in the wishlist box (ms = 0: look once, right now). */
    async function waitForWishlist(page, ms) {
        const end = Date.now() + ms;
        for (;;) {
            if (await wishlistPresent(page)) return true;
            if (Date.now() >= end) return false;
            await wait(200);
        }
    }

    /** Every item in the wishlist: [{ date, time, pilgrims, slotMsg }]. [] when the item list cannot be read. */
    async function readWishlistItems(page) {
        return page.locator('#wishlist-box:visible').first().evaluate((box) => {
            const clean = (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
            return [...box.querySelectorAll('.item_content')].map((item) => {
                const d = {};
                item.querySelectorAll('.wishlist-list li').forEach((li) => {
                    const label = (li.querySelector('b') || {}).innerText;
                    const value = (li.querySelector('.entry') || {}).innerText;
                    if (label) d[clean(label)] = clean(value);
                });
                const msg = item.querySelector('#slotMsg');
                return { date: d['Date'] || '', time: d['Time'] || '', pilgrims: parseInt(d['No. of Pilgrims'], 10), slotMsg: clean(msg ? msg.innerText : '') };
            }).filter((it) => it.date || it.time);
        }, undefined, { timeout: 2500 }).catch(() => []);
    }
    const itemText = (it) => `${it.date || '?'} ${it.time || '?'}, ${Number.isNaN(it.pilgrims) ? '?' : it.pilgrims} pilgrim(s), ${it.slotMsg ? `"${it.slotMsg}"` : 'slot available'}`;

    /** While the page shows its loading overlay (.loader with a .shade layer) clicks do not reach the buttons. */
    async function waitForLoaderGone(page, ms) {
        const end = Date.now() + ms;
        for (;;) {
            if ((await page.locator('.loader:visible').count().catch(() => 0)) === 0) return true;
            if (Date.now() >= end) return false;
            await wait(150);
        }
    }

    /** What sits on top of a button that could not be clicked (printed in the log, plus a screenshot). */
    async function describeClickBlock(page, locator, what) {
        try {
            const info = await locator.evaluate((el) => {
                const r = el.getBoundingClientRect();
                const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
                const top = document.elementFromPoint(cx, cy);
                const name = (n) => (n ? `${n.tagName.toLowerCase()}${n.id ? '#' + n.id : ''}${typeof n.className === 'string' && n.className.trim() ? '.' + n.className.trim().split(/\s+/).join('.') : ''} "${String(n.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 30)}"` : 'nothing');
                return { rect: [r.left, r.top, r.width, r.height].map(Math.round).join(','), top: name(top), free: top === el || el.contains(top),
                         loader: [...document.querySelectorAll('.loader')].some((l) => l.offsetWidth || l.offsetHeight) };
            }, undefined, { timeout: 2000 });
            console.log(`   [click diagnostics "${what}"] button at x,y,w,h = ${info.rect} | on top at its centre: ${info.free ? 'the button itself' : info.top} | loading overlay showing: ${info.loader}`);
            const shot = await saveDebugShot(page, 'clickblock');
            if (shot) console.log(`   [click diagnostics "${what}"] screenshot saved: ${shot}`);
        } catch (e) {
            console.log(`   [click diagnostics "${what}"] could not collect: ${e.message.split('\n')[0]}`);
        }
    }

    /** A normal click; if something covers the button, click it directly inside the page instead. */
    async function clickWithFallback(page, locator, what) {
        try {
            await locator.click({ timeout: 3000 });
        } catch (e) {
            console.log(`⚠️ A normal click on "${what}" did not work (${e.message.split('\n')[0]}). Clicking it directly in the page.`);
            await describeClickBlock(page, locator, what);
            await locator.evaluate((el) => el.click(), undefined, { timeout: 3000 });
        }
    }

    async function resumeFromWishlistIfSlotAvailable(page, remaining) {
        if (resumeFailedBefore) {
            console.log('ℹ️ The previous attempt to continue from the wishlist failed, so the wishlist will be cleared this time.');
            resumeFailedBefore = false;
            return null;
        }

        await page.waitForTimeout(SLOT_MSG_SETTLE_MS);
        const box = page.locator('#wishlist-box:visible').first();
        const items = await readWishlistItems(page);

        if (items.length === 0) {
            console.log('Wishlist has an item but its details could not be read. Clearing the wishlist.');
            return null; // caller clears it
        }
        // The wishlist has ONE Proceed button for everything in it, so more than one item cannot be continued safely.
        if (items.length > 1) {
            console.log(`Wishlist holds ${items.length} items: ${items.map((it, i) => `(${i + 1}) ${itemText(it)}`).join(' | ')}`);
            console.log('The bot can only continue a wishlist with ONE item. Clearing the whole wishlist.');
            return null; // caller clears it
        }

        const { date: wlDate, time: wlTime, pilgrims: wlPilgrims, slotMsg } = items[0];
        console.log(`Wishlist has an item: date ${wlDate || '?'}, time ${wlTime || '?'}, pilgrims ${Number.isNaN(wlPilgrims) ? '?' : wlPilgrims}. Slot message: "${slotMsg || '(none)'}"`);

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
        const count = Number.isNaN(wlPilgrims) || wlPilgrims < 1 ? remaining.length : Math.min(wlPilgrims, remaining.length);
        const rows = remaining.slice(0, count);
        lastDate = `${matchedDate.label} ${matchedDate.year}`; lastSlot = wlTime;
        setStatus(rows, 'booking', { slot: lastSlot, date: lastDate });
        setStep(`Round ${progress.round}: continuing from the wishlist (slot ${wlTime || '?'})`);

        try {
            const wishlistProceed = box.locator('button:has-text("Proceed")').first();
            await wishlistProceed.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT_MS });
            await checkoutFromProceed(page, wishlistProceed);
        } catch (err) {
            resumeFailedBefore = true; // next round: clear the wishlist and book normally
            err.fromResume = true;
            throw err;
        }
        return rows;
    }

    /**
     * Asks the SITE (not the screen) whether the wishlist is empty: reloads the booking page and waits for the
     * site's own answer. The screen alone can lie: after "Yes" the page may drop the item at once while the
     * site refused the request and still holds it, and a manual check later shows the item again.
     */
    async function wishlistEmptyOnSite(page) {
        const since = Date.now();
        await page.reload();
        await page.waitForSelector(ROUTE_SELECTOR, { state: 'visible', timeout: ACTION_TIMEOUT_MS });
        const answered = await waitForCartAnswer(since, WISHLIST_ANSWER_WAIT_MS);
        const siteCount = answered && lastCart.serverItems != null ? lastCart.serverItems : null;
        const onScreen = await waitForWishlist(page, answered ? WISHLIST_AFTER_ANSWER_MS : WISHLIST_NO_ANSWER_SECOND_MS);
        console.log(`Check against the site after clearing: the site lists ${siteCount == null ? 'an unreadable answer' : `${siteCount} item(s)`}, the page shows ${onScreen ? 'an item' : 'no item'}.`);
        return !onScreen && !(siteCount > 0);
    }

    /** Second way to empty the wishlist: the little delete icon of each item (then "Yes" if it asks). */
    async function deleteWishlistItemsOneByOne(page) {
        for (let n = 1; n <= 8; n++) {
            const icon = page.locator('#wishlist-box:visible .item_content .del-wish').first();
            if ((await icon.count()) === 0) return;
            const since = Date.now();
            await icon.evaluate((el) => el.click(), undefined, { timeout: 3000 }); // the icon span has no text and may have no size
            console.log(`Clicked the delete icon of wishlist item ${n}.`);
            const yes = page.locator('button.btn-addto-pop:visible:has-text("Yes")').first();
            if (await yes.waitFor({ state: 'visible', timeout: 2500 }).then(() => true).catch(() => false)) await clickWithFallback(page, yes, 'Yes');
            const call = await waitForCartCall(since, /getCartDetails|addToWishlist/i, 5000);
            console.log(call ? `The site answered the delete request: ${call.path} HTTP ${call.status}${call.body ? ` "${call.body.slice(0, 100)}"` : ''}.` : 'ℹ️ No delete request was seen from the page.');
            await waitForLoaderGone(page, 3000);
            await wait(400);
        }
    }

    /**
     * Clears the whole wishlist and PROVES it: Clear Wishlist -> "Yes" -> wait for the site's answer ->
     * reload and ask the site again. If the site still holds the item, the item's delete icon is tried, and if that
     * fails too the round is restarted with a clear message (never a false "cleared").
     * Waits for the page's loading overlay first, and clicks directly in the page if something still covers a button.
     */
    async function clearWishlistNow(page) {
        const diagWasOn = !!diagListeners;
        diagOn(page); // the site's answers are read here, also during the date-waiting loop where they are normally off
        try {
            // An open date picker (or any dialog) puts an overlay over the page that swallows clicks.
            await page.keyboard.press('Escape').catch(() => {});
            await page.locator('.cdk-overlay-backdrop').first().waitFor({ state: 'detached', timeout: 2000 }).catch(() => {});
            if (!(await waitForLoaderGone(page, 4000))) console.log('ℹ️ The page loading overlay is still showing. Clicking anyway.');

            const visibleBtn = page.locator(WL_CLEAR_VISIBLE).first();
            const clearBtn = (await visibleBtn.count()) > 0 ? visibleBtn : page.locator(WL_CLEAR_ANY).first();
            if ((await clearBtn.count()) === 0) {
                await describeWishlist(page, 'no Clear Wishlist button');
                throw new Error('The wishlist shows an item but there is no "Clear Wishlist" button on the page.');
            }
            const clickedAt = Date.now();
            await clickWithFallback(page, clearBtn, 'Clear Wishlist');
            console.log('Clicked "Clear Wishlist".');

            // Confirmation popup: "Are you sure you want to clear the Wishlist?" -> Yes
            const yesBtn = page.locator('button.btn-addto-pop:visible:has-text("Yes")').first();
            await yesBtn.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT_MS });
            await clickWithFallback(page, yesBtn, 'Yes');

            // Let the site's request finish BEFORE looking again (reloading now would cancel it).
            const call = await waitForCartCall(clickedAt, /getCartDetails|addToWishlist/i, 6000);
            console.log(call ? `The site answered the clear request: ${call.path} HTTP ${call.status}${call.body ? ` "${call.body.slice(0, 100)}"` : ''}.` : 'ℹ️ No clear request was seen from the page.');
            await waitForLoaderGone(page, 3000);

            if (!(await wishlistEmptyOnSite(page))) {
                console.log('⚠️ The wishlist is NOT empty on the site after "Clear Wishlist". Trying the delete icon of each item...');
                await deleteWishlistItemsOneByOne(page);
                if (!(await wishlistEmptyOnSite(page))) {
                    await describeWishlist(page, 'site still holds the wishlist');
                    throw new Error(`The site did not clear the wishlist (Clear Wishlist and the delete icon both failed; last wishlist requests: ${cartCalls.slice(-4).map((c) => `${c.path} ${c.status}`).join(', ') || 'none seen'}).`);
                }
            }
            console.log('✅ Wishlist cleared (confirmed by the site).');
            wishlistMayExist = false;
        } finally {
            if (!diagWasOn) diagOff();
        }
    }

    /**
     * QUICK wishlist check, used while the bot is already running (date loop, pending-booking message).
     * It only LOOKS at the page: waitMs = 0 means "check right now, wait for nothing".
     *   - no item                                   -> returns null
     *   - one item, date matches and slot available -> books it (Proceed ...) and returns { resumed: rows }
     *   - anything else                             -> clears the whole wishlist and returns { cleared: true }
     */
    async function quickWishlistCheck(page, remaining, waitMs) {
        if (!(await waitForWishlist(page, waitMs))) return null;

        console.log('⚠️ A wishlist item is on the page. Checking it (continue it if the date matches and the slot is available, otherwise clear it).');
        const resumedRows = await resumeFromWishlistIfSlotAvailable(page, remaining);
        if (resumedRows) return { resumed: resumedRows };

        await clearWishlistNow(page);
        return { cleared: true };
    }

    /**
     * If the wishlist box has an item (the "Clear Wishlist" button is visible),
     * clears it and confirms the popup. Does nothing when the wishlist is empty.
     */
    async function describeWishlist(page, when) {
        const html = await page.locator('#wishlist-box').first().evaluate((el) => el.outerHTML, undefined, { timeout: 1500 })
            .then((t) => t.replace(/\s+/g, ' ').slice(0, 300))
            .catch(() => 'no #wishlist-box element on the page');
        console.log(`   [wishlist diagnostics, ${when}] url=${page.url()}`);
        console.log(`   [wishlist diagnostics, ${when}] box: ${html}`);
        const items = await readWishlistItems(page);
        console.log(`   [wishlist diagnostics, ${when}] items: ${items.length ? items.map((it, i) => `(${i + 1}) ${itemText(it)}`).join(' | ') : 'none read'} | Clear button visible: ${await page.locator(WL_CLEAR_VISIBLE).first().isVisible().catch(() => false)}`);
        console.log(`   [wishlist diagnostics, ${when}] recent requests: ${slotApiDiagnostics.slice(-8).join(' | ') || 'none seen'}`);
        const cartLines = cartCalls.slice(-4).map((c) => `${c.path} HTTP ${c.status}${c.serverItems != null ? ` (${c.serverItems} item(s) listed)` : ''}: ${c.body.slice(0, 120) || '(no text)'}`);
        console.log(`   [wishlist diagnostics, ${when}] what the site answered: ${cartLines.join(' || ') || 'nothing seen'}`);
    }

    /** Waits until the site has answered the wishlist request of the booking page after `since`. */
    async function waitForCartAnswer(since, ms) {
        const answered = () => !!(lastCart && lastCart.at >= since && lastCart.onDarshan);
        const end = Date.now() + ms;
        while (!answered() && Date.now() < end) {
            if (STOPPED) throw new Error('Stopped');
            await wait(150);
        }
        if (!answered()) return false;
        if (lastCart.ready) await Promise.race([lastCart.ready, wait(1500)]); // the site's answer text (for the item count)
        return true;
    }

    /** Waits for a wishlist/cart request (other than the ones passed in `skip`) that started after `since`. */
    async function waitForCartCall(since, skip, ms) {
        const find = () => cartCalls.find((c) => c.at >= since && !skip.test(c.path));
        const end = Date.now() + ms;
        while (!find() && Date.now() < end) {
            if (STOPPED) throw new Error('Stopped');
            await wait(150);
        }
        const hit = find();
        if (hit && hit.ready) await Promise.race([hit.ready, wait(1500)]);
        return hit || null;
    }

    // How long to wait for the "Clear Wishlist" button: shorter once the site has really answered the
    // wishlist request (the page only has to draw it), longer when no answer was seen at all.
    const WISHLIST_AFTER_ANSWER_MS = 2000;
    const WISHLIST_NO_ANSWER_FIRST_MS = 2500;   // no answer seen: first look is short, the reload below is the real second look
    const WISHLIST_NO_ANSWER_SECOND_MS = 4000;
    const WISHLIST_ANSWER_WAIT_MS = Number(process.env.WISHLIST_ANSWER_WAIT_MS) || 8000;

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

            const appears = (ms) => waitForWishlist(page, ms);
            const refusedCheck = () => {
                if (lastCart && lastCart.onDarshan && lastCart.status >= 400) {
                    throw new Error(`The site refused to show the wishlist (HTTP ${lastCart.status}), so it cannot be checked or cleared from this session.`);
                }
            };

            // 1) Do not judge the wishlist before the SITE has answered its wishlist request. Judging after a
            //    fixed 3 s made a slow answer look like "Wishlist is empty" even though an item was waiting.
            let answered = await waitForCartAnswer(bookingPageOpenedAt, WISHLIST_ANSWER_WAIT_MS);
            refusedCheck();
            const siteSays = () => (answered && lastCart && lastCart.serverItems != null ? lastCart.serverItems : null);
            if (answered) console.log(`Wishlist data received from the site (HTTP ${lastCart.status}${siteSays() != null ? `, ${siteSays()} item(s) listed` : ''}).`);
            else console.log(`ℹ️ The site did not answer the wishlist request within ${WISHLIST_ANSWER_WAIT_MS / 1000}s. The wishlist is looked at again after a page reload.`);
            let found = await appears(answered ? WISHLIST_AFTER_ANSWER_MS : WISHLIST_NO_ANSWER_FIRST_MS);

            // 2) Looks empty. If there is any reason to doubt that, look once more after a fresh page load.
            if (!found) {
                const itemTextSeen = await page.locator('#wishlist-box .wishlist-list li').first().isVisible().catch(() => false);
                const doubt = wishlistMayExist ? 'a previous attempt clicked "Add to Wishlist", so an item may be waiting'
                    : siteSays() > 0 ? `the site's own answer lists ${siteSays()} item(s) but the page shows none`
                    : itemTextSeen ? 'item details are on the page'
                    : !answered ? 'the site did not answer the wishlist request in time'
                    : '';
                if (doubt || WISHLIST_DOUBLE_CHECK) {
                    await describeWishlist(page, 'first look');
                    console.log(`Wishlist looks empty, but ${doubt || 'a double-check is switched on'}. Reloading the page once to double-check...`);
                    const since = Date.now();
                    await page.reload();
                    await page.waitForSelector(ROUTE_SELECTOR, { state: 'visible', timeout: ACTION_TIMEOUT_MS });
                    answered = await waitForCartAnswer(since, WISHLIST_ANSWER_WAIT_MS);
                    refusedCheck();
                    found = await appears(answered ? WISHLIST_AFTER_ANSWER_MS : WISHLIST_NO_ANSWER_SECOND_MS);
                    if (found) console.log('✅ The double-check found a wishlist item that the first look missed.');
                }
            }

            if (!found) {
                await describeWishlist(page, 'final');
                // If the site refused / failed the wishlist request, "empty" is NOT trustworthy.
                const refused = slotApiDiagnostics.slice(-15).filter((l) => /wish/i.test(l) && (/ failed$/.test(l) || / [45]\d\d$/.test(l)));
                if (refused.length > 0) {
                    throw new Error(`The site refused the wishlist request (${refused[refused.length - 1]}), so the wishlist could not be checked.`);
                }
                if (siteSays() > 0) {
                    console.log(`⚠️ The site's answer lists ${siteSays()} wishlist item(s) but the page does not show them, even after a reload. Continuing; the wishlist is looked at again on every date check.`);
                    return;
                }
                console.log('Wishlist is empty. Continuing.');
                wishlistMayExist = false;
                return;
            }

            // An item IS in the wishlist. The hook may decide to book it instead of clearing it
            // (date matches and its slot is still available), otherwise it is cleared.
            if (beforeClear) {
                const handled = await beforeClear();
                if (handled) return handled;
            }

            await clearWishlistNow(page);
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

    // The Pilgrim List page contains TWO copies of the table: a phone layout (<mat-table>/<mat-row>, inside
    // .mobile-table) and a desktop layout (<table>/<tr class="mat-row">, inside .desktop-table). Only one is
    // visible at a time, the other has display:none. The phone copy comes FIRST in the page, so a plain
    // 'tr.mat-row, mat-row' selector pointed at the hidden copy: waiting for it timed out ("reading the Pilgrim
    // List") and, worse, row N was read from the hidden copy, where no Edit button is visible ("already booked").
    // ":visible" keeps only the copy the page is really showing.
    const PILGRIM_ROW_SELECTOR = 'tr.mat-row:visible, mat-row:visible';
    const PILGRIM_LIST_WAIT_MS = Number(process.env.PILGRIM_LIST_WAIT_MS) || 15000; // the list is loaded from the site; it can be slow when busy
    const PILGRIM_LIST_ATTEMPTS = 3;

    /** Keeps the debug folder small: this bot's newest 12 pictures only. */
    async function saveDebugShot(page, tag) {
        try {
            fs.mkdirSync('debug', { recursive: true });
            const file = `debug/bot${botId}-${tag}-${Date.now()}.png`;
            await page.screenshot({ path: file, fullPage: true, timeout: 5000 });
            const stamp = (f) => Number((/-(\d+)\.png$/.exec(f) || [])[1]) || 0;
            const mine = fs.readdirSync('debug').filter((f) => f.startsWith(`bot${botId}-`)).sort((a, b) => stamp(a) - stamp(b));
            mine.slice(0, Math.max(0, mine.length - 12)).forEach((f) => fs.unlink(`debug/${f}`, () => {}));
            return file;
        } catch (e) { return ''; }
    }

    /** What the Pilgrim List page looks like right now (to tell a bot problem from a website problem). */
    async function describePilgrimList(page) {
        try {
            const info = await page.evaluate(() => {
                const shown = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
                const q = (sel) => [...document.querySelectorAll(sel)];
                return {
                    url: location.href,
                    phone: `${q('.mobile-table mat-row').length} rows (${q('.mobile-table mat-row').filter(shown).length} shown)`,
                    desktop: `${q('.desktop-table tr.mat-row').length} rows (${q('.desktop-table tr.mat-row').filter(shown).length} shown)`,
                    text: (document.body.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160),
                };
            });
            console.log(`   [pilgrim list diagnostics] page: ${info.url} | phone table: ${info.phone} | desktop table: ${info.desktop}`);
            console.log(`   [pilgrim list diagnostics] page text: "${info.text}"`);
            console.log(`   [pilgrim list diagnostics] recent requests: ${slotApiDiagnostics.slice(-8).join(' | ') || 'none seen'}`);
            const shot = await saveDebugShot(page, 'pilgrimlist');
            if (shot) console.log(`   [pilgrim list diagnostics] screenshot saved: ${shot}`);
        } catch (e) {
            console.log(`   [pilgrim list diagnostics] could not collect: ${e.message.split('\n')[0]}`);
        }
    }

    /**
     * Opens the account menu and clicks "Pilgrim List" (the page only opens this way, not by address), then waits
     * for the VISIBLE rows. If the rows do not show up (slow answer from the site), it goes back to the booking page
     * and opens the list again, up to PILGRIM_LIST_ATTEMPTS times.
     */
    async function openPilgrimList(page) {
        let lastError;
        for (let attempt = 1; attempt <= PILGRIM_LIST_ATTEMPTS; attempt++) {
            if (STOPPED) throw new Error('Stopped');
            try {
                if (!/pilgrimList/i.test(page.url())) {
                    const menu = page.locator('span.nav-link.logout-name').first();
                    await menu.waitFor({ state: 'attached', timeout: ACTION_TIMEOUT_MS });
                    try {
                        await menu.click({ timeout: 3000 });
                    } catch (e) {
                        await menu.evaluate((el) => el.click()); // the icon span can have no size; click it directly
                    }
                    const item = page.locator('div[routerlink="/pilgrimList"]').first();
                    await item.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT_MS });
                    await Promise.all([
                        page.waitForURL('**/pilgrimList', { timeout: ACTION_TIMEOUT_MS }),
                        item.click({ timeout: ACTION_TIMEOUT_MS }),
                    ]);
                }
                await page.locator(PILGRIM_ROW_SELECTOR).first().waitFor({ state: 'visible', timeout: PILGRIM_LIST_WAIT_MS });
                console.log('Opened the Pilgrim List page.');
                return;
            } catch (e) {
                lastError = e;
                if (STOPPED) throw e;
                console.log(`⚠️ The Pilgrim List did not show its rows (attempt ${attempt}/${PILGRIM_LIST_ATTEMPTS}): ${e.message.split('\n')[0]}`);
                await describePilgrimList(page);
                if (attempt < PILGRIM_LIST_ATTEMPTS) {
                    // Back to a known page, then open the list through the menu again.
                    await page.goto(`${SITE}/#/darshan`).catch(() => {});
                    await sleep(2000);
                }
            }
        }
        throw lastError;
    }

    /**
     * Finds the row of a pilgrim (original row number) on the Pilgrim List page.
     * The pilgrim is recognised by the text remembered from the selection page (name, age ...);
     * if nothing was remembered, the same row number is used. Returns a locator or null.
     */
    async function findPilgrimListRow(page, originalRow) {
        const rows = page.locator(PILGRIM_ROW_SELECTOR);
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

        // Score each list row by how many of ITS words (name, age, gender ...) appear in the text saved
        // for this pilgrim on the selection page. (The saved text can contain extra words, so the row's
        // own words are the reliable side.)
        const ignore = new Set(['edit', 'delete', 'view', 'action', 'actions']);
        const wordsOf = (t) => [...new Set(String(t).split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !ignore.has(w)))];
        const scoreOf = (t) => {
            const words = wordsOf(t);
            return words.length ? words.filter((w) => identity.includes(w)).length / words.length : 0;
        };

        const scores = texts.map(scoreOf);
        const bestScore = Math.max(0, ...scores);
        if (bestScore < 0.6) return null;
        const winners = scores.map((sc, i) => (sc === bestScore ? i : -1)).filter((i) => i >= 0);
        // several equally good rows: prefer the same row number, otherwise the first one
        const best = winners.includes(originalRow - 1) ? originalRow - 1 : winners[0];
        console.log(`Pilgrim row ${originalRow} is row ${best + 1} on the Pilgrim List (match ${Math.round(bestScore * 100)}%).`);
        return rows.nth(best);
    }

    /** On the edit page: Photo ID Type = Voter ID, a new random Voter ID number, Update, OK. */
    async function changePhotoIdToVoterId(page) {
        const typeSelect = page.locator('select[name="proofId"]').first();
        await typeSelect.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT_MS });

        try {
            await typeSelect.selectOption(VOTER_ID_VALUE);
        } catch (e) {
            await typeSelect.selectOption({ label: 'Voter ID' });
        }
        const chosen = await typeSelect.evaluate((el) => el.options[el.selectedIndex] && el.options[el.selectedIndex].text.trim());
        console.log(`Photo ID Type selected: ${chosen}`);

        const voterId = randomVoterId();
        const numberInput = page.locator('input[name="proofIdNum"]').first();
        await numberInput.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT_MS });
        await numberInput.fill(voterId);
        await numberInput.press('Tab'); // blur so the page validates the new number
        console.log(`Photo ID Number entered: ${voterId}`);

        await page.locator('button#regi_continue:has-text("Update")').first().click({ timeout: ACTION_TIMEOUT_MS });

        // Popup: "Pilgrim Details has been updated successfully."  -> OK
        const popup = page.locator('.feedback_form').first();
        await popup.waitFor({ state: 'visible', timeout: SLOW_WAIT_MS });
        const text = ((await popup.innerText()) || '').replace(/\s+/g, ' ').trim();
        if (!/updated successfully/i.test(text)) {
            throw new Error(`The site did not confirm the update. Popup says: ${text.slice(0, 200)}`);
        }
        const shown = ((await popup.locator('.content').first().innerText().catch(() => '')) || text).replace(/\s+/g, ' ').trim();
        console.log(`✅ ${shown.slice(0, 100)}`);
        await popup.locator('button:has-text("OK")').filter({ hasText: /^\s*ok\s*$/i }).first().click({ timeout: ACTION_TIMEOUT_MS });
        await popup.waitFor({ state: 'hidden', timeout: ACTION_TIMEOUT_MS }).catch(() => {});
        return voterId;
    }

    /**
     * Changes the Photo ID of every given pilgrim (original row numbers).
     * Returns { edited: [rows], removed: [rows], failed: [rows] }
     *   edited  - Photo ID changed to a new Voter ID
     *   removed - NO Edit button on the Pilgrim List (that pilgrim is already booked / has a transaction):
     *             not edited, and to be dropped from this bot's booking list
     *   failed  - something went wrong for this pilgrim (not found, update refused ...)
     */
    /** What the page looked like when an edit failed: site messages, invalid fields, and a screenshot. */
    async function describeEditFailure(page, row, step) {
        try {
            const info = await page.evaluate(() => {
                const clean = (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim().slice(0, 120);
                const shown = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
                const messages = [...document.querySelectorAll('.error-msg, mat-error, .text-danger, .feedback_form')].filter(shown).map((el) => clean(el.innerText)).filter(Boolean);
                const invalid = [...document.querySelectorAll('.ng-invalid:not(form)')].map((el) => `${el.tagName.toLowerCase()}[name=${el.getAttribute('name') || ''}]`);
                const update = [...document.querySelectorAll('button#regi_continue')].find((b) => /update/i.test(b.innerText));
                return { url: location.href, messages, invalid, update: update ? `disabled=${update.disabled}` : 'not on this page',
                         idBox: document.querySelector('input[name="proofIdNum"]') ? 'present' : 'not on this page' };
            });
            console.log(`   [edit diagnostics row ${row}, step "${step}"] page: ${info.url}`);
            console.log(`   [edit diagnostics row ${row}] messages on screen: ${info.messages.length ? info.messages.join(' || ') : 'none'}`);
            console.log(`   [edit diagnostics row ${row}] invalid fields: ${info.invalid.length ? info.invalid.join(', ') : 'none'} | Update button: ${info.update} | Photo ID Number box: ${info.idBox}`);
            const shot = await saveDebugShot(page, `editfail-row${row}`);
            if (shot) console.log(`   [edit diagnostics row ${row}] screenshot saved: ${shot}`);
        } catch (e) {
            console.log(`   [edit diagnostics row ${row}] could not collect: ${e.message.split('\n')[0]}`);
        }
    }

    async function changePilgrimDetails(page, rows) {
        const result = { edited: [], removed: [], failed: [] };
        for (const row of rows) {
            if (STOPPED) throw new Error('Stopped');
            let step = 'opening the Pilgrim List';
            try {
                console.log(`--- CHANGING DETAILS OF PILGRIM ROW ${row} ---`);
                await openPilgrimList(page);

                step = 'finding the pilgrim on the Pilgrim List';
                const listRow = await findPilgrimListRow(page, row);
                if (!listRow) {
                    console.log(`⚠️ Pilgrim row ${row} was not found on the Pilgrim List. Not edited.`);
                    result.failed.push(row);
                    continue;
                }

                step = 'looking for the Edit button';
                const editButton = listRow.locator('.btn-edit').first();
                if (!(await editButton.isVisible().catch(() => false))) {
                    console.log(`🗑 Pilgrim row ${row} has no Edit button (already booked). Not edited; it will be removed from the booking list.`);
                    result.removed.push(row);
                    continue;
                }

                // The edit page only opens by clicking Edit (it cannot be opened by address).
                step = 'opening the Edit Pilgrim page';
                await Promise.all([
                    page.waitForURL('**/editPilgrim', { timeout: ACTION_TIMEOUT_MS }),
                    editButton.click({ timeout: ACTION_TIMEOUT_MS }),
                ]);
                console.log('Opened the Edit Pilgrim page.');

                step = 'changing the Photo ID';
                await changePhotoIdToVoterId(page);
                result.edited.push(row);
            } catch (e) {
                if (STOPPED) throw new Error('Stopped');
                console.log(`❌ EDIT FAILED for pilgrim row ${row} at step "${step}": ${e.message.split('\n')[0]}`);
                await describeEditFailure(page, row, step);
                result.failed.push(row);
                // go back to a known page so the next pilgrim starts clean
                await page.goto(`${SITE}/#/darshan`).catch(() => {});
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
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
            if (STOPPED) throw new Error('Stopped');
            const texts = await page.locator('.error-msg:visible').allInnerTexts().catch(() => []);
            const text = texts.join(' ').replace(/\s+/g, ' ').trim();
            if (text && MSG_PENDING_SLOT.test(text)) return { type: 'pending-slot', text };
            if (text && MSG_BLOCKED.test(text)) return { type: 'blocked', text };
            if (await proceedButton.isVisible().catch(() => false)) return { type: 'popup', text: '' };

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
        if (await wishlistPresent(page)) {
            throw new Error('A wishlist item is on the page before Add to Wishlist. Restarting from login so it is continued or cleared first.');
        }

        // ---- Phase 1: Add to Wishlist -> wait for the Proceed popup (retry the click if needed) ----
        let popupShown = false;
        for (let attempt = 1; attempt <= ADD_TO_WISHLIST_ATTEMPTS && !popupShown; attempt++) {
            if (STOPPED) throw new Error('Stopped');
            try {
                const addBtn = page.locator('button#regi_continue:has-text("Add to Wishlist")');
                await addBtn.scrollIntoViewIfNeeded();
                await addBtn.click({ timeout: ACTION_TIMEOUT_MS });
                console.log(`Clicked "Add to Wishlist" (attempt ${attempt}/${ADD_TO_WISHLIST_ATTEMPTS}).`);
                wishlistMayExist = true; // until booked, cleared, or seen empty after a double-check
            } catch (e) {
                console.log(`⚠️ Could not click "Add to Wishlist" (attempt ${attempt}): ${e.message.split('\n')[0]}`);
                continue;
            }

            const outcome = await waitForPopupOrMessage(page, firstProceedButton);

            if (outcome.type === 'popup') {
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

            // Neither message and no popup: unknown problem.
            console.log(`⚠️ Proceed popup did not appear after attempt ${attempt}. Page says: ${await pageProblemText(page)}`);
            await dumpWishlistDiagnostics(page, 'popup missing');
            // Do NOT click again or touch the form: after a successful "Add to Wishlist" the site
            // resets the booking form (empty route/date, disabled button), so retrying here is useless
            // and the wishlist is not cleared. Restart from the login page instead; the wishlist check
            // right after login either finishes this booking (date matches + slot available) or clears it.
            const siteAccepted = slotApiDiagnostics.some((l) => /addToWishlist\s+2\d\d/i.test(l));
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

        await checkoutFromProceed(page, null);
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
        const all = page.locator('button:visible:has-text("Proceed")');

        // Describe every visible Proceed button (this is what the log shows if something goes wrong).
        const infos = await all.evaluateAll((els) => els.map((el, index) => ({
            index,
            id: el.id || '',
            cls: (el.className || '').toString().trim().slice(0, 40),
            inPopup: !!el.closest('.cdk-overlay-container, mat-dialog-container, .modal, [role="dialog"], .feedback_form, .pop-up'),
            inWishlist: !!el.closest('#wishlist-box'),
        })));
        console.log(`Visible "Proceed" button(s): ${infos.length ? infos.map((i) => `#${i.index}${i.inPopup ? ' popup' : ''}${i.inWishlist ? ' wishlist-box' : ''}${i.id ? ' id=' + i.id : ''}`).join(' | ') : 'none'}`);

        // Order: popup buttons first, then other buttons, the wishlist box last; later in the page first.
        const rank = (i) => (i.inPopup ? 0 : (i.inWishlist ? 2 : 1));
        const order = infos.slice().sort((x, y) => rank(x) - rank(y) || y.index - x.index).map((i) => all.nth(i.index));
        if (preferredButton) order.unshift(preferredButton); // e.g. the wishlist's own Proceed when continuing a wishlist item
        if (order.length === 0) throw new Error('No "Proceed" button is visible.');

        const attempts = Math.min(order.length, 3);
        for (let n = 0; n < attempts; n++) {
            const button = order[n];
            let how = 'clicked';
            try {
                await button.click({ timeout: 3500 });
            } catch (e) {
                // Covered by another element: click it directly inside the page.
                how = 'clicked directly in the page (it was covered)';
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
                    || !(await button.isVisible().catch(() => false));
                if (moved) { console.log('Clicked first "Proceed". The page moved on.'); return; }
                await page.waitForTimeout(300);
            }
            console.log(`⚠️ The page did not react to Proceed button ${n + 1}.${n + 1 < attempts ? ' Trying the next one...' : ''}`);
            await describeClickBlock(page, button, `Proceed ${n + 1}`); // what sits on top of it + a screenshot
        }
        throw new Error('Proceed was clicked but the page did not move on.');
    }

    /** After the first Proceed: waits for the payment page's Proceed button, watching for the site's messages. */
    async function waitForPaymentProceed(page) {
        const deadline = Date.now() + SLOW_WAIT_MS;
        const target = page.locator('button#regi_continue:visible:has-text("Proceed")').first(); // visible: a hidden copy must not hide the real button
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
    async function checkoutFromProceed(page, preferredButton) {
        setCritical(true); // payment in progress: the memory safety valve must not close this session now
        try {
            await checkoutFromProceedInner(page, preferredButton);
        } finally {
            setCritical(false);
        }
    }

    async function checkoutFromProceedInner(page, preferredButton) {
        // ---- Phase 2: first Proceed -> payment page -> final Proceed ----
        try {
            await clickFirstProceed(page, preferredButton);

            await waitForPaymentProceed(page);
            console.log('Payment page Proceed button is visible.');

            // Click the final "Proceed" button on the payment gateway
            // .first() + visible: with two matching buttons (e.g. a hidden copy) a plain page.click() stops with a
            // "strict mode violation" instead of clicking.
            await page.locator('button#regi_continue:visible:has-text("Proceed")').first().click({ timeout: SLOW_WAIT_MS });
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
        console.log(`Build: low-memory v5 (bot.js). Up to ${MAX_SESSIONS} browser sessions at once, lite mode ${LITE_MODE ? 'on' : 'off'}.`);
        STOPPED = false;
        wishlistMayExist = false; lastCart = null;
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

    // Hooks for the automated tests only (tests/*.test.js). The app itself never uses them.
    const _test = {
        openPilgrimList, findPilgrimListRow, changePilgrimDetails, clearWishlistIfPresent, loginAndOpenBookingPage,
        quickWishlistCheck, clearWishlistNow, readWishlistItems, wishlistPresent,
        diagOff: () => diagOff(), get diagIsOn() { return !!diagListeners; },
        pilgrimIdentity, setCritical,
        setDates(d) { TARGET_DATES = d; },
        setFlags(f) { if ('wishlistMayExist' in f) wishlistMayExist = f.wishlistMayExist; },
        get wishlistMayExist() { return wishlistMayExist; },
        get currentLive() { return currentLive; },
        attach(page, live) { diagOn(page); currentLive = live || null; },
        setLog(fn) { LOG = fn; },
    };
    return { run, stop, _test };
}

module.exports = { createBot, getSystemStats, _internals: { acquireSessionSlot, memoryValveTick, liveSessions, warmupReserveMB, recentOpens, getSharedBrowser, MAX_SESSIONS, SESSION_MB, MIN_FREE_MB } };
