// Run:  npm run test:bot      (needs Playwright's Chromium: npx playwright install chromium)
// Uses tests/mock-site.js, so it never touches the real website.
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startMockSite } = require('./mock-site');

let site, browser, bot;
const logs = [];

test.before(async () => {
    site = await startMockSite();
    // These must be set BEFORE bot.js is loaded.
    process.env.SABARI_SITE = site.url;
    process.env.PILGRIM_LIST_WAIT_MS = '2500';
    process.env.WISHLIST_ANSWER_WAIT_MS = '1500';
    process.env.MAX_BROWSER_SESSIONS = '8';
    process.env.MIN_FREE_MB = '1';
    bot = require('../e2e/bot');
    browser = await chromium.launch();
});
test.after(async () => { await browser.close(); await site.close(); });

const DEFAULTS = { cartDelayMs: 0, cartItem: false, cartItemSlotMsg: '', cartItemDate: '04-12-2026', cartEmptyFirst: 0, cartHangFirst: 0,
    cartStatus: 200, pilgrimDelayMs: 0, pilgrimFailFirst: 0, openDays: [], cartCalls: 0, pilgrimCalls: 0, edits: [], booked: 0, cleared: 0, pageLoads: 0 };

/** A fresh bot + fresh isolated browser session (like the real bot opens for every attempt). */
async function session({ loggedIn = false, viewport = { width: 1366, height: 850 } } = {}) {
    Object.assign(site.ctl, DEFAULTS, { edits: [] });
    logs.length = 0;
    const b = bot.createBot(1);
    b._test.setLog((l) => logs.push(l));
    b._test.setDates([{ label: 'Dec 4', day: '4', month: 'Dec', year: '2026' }]);
    const context = await browser.newContext({ viewport });
    if (loggedIn) await context.addCookies([{ name: 'auth', value: '1', url: site.url }]);
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    b._test.attach(page, { startedAt: Date.now(), kill() {}, critical: false });
    if (loggedIn) await page.goto(`${site.url}/#/darshan`);
    return { b, page, close: () => context.close() };
}
const said = (re) => logs.some((l) => re.test(l));

// ------------------------------------------------------------------------------------------------------------
// 1. Pilgrim List / edit pilgrim
// ------------------------------------------------------------------------------------------------------------
test('Pilgrim List opens even though the hidden phone copy of the table comes first', async () => {
    const { b, page, close } = await session({ loggedIn: true });
    site.ctl.pilgrimDelayMs = 1200;                       // the list is loaded from the site, a moment later
    await b._test.openPilgrimList(page);
    assert.match(page.url(), /pilgrimList/);
    assert.equal(await page.locator('tr.mat-row:visible').count(), 6, 'the 6 visible desktop rows');
    await close();
});

test('the right pilgrim is found and its Photo ID is changed to Voter ID with a 3-letter + 7-digit number', async () => {
    const { b, page, close } = await session({ loggedIn: true });
    b._test.pilgrimIdentity[2] = 'mankalakshmi jothi 52 male voter id';
    const res = await b._test.changePilgrimDetails(page, [2]);
    assert.deepEqual(res, { edited: [2], removed: [], failed: [] });
    assert.equal(site.ctl.edits.length, 1);
    assert.equal(site.ctl.edits[0].pilgrim, 'MANKALAKSHMI JOTHI');
    assert.equal(site.ctl.edits[0].type, '10007');
    assert.match(site.ctl.edits[0].num, /^[A-Z]{3}[0-9]{7}$/);
    await close();
});

test('a pilgrim with no Edit button is reported as "removed", a stranger as "failed" (not mixed up with hidden rows)', async () => {
    const { b, page, close } = await session({ loggedIn: true });
    b._test.pilgrimIdentity[6] = 'subramanian t 54 male aadhaar card';
    b._test.pilgrimIdentity[7] = 'somebody else entirely 99';
    const res = await b._test.changePilgrimDetails(page, [6, 7]);
    assert.deepEqual(res.removed, [6], 'row 6 has no Edit button on the visible table');
    assert.deepEqual(res.failed, [7]);
    assert.equal(site.ctl.edits.length, 0, 'nothing was edited');
    await close();
});

test('every pilgrim is edited correctly when several are blocked (rows 1 and 3)', async () => {
    const { b, page, close } = await session({ loggedIn: true });
    b._test.pilgrimIdentity[1] = 'manikandan jothi 36 male voter id';
    b._test.pilgrimIdentity[3] = 'murugan r 51 male voter id';
    const res = await b._test.changePilgrimDetails(page, [1, 3]);
    assert.deepEqual(res.edited, [1, 3]);
    assert.deepEqual(site.ctl.edits.map((e) => e.pilgrim), ['MANIKANDAN JOTHI', 'MURUGAN R']);
    await close();
});

