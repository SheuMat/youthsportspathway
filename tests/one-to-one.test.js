'use strict';
// 1:1 coaching bookings: pick a slot, pay by card on Stripe's page, slot is held for one child.
// Uses a mock Stripe API — no real request ever leaves the machine.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { load } = require('../api/_lib/config');
const { createApp } = require('../api/_lib/app');
const stripeMod = require('../api/_lib/stripe');
const dbMod = require('../api/_lib/db');
const YSP = require('../js/site-data.js');

const STRIPE_SECRET = 'whsec_stripe_test';
const ADMIN = 'admin-token-for-tests-0123456789';
const quiet = { info() {}, warn() {}, error() {} };
const START = '2026-11-10T10:00:00Z'; // a Tuesday

function mockStripe() {
  const calls = [];
  const sessions = {};
  const idem = {};
  const state = { down: false };
  let n = 0;
  const ok = (j, s = 200) => new Response(JSON.stringify(j), { status: s, headers: { 'Content-Type': 'application/json' } });
  async function fetchImpl(url, opts) {
    const u = new URL(url);
    assert.equal(u.origin, 'https://api.stripe.com');
    assert.match(opts.headers.Authorization, /^Bearer sk_test_/);
    const params = opts.body ? Object.fromEntries(new URLSearchParams(opts.body)) : null;
    calls.push({ method: opts.method, path: u.pathname, params, headers: opts.headers });
    const parts = u.pathname.split('/');
    if (opts.method === 'POST' && u.pathname === '/v1/checkout/sessions') {
      if (state.down) return ok({ error: { message: 'Stripe is down', type: 'api_error' } }, 500);
      const key = opts.headers['Idempotency-Key'];
      if (key && idem[key]) return ok(sessions[idem[key]]);
      const id = 'cs_test_' + (++n);
      sessions[id] = {
        id, object: 'checkout.session', status: 'open', payment_status: 'unpaid', url: 'https://checkout.stripe.com/c/pay/' + id,
        amount_total: Number(params['line_items[0][price_data][unit_amount]']), currency: params['line_items[0][price_data][currency]'],
        metadata: { ysp_reference: params['metadata[ysp_reference]'], ysp_kind: params['metadata[ysp_kind]'] }, customer: null, payment_intent: null
      };
      if (key) idem[key] = id;
      return ok(sessions[id]);
    }
    if (opts.method === 'GET' && parts[3] === 'sessions' && sessions[parts[4]]) return ok(sessions[parts[4]]);
    if (opts.method === 'POST' && parts[5] === 'expire' && sessions[parts[4]]) { sessions[parts[4]].status = 'expired'; return ok(sessions[parts[4]]); }
    return ok({ error: { message: 'not mocked ' + u.pathname } }, 404);
  }
  function pay(id) { Object.assign(sessions[id], { status: 'complete', payment_status: 'paid', payment_intent: 'pi_' + id }); return sessions[id]; }
  return { calls, sessions, state, fetchImpl, pay };
}

async function startServer({ withStripe = true, webhook = true } = {}) {
  const config = load({
    ADMIN_TOKEN: ADMIN, PUBLIC_BASE_URL: 'https://example.test',
    ...(withStripe ? { STRIPE_SECRET_KEY: 'sk_test_abc' } : {}), ...(withStripe && webhook ? { STRIPE_WEBHOOK_SECRET: STRIPE_SECRET } : {})
  });
  const stMock = mockStripe();
  const stripe = withStripe ? stripeMod.client({ secretKey: 'sk_test_abc', apiBase: 'https://api.stripe.com/v1' }, stMock.fetchImpl) : null;
  const sent = [];
  const notify = {
    provider: 'test', configured: true, sent,
    toYsp: async (subject, text) => { sent.push({ to: 'ysp', subject, text }); return true; },
    toParent: async (to, subject, text) => { sent.push({ to, subject, text }); return true; }
  };
  const clock = { now: new Date(START) };
  const db = dbMod.open(':memory:');
  const app = createApp({ config, db, gc: null, stripe, notify, log: quiet, now: () => clock.now });
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, db, stMock, sent, clock, base: `http://127.0.0.1:${server.address().port}` };
}
const stop = async (s) => { s.server.close(); await s.db.close(); };
const addMinutes = (s, m) => { s.clock.now = new Date(s.clock.now.getTime() + m * 60000); };

