'use strict';
const { test, describe, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const dbMod = require('../api/_lib/db');
const monthlyMod = require('../api/_lib/monthly-collection');
const { createApp } = require('../api/_lib/app');
const { load } = require('../api/_lib/config');
const YSP = require('../js/site-data.js');

const XMAS = [{ from: '2026-12-19', to: '2027-01-03', reason: 'Christmas' }];
const quiet = { info() {}, warn() {}, error() {} };
const setClosures = (closures) => YSP.applySettings({ ...YSP.exportSettings(), closures });

function mockGc() {
  const calls = [];
  const state = { npcd: '2026-11-25', failFor: null, byKey: {} };
  let n = 0;
  return {
    calls, state,
    async getMandate(id) { return { id, status: 'active', next_possible_charge_date: state.npcd }; },
    async createPayment(params, key) {
      calls.push({ params, key });
      if (state.failFor && params.links.mandate === state.failFor) throw new Error('GoCardless is having a moment');
      if (!state.byKey[key]) state.byKey[key] = { id: 'PM' + (++n), status: 'pending_submission', charge_date: params.charge_date || state.npcd, amount: params.amount };
      return state.byKey[key];
    }
  };
}

let seq = 0;
async function member(db, o = {}) {
  const m = YSP.getMembership(o.membershipId || 'grassroots-1');
  const i = ++seq;
  const r = await db.run(`INSERT INTO registrations (reference, public_token, membership_id, programme_id, days, amount_pence, parent_name, parent_email, parent_phone,
    child_name, child_age, registration_status, mandate_status, gc_mandate_id, start_date, first_collection_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    'YSPM-T' + i, 'tok' + i, m.id, m.programmeId, (o.days || (m.sessionsPerWeek === 2 ? YSP.programmeDays(m.programmeId) : ['Monday'])).join(','), m.amountPence,
    'Pat Parent', `pat${i}@example.com`, '07700 900000', o.childName || 'Child ' + i, 9,
    o.status || 'active', o.mandateStatus || 'active', 'MD' + i, '2026-11-02', o.firstCollection || '2026-12-01');
  return { id: Number(r.rows[0].id), mandate: 'MD' + i, reference: 'YSPM-T' + i };
}

function setup(nowIso = '2026-11-20T10:00:00Z') {
  const db = dbMod.open(':memory:');
  const gc = mockGc();
  const clock = { now: new Date(nowIso) };
  const sent = [];
  const notify = { toYsp: async (subject, text) => { sent.push({ subject, text }); }, toParent: async () => {} };
  const monthly = monthlyMod.create({ db, gc, notify, log: quiet, now: () => clock.now });
  return { db, gc, clock, sent, monthly };
}
const line = (p, who) => p.lines.find((l) => l.registrationId === who.id);

describe('monthly Direct Debit: the list to check', () => {
  beforeEach(() => setClosures([]));
  after(() => YSP.applySettings({}));

  test('shows next month by default, with full price at 4 and 8 sessions', async () => {
    const s = setup();
    const one = await member(s.db);
    const two = await member(s.db, { membershipId: 'grassroots-2' });
    const p = await s.monthly.preview();
    assert.equal(p.month, '2026-12');
    assert.deepEqual(p.months.map((m) => m.month), ['2026-11', '2026-12']);
    assert.deepEqual([line(p, one).sessions, line(p, one).amountPence], [4, 3000]);
    assert.deepEqual([line(p, two).sessions, line(p, two).amountPence], [8, 5000]);
    assert.deepEqual([p.toCollect, p.toCollectPence], [2, 8000]);
    assert.equal(s.gc.calls.length, 0, 'looking at the list sends nothing');
  });

  test('a closure reduces only the months and members it affects', async () => {
    const s = setup();
    const one = await member(s.db);
    const two = await member(s.db, { membershipId: 'grassroots-2' });
    setClosures(XMAS);
    const p = await s.monthly.preview('2026-12');
    assert.deepEqual([line(p, one).sessions, line(p, one).minimumSessions, line(p, one).amountPence], [2, 4, 1500]);
    assert.deepEqual([line(p, two).sessions, line(p, two).minimumSessions, line(p, two).amountPence], [5, 8, 3125]);
  });

  test('only active members whose Direct Debit has started are listed; a dead mandate is flagged', async () => {
    const s = setup();
    await member(s.db, { status: 'awaiting_upfront_payment' });
    await member(s.db, { status: 'cancelled' });
    await member(s.db, { firstCollection: '2027-01-01' });
    const dead = await member(s.db, { mandateStatus: 'cancelled' });
    const p = await s.monthly.preview('2026-12');
    assert.deepEqual(p.lines.map((l) => l.registrationId), [dead.id]);
    assert.equal(p.lines[0].state, 'blocked');
    assert.deepEqual([p.toCollect, p.blocked], [0, 1]);
  });

  test('only this month and next month can be opened', async () => {
    const s = setup();
    await assert.rejects(s.monthly.preview('2027-06'), { status: 422 });
    await assert.rejects(s.monthly.preview('nonsense'), { status: 422 });
    await assert.rejects(s.monthly.collect('2026-10', { expectedTotalPence: 0 }), { status: 422 });
  });
});

describe('monthly Direct Debit: collecting', () => {
  beforeEach(() => setClosures([]));
  after(() => YSP.applySettings({}));

  test('sends one payment per member for the amount shown, dated the 1st', async () => {
    const s = setup();
    const one = await member(s.db);
    const two = await member(s.db, { membershipId: 'grassroots-2' });
    setClosures(XMAS);
    const r = await s.monthly.collect('2026-12', { expectedTotalPence: 4625, by: 'owner@example.com' });
    assert.deepEqual([r.sent, r.sentPence, r.errors], [2, 4625, 0]);
    const byMandate = Object.fromEntries(s.gc.calls.map((c) => [c.params.links.mandate, c]));
    assert.deepEqual([byMandate[one.mandate].params.amount, byMandate[one.mandate].params.charge_date, byMandate[one.mandate].params.currency], [1500, '2026-12-01', 'GBP']);
    assert.equal(byMandate[two.mandate].params.amount, 3125);
    assert.equal(byMandate[one.mandate].key, `ysp-pay-${one.reference}-2026-12`);
    assert.match(byMandate[one.mandate].params.description, /December 2026/);
    const row = await s.db.get('SELECT * FROM membership_charges WHERE registration_id = ?', one.id);
    assert.deepEqual([row.status, row.amount_pence, row.sessions, row.created_by], ['submitted', 1500, 2, 'owner@example.com']);
    assert.ok(s.sent.some((m) => /Direct Debits sent for December 2026/.test(m.subject) && /£46\.25/.test(m.text)));
  });

  test('pressing Collect twice never charges anyone twice', async () => {
    const s = setup();
    await member(s.db);
    await s.monthly.collect('2026-12', { expectedTotalPence: 3000 });
    const p = await s.monthly.preview('2026-12');
    assert.deepEqual([p.toCollect, p.toCollectPence, p.alreadySent, p.lines[0].state], [0, 0, 1, 'sent']);
    const again = await s.monthly.collect('2026-12', { expectedTotalPence: 0 });
    assert.equal(again.sent, 0);
    assert.equal(s.gc.calls.length, 1);
  });

  test('nothing is sent if the amounts changed after the list was loaded', async () => {
    const s = setup();
    await member(s.db);
    const seen = (await s.monthly.preview('2026-12')).toCollectPence;
    setClosures(XMAS);
    await assert.rejects(s.monthly.collect('2026-12', { expectedTotalPence: seen }), { status: 409 });
    await assert.rejects(s.monthly.collect('2026-12', {}), { status: 409 });
    assert.equal(s.gc.calls.length, 0);
    assert.equal((await s.db.get('SELECT COUNT(*) AS n FROM membership_charges')).n, 0);
  });

  test('a member who joins the list later can be collected on a second press', async () => {
    const s = setup();
    await member(s.db);
    await s.monthly.collect('2026-12', { expectedTotalPence: 3000 });
    const late = await member(s.db);
    const p = await s.monthly.preview('2026-12');
    assert.deepEqual([p.toCollect, p.toCollectPence], [1, 3000]);
    await s.monthly.collect('2026-12', { expectedTotalPence: 3000 });
    assert.deepEqual(s.gc.calls.map((c) => c.params.links.mandate).slice(-1), [late.mandate]);
    assert.equal(s.gc.calls.length, 2);
  });

  test('a payment GoCardless refuses stays in the list and is retried with the same key', async () => {
    const s = setup();
    const ok = await member(s.db);
    const bad = await member(s.db);
    s.gc.state.failFor = bad.mandate;
    const r = await s.monthly.collect('2026-12', { expectedTotalPence: 6000 });
    assert.deepEqual([r.sent, r.errors], [1, 1]);
    let p = await s.monthly.preview('2026-12');
    assert.equal(line(p, ok).state, 'sent');
    assert.deepEqual([line(p, bad).state, line(p, bad).retry, p.toCollectPence], ['due', true, 3000]);
    s.gc.state.failFor = null;
    await s.monthly.collect('2026-12', { expectedTotalPence: 3000 });
    p = await s.monthly.preview('2026-12');
    assert.equal(line(p, bad).state, 'sent');
    const keys = s.gc.calls.filter((c) => c.params.links.mandate === bad.mandate).map((c) => c.key);
    assert.deepEqual(keys, [`ysp-pay-${bad.reference}-2026-12`, `ysp-pay-${bad.reference}-2026-12`]);
  });

  test('a month with no sessions is recorded as nothing to pay, with no payment', async () => {
    const s = setup();
    await member(s.db);
    setClosures([{ from: '2026-12-01', to: '2026-12-31' }]);
    const r = await s.monthly.collect('2026-12', { expectedTotalPence: 0 });
    assert.deepEqual([r.sent, r.nothingDue], [0, 1]);
    assert.equal(s.gc.calls.length, 0);
    assert.equal((await s.monthly.preview('2026-12')).lines[0].state, 'nothing_due');
  });

  test('too late for the 1st: collected as soon as GoCardless can', async () => {
    const s = setup('2026-11-30T10:00:00Z');
    await member(s.db);
    s.gc.state.npcd = '2026-12-04';
    await s.monthly.collect('2026-12', { expectedTotalPence: 3000 });
    assert.equal(s.gc.calls[0].params.charge_date, undefined);
    assert.equal((await s.monthly.preview('2026-12')).lines[0].chargeDate, '2026-12-04');
  });
});

describe('monthly Direct Debit: a session cancelled after the payment went out', () => {
  beforeEach(() => setClosures([]));
  after(() => YSP.applySettings({}));

  test('the difference comes off the next month, once', async () => {
    const s = setup();
    const a = await member(s.db);
    await s.monthly.collect('2026-12', { expectedTotalPence: 3000 }); // December sent at the full £30
    setClosures(XMAS);                                                 // then two December Mondays are closed: December is worth £15
    s.clock.now = new Date('2026-12-20T10:00:00Z');
    const jan = await s.monthly.preview('2027-01');
    assert.deepEqual([line(jan, a).duePence, line(jan, a).creditPence, line(jan, a).amountPence], [3000, 1500, 1500]);
    await s.monthly.collect('2027-01', { expectedTotalPence: 1500 });
    assert.equal(s.gc.calls.at(-1).params.amount, 1500);
    s.clock.now = new Date('2027-01-20T10:00:00Z');
    const feb = await s.monthly.preview('2027-02');
    assert.deepEqual([line(feb, a).creditPence, line(feb, a).amountPence], [0, 3000]);
  });

  test('no credit for a payment that failed, and the webhook status shows in the list', async () => {
    const s = setup();
    const a = await member(s.db);
    await s.monthly.collect('2026-12', { expectedTotalPence: 3000 });
    const paymentId = (await s.db.get('SELECT gc_payment_id AS id FROM membership_charges WHERE registration_id = ?', a.id)).id;
    await s.monthly.onPayment({ id: paymentId, status: 'failed', charge_date: '2026-12-01' });
    assert.equal((await s.monthly.preview('2026-12')).lines[0].paymentStatus, 'failed');
    setClosures(XMAS);
    s.clock.now = new Date('2026-12-20T10:00:00Z');
    const jan = await s.monthly.preview('2027-01');
    assert.deepEqual([line(jan, a).creditPence, line(jan, a).amountPence], [0, 3000]);
  });

  test('a credit bigger than next month carries on to the month after', async () => {
    const s = setup();
    const a = await member(s.db);
    await s.monthly.collect('2026-12', { expectedTotalPence: 3000 });
    setClosures([{ from: '2026-12-01', to: '2027-01-24' }]); // December now worth £0; January has one Monday: £7.50
    s.clock.now = new Date('2026-12-20T10:00:00Z');
    const jan = await s.monthly.preview('2027-01');
    assert.deepEqual([line(jan, a).duePence, line(jan, a).creditPence, line(jan, a).amountPence], [750, 750, 0]);
    await s.monthly.collect('2027-01', { expectedTotalPence: 0 });
    s.clock.now = new Date('2027-01-20T10:00:00Z');
    const feb = await s.monthly.preview('2027-02');
    assert.deepEqual([line(feb, a).duePence, line(feb, a).creditPence, line(feb, a).amountPence], [3000, 2250, 750]);
  });
});

describe('monthly Direct Debit: admin page endpoints', () => {
  const ADMIN = 'admin-token-for-tests-0123456789';
  let server, base, db, gc;
  after(() => { if (server) server.close(); YSP.applySettings({}); });

  test('need the admin sign-in, list the month and collect it', async () => {
    const config = load({ GOCARDLESS_ACCESS_TOKEN: 'sandbox_abc', GOCARDLESS_WEBHOOK_SECRET: 'whsec', ADMIN_TOKEN: ADMIN, PUBLIC_BASE_URL: 'https://example.test' });
    db = dbMod.open(':memory:');
    gc = mockGc();
    const notify = { provider: 'test', configured: true, toYsp: async () => true, toParent: async () => true };
    const app = createApp({ config, db, gc, notify, log: quiet, now: () => new Date('2026-11-20T10:00:00Z') });
    server = http.createServer(app.handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
    await member(db);

    assert.equal((await fetch(base + '/api/admin/monthly')).status, 401);
    const auth = { Authorization: 'Bearer ' + ADMIN };
    const list = await (await fetch(base + '/api/admin/monthly?month=2026-12', { headers: auth })).json();
    assert.deepEqual([list.month, list.toCollect, list.toCollectPence, list.canCollect], ['2026-12', 1, 1500, true]);
    const post = (body, headers = {}) => fetch(base + '/api/admin/monthly/collect', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    assert.equal((await post({ month: '2026-12', expectedTotalPence: 1500 })).status, 401);
    assert.equal((await post({ month: '2026-12', expectedTotalPence: 1 }, auth)).status, 409);
    const done = await post({ month: '2026-12', expectedTotalPence: 1500 }, auth); // the site's own closure dates: 2 December Mondays run
    assert.equal(done.status, 200);
    assert.deepEqual([(await done.json()).sent, gc.calls.length], [1, 1]);
  });
});