test('a slow/failed list answer is retried (menu -> Pilgrim List again) instead of failing the edit', async () => {
    const { b, page, close } = await session({ loggedIn: true });
    site.ctl.pilgrimFailFirst = 1;                        // first answer: HTTP 500, empty table
    b._test.pilgrimIdentity[1] = 'manikandan jothi 36 male voter id';
    const res = await b._test.changePilgrimDetails(page, [1]);
    assert.deepEqual(res.edited, [1]);
    assert.ok(site.ctl.pilgrimCalls >= 2, 'the list was requested again after the first (failed) answer');
    assert.ok(said(/did not show its rows \(attempt 1\/3\)/));
    assert.ok(said(/pilgrim list diagnostics/), 'evidence is printed for a bad attempt');
    await close();
});

test('when the list never loads, the failure names the step and prints diagnostics', async () => {
    const { b, page, close } = await session({ loggedIn: true });
    site.ctl.pilgrimFailFirst = 99;
    const res = await b._test.changePilgrimDetails(page, [1]);
    assert.deepEqual(res.failed, [1]);
    assert.ok(said(/EDIT FAILED for pilgrim row 1 at step "opening the Pilgrim List"/));
    assert.ok(said(/edit diagnostics row 1/));
    await close();
});

test('on a phone-sized screen the phone copy of the table is used', async () => {
    const { b, page, close } = await session({ loggedIn: true, viewport: { width: 390, height: 800 } });
    b._test.pilgrimIdentity[2] = 'mankalakshmi jothi 52 male voter id';
    const res = await b._test.changePilgrimDetails(page, [2]);
    assert.deepEqual(res.edited, [2]);
    await close();
});

// ------------------------------------------------------------------------------------------------------------
// 2. Wishlist check after a browser restart (fresh login)
// ------------------------------------------------------------------------------------------------------------
const RESTART = [1, 2];

test('restart: item in the wishlist + slot available -> the booking is finished (booked, nothing cleared)', async () => {
    const { b, page, close } = await session();
    Object.assign(site.ctl, { cartItem: true, cartDelayMs: 300 });
    const rows = await b._test.loginAndOpenBookingPage(page, RESTART);
    assert.deepEqual(rows, RESTART);
    assert.equal(site.ctl.booked, 1);
    assert.equal(site.ctl.cleared, 0);
    assert.ok(said(/Slot is available for the wishlist item/));
    await close();
});

test('restart: a SLOW wishlist answer (4.5 s) is waited for, not mistaken for "empty"', async () => {
    const { b, page, close } = await session();
    Object.assign(site.ctl, { cartItem: true, cartDelayMs: 4500 });
    const rows = await b._test.loginAndOpenBookingPage(page, RESTART);
    assert.deepEqual(rows, RESTART);
    assert.equal(site.ctl.booked, 1);
    assert.ok(!said(/Wishlist is empty/));
    await close();
});

test('restart: item in the wishlist but its slot is NOT available -> wishlist is cleared', async () => {
    const { b, page, close } = await session();
    Object.assign(site.ctl, { cartItem: true, cartItemSlotMsg: 'Slot is full' });
    const rows = await b._test.loginAndOpenBookingPage(page, RESTART);
    assert.equal(rows, undefined);
    assert.equal(site.ctl.cleared, 1);
    assert.equal(site.ctl.booked, 0);
    assert.ok(said(/Slot is NOT available/));
    await close();
});

test('restart: wishlist item for a different date than the bot\'s -> cleared', async () => {
    const { b, page, close } = await session();
    Object.assign(site.ctl, { cartItem: true, cartItemDate: '05-12-2026' });
    const rows = await b._test.loginAndOpenBookingPage(page, RESTART);
    assert.equal(rows, undefined);
    assert.equal(site.ctl.cleared, 1);
    await close();
});

test('restart: empty wishlist is accepted quickly with ONE request and no extra page reload', async () => {
    const { b, page, close } = await session();
    const t0 = Date.now();
    await b._test.loginAndOpenBookingPage(page, RESTART);
    assert.ok(said(/Wishlist is empty/));
    assert.equal(site.ctl.cartCalls, 1);
    assert.equal(site.ctl.pageLoads, 1, 'no reload was needed');
    assert.ok(Date.now() - t0 < 6000, `took ${Date.now() - t0} ms`);
    await close();
});

test('restart after "Add to Wishlist": an "empty" first look is double-checked and the item is found', async () => {
    const { b, page, close } = await session();
    b._test.setFlags({ wishlistMayExist: true });         // the previous session had clicked Add to Wishlist
    Object.assign(site.ctl, { cartItem: true, cartEmptyFirst: 1 });   // the site first answers "empty", then shows the item
    const rows = await b._test.loginAndOpenBookingPage(page, RESTART);
    assert.deepEqual(rows, RESTART, 'the item was found by the second look and booked');
    assert.equal(site.ctl.cartCalls, 2);
    assert.ok(said(/double-check found a wishlist item/));
    await close();
});

