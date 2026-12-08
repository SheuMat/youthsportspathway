'use strict';
// Make-up sessions: when a member loses a session to a closure, they can take another running session that
// month instead (any Grassroots or Development session they don't already attend), or decline and pay the
// reduced Direct Debit.
//
// The only way in is the email the owner sends from the admin page for a month (sendOffers). It carries the
// member's private link. Choices can be changed until the reply-by date, or until that month's Direct Debit
// has been sent, whichever comes first. A make-up counts as a session in that month's amount
// (membership-billing.js monthlyCharge, extraSessions). No reply means no make-up: the reduced amount.
const calc = require('./membership-billing');
const emails = require('./emails');
const { monthLabel } = require('./monthly-collection');
const YSP = require('../../js/site-data.js');

const HOLDS_PLACE = ['awaiting_direct_debit', 'awaiting_upfront_payment', 'active'];
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const fail = (status, message) => Object.assign(new Error(message), { status, expose: true });

function create({ db, config, monthly, notify, now = () => new Date() }) {
  const today = () => YSP.ukToday(now());
  const rules = () => ({ ...calc.DEFAULT_RULES, ...YSP.billingRules });
  const daysOf = (r) => String(r.days || '').split(',').filter(Boolean);
  const linkFor = (r, month) => `${config.publicBaseUrl}/session-changes.html?ref=${r.public_token}&month=${month}`;

  /** The member's own sessions in the month that are not running, from their start date on. */
  function lostDates(r, month) {
    return calc.sessionsInMonth(r.programme_id, daysOf(r), month, [])
      .filter((d) => calc.isClosed(d, r.programme_id, YSP.closures) && (!r.start_date || d >= r.start_date));
  }

  /** Make-ups this member has chosen, by the cancelled date they replace. */
  async function chosen(r, month) {
    const rows = await db.all(`SELECT * FROM makeups WHERE registration_id = ? AND substr(closed_date, 1, 7) = ?`, r.id, month);
    return Object.fromEntries(rows.map((m) => [m.closed_date, m]));
  }

  async function placesTaken(programme, session, date, exceptRegistrationId) {
    const regular = await db.get(`SELECT COUNT(*) AS n FROM registrations WHERE programme_id = ? AND (',' || days || ',') LIKE ?
      AND registration_status IN (${HOLDS_PLACE.map(() => '?').join(',')})`, programme.id, `%,${session.day},%`, ...HOLDS_PLACE);
    const extra = await db.get(`SELECT COUNT(*) AS n FROM makeups WHERE choice = 'makeup' AND makeup_programme_id = ? AND makeup_date = ? AND registration_id <> ?`,
      programme.id, date, exceptRegistrationId);
    return Number(regular.n) + Number(extra.n);
  }

  /**
   * Sessions the member could take instead: every Grassroots and Development session still to come in the
   * month that is running, is not one they already attend, and has room. [{ key, programmeId, programme, day, date, time }]
   */
  async function options(r, month) {
    const mine = daysOf(r);
    const out = [];
    for (const p of YSP.programmes) {
      for (const s of p.sessions) {
        if (p.id === r.programme_id && mine.includes(s.day)) continue;
        for (const date of calc.sessionsInMonth(p.id, [s.day], month, YSP.closures)) {
          if (date <= today()) continue;
          if (s.capacity != null && (await placesTaken(p, s, date, r.id)) >= s.capacity) continue;
          out.push({ key: `${p.id}|${date}`, programmeId: p.id, programme: p.name, day: s.day, date, time: s.time });
        }
      }
    }
    return out.sort((a, b) => (a.date + a.time < b.date + b.time ? -1 : 1));
  }

  /** Has this month's Direct Debit already gone out for the member? Then its sessions are settled. */
  async function collected(r, month) {
    const c = await db.get('SELECT status FROM membership_charges WHERE registration_id = ? AND month = ?', r.id, month);
    return Boolean(c && !['pending', 'error'].includes(c.status));
  }

  function amounts(r, month, upTo) {
    const out = [];
    for (let n = 0; n <= upTo; n++) {
      out.push(calc.monthlyCharge({ membershipId: r.membership_id, days: daysOf(r), month, closures: YSP.closures, monthlyPricePence: r.amount_pence, extraSessions: n }, rules()).amountPence);
    }
    return out;
  }

  async function load(token, month) {
    if (!token || !MONTH_RE.test(String(month || ''))) return null;
    const r = await db.get('SELECT * FROM registrations WHERE public_token = ?', token);
    if (!r || r.registration_status !== 'active' || !YSP.getMembership(r.membership_id)) return null;
    const offer = await db.get('SELECT * FROM makeup_offers WHERE registration_id = ? AND month = ?', r.id, month);
    return offer ? { r, offer } : null; // no email sent for this month: there is nothing to choose
  }

  /** What the parent's page shows. Null when the link is not a live offer. */
  async function status(token, month) {
    const found = await load(token, month);
    if (!found) return null;
    const { r, offer } = found;
    const lost = lostDates(r, month);
    const picks = await chosen(r, month);
    const open = await options(r, month);
    // Keep a session the parent already chose in the list, even if it has since filled up or passed.
    for (const m of Object.values(picks)) {
      if (m.choice !== 'makeup' || open.some((o) => o.key === `${m.makeup_programme_id}|${m.makeup_date}`)) continue;
      const p = YSP.getProgramme(m.makeup_programme_id);
      const s = p && p.sessions.find((x) => x.day === m.makeup_day);
      open.push({ key: `${m.makeup_programme_id}|${m.makeup_date}`, programmeId: m.makeup_programme_id, programme: p ? p.name : m.makeup_programme_id, day: m.makeup_day, date: m.makeup_date, time: s ? s.time : '' });
    }
    const done = await collected(r, month);
    const late = today() > offer.reply_by;
    const m = YSP.getMembership(r.membership_id);
    return {
      childName: r.child_name, membership: m.name, month, monthLabel: monthLabel(month),
      lost: lost.map((d) => {
        const pick = picks[d];
        return { date: d, choice: !pick ? null : pick.choice === 'makeup' ? `${pick.makeup_programme_id}|${pick.makeup_date}` : 'decline' };
      }),
      options: open,
      amounts: amounts(r, month, lost.length),
      fullPricePence: r.amount_pence,
      replyBy: offer.reply_by,
      responded: Boolean(offer.responded_at),
      locked: done || late,
      lockedReason: done ? 'This month\'s Direct Debit has already been sent, so these choices can no longer be changed.' : late ? 'The date for changing these choices has passed.' : null,
      contact: YSP.contact.email
    };
  }

  /** Save the parent's choices: one per cancelled session, each a make-up session or 'decline'. */
  async function choose(token, month, choices) {
    const found = await load(token, month);
    if (!found) throw fail(404, 'Not found');
    const { r, offer } = found;
    const st = await status(token, month);
    if (st.locked) throw fail(409, st.lockedReason);
    const list = Array.isArray(choices) ? choices : [];
    const lost = st.lost.map((l) => l.date);
    const used = new Set();
    const rows = [];
    for (const d of lost) {
      const c = list.find((x) => x && x.closedDate === d);
      const pick = c ? String(c.option || '') : 'decline';
      if (pick === 'decline' || pick === '') { rows.push({ closedDate: d, choice: 'declined' }); continue; }
      const opt = st.options.find((o) => o.key === pick);
      if (!opt) throw Object.assign(fail(409, 'One of the sessions you chose is no longer available. Please choose again.'), { code: 'option_gone' });
      if (used.has(pick)) throw fail(422, 'Please choose a different session for each cancelled one.');
      used.add(pick);
      rows.push({ closedDate: d, choice: 'makeup', opt });
    }
    for (const row of rows) {
      const o = row.opt || {};
      await db.run(`INSERT INTO makeups (registration_id, closed_date, choice, makeup_date, makeup_programme_id, makeup_day) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (registration_id, closed_date) DO UPDATE SET choice = excluded.choice, makeup_date = excluded.makeup_date,
        makeup_programme_id = excluded.makeup_programme_id, makeup_day = excluded.makeup_day, updated_at = CURRENT_TIMESTAMP`,
        r.id, row.closedDate, row.choice, o.date || null, o.programmeId || null, o.day || null);
    }
    await db.run('UPDATE makeup_offers SET responded_at = ? WHERE id = ?', now().toISOString(), offer.id);
    await db.audit('registration', r.id, 'makeups_chosen', JSON.stringify({ month, choices: rows.map((x) => [x.closedDate, x.opt ? x.opt.key : 'decline']) }));
    const fresh = await status(token, month);
    const taken = rows.filter((x) => x.opt).map((x) => x.opt);
    const amountPence = fresh.amounts[taken.length];
    const mail = emails.makeupConfirmed(r, fresh, taken, amountPence, linkFor(r, month));
    await notify.toParent(r.parent_email, mail.subject, mail.text);
    await notify.toYsp(`Make-up sessions: ${r.child_name} (${monthLabel(month)})`,
      taken.length ? `${r.child_name} (${r.reference}) will come to:\n${taken.map((o) => `- ${emails.longDate(o.date)}, ${o.time} (${o.programme})`).join('\n')}\n\n${monthLabel(month)} Direct Debit: £${(amountPence / 100).toFixed(2)}.`
        : `${r.child_name} (${r.reference}) has declined a make-up session for ${monthLabel(month)}. Direct Debit: £${(amountPence / 100).toFixed(2)}.`, r.parent_email);
    return fresh;
  }

  /** Make-ups to count in a member's month (used for the Direct Debit amount). */
  async function countFor(registrationId, month) {
    const row = await db.get(`SELECT COUNT(*) AS n FROM makeups WHERE registration_id = ? AND choice = 'makeup' AND substr(makeup_date, 1, 7) = ?`, registrationId, month);
    return Number(row.n);
  }

  /**
   * Owner, from the admin page: email every member who loses a session in the month, once. Members with another
   * session they could take get the offer; the rest are just told about the cancelled session and the lower amount.
   */
  async function sendOffers(month, replyBy, by) {
    if (!MONTH_RE.test(String(month || '')) || !monthly.months().includes(month)) throw fail(422, 'Only this month and next month can be sent.');
    if (!DATE_RE.test(String(replyBy || '')) || replyBy < today()) throw fail(422, 'Please choose a reply-by date that is today or later.');
    if (replyBy.slice(0, 7) > month) throw fail(422, 'The reply-by date must be before the end of that month.');
    const members = await db.all(`SELECT * FROM registrations WHERE registration_status = 'active' AND gc_subscription_id IS NULL
      AND first_collection_date IS NOT NULL AND substr(first_collection_date, 1, 7) <= ? ORDER BY id`, month);
    const result = { month, sent: 0, offered: 0, noticeOnly: 0, alreadySent: 0, notAffected: 0, alreadyCollected: 0 };
    for (const r of members) {
      const lost = lostDates(r, month);
      if (!lost.length || !YSP.getMembership(r.membership_id)) { result.notAffected += 1; continue; }
      if (await collected(r, month)) { result.alreadyCollected += 1; continue; }
      const ins = await db.run('INSERT INTO makeup_offers (registration_id, month, reply_by) VALUES (?, ?, ?) ON CONFLICT (registration_id, month) DO NOTHING', r.id, month, replyBy);
      if (ins.changes === 0) { result.alreadySent += 1; continue; }
      const st = await status(r.public_token, month);
      const mail = emails.closureOffer(r, st, linkFor(r, month));
      await notify.toParent(r.parent_email, mail.subject, mail.text);
      result.sent += 1;
      if (st.options.length) result.offered += 1; else result.noticeOnly += 1;
    }
    await db.audit('monthly', null, 'closure_emails_sent', JSON.stringify({ ...result, replyBy, by: by || null }));
    return result;
  }

  /** For the admin list: who has been emailed for the month, and what they chose. */
  async function summary(month) {
    const offers = await db.all('SELECT * FROM makeup_offers WHERE month = ?', month);
    return Object.fromEntries(offers.map((o) => [o.registration_id, { replyBy: o.reply_by, responded: Boolean(o.responded_at) }]));
  }

  return { status, choose, sendOffers, countFor, summary, lostDates };
}

module.exports = { create };
