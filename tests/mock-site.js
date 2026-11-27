// mock-site.js - a small imitation of sabarimalaonline.org used by the automated tests.
// It reproduces the parts of the real site the bot depends on (same ids / classes / routes), including the
// two copies of the Pilgrim List table (phone copy FIRST in the page, hidden on desktop widths).
//
//   const site = await startMockSite();   site.url   site.ctl (settings you can change in a test)   site.close()
const http = require('http');

const PILGRIMS = [
    { name: 'MANIKANDAN JOTHI', age: 36, gender: 'Male', proof: 'VOTER ID', num: 'XXXXXX9872', edit: true },
    { name: 'MANKALAKSHMI JOTHI', age: 52, gender: 'Male', proof: 'VOTER ID', num: 'XXXXXX8232', edit: true },
    { name: 'MURUGAN R', age: 51, gender: 'Male', proof: 'VOTER ID', num: 'XXXXXX8954', edit: true },
    { name: 'SEETHARAMAN THANDAPANI', age: 60, gender: 'Male', proof: 'AADHAAR CARD', num: 'XXXXXXXX2430', edit: true },
    { name: 'SIVASANKAR SUBRAYAN', age: 42, gender: 'Male', proof: 'VOTER ID', num: 'XXXXXX9876', edit: true },
    { name: 'SUBRAMANIAN T', age: 54, gender: 'Male', proof: 'AADHAAR CARD', num: 'XXXXXXXX3022', edit: false }, // already booked: no Edit button
];