test('restart: a wishlist request the site never answers is double-checked after a reload', async () => {
    const { b, page, close } = await session();
    Object.assign(site.ctl, { cartItem: true, cartHangFirst: 1 });
    const rows = await b._test.loginAndOpenBookingPage(page, RESTART);
    assert.deepEqual(rows, RESTART);
    assert.equal(site.ctl.cartCalls, 2);
    await close();
});

test('restart: after the wishlist is cleared the flag is reset, and a real "empty" afterwards is trusted', async () => {
    const { b, page, close } = await session();
    b._test.setFlags({ wishlistMayExist: true });
    await b._test.loginAndOpenBookingPage(page, RESTART);   // nothing is there: double-checked once, then accepted
    assert.equal(b._test.wishlistMayExist, false);
    assert.equal(site.ctl.cartCalls, 2);
    await close();
});

test('restart: a site that REFUSES the wishlist request (HTTP 403) is an error, never "empty"', async () => {
    const { b, page, close } = await session();
    site.ctl.cartStatus = 403;
    await assert.rejects(() => b._test.loginAndOpenBookingPage(page, RESTART), /refused to show the wishlist \(HTTP 403\)/);
    await close();
});

// ------------------------------------------------------------------------------------------------------------
// 3. Memory management (no browser needed)
// ------------------------------------------------------------------------------------------------------------
test('8 bots all get a browser slot; the 9th waits and starts as soon as one is released', async () => {
    const { acquireSessionSlot } = bot._internals;
    const stats = () => bot.getSystemStats();
    const base = stats().sessions;
    const releases = [];
    for (let i = 0; i < 8; i++) releases.push(await acquireSessionSlot(() => false));
    assert.equal(stats().sessions - base, 8);

    let told = 0, got = false;
    const ninth = acquireSessionSlot(() => false, () => { told++; }).then((r) => { got = true; return r; });
    await new Promise((r) => setTimeout(r, 2600));
    assert.equal(got, false, 'the 9th bot is waiting');
    assert.equal(told, 1, 'and it told the bot why');
    assert.equal(stats().waiting, 1);
    releases[0]();
    const r9 = await ninth;
    assert.equal(got, true);
    r9(); releases.slice(1).forEach((r) => r());
    assert.equal(stats().sessions, base);
});

test('a waiting bot can be stopped and leaves the queue', async () => {
    const { acquireSessionSlot } = bot._internals;
    const held = [];
    for (let i = 0; i < 8; i++) held.push(await acquireSessionSlot(() => false));
    let stop = false;
    const waiting = acquireSessionSlot(() => stop, () => {});
    await new Promise((r) => setTimeout(r, 300));
    stop = true;
    await assert.rejects(waiting, /Stopped/);
    assert.equal(bot.getSystemStats().waiting, 0);
    held.forEach((r) => r());
});

test('sessions that just opened reserve memory while they warm up', () => {
    const { recentOpens, warmupReserveMB, SESSION_MB } = bot._internals;
    recentOpens.length = 0;
    assert.equal(warmupReserveMB(), 0);
    for (let i = 0; i < 4; i++) recentOpens.push(Date.now());
    assert.equal(warmupReserveMB(), Math.round(4 * SESSION_MB * 0.5));
    recentOpens.length = 0;
    recentOpens.push(Date.now() - 60000);                  // opened a minute ago: fully grown, nothing reserved
    assert.equal(warmupReserveMB(), 0);
});

test('memory valve: closes the oldest IDLE session, spares one that is paying, and only cuts a payment when memory is truly gone', () => {
    const { memoryValveTick, liveSessions } = bot._internals;
    const killed = [];
    const mk = (name, startedAt, critical) => ({ name, startedAt, critical, kill: () => killed.push(name) });
    const paying = mk('paying-oldest', 1000, true), idleOld = mk('idle-old', 2000, false), idleNew = mk('idle-new', 3000, false);
    [paying, idleOld, idleNew].forEach((s) => liveSessions.add(s));

    assert.equal(memoryValveTick(500), null, 'plenty of memory: nothing happens');
    assert.equal(memoryValveTick(40).name, 'idle-old', 'low memory: oldest idle session goes, not the paying one');
    liveSessions.delete(idleOld); liveSessions.delete(idleNew);
    assert.equal(memoryValveTick(45), null, 'only a paying session is left and memory is low but not gone: it is spared');
    assert.equal(memoryValveTick(10).name, 'paying-oldest', 'memory truly gone: now even it is closed to save the server');
    liveSessions.clear();
});

test('checkout marks the live session critical and un-marks it afterwards', async () => {
    const { b, close } = await session();
    const live = b._test.currentLive;
    b._test.setCritical(true);
    assert.equal(live.critical, true);
    b._test.setCritical(false);
    assert.equal(live.critical, false);
    await close();
});
