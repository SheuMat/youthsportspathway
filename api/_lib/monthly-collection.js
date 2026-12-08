'use strict';
// Monthly membership Direct Debits.
//
// There is no fixed GoCardless subscription. Each month the owner opens the admin page, checks the list
// (preview) and presses Collect, which creates one payment per member against their mandate for that
// month's amount (see membership-billing.js monthlyCharge: full price at 4/8 sessions, pro rata below).
//
// If a month turns out cheaper after its payment was sent (a session cancelled late), the difference is
// taken off the member's next payment. Nothing is ever refunded or collected automatically.
const calc = require('./membership-billing');
const YSP = require('../../js/site-data.js');

const MANDATE_USABLE = ['pending_submission', 'submitted', 'active'];
const PAYMENT_FAILED = ['failed', 'cancelled', 'charged_back', 'customer_approval_denied'];
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const monthLabel = (key) => `${MONTH_NAMES[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
function nextMonth(key) {
  let [y, m] = key.split('-').map(Number);
  m += 1;
  if (m > 12) { m = 1; y += 1; }
  return `${y}-${String(m).padStart(2, '0')}`;
}
const fail = (status, message) => Object.assign(new Error(message), { status, expose: true });

function create({ db, gc, notify, log = console, now = () => new Date() }) {
  const today = () => now().toISOString().slice(0, 10);
  const rules = () => ({ ...calc.DEFAULT_RULES, ...YSP.billingRules });
  const daysOf = (r) => String(r.days || '').split(',').filter(Boolean);

  /** The months that can be looked at and collected: this month and next month. */
  function months() {
    const current = today().slice(0, 7);
    return [current, nextMonth(current)];
  }
  function checkMonth(month) {
    if (!MONTH_RE.test(String(month || ''))) throw fail(422, 'Please choose a month.');
    if (!months().includes(month)) throw fail(422, 'Only this month and next month can be collected.');
  }

  /** The month's amount, counting any make-up sessions the member chose in place of cancelled ones (makeups.js). */
  async function dueFor(r, month) {
    const row = await db.get(`SELECT COUNT(*) AS n FROM makeups WHERE registration_id = ? AND choice = 'makeup' AND substr(makeup_date, 1, 7) = ?`, r.id, month);
    return calc.monthlyCharge({ membershipId: r.membership_id, days: daysOf(r), month, closures: YSP.closures, monthlyPricePence: r.amount_pence, extraSessions: Number(row.n) }, rules());
  }

  /**
   * Money to give back for earlier months: a month already sent for collection that is now cheaper
   * (a closure was added afterwards). Returns [{ id, month, pence }].
   */
  async function creditsFor(r, month) {
    const earlier = await db.all(`SELECT * FROM membership_charges WHERE registration_id = ? AND month < ? AND status = 'submitted' ORDER BY month`, r.id, month);
    const out = [];
    for (const c of earlier) {
      if (PAYMENT_FAILED.includes(c.payment_status)) continue; // never paid, so nothing to give back
      const pence = c.due_pence - (await dueFor(r, c.month)).amountPence - c.recredited_pence;
      if (pence > 0) out.push({ id: c.id, month: c.month, pence });
    }
    return out;
  }

  /** One line of the list: what a member would be (or has been) charged for the month. */
  async function lineFor(r, month) {
    const m = YSP.getMembership(r.membership_id);
    const base = { registrationId: r.id, reference: r.reference, childName: r.child_name, parentName: r.parent_name, parentEmail: r.parent_email, membership: m ? m.name : r.membership_id, days: daysOf(r) };
    const sent = await db.get('SELECT * FROM membership_charges WHERE registration_id = ? AND month = ?', r.id, month);
    if (sent && !['pending', 'error'].includes(sent.status)) {
      return { ...base, state: sent.status === 'nothing_due' ? 'nothing_due' : 'sent', sessions: sent.sessions, minimumSessions: sent.minimum_sessions, fullPricePence: r.amount_pence,
        duePence: sent.due_pence, creditPence: sent.credit_pence, amountPence: sent.amount_pence, paymentStatus: sent.payment_status, chargeDate: sent.charge_date, paymentId: sent.gc_payment_id };
    }
    if (sent) {
      // A payment that could not be created last time: Collect retries exactly the same amount.
      return { ...base, state: 'due', retry: true, problem: sent.error || null, sessions: sent.sessions, minimumSessions: sent.minimum_sessions, fullPricePence: r.amount_pence,
        duePence: sent.due_pence, creditPence: sent.credit_pence, amountPence: sent.amount_pence };
    }
    if (!m) return { ...base, state: 'blocked', problem: 'This membership option no longer exists.' };
    if (!r.gc_mandate_id || !MANDATE_USABLE.includes(r.mandate_status)) return { ...base, state: 'blocked', problem: `Direct Debit is ${r.mandate_status}: it cannot be collected.` };
    const due = await dueFor(r, month);
    const credits = await creditsFor(r, month);
    const creditPence = Math.min(due.amountPence, credits.reduce((n, c) => n + c.pence, 0));
    return { ...base, state: 'due', sessions: due.sessions, makeUpSessions: due.makeUpSessions, minimumSessions: due.minimumSessions, sessionDates: due.sessionDates, fullPricePence: due.fullPricePence,
      duePence: due.amountPence, creditPence, amountPence: due.amountPence - creditPence, credits };
  }

  /** Active members whose Direct Debit has started by this month. Old fixed subscriptions are left to GoCardless. */
  function members(month) {
    return db.all(`SELECT * FROM registrations WHERE registration_status = 'active' AND gc_subscription_id IS NULL
      AND first_collection_date IS NOT NULL AND substr(first_collection_date, 1, 7) <= ? ORDER BY child_name, id`, month);
  }

  /** The list the owner checks before collecting. Reads the database only; nothing is sent anywhere. */
  async function preview(month) {
    if (!month) month = months()[1];
    checkMonth(month);
    const lines = [];
    for (const r of await members(month)) lines.push(await lineFor(r, month));
    const due = lines.filter((l) => l.state === 'due');
    return {
      month, monthLabel: monthLabel(month), months: months().map((k) => ({ month: k, label: monthLabel(k) })),
      canCollect: Boolean(gc), lines,
      toCollect: due.length, toCollectPence: due.reduce((n, l) => n + l.amountPence, 0),
      alreadySent: lines.filter((l) => l.state === 'sent' || l.state === 'nothing_due').length,
      blocked: lines.filter((l) => l.state === 'blocked').length
    };
  }

  /** Send one member's payment for the month. Safe to repeat: one payment per member per month, ever. */
  async function collectOne(r, line, month, by) {
    if (!line.retry) {
      const ins = await db.run(`INSERT INTO membership_charges (registration_id, month, sessions, minimum_sessions, due_pence, credit_pence, amount_pence, status, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?) ON CONFLICT (registration_id, month) DO NOTHING`,
        r.id, month, line.sessions, line.minimumSessions, line.duePence, line.creditPence, line.amountPence, by || null);
      if (ins.changes === 0) return 'skipped'; // someone else pressed Collect at the same moment
      // Mark the earlier months' overpayment as given back, oldest first.
      let left = line.creditPence;
      for (const c of line.credits || []) {
        if (left <= 0) break;
        const use = Math.min(left, c.pence);
        await db.run('UPDATE membership_charges SET recredited_pence = recredited_pence + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', use, c.id);
        left -= use;
      }
    }
    const set = (fields) => {
      const keys = Object.keys(fields);
      return db.run(`UPDATE membership_charges SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE registration_id = ? AND month = ?`,
        ...keys.map((k) => fields[k]), r.id, month);
    };
    if (line.amountPence === 0) { await set({ status: 'nothing_due', error: null }); return 'nothing_due'; }
    try {
      // Collect on the 1st when GoCardless still can; otherwise as soon as it can.
      const mandate = await gc.getMandate(r.gc_mandate_id);
      const first = `${month}-01`;
      const params = {
        amount: line.amountPence, currency: 'GBP',
        description: `YSP ${line.membership} - ${monthLabel(month)}`.slice(0, 100),
        metadata: { ysp_reference: r.reference, ysp_month: month },
        links: { mandate: r.gc_mandate_id }
      };
      if (!mandate.next_possible_charge_date || mandate.next_possible_charge_date <= first) params.charge_date = first;
      const p = await gc.createPayment(params, `ysp-pay-${r.reference}-${month}`);
      await set({ status: 'submitted', gc_payment_id: p.id, payment_status: p.status || 'pending_submission', charge_date: p.charge_date || params.charge_date || null, error: null });
      await db.audit('registration', r.id, 'monthly_payment_created', JSON.stringify({ month, amount: line.amountPence, payment: p.id }));
      return 'sent';
    } catch (err) {
      log.error(`[monthly] ${r.reference} ${month}: ${err.message}`);
      await set({ status: 'error', error: String(err.message).slice(0, 300) });
      return 'error';
    }
  }

  /**
   * Send the month's payments. `expectedTotalPence` is the total the owner saw on screen: if closures or
   * members changed since then, nothing is sent and they are asked to look again.
   */
  async function collect(month, { expectedTotalPence, by } = {}) {
    checkMonth(month);
    if (!gc) throw fail(503, 'GoCardless is not configured, so Direct Debits cannot be collected yet.');
    const list = await members(month);
    const work = [];
    for (const r of list) {
      const line = await lineFor(r, month);
      if (line.state === 'due') work.push({ r, line });
    }
    const total = work.reduce((n, w) => n + w.line.amountPence, 0);
    if (!Number.isInteger(expectedTotalPence) || expectedTotalPence !== total) {
      throw fail(409, 'The amounts have changed since this list was loaded. Please check the list again before collecting.');
    }
    const result = { month, sent: 0, sentPence: 0, nothingDue: 0, errors: 0 };
    for (const { r, line } of work) {
      const outcome = await collectOne(r, line, month, by);
      if (outcome === 'sent') { result.sent += 1; result.sentPence += line.amountPence; }
      else if (outcome === 'nothing_due') result.nothingDue += 1;
      else if (outcome === 'error') result.errors += 1;
    }
    await db.audit('monthly', null, 'collected', JSON.stringify({ ...result, by: by || null }));
    if (notify && (result.sent || result.errors)) {
      await notify.toYsp(`Direct Debits sent for ${monthLabel(month)}`,
        `${result.sent} payment${result.sent === 1 ? '' : 's'} totalling £${(result.sentPence / 100).toFixed(2)} sent to GoCardless for ${monthLabel(month)}.`
        + (result.nothingDue ? `\n${result.nothingDue} member${result.nothingDue === 1 ? '' : 's'} had nothing to pay.` : '')
        + (result.errors ? `\n${result.errors} could not be sent: open the admin page, Monthly Direct Debit, to see why and try again.` : ''));
    }
    return result;
  }

  /** Keep a month's line in step with what GoCardless says happened to its payment. */
  async function onPayment(p) {
    if (!p || !p.id) return;
    await db.run('UPDATE membership_charges SET payment_status = ?, charge_date = COALESCE(?, charge_date), updated_at = CURRENT_TIMESTAMP WHERE gc_payment_id = ?', p.status, p.charge_date ?? null, p.id);
  }

  return { preview, collect, onPayment, months };
}

module.exports = { create, monthLabel };