const PAGE = String.raw`<!doctype html><html><head><meta charset="utf-8"><title>Mock Sabarimala</title>
<style>
 body{font:14px sans-serif;margin:0;padding:12px}
 .logout-name{display:inline-block;width:0;height:0}            /* like the real icon span: no size */
 .menu{display:none;border:1px solid #999;padding:6px;margin:6px 0}.menu.open{display:block}
 .mobile-table{display:none}
 @media (max-width:767px){.mobile-table{display:block}.desktop-table{display:none}}
 .cal{border:1px solid #999;padding:6px;margin:6px 0}
 .cdk-overlay-backdrop{display:none}
 .feedback_form{border:2px solid #333;padding:10px;margin:10px;background:#ffd}
 .btn-edit{color:blue;cursor:pointer}
</style></head><body><div id="app"></div>
<script>
const app = document.getElementById('app');
const authed = () => document.cookie.includes('auth=1');
const api = (path, opts) => fetch(path, Object.assign({ method: 'POST' }, opts || {}));
const header = () => '<div><span class="nav-link logout-name" mat-icon-button=""></span><span>menu</span>' +
  '<div class="menu" id="menu"><div routerlink="/myProfile">My Profile</div><div routerlink="/pilgrimList">Pilgrim List</div></div></div>';
function bindMenu() {
  const t = document.querySelector('span.nav-link.logout-name'); if (!t) return;
  t.addEventListener('click', () => document.getElementById('menu').classList.toggle('open'));
  document.querySelector('div[routerlink="/pilgrimList"]').addEventListener('click', () => { location.hash = '#/pilgrimList'; });
}
function render() {
  const h = (location.hash || '#/darshan').replace('#', '');
  if (!authed() && h !== '/login') { app.innerHTML = loginView(); bindLogin(); return; }
  if (h === '/home') { app.innerHTML = header() + '<div id="container">Virtual-Q</div>'; bindMenu();
    document.getElementById('container').onclick = () => { location.hash = '#/darshan'; }; return; }
  if (h === '/darshan') return darshan();
  if (h === '/payment') { app.innerHTML = header() + '<div>Payment gateway</div><button id="regi_continue" class="btn">Proceed</button>';
    document.getElementById('regi_continue').onclick = async () => { await api('/__book');
      app.insertAdjacentHTML('beforeend', '<div class="feedback_form"><div class="content">Booking Confirmation. Your transaction is successful with Transaction ID:1928712499</div><button id="regi_continue" class="btn-addto-pop">OK</button></div>'); };
    return; }
  if (h === '/pilgrimList') return pilgrimList();
  if (h === '/editPilgrim') return editPilgrim();
  app.innerHTML = header() + 'unknown ' + h; bindMenu();
}
function loginView() { return '<input id="email"><input id="password" type="password"><button id="regi_continue">Login</button>'; }
function bindLogin() {
  document.getElementById('regi_continue').onclick = () => { document.cookie = 'auth=1; path=/'; location.hash = '#/home'; };
}
// ---- booking page: route select, date picker, wishlist box
function darshan() {
  app.innerHTML = header() +
   '<select name="reportingPlace"><option value="">Select</option><option value="1">Pamba</option></select> ' +
   '<mat-datepicker-toggle><button type="button" id="calToggle">calendar</button></mat-datepicker-toggle><div id="calHost"></div>' +
   '<div id="wishlist-box"><app-wishlist><div class="tab_container"><div class="loader" id="loader" style="display:none"></div><div id="wl"></div></div></app-wishlist></div>';
  bindMenu(); bindCal(); loadCart();
}
function bindCal() {
  const host = document.getElementById('calHost');
  document.getElementById('calToggle').onclick = async () => {
    if (host.innerHTML) { host.innerHTML = ''; return; }
    const open = await (await api('/__open')).json();
    let cells = '';
    for (let d = 1; d <= 31; d++) cells += '<td class="mat-calendar-body-cell' + (open.includes(d) ? ' example-custom-date-class' : ' mat-calendar-body-disabled') + '" aria-label="Dec ' + d + ' 2026" aria-disabled="' + !open.includes(d) + '">' + d + '</td>';
    host.innerHTML = '<div class="cal"><button class="mat-calendar-period-button">DEC 2026</button>' +
      '<button class="mat-calendar-previous-button" aria-label="Previous month" disabled>&lt;</button><button class="mat-calendar-next-button" aria-label="Next month">&gt;</button>' +
      '<table class="mat-calendar-body"><tr>' + cells + '</tr></table></div>';
  };
  document.onkeydown = (e) => { if (e.key === 'Escape') host.innerHTML = ''; };
}
async function loadCart() {
  const box = document.getElementById('wl');
  let r; try { r = await api('/api/tofcart/getCartDetails'); } catch (e) { return; }
  if (!r.ok) { box.textContent = 'Could not load wishlist'; return; }
  const cart = await r.json();
  if (!cart.items.length) { box.innerHTML = '<p>Your wishlist is empty</p>'; return; }
  const it = cart.items[0];
  box.innerHTML = '<ul class="wishlist-list"><li><b>Date</b><span class="entry">' + it.date + '</span></li><li><b>Time</b><span class="entry">' + it.time + '</span></li><li><b>No. of Pilgrims</b><span class="entry">' + it.pilgrims + '</span></li></ul>' +
    '<span id="slotMsg" style="color:red">' + (it.slotMsg || '') + '</span><button class="btn" id="wlProceed">Proceed</button><button class="btn" id="wlClear">Clear Wishlist</button>';
  document.getElementById('wlProceed').onclick = () => { location.hash = '#/payment'; };
  document.getElementById('wlClear').onclick = () => {
    document.body.insertAdjacentHTML('beforeend', '<div id="confirmBox" class="feedback_form">Are you sure you want to clear the Wishlist? <button class="btn-addto-pop" id="yes">Yes</button></div>');
    document.getElementById('yes').onclick = async () => { await api('/api/tofcart/clear'); document.getElementById('confirmBox').remove(); loadCart(); };
  };
}
// ---- pilgrim list: phone copy first (hidden on desktop widths), desktop copy second
async function pilgrimList() {
  app.innerHTML = header() + '<div id="pl">Pilgrim List</div>'; bindMenu();
  let r; try { r = await api('/api/pilgrims'); } catch (e) { return; }
  if (!r.ok) return;
  const list = await r.json();
  const mobile = list.map((p, i) => '<mat-row class="mat-row" role="row"><mat-cell class="mat-cell cdk-column-index"><span class="mobile-label">S.No :</span> ' + (i + 1) + ' </mat-cell>' +
    '<mat-cell class="mat-cell cdk-column-fullname"> ' + p.name + ' </mat-cell><mat-cell class="mat-cell"> ' + p.age + ' </mat-cell><mat-cell class="mat-cell"> ' + p.gender + ' </mat-cell>' +
    '<mat-cell class="mat-cell"> ' + p.proof + ' </mat-cell><mat-cell class="mat-cell"> ' + p.num + ' </mat-cell>' +
    '<mat-cell class="mat-cell cdk-column-action"' + (p.edit ? '' : ' hidden=""') + '><span class="btn-edit" data-i="' + i + '">Edit</span></mat-cell></mat-row>').join('');
  const desktop = list.map((p, i) => '<tr class="mat-row" role="row"><td class="mat-cell"> ' + (i + 1) + ' </td><td class="mat-cell"> ' + p.name + ' </td><td class="mat-cell"> ' + p.age + ' </td><td class="mat-cell"> ' + p.gender + ' </td>' +
    '<td class="mat-cell"> ' + p.proof + ' </td><td class="mat-cell"> ' + p.num + ' </td>' +
    '<td class="mat-cell"' + (p.edit ? '' : ' hidden=""') + '><span class="btn-edit" data-i="' + i + '">Edit</span></td></tr>').join('');
  document.getElementById('pl').insertAdjacentHTML('beforeend',
    '<div class="mobile-table"><mat-table class="mat-table">' + mobile + '</mat-table></div>' +
    '<div class="desktop-table"><table class="mat-table"><tbody>' + desktop + '</tbody></table></div>');
  document.querySelectorAll('.btn-edit').forEach((el) => el.addEventListener('click', () => { sessionStorage.setItem('editIdx', el.dataset.i); location.hash = '#/editPilgrim'; }));
}
function editPilgrim() {
  const idx = sessionStorage.getItem('editIdx');
  app.innerHTML = header() + '<select name="proofId"><option value="10001">Aadhaar</option><option value="10007">Voter ID</option></select>' +
    '<input name="proofIdNum"><button id="regi_continue" class="btn">Update</button>'; bindMenu();
  document.getElementById('regi_continue').onclick = async () => {
    const type = document.querySelector('select[name="proofId"]').value, num = document.querySelector('input[name="proofIdNum"]').value;
    await api('/__edit?i=' + idx + '&type=' + type + '&num=' + encodeURIComponent(num));
    app.insertAdjacentHTML('beforeend', '<div class="feedback_form"><div class="content">Pilgrim Details has been updated successfully.</div><button id="regi_continue" class="btn-addto-pop">OK</button></div>');
    document.querySelector('.feedback_form button').onclick = () => { location.hash = '#/pilgrimList'; };
  };
}
window.addEventListener('hashchange', render); render();
</script></body></html>`;

