'use strict';
// 1:1 coaching bookings, paid by card through Stripe's hosted Checkout page.
//
// One child per slot. A slot is held for the parent while they are on Stripe's page
// (HOLD_MINUTES), then released if they don't pay. `slot_key` is unique in the database,
// so two parents can never end up with the same date and time.
const crypto = require('node:crypto');
const emails = require('./emails');
const YSP = require('../../js/site-data.js');

const KIND = 'one_to_one';
const CHECKOUT_MINUTES = 31; // Stripe's minimum is 30
const HOLD_MINUTES = 35;

function create({ db, config, stripe = null, notify, log = console, now = () => new Date() }) {
  const newReference = () => `YSP1-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  // Same rule as memberships: without the webhook secret a payment can't be confirmed, so Checkout is not offered.
  const cardReady = () => Boolean(stripe && config.stripe && config.stripe.webhookConfigured);
  const byId = (id) => db.get('SELECT * FROM bookings WHERE id = ?', id);
  const byToken = (t) => (t ? db.get('SELECT * FROM bookings WHERE public_token = ?', t) : Promise.resolve(undefined));

  // A block is one row with no date: paid for up front, then each session is booked separately
  // as its own row pointing back at it (block_id). Sessions left = block size − those rows.
  const isBlock = (r) => r.sessions > 1 && !r.session_date && !r.block_id;
  const manageUrl = (r) => `${config.publicBaseUrl}/my-sessions.html?ref=${r.public_token}`;
  const usedFromBlock = async (id) => Number((await db.get("SELECT COUNT(*) AS n FROM bookings WHERE block_id = ? AND status <> 'cancelled'", id)).n);

  async function update(id, fields, why) {
    const keys = Object.keys(fields);
    await db.run(`UPDATE bookings SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, ...keys.map((k) => fields[k]), id);
    await db.audit('booking', id, why || 'update', JSON.stringify(fields));
  }

  /** Free the slots of parents who went to Stripe but never paid. */
  async function releaseStale() {
    await db.run(`UPDATE bookings SET status = 'expired', slot_key = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE status = 'pending_payment' AND hold_until IS NOT NULL AND hold_until < ?`, now().toISOString());
  }

  /** Slots that can't be booked, as "YYYY-MM-DD|slot-id" strings. Contains no personal data. */
  async function taken() {
    await releaseStale();
    const rows = await db.all('SELECT slot_key FROM bookings WHERE slot_key IS NOT NULL AND session_date >= ?', YSP.ukToday(now()));
    return rows.map((r) => r.slot_key);
  }

  /** The shape the email templates expect, rebuilt from a stored booking. */
  function fromRow(r) {
    return {
      product: YSP.getOneToOneProduct(r.product_id) || { id: r.product_id, name: r.product_id, sessions: r.sessions, amountPence: r.amount_pence },
      slot: r.slot_id ? YSP.getOneToOneSlot(r.slot_id) || { id: r.slot_id, day: '', time: r.slot_id } : null,
      sessionDate: r.session_date,
      manageUrl: isBlock(r) ? manageUrl(r) : undefined,
      parentName: r.parent_name, parentEmail: r.parent_email, parentPhone: r.parent_phone,
      childName: r.child_name, childAge: r.child_age, notes: r.notes,
      emergencyName: r.emergency_name, emergencyPhone: r.emergency_phone, medicalInfo: r.medical_info,
      participationConsent: Boolean(r.consent_participation), medicalConsent: Boolean(r.consent_medical),
      photoConsent: r.consent_photo, marketingConsent: Boolean(r.marketing_consent)
    };
  }

  /** Create a booking. Returns { status, reference, checkoutUrl? , message? } */
  async function book(v) {
    await releaseStale();
    const reference = newReference();
    const token = crypto.randomBytes(18).toString('base64url');
    const flexible = !v.slot; // a block: nothing to hold, sessions are booked after payment
    const key = flexible ? null : YSP.slotKey(v.sessionDate, v.slot.id);
    const card = cardReady();
    const status = card ? 'pending_payment' : 'requested';
    const holdUntil = card ? new Date(now().getTime() + HOLD_MINUTES * 60000).toISOString() : null;
    const ins = await db.run(`INSERT INTO bookings (reference, public_token, product_id, sessions, amount_pence, slot_id, session_date, slot_key, hold_until,
      parent_name, parent_email, parent_phone, child_name, child_age, notes, emergency_name, emergency_phone, medical_info,
      consent_participation, consent_medical, consent_photo, marketing_consent, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (slot_key) DO NOTHING RETURNING id`,
      reference, token, v.product.id, v.product.sessions, v.product.amountPence, flexible ? '' : v.slot.id, flexible ? '' : v.sessionDate, key, holdUntil,
      v.parentName, v.parentEmail, v.parentPhone, v.childName, v.childAge, v.notes, v.emergencyName, v.emergencyPhone, v.medicalInfo,
      1, 1, v.photoConsent, v.marketingConsent ? 1 : 0, status);
    if (!ins.rows.length) {
      const e = new Error(`Sorry — ${YSP.formatDate(v.sessionDate)}, ${v.slot.time} has just been booked by someone else. Please choose another date or time.`);
      e.status = 409; e.code = 'slot_taken'; throw e;
    }
    const id = Number(ins.rows[0].id);
    await db.audit('booking', id, 'created', status);

    if (!card) {
      // Card payments aren't switched on: keep the request and let YSP arrange payment.
      const toYsp = emails.oneToOneToYsp(v, reference, false);
      await notify.toYsp(toYsp.subject, toYsp.text, v.parentEmail);
      const ack = emails.oneToOneToParent(v, reference, false);
      await notify.toParent(v.parentEmail, ack.subject, ack.text);
      return { status, reference, message: flexible
        ? 'Thanks — we\'ve received your request for a block of 1:1 sessions. No payment has been taken. We\'ll contact you to arrange payment, then email you a link to book each session.'
        : 'Thanks — we\'ve received your 1:1 booking request. No payment has been taken. We\'ll contact you to confirm the session and arrange payment.' };
    }

    try {
      // `ysp_kind` tells the Stripe webhook this is a 1:1 booking, not a membership payment.
      const metadata = { ysp_reference: reference, ysp_kind: KIND };
      const session = await stripe.createCheckoutSession({
        mode: 'payment',
        payment_method_types: ['card'],
        line_items: [{
          quantity: 1,
          price_data: {
            currency: 'gbp',
            unit_amount: v.product.amountPence,
            product_data: { name: `YSP ${v.product.name}`, description: flexible ? `${v.product.sessions} one-hour sessions. Book each one when it suits you.` : `${YSP.formatDate(v.sessionDate)}, ${v.slot.time}` }
          }
        }],
        customer_email: v.parentEmail,
        client_reference_id: reference,
        metadata,
        payment_intent_data: { metadata, description: `YSP ${reference} 1:1 coaching` },
        success_url: `${config.publicBaseUrl}/${flexible ? 'my-sessions' : 'booking-complete'}.html?ref=${token}`,
        cancel_url: `${config.publicBaseUrl}/book.html?mode=one`,
        expires_at: Math.floor(now().getTime() / 1000) + CHECKOUT_MINUTES * 60
      }, `ysp-121-${reference}`);
      await update(id, { stripe_session_id: session.id }, 'checkout_created');
      return { status, reference, checkoutUrl: session.url };
    } catch (err) {
      log.error(`[bookings] Stripe error for ${reference}: ${err.message}`);
      await update(id, { status: 'expired', slot_key: null }, 'stripe_unavailable');
      throw Object.assign(new Error('We couldn\'t open the card payment page just now. No payment has been taken. Please try again, or email ' + YSP.contact.email + '.'), { status: 503, expose: true });
    }
  }

  /** Record a completed Stripe Checkout Session. Safe to call more than once. */
  async function markPaid(r, session) {
    const done = await db.run(`UPDATE bookings SET status = 'paid', hold_until = NULL, paid_at = ?, stripe_payment_intent = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status <> 'paid'`, now().toISOString(), typeof session.payment_intent === 'string' ? session.payment_intent : null, r.id);
    if (done.changes === 0) return false;
    await db.audit('booking', r.id, 'paid', `${session.id} ${session.amount_total}`);
    const notes = [];
    if (Number(session.amount_total) !== Number(r.amount_pence)) notes.push(`Stripe took ${YSP.formatPrice(session.amount_total)} but ${YSP.formatPrice(r.amount_pence)} was expected. Please check this payment in Stripe.`);
    if (!r.slot_key && r.session_date) {
      // Paid after the hold ran out. Take the slot back if it is still free.
      const key = YSP.slotKey(r.session_date, r.slot_id);
      const clash = await db.get('SELECT reference FROM bookings WHERE slot_key = ?', key);
      if (clash) notes.push(`This slot was also booked by ${clash.reference} while the payment was going through. Please contact this parent to move or refund their session.`);
      else await db.run('UPDATE bookings SET slot_key = ? WHERE id = ?', key, r.id);
    }
    const v = fromRow(r);
    const toYsp = emails.oneToOneToYsp(v, r.reference, true);
    await notify.toYsp((notes.length ? '⚠ Needs attention — ' : '') + toYsp.subject, (notes.length ? notes.map((n) => `⚠ ${n}`).join('\n') + '\n\n' : '') + toYsp.text, r.parent_email);
    const ack = emails.oneToOneToParent(v, r.reference, true);
    await notify.toParent(r.parent_email, ack.subject, ack.text);
    return true;
  }

  async function onStripeSession(type, session) {
    if (!session || typeof session.id !== 'string') return;
    const r = await db.get('SELECT * FROM bookings WHERE stripe_session_id = ?', session.id);
    if (!r) return;
    if ((type === 'checkout.session.completed' || type === 'checkout.session.async_payment_succeeded') && session.payment_status === 'paid') {
      await markPaid(r, session);
    } else if (type === 'checkout.session.expired' && r.status === 'pending_payment') {
      await update(r.id, { status: 'expired', slot_key: null, hold_until: null }, 'checkout_expired');
    }
  }

  /** Process a verified Stripe webhook event for a 1:1 booking at most once. */
  async function handleStripeWebhook(ev) {
    if (!ev || typeof ev.id !== 'string') return { processed: 0 };
    const ins = await db.run('INSERT INTO stripe_events (stripe_event_id, type) VALUES (?, ?) ON CONFLICT (stripe_event_id) DO NOTHING', ev.id, ev.type || null);
    if (ins.changes === 0) return { duplicate: true };
    try {
      if (/^checkout\.session\./.test(ev.type || '')) await onStripeSession(ev.type, ev.data && ev.data.object);
    } catch (err) {
      // Let Stripe retry this event later.
      await db.run('DELETE FROM stripe_events WHERE stripe_event_id = ?', ev.id);
      throw err;
    }
    return { processed: 1 };
  }

  /** For the page the parent lands on after Stripe. Confirms with Stripe if the webhook hasn't arrived yet. */
  async function confirmWithStripe(r) {
    if (r.status !== 'pending_payment' || !r.stripe_session_id || !stripe) return r;
    try {
      const session = await stripe.getCheckoutSession(r.stripe_session_id);
      if (session.payment_status === 'paid') { await markPaid(r, session); return byId(r.id); }
    } catch (err) { log.error(`[bookings] could not check ${r.reference} with Stripe: ${err.message}`); }
    return r;
  }

  async function publicStatus(token) {
    let r = await byToken(token);
    if (!r || isBlock(r)) return null; // blocks have their own page
    r = await confirmWithStripe(r);
    const v = fromRow(r);
    const when = `${YSP.formatDate(r.session_date)}, ${v.slot.time}`;
    const block = r.sessions > 1;
    const text = {
      paid: ['Booking Confirmed', `Thanks — we've received your payment of ${YSP.formatPrice(r.amount_pence)}. ${block ? `Your first session is ${when}. We'll be in touch to arrange the other ${r.sessions - 1}.` : `Your session is ${when}.`} A confirmation email is on its way.`],
      pending_payment: ['Payment Not Completed', 'We haven\'t received your card payment yet, so this session isn\'t booked. If you\'ve just paid, refresh this page in a minute.'],
      requested: ['Request Received', 'We\'ve received your booking request. No payment has been taken. We\'ll contact you to confirm.'],
      expired: ['Booking Not Completed', 'This booking wasn\'t paid for in time, so the slot has been released. No payment has been taken. Please book again.'],
      cancelled: ['Booking Cancelled', 'This booking has been cancelled. Please contact us if you have any questions.']
    }[r.status] || ['Booking Received', 'We\'ve received your booking and will be in touch.'];
    return { reference: r.reference, status: r.status, headline: text[0], message: text[1], product: v.product.name, when, venue: YSP.venue.short };
  }

  /** For the parent's private "my sessions" page: what's left in their block and what they've booked. No contact details. */
  async function blockStatus(token) {
    let r = await byToken(token);
    if (!r || !isBlock(r)) return null;
    r = await confirmWithStripe(r);
    const today = YSP.ukToday(now());
    const rows = await db.all("SELECT slot_id, session_date FROM bookings WHERE block_id = ? AND status <> 'cancelled' ORDER BY session_date, slot_id", r.id);
    const product = YSP.getOneToOneProduct(r.product_id) || { name: `Block of ${r.sessions} 1:1 Sessions` };
    const left = Math.max(0, r.sessions - rows.length);
    const text = {
      paid: left > 0 ? ['Book Your Sessions', `You have ${left} of ${r.sessions} sessions left to book. Choose a day, time and date below. There's no need to book them all now.`]
        : ['All Sessions Booked', `You've booked all ${r.sessions} sessions in this block.`],
      pending_payment: ['Payment Not Completed', 'We haven\'t received your card payment yet. If you\'ve just paid, refresh this page in a minute.'],
      requested: ['Waiting for Payment', 'We\'ve received your request. No payment has been taken. Once payment is arranged with YSP you\'ll be able to book your sessions here.'],
      expired: ['Payment Not Completed', 'This block wasn\'t paid for in time. No payment has been taken. Please book again.'],
      cancelled: ['Block Cancelled', 'This block has been cancelled. Please contact us if you have any questions.']
    }[r.status] || ['1:1 Sessions', 'Please contact us about this booking.'];
    return {
      reference: r.reference, status: r.status, headline: text[0], message: text[1], product: product.name,
      child: String(r.child_name).split(' ')[0], total: r.sessions, left, canBook: r.status === 'paid' && left > 0, venue: YSP.venue.short,
      sessions: rows.map((s) => ({ date: s.session_date, when: `${YSP.formatDate(s.session_date)}, ${(YSP.getOneToOneSlot(s.slot_id) || { time: s.slot_id }).time}`, past: s.session_date < today }))
    };
  }

  /** Book one session out of a paid block. v: { slot, sessionDate } */
  async function bookFromBlock(token, v) {
    const r = await byToken(token);
    if (!r || !isBlock(r)) throw Object.assign(new Error('We couldn\'t find this block of sessions.'), { status: 404 });
    if (r.status !== 'paid') throw Object.assign(new Error('This block hasn\'t been paid for yet, so sessions can\'t be booked.'), { status: 409, code: 'not_paid' });
    const none = () => Object.assign(new Error('You\'ve already booked every session in this block.'), { status: 409, code: 'no_sessions_left' });
    if (await usedFromBlock(r.id) >= r.sessions) throw none();
    await releaseStale();
    const ins = await db.run(`INSERT INTO bookings (reference, public_token, product_id, sessions, amount_pence, slot_id, session_date, slot_key, block_id,
      parent_name, parent_email, parent_phone, child_name, child_age, notes, emergency_name, emergency_phone, medical_info,
      consent_participation, consent_medical, consent_photo, marketing_consent, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (slot_key) DO NOTHING RETURNING id`,
      newReference(), crypto.randomBytes(18).toString('base64url'), r.product_id, 1, 0, v.slot.id, v.sessionDate, YSP.slotKey(v.sessionDate, v.slot.id), r.id,
      r.parent_name, r.parent_email, r.parent_phone, r.child_name, r.child_age, r.notes, r.emergency_name, r.emergency_phone, r.medical_info,
      r.consent_participation, r.consent_medical, r.consent_photo, 0, 'booked');
    if (!ins.rows.length) {
      throw Object.assign(new Error(`Sorry — ${YSP.formatDate(v.sessionDate)}, ${v.slot.time} has just been booked by someone else. Please choose another date or time.`), { status: 409, code: 'slot_taken' });
    }
    const id = Number(ins.rows[0].id);
    const used = await usedFromBlock(r.id);
    if (used > r.sessions) {
      // Two bookings sent at the same moment for the last session: undo this one.
      await update(id, { status: 'cancelled', slot_key: null }, 'over_block_size');
      throw none();
    }
    await db.audit('booking', id, 'booked_from_block', r.reference);
    const left = r.sessions - used;
    const d = { ...fromRow(r), slot: v.slot, sessionDate: v.sessionDate };
    const toYsp = emails.blockSessionToYsp(d, r.reference, left);
    await notify.toYsp(toYsp.subject, toYsp.text, r.parent_email);
    const ack = emails.blockSessionToParent(d, r.reference, left, manageUrl(r));
    await notify.toParent(r.parent_email, ack.subject, ack.text);
    return { left, when: `${YSP.formatDate(v.sessionDate)}, ${v.slot.time}` };
  }

  /** Admin: cancel a booking and free its slot. This does NOT refund the card payment. A session from a block goes back into the block. */
  async function cancel(id) {
    const r = await byId(id);
    if (!r) throw Object.assign(new Error('Booking not found'), { status: 404 });
    await update(id, { status: 'cancelled', slot_key: null, hold_until: null }, 'cancelled_by_admin');
    return { wasPaid: r.status === 'paid' };
  }

  /** Admin: a request that was paid for outside the website (cash, bank transfer). Emails the parent their confirmation — for a block, the link to book sessions. */
  async function markPaidByAdmin(id) {
    const r = await byId(id);
    if (!r) throw Object.assign(new Error('Booking not found'), { status: 404 });
    if (r.status !== 'requested') throw Object.assign(new Error('Only a booking request can be marked as paid.'), { status: 409 });
    await update(id, { status: 'paid', paid_at: now().toISOString() }, 'marked_paid_by_admin');
    const ack = emails.oneToOneToParent(fromRow(r), r.reference, true);
    await notify.toParent(r.parent_email, ack.subject, ack.text);
    return { block: isBlock(r) };
  }

  async function sendLink(r) {
    const left = Math.max(0, r.sessions - await usedFromBlock(r.id));
    const m = emails.blockLinkToParent(fromRow(r), r.reference, left, manageUrl(r));
    await db.audit('booking', r.id, 'link_resent');
    return notify.toParent(r.parent_email, m.subject, m.text);
  }

  /** Admin: email a parent the booking link for their paid block again. */
  async function resendLink(id) {
    const r = await byId(id);
    if (!r) throw Object.assign(new Error('Booking not found'), { status: 404 });
    if (!isBlock(r) || r.status !== 'paid') throw Object.assign(new Error('Only a paid block has a booking link.'), { status: 409 });
    return { sent: Boolean(await sendLink(r)) };
  }

  /**
   * A parent who lost their link asks for it by email address. The link only ever goes to the address
   * the block was bought with, and the caller is never told whether that address has a block.
   */
  async function resendLinksTo(email) {
    const rows = await db.all("SELECT * FROM bookings WHERE LOWER(parent_email) = ? AND status = 'paid' AND block_id IS NULL AND sessions > 1 AND session_date = '' ORDER BY id DESC LIMIT 5", String(email).toLowerCase());
    for (const r of rows) await sendLink(r);
  }

  return { book, taken, publicStatus, blockStatus, bookFromBlock, handleStripeWebhook, cancel, markPaidByAdmin, resendLink, resendLinksTo, cardReady };
}

module.exports = { create, KIND };
