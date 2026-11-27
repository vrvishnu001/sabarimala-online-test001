// Run:  npm run test:8bots     (about 2 minutes; needs Playwright's Chromium)
// Starts the REAL server.js, points it at tests/mock-site.js, starts 8 bots through the HTTP API, lets them sit in
// the date-waiting loop (reloading the page every ~7-10 s, like during a real wait) and measures the memory.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { startMockSite } = require('./mock-site');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Real memory of the whole Chromium (PSS: shared pages counted once) and of the Node server, in MB. */
function memoryMB(nodePid) {
    let browser = 0, procs = 0;
    for (const pid of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
        try {
            const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
            if (!/headless_shell|chrom/.test(cmd) || /crashpad/.test(cmd)) continue;
            const m = /Pss:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'));
            if (m) { browser += +m[1]; procs++; }
        } catch (e) { /* process ended */ }
    }
    let node = 0;
    try { node = +(/Pss:\s+(\d+)/.exec(fs.readFileSync(`/proc/${nodePid}/smaps_rollup`, 'utf8')) || [0, 0])[1]; } catch (e) { /* */ }
    return { browser: Math.round(browser / 1024), node: Math.round(node / 1024), procs };
}

async function startServer(env) {
    const port = 3100 + Math.floor(Math.random() * 800);
    const child = spawn('node', ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', ...env }, stdio: 'ignore' });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 40; i++) { try { await get(base + '/'); break; } catch (e) { await wait(250); } }

    const logs = {}, running = {}; let system = null;
    const req = http.get(base + '/api/events', (res) => {
        let buf = '';
        res.on('data', (c) => {
            buf += c;
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
                const line = buf.slice(0, i).replace(/^data: /, ''); buf = buf.slice(i + 2);
                try {
                    const m = JSON.parse(line);
                    if (m.type === 'log') (logs[m.bot] = logs[m.bot] || []).push(m.data);
                    else if (m.type === 'status') running[m.bot] = m.data.running;
                    else if (m.type === 'system') system = m.data;
                    else if (m.type === 'init') system = m.data.system;
                } catch (e) { /* partial line */ }
            }
        });
    });
    return {
        base, logs, running, pid: child.pid, system: () => system,
        post: (p, body) => post(base + p, body),
        said: (id, re) => (logs[id] || []).some((l) => re.test(l)),
        count: (re) => Object.keys(logs).filter((id) => (logs[id] || []).some((l) => re.test(l))).length,
        close: () => { req.destroy(); child.kill('SIGKILL'); },
    };
}
const get = (url) => new Promise((res, rej) => http.get(url, (r) => { r.resume(); r.on('end', res); }).on('error', rej));
const post = (url, body) => new Promise((res, rej) => {
    const data = JSON.stringify(body || {});
    const r = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (resp) => {
        let b = ''; resp.on('data', (c) => (b += c)); resp.on('end', () => res({ status: resp.statusCode, body: b ? JSON.parse(b) : {} }));
    });
    r.on('error', rej); r.end(data);
});
const botConfig = (n) => ({ username: `user${n}`, password: 'secret', dates: ['2026-12-04'], pilgrimRows: '1,2',
    nominee: { name: 'Test Nominee', age: '30', relation: 'Father' }, slotMode: 'auto', headless: true });

async function waitFor(fn, ms, what) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn()) return; await wait(500); }
    throw new Error(`timed out waiting for: ${what}`);
}

test('8 bots run side by side in one Chromium and the memory stays flat while they wait for the date', { timeout: 240000 }, async () => {
    const site = await startMockSite();
    const srv = await startServer({ SABARI_SITE: site.url, MIN_FREE_MB: '1', MAX_BROWSER_SESSIONS: '8' });
    try {
        for (let n = 1; n <= 8; n++) {
            if (n > 1) assert.equal((await srv.post('/api/bots', { id: n, name: `Family ${n}` })).status, 200);
            assert.equal((await srv.post(`/api/bots/${n}/start`, botConfig(n))).status, 200);
        }
        await waitFor(() => srv.count(/No available dates\. Refreshing/) === 8, 90000, 'all 8 bots to reach the date-waiting loop');
        const s1 = srv.system();
        assert.equal(s1.sessions, 8, 'eight browser sessions are open');
        assert.equal(s1.waiting, 0, 'nobody is queued');
        const m1 = memoryMB(srv.pid);
        console.log(`   8 bots waiting for the date:  Chromium ${m1.browser} MB (${m1.procs} processes) + server ${m1.node} MB = ${m1.browser + m1.node} MB`);

        // let every bot reload the page several times
        await wait(55000);
        const reloads = Object.values(srv.logs).map((l) => l.filter((x) => /No available dates/.test(x)).length);
        assert.ok(reloads.every((r) => r >= 5), `every bot kept checking (reload counts: ${reloads.join(',')})`);
        const m2 = memoryMB(srv.pid);
        console.log(`   after ~${Math.min(...reloads)}+ reloads per bot:     Chromium ${m2.browser} MB + server ${m2.node} MB = ${m2.browser + m2.node} MB   (reloads per bot: ${reloads.join(',')})`);
        assert.ok(m2.browser + m2.node < (m1.browser + m1.node) * 1.35 + 40, 'memory did not balloon while reloading');
        assert.equal(Object.values(srv.running).filter(Boolean).length, 8);

        // every bot has its OWN login/session: the site saw 8+ separate logins worth of page loads, nobody was kicked out
        for (let n = 1; n <= 8; n++) assert.ok(!srv.said(n, /Logged out|Browser session problem|EAGAIN/), `bot ${n} had no session problem`);

        // Stop all: sessions drop to 0 and Chromium exits
        await srv.post('/api/stop');
        await waitFor(() => Object.values(srv.running).every((r) => !r), 30000, 'all bots to stop');
        await wait(6000);
        assert.equal(srv.system().sessions, 0);
        assert.equal(memoryMB(srv.pid).procs <= 0 || memoryMB(srv.pid).browser < 150, true, 'the shared Chromium is no longer holding sessions');
    } finally { srv.close(); await site.close(); }
});

test('with memory for only 3 sessions the other 5 bots wait in line (no crash) and start when one is stopped', { timeout: 150000 }, async () => {
    const site = await startMockSite();
    const srv = await startServer({ SABARI_SITE: site.url, MIN_FREE_MB: '1', MAX_BROWSER_SESSIONS: '3' });
    try {
        for (let n = 1; n <= 8; n++) {
            if (n > 1) await srv.post('/api/bots', { id: n, name: `Family ${n}` });
            await srv.post(`/api/bots/${n}/start`, botConfig(n));
        }
        await waitFor(() => srv.count(/No available dates\. Refreshing/) === 3 && srv.count(/Waiting for a free browser slot/) === 5, 60000, '3 bots running and 5 queued');
        assert.equal(srv.system().sessions, 3);
        assert.equal(srv.system().waiting, 5);
        const running = [1, 2, 3, 4, 5, 6, 7, 8].filter((n) => srv.said(n, /No available dates/));
        const queued = [1, 2, 3, 4, 5, 6, 7, 8].filter((n) => !running.includes(n));
        assert.equal(running.length, 3);

        await srv.post(`/api/bots/${running[0]}/stop`);              // one bot finishes: its memory goes to the next in line
        await waitFor(() => queued.some((n) => srv.said(n, /No available dates/)), 40000, 'a queued bot to start');
        assert.equal(srv.system().sessions, 3, 'still never more than 3 sessions');
        await srv.post('/api/stop');
    } finally { srv.close(); await site.close(); }
});