function startMockSite(port = 0) {
    const ctl = {
        cartDelayMs: 0,          // how long the site takes to answer the wishlist request
        cartItem: false,         // is there a wishlist item?
        cartItemSlotMsg: '',     // the red slot message of that item ('' = slot available)
        cartItemDate: '04-12-2026',
        cartEmptyFirst: 0,       // answer "empty" this many times before the item shows up
        cartHangFirst: 0,        // do not answer the first N wishlist requests at all
        cartStatus: 200,         // HTTP status of the wishlist answer
        pilgrimDelayMs: 0,       // how long the Pilgrim List request takes
        pilgrimFailFirst: 0,     // answer the first N Pilgrim List requests with HTTP 500
        openDays: [],            // calendar days that are open for booking
        // observations
        cartCalls: 0, pilgrimCalls: 0, edits: [], booked: 0, cleared: 0, pageLoads: 0,
    };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
        const later = (ms, fn) => (ms > 0 ? setTimeout(fn, ms) : fn());
        req.on('data', () => {});
        req.on('end', () => {
            if (url.pathname === '/' || url.pathname === '/index.html') { ctl.pageLoads++; return send(200, PAGE, 'text/html; charset=utf-8'); }
            if (url.pathname === '/api/tofcart/getCartDetails') {
                ctl.cartCalls++;
                if (ctl.cartCalls <= ctl.cartHangFirst) return; // never answered
                return later(ctl.cartDelayMs, () => {
                    if (ctl.cartStatus >= 400) return send(ctl.cartStatus, { error: 'refused' });
                    const show = ctl.cartItem && ctl.cartCalls > ctl.cartEmptyFirst + ctl.cartHangFirst;
                    send(200, { items: show ? [{ date: ctl.cartItemDate, time: '05:00 - 06:00', pilgrims: 2, slotMsg: ctl.cartItemSlotMsg }] : [] });
                });
            }
            if (url.pathname === '/api/tofcart/clear') { ctl.cartItem = false; ctl.cleared++; return send(200, { ok: true }); }
            if (url.pathname === '/api/pilgrims') {
                ctl.pilgrimCalls++;
                return later(ctl.pilgrimDelayMs, () => (ctl.pilgrimCalls <= ctl.pilgrimFailFirst ? send(500, { error: 'busy' }) : send(200, PILGRIMS)));
            }
            if (url.pathname === '/__edit') { ctl.edits.push({ pilgrim: PILGRIMS[+url.searchParams.get('i')].name, type: url.searchParams.get('type'), num: url.searchParams.get('num') }); return send(200, { ok: true }); }
            if (url.pathname === '/__open') return send(200, ctl.openDays);
            if (url.pathname === '/__book') { ctl.booked++; ctl.cartItem = false; return send(200, { ok: true }); }
            send(404, 'not found', 'text/plain');
        });
    });
    return new Promise((resolve) => server.listen(port, '127.0.0.1', () => {
        const url = `http://127.0.0.1:${server.address().port}`;
        resolve({ url, ctl, PILGRIMS, close: () => new Promise((r) => { server.closeAllConnections && server.closeAllConnections(); server.close(r); }) });
    }));
}

module.exports = { startMockSite, PILGRIMS };
