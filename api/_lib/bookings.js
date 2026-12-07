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
      slot: YSP.getOneToOneSlot(r.slot_id) || { id: r.slot_id, day: '', time: r.slot_id },
      sessionDate: r.session_date,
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
    const key = YSP.slotKey(v.sessionDate, v.slot.id);
    const card = cardReady();
    const status = card ? 'pending_payment' : 'requested';
    const holdUntil = card ? new Date(now().getTime() + HOLD_MINUTES * 60000).toISOString() : null;
    const ins = await db.run(`INSERT INTO bookings (reference, public_token, product_id, sessions, amount_pence, slot_id, session_date, slot_key, hold_until,
      parent_name, parent_email, parent_phone, child_name, child_age, notes, emergency_name, emergency_phone, medical_info,
      consent_participation, consent_medical, consent_photo, marketing_consent, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (slot_key) DO NOTHING RETURNING id`,
      reference, token, v.product.id, v.product.sessions, v.product.amountPence, v.slot.id, v.sessionDate, key, holdUntil,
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
      return { status, reference, message: 'Thanks — we\'ve received your 1:1 booking request. No payment has been taken. We\'ll contact you to confirm the session and arrange payment.' };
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
            product_data: { name: `YSP ${v.product.name}`, description: `${v.product.sessions > 1 ? 'First session: ' : ''}${YSP.formatDate(v.sessionDate)}, ${v.slot.time}` }
          }
        }],
        customer_email: v.parentEmail,
        client_reference_id: reference,
        metadata,
        payment_intent_data: { metadata, description: `YSP ${reference} 1:1 coaching` },
        success_url: `${config.publicBaseUrl}/booking-complete.html?ref=${token}`,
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
    if (!r.slot_key) {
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
  async function publicStatus(token) {
    let r = await byToken(token);
    if (!r) return null;
    if (r.status === 'pending_payment' && r.stripe_session_id && stripe) {
      try {
        const session = await stripe.getCheckoutSession(r.stripe_session_id);
        if (session.payment_status === 'paid') { await markPaid(r, session); r = await byId(r.id); }
      } catch (err) { log.error(`[bookings] could not check ${r.reference} with Stripe: ${err.message}`); }
    }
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

  /** Admin: cancel a booking and free its slot. This does NOT refund the card payment. */
  async function cancel(id) {
    const r = await byId(id);
    if (!r) throw Object.assign(new Error('Booking not found'), { status: 404 });
    await update(id, { status: 'cancelled', slot_key: null, hold_until: null }, 'cancelled_by_admin');
    return { wasPaid: r.status === 'paid' };
  }

  return { book, taken, publicStatus, handleStripeWebhook, cancel, cardReady };
}

module.exports = { create, KIND };
