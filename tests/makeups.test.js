'use strict';
const { test, describe, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const dbMod = require('../api/_lib/db');
const monthlyMod = require('../api/_lib/monthly-collection');
const makeupsMod = require('../api/_lib/makeups');
const { createApp } = require('../api/_lib/app');
const { load } = require('../api/_lib/config');
const YSP = require('../js/site-data.js');

// The site's own closure dates are used throughout. In January 2027: Fri 1, Thu 14 and Thu 28 have no hall.
const quiet = { info() {}, warn() {}, error() {} };
const gcMock = () => {
  const calls = [];
  return { calls, async getMandate(id) { return { id, status: 'active', next_possible_charge_date: '2026-12-22' }; },
    async createPayment(params, key) { calls.push({ params, key }); return { id: 'PM' + calls.length, status: 'pending_submission', charge_date: params.charge_date }; } };
};

let seq = 0;
async function member(db, o = {}) {
  const m = YSP.getMembership(o.membershipId || 'development-1');
  const i = ++seq;
  const days = o.days || (m.sessionsPerWeek === 2 ? YSP.programmeDays(m.programmeId) : ['Thursday']);
  const r = await db.run(`INSERT INTO registrations (reference, public_token, membership_id, programme_id, days, amount_pence, parent_name, parent_email, parent_phone,
    child_name, child_age, registration_status, mandate_status, gc_mandate_id, start_date, first_collection_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    'YSPM-K' + i, 'mtok' + i, m.id, m.programmeId, days.join(','), m.amountPence, 'Pat Parent', `mk${i}@example.com`, '07700 900000',
    o.childName || 'Kid ' + i, 12, o.status || 'active', 'active', 'MDK' + i, '2026-11-02', '2026-12-01');
  return { id: Number(r.rows[0].id), token: 'mtok' + i, email: `mk${i}@example.com` };
}

function setup(nowIso = '2026-12-20T10:00:00Z') {
  YSP.applySettings({});
  const db = dbMod.open(':memory:');
  const gc = gcMock();
  const clock = { now: new Date(nowIso) };
  const sent = [];
  const notify = { provider: 'test', configured: true, toYsp: async (subject, text) => { sent.push({ to: 'ysp', subject, text }); return true; }, toParent: async (to, subject, text) => { sent.push({ to, subject, text }); return true; } };
  const config = { publicBaseUrl: 'https://example.test' };
  const monthly = monthlyMod.create({ db, gc, notify, log: quiet, now: () => clock.now });
  const makeups = makeupsMod.create({ db, config, monthly, notify, now: () => clock.now });
  return { db, gc, clock, sent, monthly, makeups };
}
const JAN = '2027-01';

describe('make-up sessions: the email', () => {
  after(() => YSP.applySettings({}));

  test('goes once to each member who loses a session, with their private link', async () => {
    const s = setup();
    const thu = await member(s.db);
    const mon = await member(s.db, { membershipId: 'grassroots-1', days: ['Monday'] });
    const both = await member(s.db, { membershipId: 'development-2' });
    const r = await s.makeups.sendOffers(JAN, '2026-12-28', 'owner@example.com');
    assert.deepEqual([r.sent, r.offered, r.noticeOnly, r.notAffected], [2, 2, 0, 1]);
    const mail = s.sent.find((m) => m.to === thu.email);
    for (const want of [/2 of Kid \d+'s sessions in January 2027 are not running/, /Thursday, 14 January 2027/, /Thursday, 28 January 2027/, /reduced to £15\.00 \(normally £30\.00\)/,
      /https:\/\/example\.test\/session-changes\.html\?ref=mtok\d+&month=2027-01/, /by Monday, 28 December 2026/, /Grassroots or Development/]) assert.match(mail.text, want);
    assert.ok(!s.sent.some((m) => m.to === mon.email), 'a member with nothing cancelled is not emailed');
    assert.ok(s.sent.some((m) => m.to === both.email));
    const again = await s.makeups.sendOffers(JAN, '2026-12-28');
    assert.deepEqual([again.sent, again.alreadySent], [0, 2]);
  });

  test('a link only works once the email for that month has been sent', async () => {
    const s = setup();
    const thu = await member(s.db);
    assert.equal(await s.makeups.status(thu.token, JAN), null);
    await assert.rejects(s.makeups.choose(thu.token, JAN, []), { status: 404 });
    await s.makeups.sendOffers(JAN, '2026-12-28');
    assert.ok(await s.makeups.status(thu.token, JAN));
    assert.equal(await s.makeups.status('nope', JAN), null);
    assert.equal(await s.makeups.status(thu.token, '2027-02'), null);
  });

  test('bad months and reply-by dates are refused', async () => {
    const s = setup();
    await assert.rejects(s.makeups.sendOffers('2027-06', '2026-12-28'), { status: 422 });
    await assert.rejects(s.makeups.sendOffers(JAN, '2026-12-01'), { status: 422 });
    await assert.rejects(s.makeups.sendOffers(JAN, '2027-02-03'), { status: 422 });
  });
});

describe('make-up sessions: what the parent can choose', () => {
  after(() => YSP.applySettings({}));

  test('any running Grassroots or Development session that month, except their own', async () => {
    const s = setup();
    const thu = await member(s.db);
    await s.makeups.sendOffers(JAN, '2026-12-28');
    const st = await s.makeups.status(thu.token, JAN);
    assert.deepEqual(st.lost.map((l) => l.date), ['2027-01-14', '2027-01-28']);
    assert.deepEqual(st.amounts, [1500, 2250, 3000]);
    const keys = st.options.map((o) => o.key);
    assert.ok(keys.includes('development|2027-01-15') && keys.includes('grassroots|2027-01-11') && keys.includes('grassroots|2027-01-08'));
    assert.ok(!keys.some((k) => /2027-01-(07|21)$/.test(k) && k.startsWith('development')), 'not the Thursdays they already come to');
    assert.ok(!keys.some((k) => /2027-01-(01|14|28)$/.test(k)), 'not a day that is closed');
    assert.equal(st.options.length, 12, '4 Development Fridays, 4 Grassroots Mondays, 4 Grassroots Fridays');
  });

  test('a two-day member can swap into the other programme', async () => {
    const s = setup();
    const both = await member(s.db, { membershipId: 'development-2' });
    await s.makeups.sendOffers(JAN, '2026-12-28');
    const st = await s.makeups.status(both.token, JAN);
    assert.deepEqual(st.lost.map((l) => l.date), ['2027-01-01', '2027-01-14', '2027-01-28']);
    assert.ok(st.options.length === 8 && st.options.every((o) => o.programmeId === 'grassroots'));
    assert.deepEqual(st.amounts, [3750, 4375, 5000, 5000]);
  });

  test('a full session and a session already gone are not offered', async () => {
    const s = setup('2027-01-12T10:00:00Z');
    const programmes = JSON.parse(JSON.stringify(YSP.defaults.programmes));
    programmes[0].sessions[0].capacity = 1; // Grassroots Monday
    YSP.applySettings({ ...YSP.exportSettings(), programmes });
    await member(s.db, { membershipId: 'grassroots-1', days: ['Monday'] }); // takes the only Monday place
    const thu = await member(s.db);
    await s.makeups.sendOffers(JAN, '2027-01-13');
    const keys = (await s.makeups.status(thu.token, JAN)).options.map((o) => o.key);
    assert.ok(!keys.some((k) => /^grassroots\|2027-01-(04|11|18|25)$/.test(k)), 'Grassroots Monday is full');
    assert.ok(!keys.some((k) => k.slice(-10) <= '2027-01-12'), 'nothing today or earlier');
    assert.ok(keys.includes('development|2027-01-15'));
  });
});

describe('make-up sessions: choosing, and what it does to the Direct Debit', () => {
  after(() => YSP.applySettings({}));

  test('each swap is charged as a session; each decline lowers the payment', async () => {
    const s = setup();
    const thu = await member(s.db);
    await s.makeups.sendOffers(JAN, '2026-12-28');
    const line = async () => (await s.monthly.preview(JAN)).lines.find((l) => l.registrationId === thu.id);
    assert.deepEqual([(await line()).sessions, (await line()).amountPence], [2, 1500]);
    const st = await s.makeups.choose(thu.token, JAN, [{ closedDate: '2027-01-14', option: 'development|2027-01-15' }, { closedDate: '2027-01-28', option: 'decline' }]);
    assert.deepEqual(st.lost.map((l) => l.choice), ['development|2027-01-15', 'decline']);
    assert.equal(st.responded, true);
    assert.deepEqual([(await line()).sessions, (await line()).makeUpSessions, (await line()).amountPence], [3, 1, 2250]);
    const mail = s.sent.filter((m) => m.to === thu.email).at(-1);
    for (const want of [/Friday, 15 January 2027, 6:00pm – 7:00pm \(Development Basketball\)/, /Direct Debit will be £22\.50 \(normally £30\.00\)/]) assert.match(mail.text, want);
    assert.ok(s.sent.some((m) => m.to === 'ysp' && /Make-up sessions/.test(m.subject)));

    // changing their mind before the deadline: swap both, into the other programme too
    await s.makeups.choose(thu.token, JAN, [{ closedDate: '2027-01-14', option: 'development|2027-01-15' }, { closedDate: '2027-01-28', option: 'grassroots|2027-01-25' }]);
    assert.deepEqual([(await line()).sessions, (await line()).amountPence], [4, 3000]);
    const r = await s.monthly.collect(JAN, { expectedTotalPence: 3000 });
    assert.equal(r.sentPence, 3000);
    assert.equal(s.gc.calls[0].params.amount, 3000);
  });

  test('no answer means the reduced payment', async () => {
    const s = setup();
    await member(s.db);
    await s.makeups.sendOffers(JAN, '2026-12-28');
    s.clock.now = new Date('2026-12-30T10:00:00Z');
    const p = await s.monthly.preview(JAN);
    assert.deepEqual([p.lines[0].sessions, p.lines[0].amountPence], [2, 1500]);
  });

  test('the same session twice, or one that has gone, is refused and nothing is saved', async () => {
    const s = setup();
    const thu = await member(s.db);
    await s.makeups.sendOffers(JAN, '2026-12-28');
    await assert.rejects(s.makeups.choose(thu.token, JAN, [{ closedDate: '2027-01-14', option: 'development|2027-01-15' }, { closedDate: '2027-01-28', option: 'development|2027-01-15' }]), { status: 422 });
    await assert.rejects(s.makeups.choose(thu.token, JAN, [{ closedDate: '2027-01-14', option: 'development|2027-01-14' }]), { status: 409, code: 'option_gone' });
    await assert.rejects(s.makeups.choose(thu.token, JAN, [{ closedDate: '2027-01-14', option: 'development|2027-02-05' }]), { status: 409 });
    assert.equal((await s.db.get('SELECT COUNT(*) AS n FROM makeups')).n, 0);
  });

  test('choices lock after the reply-by date, and once the month has been collected', async () => {
    const s = setup();
    const thu = await member(s.db);
    const other = await member(s.db);
    await s.makeups.sendOffers(JAN, '2026-12-28');
    await s.makeups.choose(thu.token, JAN, [{ closedDate: '2027-01-14', option: 'development|2027-01-15' }]);
    await s.monthly.collect(JAN, { expectedTotalPence: 2250 + 1500 });
    let st = await s.makeups.status(thu.token, JAN);
    assert.equal(st.locked, true);
    assert.match(st.lockedReason, /already been sent/);
    await assert.rejects(s.makeups.choose(thu.token, JAN, [{ closedDate: '2027-01-28', option: 'grassroots|2027-01-25' }]), { status: 409 });

    const s2 = setup();
    const late = await member(s2.db);
    await s2.makeups.sendOffers(JAN, '2026-12-28');
    s2.clock.now = new Date('2026-12-29T09:00:00Z');
    st = await s2.makeups.status(late.token, JAN);
    assert.equal(st.locked, true);
    await assert.rejects(s2.makeups.choose(late.token, JAN, [{ closedDate: '2027-01-14', option: 'development|2027-01-15' }]), { status: 409 });
    assert.ok(other.id);
  });
});

describe('make-up sessions: pages and admin endpoints', () => {
  const ADMIN = 'admin-token-for-tests-0123456789';
  let server;
  after(() => { if (server) server.close(); YSP.applySettings({}); });
  beforeEach(() => YSP.applySettings({}));

  test('admin sends the emails; the parent reads and saves through the private link', async () => {
    const config = load({ GOCARDLESS_ACCESS_TOKEN: 'sandbox_abc', GOCARDLESS_WEBHOOK_SECRET: 'whsec', ADMIN_TOKEN: ADMIN, PUBLIC_BASE_URL: 'https://example.test' });
    const db = dbMod.open(':memory:');
    const sent = [];
    const notify = { provider: 'test', configured: true, toYsp: async () => true, toParent: async (to, subject, text) => { sent.push({ to, subject, text }); return true; } };
    const app = createApp({ config, db, gc: gcMock(), notify, log: quiet, now: () => new Date('2026-12-20T10:00:00Z') });
    server = http.createServer(app.handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const thu = await member(db);
    const auth = { Authorization: 'Bearer ' + ADMIN };
    const json = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));

    let list = await (await fetch(base + '/api/admin/monthly?month=2027-01', { headers: auth })).json();
    assert.deepEqual([list.toEmail, list.lines[0].lostSessions, list.lines[0].closureEmail], [1, 2, null]);
    assert.equal((await json('/api/admin/monthly/closure-emails', { month: JAN, replyBy: '2026-12-28' })).status, 401);
    const out = await json('/api/admin/monthly/closure-emails', { month: JAN, replyBy: '2026-12-28' }, auth);
    assert.deepEqual([out.status, out.body.sent], [200, 1]);
    assert.equal(sent.length, 1);

    const page = await fetch(`${base}/api/session-changes?ref=${thu.token}&month=${JAN}`);
    assert.equal(page.status, 200);
    assert.equal((await page.json()).lost.length, 2);
    assert.equal((await fetch(`${base}/api/session-changes?ref=wrong&month=${JAN}`)).status, 404);
    const save = await json('/api/session-changes', { ref: thu.token, month: JAN, choices: [{ closedDate: '2027-01-14', option: 'grassroots|2027-01-11' }] });
    assert.equal(save.status, 200);
    assert.deepEqual(save.body.lost.map((l) => l.choice), ['grassroots|2027-01-11', 'decline']);

    list = await (await fetch(base + '/api/admin/monthly?month=2027-01', { headers: auth })).json();
    assert.deepEqual([list.toEmail, list.lines[0].closureEmail.responded, list.lines[0].makeUpSessions, list.toCollectPence], [0, true, 1, 2250]);
    assert.equal((await fetch(base + '/session-changes.html')).status, 200);
  });
});