const post = (s, path, body, headers = {}) => fetch(s.base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const get = (s, path, headers = {}) => fetch(s.base + path, { headers }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
function stripeWebhook(s, id, type, session, secret = STRIPE_SECRET) {
  const raw = JSON.stringify({ id, type, data: { object: session } });
  const t = Math.floor(s.clock.now.getTime() / 1000);
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return fetch(s.base + '/api/webhooks/stripe', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${t},v1=${sig}` }, body: raw })
    .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
}
const mail = (s, to, re) => s.sent.filter((m) => m.to === to && re.test(m.subject));
const taken = async (s) => (await get(s, '/api/one-to-one/availability')).body.taken;
const bookingRow = (s, reference) => s.db.get('SELECT * FROM bookings WHERE reference = ?', reference);

const booking = (o) => ({
  parentName: 'Sam Parent', parentEmail: 'sam@example.com', parentPhone: '07700 900123', privacyAck: true,
  emergencyName: 'Jo Parent', emergencyPhone: '07700 900999', medicalInfo: '', participationConsent: true, medicalConsent: true, photoConsent: 'yes',
  childName: 'Alex Parent', childAge: 9, productId: 'single', slotId: 'mon-1700', sessionDate: '2026-11-16', ...o
});

describe('1:1 prices, slots and dates', () => {
  test('prices and slots match what YSP offers', () => {
    assert.deepEqual(YSP.oneToOne.products.map((p) => [p.id, p.sessions, p.amountPence]), [['single', 1, 4500], ['block-5', 5, 20000], ['block-10', 10, 38500]]);
    assert.deepEqual(YSP.oneToOne.slots.map((x) => `${x.day} ${x.start}-${x.end}`), ['Monday 17:00-18:00', 'Thursday 18:00-19:00', 'Friday 17:00-18:00', 'Friday 18:00-19:00']);
  });
  test('only the right weekday, from tomorrow, up to eight weeks ahead, skipping taken slots', () => {
    const dates = YSP.oneToOneDates('mon-1700', '2026-11-10', ['2026-11-23|mon-1700']);
    assert.equal(dates[0], '2026-11-16');
    assert.ok(!dates.includes('2026-11-23'));
    assert.ok(dates.every((d) => YSP.weekdayOf(d) === 'Monday'));
    assert.ok(dates.at(-1) <= '2027-01-05');
    assert.ok(!YSP.oneToOneDates('mon-1700', '2026-11-16', []).includes('2026-11-16'), 'not bookable on the day itself');
    assert.ok(YSP.oneToOneDates('fri-1800', '2026-11-10', ['2026-11-13|fri-1700']).includes('2026-11-13'), 'the other Friday hour is still free');
  });
  test('whole-site closures are left out; a closure for one programme is not', () => {
    YSP.closures.push({ date: '2026-11-16' }, { from: '2026-11-30', to: '2026-12-01', programmeId: 'grassroots' });
    try {
      const dates = YSP.oneToOneDates('mon-1700', '2026-11-10', []);
      assert.ok(!dates.includes('2026-11-16'));
      assert.ok(dates.includes('2026-11-30'));
    } finally { YSP.closures.splice(-2, 2); }
  });
  test('days with no hall booked are closed for 1:1s; the weeks around them are not', () => {
    const offered = (slot, today) => YSP.oneToOneDates(slot, today, []);
    for (const slot of ['fri-1700', 'fri-1800']) {
      assert.deepEqual(offered(slot, '2026-12-08').slice(0, 4), ['2026-12-11', '2026-12-18', '2027-01-08', '2027-01-15']);
    }
    assert.deepEqual(offered('mon-1700', '2026-12-08').slice(0, 3), ['2026-12-14', '2027-01-04', '2027-01-11']);
    assert.deepEqual(offered('thu-1800', '2026-12-08'), ['2026-12-10', '2027-01-07', '2027-01-21'], 'eight weeks ahead, minus five Thursdays with no hall');
    assert.deepEqual(offered('thu-1800', '2027-03-08').slice(0, 3), ['2027-03-18', '2027-04-01', '2027-04-08']);
    assert.ok(!offered('mon-1700', '2027-03-08').includes('2027-03-15') && !offered('mon-1700', '2027-04-01').includes('2027-04-26'));
    assert.ok(YSP.oneToOne.closedDates.every((d) => ['Monday', 'Thursday', 'Friday'].includes(YSP.weekdayOf(d))), 'every closed date is a 1:1 day');
  });
  test('UK date is used even when UTC is still on the previous day', () => {
    assert.equal(YSP.ukToday(new Date('2026-06-30T23:30:00Z')), '2026-07-01');
    assert.equal(YSP.ukToday(new Date('2026-12-31T23:30:00Z')), '2026-12-31');
  });
});

describe('1:1 bookings paid by card', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => stop(s));
  const auth = { Authorization: 'Bearer ' + ADMIN };

  test('single session: pay by card, slot is taken, confirmation on return', async () => {
    assert.deepEqual((await get(s, '/api/one-to-one/availability')).body, { today: '2026-11-10', taken: [], cardPayments: true });
    const r = await post(s, '/api/one-to-one', booking());
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.status, 'pending_payment');
    assert.match(r.body.reference, /^YSP1-/);
    assert.match(r.body.checkoutUrl, /^https:\/\/checkout\.stripe\.com\//);
    const call = s.stMock.calls.at(-1);
    assert.equal(call.params.mode, 'payment');
    assert.equal(call.params['line_items[0][price_data][unit_amount]'], '4500');
    assert.equal(call.params['line_items[0][price_data][currency]'], 'gbp');
    assert.equal(call.params['metadata[ysp_kind]'], 'one_to_one');
    assert.equal(call.params.customer_email, 'sam@example.com');
    assert.equal(Number(call.params.expires_at), Math.floor(s.clock.now.getTime() / 1000) + 31 * 60);
    assert.match(call.params.success_url, /^https:\/\/example\.test\/booking-complete\.html\?ref=/);
    assert.match(call.headers['Idempotency-Key'], /^ysp-121-YSP1-/);

    // Nobody else can take the slot while this parent is paying.
    assert.deepEqual(await taken(s), ['2026-11-16|mon-1700']);
    const clash = await post(s, '/api/one-to-one', booking({ childName: 'Other Kid', parentEmail: 'other@example.com' }));
    assert.equal(clash.status, 409);
    assert.equal(clash.body.code, 'slot_taken');

    const row = await bookingRow(s, r.body.reference);
    let st = await get(s, '/api/one-to-one/status?ref=' + row.public_token);
    assert.equal(st.body.status, 'pending_payment');
    assert.equal(mail(s, 'sam@example.com', /1:1 booking/).length, 0, 'no confirmation before payment');

    // Paid: the return page confirms it straight away, before any webhook arrives.
    const session = s.stMock.pay(row.stripe_session_id);
    st = await get(s, '/api/one-to-one/status?ref=' + row.public_token);
    assert.equal(st.body.status, 'paid');
    assert.equal(st.body.headline, 'Booking Confirmed');
    assert.equal(st.body.when, 'Monday 16 November 2026, 5:00pm – 6:00pm');
    assert.equal(mail(s, 'sam@example.com', /^Your 1:1 booking \(YSP1-/).length, 1);
    const ysp = mail(s, 'ysp', /^PAID — 1:1 booking/);
    assert.equal(ysp.length, 1);
    assert.match(ysp[0].text, /Emergency contact: Jo Parent/);

    // The webhook then arrives, twice, and once with a bad signature. Nothing is recorded or emailed again.
    assert.equal((await stripeWebhook(s, 'evt_121', 'checkout.session.completed', session, 'wrong')).status, 400);
    assert.equal((await stripeWebhook(s, 'evt_121', 'checkout.session.completed', session)).status, 200);
    assert.deepEqual((await stripeWebhook(s, 'evt_121', 'checkout.session.completed', session)).body, { duplicate: true });
    assert.equal(mail(s, 'sam@example.com', /^Your 1:1 booking \(YSP1-/).length, 1);
    assert.equal((await bookingRow(s, r.body.reference)).stripe_payment_intent, 'pi_' + session.id);

    // A paid slot stays taken however much time passes.
    addMinutes(s, 24 * 60);
    assert.ok((await taken(s)).includes('2026-11-16|mon-1700'));
    s.clock.now = new Date(START);
    assert.equal((await get(s, '/api/one-to-one/status?ref=nope')).status, 404);
  });

  test('block of 5: pay first with no day chosen, then book sessions one at a time', async () => {
    // No slot or date is sent: a block doesn't commit to a day.
    const r = await post(s, '/api/one-to-one', booking({ productId: 'block-5', slotId: undefined, sessionDate: undefined, childName: 'Block Kid', parentEmail: 'block@example.com' }));
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.status, 'pending_payment');
    const call = s.stMock.calls.at(-1);
    assert.equal(call.params['line_items[0][price_data][unit_amount]'], '20000');
    assert.match(call.params.success_url, /^https:\/\/example\.test\/my-sessions\.html\?ref=/);
    const row = await bookingRow(s, r.body.reference);
    assert.deepEqual([row.sessions, row.amount_pence, row.slot_key, row.session_date], [5, 20000, null, '']);
    assert.deepEqual(await taken(s), ['2026-11-16|mon-1700'], 'buying a block takes no slot');
    const ref = row.public_token;
    const session = { slotId: 'fri-1800', sessionDate: '2026-11-13' };

    // Nothing can be booked before the block is paid for.
    let b = (await get(s, '/api/one-to-one/block?ref=' + ref)).body;
    assert.deepEqual([b.status, b.canBook, b.left], ['pending_payment', false, 5]);
    const early = await post(s, '/api/one-to-one/block/book', { ref, ...session });
    assert.deepEqual([early.status, early.body.code], [409, 'not_paid']);

    assert.deepEqual((await stripeWebhook(s, 'evt_block', 'checkout.session.completed', s.stMock.pay(row.stripe_session_id))).body, { processed: 1 });
    const paidMail = mail(s, 'block@example.com', /^Your 1:1 booking/)[0];
    assert.match(paidMail.text, /£200/);
    assert.match(paidMail.text, /Sessions: 5, each one booked by you whenever it suits you/);
    assert.ok(paidMail.text.includes('https://example.test/my-sessions.html?ref=' + ref), 'the parent is emailed their private link');
    assert.match(mail(s, 'ysp', /^PAID — 1:1 booking .*Block of 5/)[0].text, /each one booked by the parent/);

    b = (await get(s, '/api/one-to-one/block?ref=' + ref)).body;
    assert.deepEqual([b.status, b.headline, b.canBook, b.total, b.left, b.child, b.sessions.length], ['paid', 'Book Your Sessions', true, 5, 5, 'Block', 0]);
    assert.doesNotMatch(JSON.stringify(b), /block@example\.com|07700/, 'the page holds no contact details');

    // Book one session. The other four stay in the bank.
    const first = await post(s, '/api/one-to-one/block/book', { ref, ...session });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.deepEqual([first.body.left, first.body.when], [4, 'Friday 13 November 2026, 6:00pm – 7:00pm']);
    assert.ok((await taken(s)).includes('2026-11-13|fri-1800'));
    const booked = mail(s, 'block@example.com', /^1:1 session booked: Friday 13 November 2026/)[0];
    assert.match(booked.text, /You have 4 sessions left to book/);
    assert.equal(mail(s, 'ysp', /^1:1 session booked from block YSP1-/).length, 1);
    assert.equal(s.stMock.calls.filter((c) => c.path === '/v1/checkout/sessions' && c.method === 'POST').length, 2, 'no second payment');
    b = (await get(s, '/api/one-to-one/block?ref=' + ref)).body;
    assert.deepEqual([b.left, b.sessions.map((x) => x.when)], [4, ['Friday 13 November 2026, 6:00pm – 7:00pm']]);

    // Slots already gone, bad dates and wrong links are refused and use up nothing.
    for (const [body, status, code] of [[{ ref, ...session }, 409, 'slot_taken'], [{ ref, slotId: 'mon-1700', sessionDate: '2026-11-16' }, 409, 'slot_taken'],
      [{ ref, slotId: 'mon-1700', sessionDate: '2026-11-17' }, 422, undefined], [{ ref: 'nope', slotId: 'mon-1700', sessionDate: '2026-11-23' }, 404, undefined]]) {
      const x = await post(s, '/api/one-to-one/block/book', body);
      assert.deepEqual([x.status, x.body.code], [status, code], JSON.stringify(body));
    }
    assert.equal((await get(s, '/api/one-to-one/block?ref=' + ref)).body.left, 4);
    assert.equal((await get(s, '/api/one-to-one/block?ref=nope')).status, 404);
    assert.equal((await get(s, '/api/one-to-one/status?ref=' + ref)).status, 404, 'a block is not shown on the single-booking page');
  });

  test('admin sees the block and its sessions; cancelling a session frees the slot and gives it back', async () => {
    assert.equal((await get(s, '/api/admin/overview')).status, 401);
    const o = (await get(s, '/api/admin/overview', auth)).body;
    const block = o.bookings.find((b) => b.child_name === 'Block Kid' && !b.block_id);
    const session = o.bookings.find((b) => b.block_id === block.id);
    assert.deepEqual([block.status, block.sessions, session.status, session.session_date, session.amount_pence], ['paid', 5, 'booked', '2026-11-13', 0]);
    assert.equal((await post(s, `/api/admin/bookings/${session.id}/cancel`, {})).status, 401);
    assert.deepEqual((await post(s, `/api/admin/bookings/${session.id}/cancel`, {}, auth)).body, { ok: true, wasPaid: false });
    assert.ok(!(await taken(s)).includes('2026-11-13|fri-1800'));
    const b = (await get(s, '/api/one-to-one/block?ref=' + (await bookingRow(s, block.reference)).public_token)).body;
    assert.deepEqual([b.left, b.sessions.length], [5, 0]);
    assert.equal((await post(s, '/api/admin/bookings/99999/cancel', {}, auth)).status, 404);
    assert.equal((await post(s, `/api/admin/bookings/${block.id}/mark-paid`, {}, auth)).status, 409, 'only a request can be marked as paid');
  });

  test('a membership card payment event is not treated as a 1:1 booking', async () => {
    const paid = () => s.db.get('SELECT COUNT(*) AS n FROM bookings WHERE status = ?', 'paid').then((x) => Number(x.n));
    const before = await paid();
    const r = await stripeWebhook(s, 'evt_other', 'checkout.session.completed', { id: 'cs_unknown', payment_status: 'paid', metadata: { ysp_reference: 'YSPM-NOPE' } });
    assert.equal(r.status, 200);
    assert.equal(await paid(), before);
  });

  test('the pages are served and frontend files hold no secrets', async () => {
    assert.equal((await fetch(s.base + '/booking-complete.html')).status, 200);
    assert.match(await (await fetch(s.base + '/my-sessions.html')).text(), /id="my-sessions"/);
    assert.equal((await fetch(s.base + '/api/_lib/bookings.js')).status, 404);
    assert.match(await (await fetch(s.base + '/book.html')).text(), /id="one-form"/);
    for (const f of ['/js/forms.js', '/js/book.js', '/js/site-data.js', '/js/admin.js']) {
      assert.doesNotMatch(await (await fetch(s.base + f)).text(), /sk_(test|live)_|whsec_/);
    }
  });
});

describe('1:1 slots that are not paid for', () => {
  test('an unpaid hold is released after 35 minutes', async () => {
    const s = await startServer();
    try {
      const o = { slotId: 'thu-1800', sessionDate: '2026-11-12', childName: 'Slow Payer', parentEmail: 'slow@example.com' };
      const next = { ...o, childName: 'Next Kid', parentEmail: 'next@example.com' };
      const first = await post(s, '/api/one-to-one', booking(o));
      assert.equal(first.status, 201);
      addMinutes(s, 34);
      assert.equal((await post(s, '/api/one-to-one', booking(next))).status, 409);
      addMinutes(s, 2);
      assert.ok(!(await taken(s)).includes('2026-11-12|thu-1800'));
      assert.equal((await post(s, '/api/one-to-one', booking(next))).status, 201);
      assert.equal((await bookingRow(s, first.body.reference)).status, 'expired');
    } finally { await stop(s); }
  });

  test('Stripe "expired" event frees the slot; Stripe being down frees it too', async () => {
    const s = await startServer();
    try {
      const o = { slotId: 'fri-1700', sessionDate: '2026-11-20', childName: 'Expired Kid', parentEmail: 'exp@example.com' };
      const r = await post(s, '/api/one-to-one', booking(o));
      const row = await bookingRow(s, r.body.reference);
      await stripeWebhook(s, 'evt_121_exp', 'checkout.session.expired', s.stMock.sessions[row.stripe_session_id]);
      assert.ok(!(await taken(s)).includes('2026-11-20|fri-1700'));
      assert.equal((await get(s, '/api/one-to-one/status?ref=' + row.public_token)).body.headline, 'Booking Not Completed');

      s.stMock.state.down = true;
      const down = await post(s, '/api/one-to-one', booking(o));
      assert.equal(down.status, 503);
      assert.match(down.body.error, /No payment has been taken/);
      assert.ok(!(await taken(s)).includes('2026-11-20|fri-1700'));
    } finally { await stop(s); }
  });

  test('rejects wrong weekday, past, too-far-ahead and out-of-range bookings', async () => {
    const s = await startServer();
    try {
      for (const [o, field] of [[{ sessionDate: '2026-11-17' }, 'sessionDate'], [{ sessionDate: '2026-11-09' }, 'sessionDate'], [{ sessionDate: '2026-11-10', slotId: 'thu-1800' }, 'sessionDate'],
        [{ sessionDate: '2027-03-01' }, 'sessionDate'], [{ slotId: 'sat-0900' }, 'slotId'], [{ productId: 'block-99' }, 'productId'], [{ childAge: 16 }, 'childAge'], [{ participationConsent: false }, 'participationConsent']]) {
        const r = await post(s, '/api/one-to-one', booking(o));
        assert.equal(r.status, 422, JSON.stringify(o));
        assert.ok(r.body.fields[field], JSON.stringify(o));
      }
      assert.equal(s.stMock.calls.length, 0);
      assert.equal((await post(s, '/api/one-to-one', { website: 'spam' })).status, 200);
      // The site allows 10 submissions per visitor every 10 minutes.
      await post(s, '/api/one-to-one', { website: 'spam' });
      assert.equal((await post(s, '/api/one-to-one', booking())).status, 429);
    } finally { await stop(s); }
  });
});

describe('using up a block', () => {
  test('exactly the number of sessions paid for, on any mix of days; a cancelled one can be rebooked', async () => {
    const s = await startServer();
    const auth = { Authorization: 'Bearer ' + ADMIN };
    try {
      const r = await post(s, '/api/one-to-one', booking({ productId: 'block-5' }));
      const row = await bookingRow(s, r.body.reference);
      await stripeWebhook(s, 'evt_use', 'checkout.session.completed', s.stMock.pay(row.stripe_session_id));
      const ref = row.public_token;
      const book = (slotId, sessionDate) => post(s, '/api/one-to-one/block/book', { ref, slotId, sessionDate });
      const picks = [['mon-1700', '2026-11-16'], ['thu-1800', '2026-11-12'], ['fri-1700', '2026-11-13'], ['mon-1700', '2026-11-30'], ['mon-1700', '2026-12-14']];
      for (const [i, p] of picks.entries()) {
        const x = await book(...p);
        assert.deepEqual([x.status, x.body.left], [201, 4 - i], JSON.stringify(x.body));
        s.clock.now = new Date(s.clock.now.getTime() + 3 * 86400000 * (i === 2 ? 1 : 0)); // some booked days later
      }
      assert.match(mail(s, 'sam@example.com', /^1:1 session booked: Monday 14 December 2026/)[0].text, /That was the last session in your block/);
      const sixth = await book('fri-1800', '2026-11-20');
      assert.deepEqual([sixth.status, sixth.body.code], [409, 'no_sessions_left']);
      assert.ok(!(await taken(s)).includes('2026-11-20|fri-1800'), 'a refused booking holds no slot');
      let b = (await get(s, '/api/one-to-one/block?ref=' + ref)).body;
      assert.deepEqual([b.headline, b.canBook, b.left, b.sessions.length], ['All Sessions Booked', false, 0, 5]);
      assert.deepEqual(b.sessions.map((x) => x.past), [true, false, false, false, false], 'by Friday 13th, Thursday 12th has gone');

      // YSP cancels one: it goes back into the block and the parent picks another time.
      const last = await s.db.get('SELECT id FROM bookings WHERE block_id = ? AND session_date = ?', row.id, '2026-12-14');
      await post(s, `/api/admin/bookings/${last.id}/cancel`, {}, auth);
      b = (await get(s, '/api/one-to-one/block?ref=' + ref)).body;
      assert.deepEqual([b.canBook, b.left], [true, 1]);
      assert.equal((await book('fri-1800', '2026-11-20')).status, 201);

      // A cancelled block can't be used.
      await post(s, `/api/admin/bookings/${row.id}/cancel`, {}, auth);
      assert.equal((await get(s, '/api/one-to-one/block?ref=' + ref)).body.headline, 'Block Cancelled');
    } finally { await stop(s); }
  });
});

describe('a parent who lost their booking link', () => {
  test('it is sent again only to the address the block was bought with, by the parent or by YSP', async () => {
    const s = await startServer();
    const auth = { Authorization: 'Bearer ' + ADMIN };
    try {
      const r = await post(s, '/api/one-to-one', booking({ productId: 'block-5' }));
      const row = await bookingRow(s, r.body.reference);
      const link = 'https://example.test/my-sessions.html?ref=' + row.public_token;
      const resent = () => mail(s, 'sam@example.com', /^Your link to book Alex Parent's 1:1 sessions/);
      const ask = (email) => post(s, '/api/one-to-one/block/resend', { email });

      // Not paid yet: nothing to send. The reply never says whether the address is known.
      const unpaid = await ask('sam@example.com');
      assert.equal(unpaid.status, 200);
      assert.equal(resent().length, 0);
      await stripeWebhook(s, 'evt_lost', 'checkout.session.completed', s.stMock.pay(row.stripe_session_id));
      await post(s, '/api/one-to-one/block/book', { ref: row.public_token, slotId: 'mon-1700', sessionDate: '2026-11-16' });

      const known = await ask('  SAM@Example.com ');
      const stranger = await ask('someone.else@example.com');
      assert.deepEqual(known.body, stranger.body, 'same answer for a known and an unknown address');
      assert.doesNotMatch(JSON.stringify(known.body), new RegExp(row.public_token), 'the link is never shown on the page');
      assert.equal(resent().length, 1);
      assert.ok(resent()[0].text.includes(link));
      assert.match(resent()[0].text, /You have 4 sessions left to book/);
      assert.ok(!s.sent.some((m) => m.to === 'someone.else@example.com'));
      assert.equal((await ask('not-an-email')).status, 422);
      await post(s, '/api/one-to-one/block/resend', { email: 'sam@example.com', website: 'spam' });
      assert.equal(resent().length, 1, 'bots get nothing sent');

      // YSP can send it from the admin page too.
      assert.equal((await post(s, `/api/admin/bookings/${row.id}/resend-link`, {})).status, 401);
      assert.deepEqual((await post(s, `/api/admin/bookings/${row.id}/resend-link`, {}, auth)).body, { ok: true, sent: true });
      assert.equal(resent().length, 2);
      const session = await s.db.get('SELECT id FROM bookings WHERE block_id = ?', row.id);
      assert.equal((await post(s, `/api/admin/bookings/${session.id}/resend-link`, {}, auth)).status, 409, 'a single session has no link');
    } finally { await stop(s); }
  });
});

describe('1:1 bookings when card payments are not ready', () => {
  test('a block becomes a request; once YSP marks it paid the parent gets their link and can book', async () => {
    const s = await startServer({ withStripe: false });
    const auth = { Authorization: 'Bearer ' + ADMIN };
    try {
      const r = await post(s, '/api/one-to-one', booking({ productId: 'block-10' }));
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(r.body.status, 'requested');
      assert.match(r.body.message, /No payment has been taken/);
      assert.deepEqual(await taken(s), []);
      assert.match(mail(s, 'ysp', /^Request — 1:1 booking .*Block of 10/)[0].text, /Mark as paid/);
      const row = await bookingRow(s, r.body.reference);
      const ref = row.public_token;
      assert.ok(!s.sent.some((m) => m.text.includes(ref)), 'no booking link before payment');
      assert.equal((await get(s, '/api/one-to-one/block?ref=' + ref)).body.headline, 'Waiting for Payment');
      assert.equal((await post(s, '/api/one-to-one/block/book', { ref, slotId: 'mon-1700', sessionDate: '2026-11-16' })).status, 409);

      assert.equal((await post(s, `/api/admin/bookings/${row.id}/mark-paid`, {})).status, 401);
      assert.deepEqual((await post(s, `/api/admin/bookings/${row.id}/mark-paid`, {}, auth)).body, { ok: true, block: true });
      assert.ok(mail(s, 'sam@example.com', /^Your 1:1 booking \(YSP1-/)[0].text.includes('https://example.test/my-sessions.html?ref=' + ref));
      const x = await post(s, '/api/one-to-one/block/book', { ref, slotId: 'mon-1700', sessionDate: '2026-11-16' });
      assert.deepEqual([x.status, x.body.left], [201, 9]);
      assert.equal((await post(s, `/api/admin/bookings/${row.id}/mark-paid`, {}, auth)).status, 409);
    } finally { await stop(s); }
  });

  for (const [name, opts] of [['no Stripe key', { withStripe: false }], ['Stripe key but no webhook secret', { webhook: false }]]) {
    test(`${name}: the booking becomes a request — slot held, nothing charged`, async () => {
      const s = await startServer(opts);
      try {
        assert.equal((await get(s, '/api/one-to-one/availability')).body.cardPayments, false);
        const r = await post(s, '/api/one-to-one', booking());
        assert.equal(r.status, 201, JSON.stringify(r.body));
        assert.equal(r.body.status, 'requested');
        assert.equal(r.body.checkoutUrl, undefined);
        assert.match(r.body.message, /No payment has been taken/);
        assert.equal(s.stMock.calls.length, 0);
        assert.deepEqual(await taken(s), ['2026-11-16|mon-1700']);
        assert.equal(mail(s, 'ysp', /^Request — 1:1 booking/).length, 1);
        // A request is not an unpaid hold: it stays until YSP deals with it.
        addMinutes(s, 60);
        assert.deepEqual(await taken(s), ['2026-11-16|mon-1700']);
      } finally { await stop(s); }
    });
  }
});

describe('admin £1 card payment test', () => {
  const auth = { Authorization: 'Bearer ' + ADMIN };

  test('only a signed-in admin can start it, and it opens a £1 Stripe checkout tied to nothing else', async () => {
    const s = await startServer();
    try {
      assert.equal((await post(s, '/api/admin/test-payment', {})).status, 401);
      const r = await post(s, '/api/admin/test-payment', {}, auth);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.match(r.body.checkoutUrl, /^https:\/\/checkout\.stripe\.com\//);
      assert.equal(r.body.mode, 'test');
      const call = s.stMock.calls.find((c) => c.path === '/v1/checkout/sessions');
      assert.equal(call.params['line_items[0][price_data][unit_amount]'], '100');
      assert.equal(call.params['metadata[ysp_kind]'], 'admin_test');
      assert.equal(call.params.success_url, 'https://example.test/admin.html?testpay=paid');
      assert.equal(await s.db.get('SELECT COUNT(*) AS n FROM bookings').then((x) => Number(x.n)), 0);
    } finally { await stop(s); }
  });

  test('when Stripe confirms it, YSP is emailed and no booking or membership is touched', async () => {
    const s = await startServer();
    try {
      const r = await post(s, '/api/admin/test-payment', {}, auth);
      const id = r.body.checkoutUrl.split('/').pop();
      const paid = s.stMock.pay(id);
      const w = await stripeWebhook(s, 'evt_test_1', 'checkout.session.completed', paid);
      assert.equal(w.status, 200, JSON.stringify(w.body));
      assert.equal(w.body.paid, true);
      const m = mail(s, 'ysp', /^Card payment test: £1\.00 received/);
      assert.equal(m.length, 1);
      assert.match(m[0].text, /refund it/);
      assert.equal(await s.db.get('SELECT COUNT(*) AS n FROM bookings').then((x) => Number(x.n)), 0);
      // An expired or unpaid test session is ignored quietly.
      const w2 = await stripeWebhook(s, 'evt_test_2', 'checkout.session.expired', { ...paid, payment_status: 'unpaid' });
      assert.equal(w2.status, 200);
      assert.equal(mail(s, 'ysp', /^Card payment test/).length, 1);
    } finally { await stop(s); }
  });

  test('refused when card payments are not switched on', async () => {
    const s = await startServer({ withStripe: false });
    try {
      const r = await post(s, '/api/admin/test-payment', {}, auth);
      assert.equal(r.status, 503);
      assert.match(r.body.error, /not switched on/);
    } finally { await stop(s); }
  });
});