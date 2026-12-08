'use strict';
// Plain-text email bodies. Kept in one place so YSP and parents see consistent details.
const YSP = require('../../js/site-data.js');

const yn = (b) => (b ? 'Yes' : 'No');
const venue = () => `${YSP.venue.name}, ${YSP.venue.address}`;
const pounds = (p) => `£${((p || 0) / 100).toFixed(2)}`;
const longDate = (iso) => (iso ? new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '');
function sessionTimes(r) {
  const p = YSP.getProgramme(r.programme_id);
  return String(r.days || '').split(',').filter(Boolean).map((d) => {
    const s = p && p.sessions.find((x) => x.day === d);
    return s ? `${d}s, ${s.time}` : d;
  }).join(' and ');
}

/** Sent once the Direct Debit is set up and an upfront card payment is due. */
function upfrontPaymentRequest(r, m, link, cardReady) {
  return {
    subject: `Complete ${r.child_name}'s YSP membership (${r.reference})`,
    text: [
      `Hi ${r.parent_name},`,
      '',
      `Thanks — ${r.child_name}'s Direct Debit is set up. No money has been taken by Direct Debit yet.`,
      '',
      `To confirm the place, one payment is due for the sessions before your first Direct Debit:`,
      `  ${pounds(r.upfront_pence)} covering ${longDate(r.covered_from)} to ${longDate(r.covered_to)}`,
      '',
      cardReady ? `Pay securely by card here: ${link}` : `We'll contact you shortly to arrange this payment.`,
      '',
      `Membership: ${m ? m.name : r.membership_id} — ${pounds(r.amount_pence)} a month`,
      `First Direct Debit: ${longDate(r.first_collection_date)}, then on the 1st of each month`,
      `Reference: ${r.reference}`,
      '',
      `Questions? Email ${YSP.contact.email}.`,
      '',
      'Youth Sports Pathway'
    ].join('\n')
  };
}

/** Sent when the membership becomes active (Direct Debit set up and any upfront payment confirmed). */
function membershipConfirmed(r, m) {
  const p = YSP.getProgramme(r.programme_id);
  const initial = r.upfront_status === 'paid'
    ? `${pounds(r.upfront_pence)} paid by card, covering ${longDate(r.covered_from)} to ${longDate(r.covered_to)}`
    : 'No upfront payment was needed';
  return {
    subject: `${r.child_name}'s YSP membership is confirmed (${r.reference})`,
    text: [
      `Hi ${r.parent_name},`,
      '',
      `${r.child_name}'s membership is confirmed. We look forward to seeing them!`,
      '',
      `Player: ${r.child_name}`,
      `Programme: ${p ? p.name : r.programme_id}`,
      `Sessions: ${sessionTimes(r)} at ${venue()}`,
      `First session: ${longDate(r.start_date)}`,
      `Membership: ${m ? m.name : r.membership_id} — ${pounds(r.amount_pence)} a month`,
      `Initial payment: ${initial}`,
      `Direct Debit: from ${longDate(r.first_collection_date)}, then on or around the 1st of each month until you cancel`,
      `Monthly amount: ${pounds(r.amount_pence)}. In a month when sessions are cancelled or we are closed and fewer than ${m ? 4 * m.sessionsPerWeek : 4} sessions run, you pay less: only for the sessions that run`,
      `Reference: ${r.reference}`,
      '',
      'Your Direct Debit is collected by GoCardless and protected by the Direct Debit Guarantee. GoCardless will email you before each collection.',
      '',
      `To cancel, email ${YSP.contact.email} at least 14 days before the 1st to stop that month's payment.`,
      '',
      `Questions? Email ${YSP.contact.email}.`,
      '',
      'Youth Sports Pathway'
    ].join('\n')
  };
}


function childBlock(v) {
  return [
    `Child: ${v.childName}, age ${v.childAge}`,
    `Parent/guardian: ${v.parentName}`,
    `Email: ${v.parentEmail}`,
    `Telephone: ${v.parentPhone}`,
    `Emergency contact: ${v.emergencyName}, ${v.emergencyPhone}`,
    `Medical / additional needs: ${v.medicalInfo || 'None given'}`,
    `Other notes: ${v.notes || '-'}`,
    '',
    'CONSENT',
    `Parent/guardian permission to take part: ${yn(v.participationConsent)}`,
    `Emergency first aid / medical treatment: ${yn(v.medicalConsent)}`,
    `Photos and video: ${v.photoConsent === 'yes' ? 'Yes' : 'NO — do not use images of this child'}`,
    `Read privacy information: Yes`,
    `Marketing emails: ${yn(v.marketingConsent)}`
  ].join('\n');
}

function tasterToYsp(v, reference, warnings = []) {
  const p = YSP.getProgramme(v.programmeId);
  const s = p.sessions.find((x) => x.day === v.day);
  const warn = warnings.length
    ? ['⚠ POSSIBLE REPEAT FREE TASTER — please check before confirming:', ...warnings.map((w) => `  • ${w}`), '']
    : [];
  return {
    subject: `${warnings.length ? '⚠ Possible repeat — ' : ''}Free taster booking ${reference}: ${p.name}, ${v.day} ${v.preferredDate}`,
    text: [
      `New free taster booking — ${reference}`,
      '',
      ...warn,
      `Programme: ${p.name} (ages ${p.ages})`,
      `Session: ${v.day} ${v.preferredDate}, ${s ? s.time : ''}`,
      `Venue: ${venue()}`,
      '',
      childBlock(v),
      '',
      'This is a request. Please reply to the parent to confirm the place (replying to this email goes to them).'
    ].join('\n')
  };
}

function tasterToParent(v, reference) {
  const p = YSP.getProgramme(v.programmeId);
  const s = p.sessions.find((x) => x.day === v.day);
  return {
    subject: `Your free taster request (${reference}) — Youth Sports Pathway`,
    text: [
      `Hi ${v.parentName},`,
      '',
      `Thanks for booking a free ${p.name} taster for ${v.childName}.`,
      '',
      `Requested session: ${v.day} ${v.preferredDate}, ${s ? s.time : ''}`,
      `Venue: ${venue()}`,
      `Reference: ${reference}`,
      '',
      "This is a request, not yet a confirmed place. We'll be in touch to confirm. There's nothing to pay for a taster.",
      'Please note: there is one free taster per child.',
      '',
      'If anything changes, just reply to this email.',
      '',
      'Youth Sports Pathway'
    ].join('\n')
  };
}

function registrationToYsp(v, reference, status) {
  return {
    subject: `New membership registration ${reference}: ${v.membership.name}`,
    text: [
      `New membership registration — ${reference}`,
      `Status: ${status.replace(/_/g, ' ')}`,
      '',
      `Membership: ${v.membership.name} — £${v.membership.amountPence / 100}/month`,
      `Session day(s): ${v.days.join(' and ')}`,
      `Venue: ${venue()}`,
      v.startDate ? `Requested start date: ${longDate(v.startDate)}` : null,
      v.childDob ? `Child's date of birth: ${v.childDob}` : null,
      `Already pays YSP by Direct Debit: ${yn(v.existingDirectDebit)}`,
      '',
      childBlock(v),
      '',
      'No payment has been taken. Reply to this email to contact the parent.'
    ].filter((l) => l !== null).join('\n')
  };
}

function registrationToParent(v, reference, message) {
  return {
    subject: `Your YSP membership registration (${reference})`,
    text: [
      `Hi ${v.parentName},`,
      '',
      message,
      '',
      `Membership: ${v.membership.name} — £${v.membership.amountPence / 100}/month`,
      `Session day(s): ${v.days.join(' and ')}`,
      `Venue: ${venue()}`,
      `Reference: ${reference}`,
      '',
      'No payment has been taken.',
      '',
      'Youth Sports Pathway'
    ].join('\n')
  };
}

function oneToOneLines(v) {
  const block = v.product.sessions > 1;
  // A block with no date: paid for up front, each session booked later by the parent.
  if (block && !v.sessionDate) {
    return [
      `Booking: ${v.product.name} — ${YSP.formatPrice(v.product.amountPence)}`,
      `Sessions: ${v.product.sessions}, each one booked by the parent when it suits them`,
      `Venue: ${venue()}`
    ];
  }
  return [
    `Booking: ${v.product.name} — ${YSP.formatPrice(v.product.amountPence)}`,
    `${block ? 'First session' : 'Session'}: ${YSP.formatDate(v.sessionDate)}, ${v.slot.time}`,
    ...(block ? [`Remaining ${v.product.sessions - 1} sessions: to be arranged between YSP and the parent`] : []),
    `Venue: ${venue()}`
  ];
}

/** paid: true once Stripe has confirmed the card payment; false for a request with no online payment. */
function oneToOneToYsp(v, reference, paid) {
  return {
    subject: `${paid ? 'PAID' : 'Request'} — 1:1 booking ${reference}: ${v.sessionDate ? `${v.sessionDate} ${v.slot.time}` : v.product.name}`,
    text: [
      `${paid ? 'Paid 1:1 booking' : '1:1 booking request (not paid)'} — ${reference}`,
      '',
      ...oneToOneLines(v),
      '',
      childBlock(v),
      '',
      paid ? 'Paid by card through Stripe. Reply to this email to contact the parent.'
        : v.sessionDate ? 'Online card payment is not switched on, so NO payment has been taken. Please reply to the parent to confirm the session and arrange payment.'
          : 'Online card payment is not switched on, so NO payment has been taken. Please reply to the parent to arrange payment. Then either press "Mark as paid" on the admin page, which emails them a link to book their own sessions, or agree the dates with them by email.'
    ].join('\n')
  };
}

/** A session booked (or cancelled by YSP) out of a pre-paid block. v: { slot, sessionDate, parentName, childName }, left: sessions still to book. */
function blockSessionToYsp(v, blockReference, left) {
  return {
    subject: `1:1 session booked from block ${blockReference}: ${v.sessionDate} ${v.slot.time}`,
    text: [
      `${v.childName} — ${YSP.formatDate(v.sessionDate)}, ${v.slot.time}`,
      `Venue: ${venue()}`,
      `Block: ${blockReference} (already paid). Sessions left to book: ${left}`,
      '',
      childBlock(v),
      '',
      'Reply to this email to contact the parent.'
    ].join('\n')
  };
}

function blockSessionToParent(v, blockReference, left, manageUrl) {
  return {
    subject: `1:1 session booked: ${YSP.formatDate(v.sessionDate)} — Youth Sports Pathway`,
    text: [
      `Hi ${v.parentName},`,
      '',
      `${v.childName}'s 1:1 session is booked:`,
      '',
      `${YSP.formatDate(v.sessionDate)}, ${v.slot.time}`,
      `Venue: ${venue()}`,
      '',
      left > 0 ? `You have ${left} ${left === 1 ? 'session' : 'sessions'} left to book. Book the next one whenever you like:\n${manageUrl}`
        : `That was the last session in your block (${blockReference}). You can see all your sessions here:\n${manageUrl}`,
      '',
      'Need to change this session? Just reply to this email.',
      '',
      'Youth Sports Pathway'
    ].join('\n')
  };
}

function oneToOneToParent(v, reference, paid) {
  const flexible = v.product.sessions > 1 && !v.sessionDate;
  return {
    subject: `Your 1:1 ${paid ? 'booking' : 'booking request'} (${reference}) — Youth Sports Pathway`,
    text: [
      `Hi ${v.parentName},`,
      '',
      !flexible ? (paid ? `Thanks — ${v.childName}'s 1:1 is booked and we've received your payment of ${YSP.formatPrice(v.product.amountPence)}.`
        : `Thanks — we've received your 1:1 booking request for ${v.childName}. No payment has been taken. We'll contact you to confirm the session and arrange payment.`)
        : paid ? `Thanks — we've received your payment of ${YSP.formatPrice(v.product.amountPence)} for ${v.childName}'s 1:1 sessions.`
          : `Thanks — we've received your request for a block of 1:1 sessions for ${v.childName}. No payment has been taken. We'll contact you to arrange payment and get your sessions booked.`,
      '',
      ...oneToOneLines(v).map((l) => l.replace('between YSP and the parent', 'with you directly').replace('booked by the parent when it suits them', 'booked by you whenever it suits you')),
      `Reference: ${reference}`,
      '',
      ...(flexible && paid && v.manageUrl ? ['Book each session here, whenever you like:', v.manageUrl, 'Keep this link private — anyone who has it can use your sessions.', ''] : []),
      'If anything changes, just reply to this email.',
      '',
      'Youth Sports Pathway'
    ].join('\n')
  };
}

/** The private booking link for a paid block, sent again because the parent lost it. */
function blockLinkToParent(v, reference, left, manageUrl) {
  return {
    subject: `Your link to book ${v.childName}'s 1:1 sessions — Youth Sports Pathway`,
    text: [
      `Hi ${v.parentName},`,
      '',
      `Here is your link to book ${v.childName}'s 1:1 sessions (${v.product.name}, reference ${reference}).`,
      left > 0 ? `You have ${left} ${left === 1 ? 'session' : 'sessions'} left to book.` : 'All the sessions in this block have been booked. The link shows when they are.',
      '',
      manageUrl,
      '',
      'Keep this link private — anyone who has it can use your sessions.',
      'If you didn\'t ask for this email, you can ignore it.',
      '',
      'Youth Sports Pathway'
    ].join('\n')
  };
}

function enquiryToYsp(v, reference) {
  return {
    subject: `Website enquiry ${reference}: ${v.type}`,
    text: [
      `New ${v.type} enquiry — ${reference}`,
      '',
      `From: ${v.firstName} ${v.lastName}`.trim(),
      `Email: ${v.email}`,
      `Telephone: ${v.phone || '-'}`,
      `Marketing emails: ${yn(v.marketingConsent)}`,
      '',
      v.message
    ].join('\n')
  };
}

const sessionLine = (o) => `${longDate(o.date)}, ${o.time} (${o.programme})`;

/**
 * Sent from the admin page to a member who loses a session in a month. `st` is makeups.status():
 * { childName, monthLabel, lost, options, amounts, fullPricePence, replyBy }.
 */
function closureOffer(r, st, link) {
  const lost = st.lost.map((l) => `  - ${longDate(l.date)}`);
  const n = st.lost.length;
  const reduced = st.amounts[0];
  const lines = [
    `Hi ${r.parent_name},`,
    '',
    `${n === 1 ? 'One' : n} of ${st.childName}'s sessions in ${st.monthLabel} ${n === 1 ? 'is' : 'are'} not running:`,
    ...lost,
    ''
  ];
  if (st.options.length) {
    lines.push(
      `You have two choices for ${n === 1 ? 'it' : 'each one'}:`,
      '',
      `1. Come to another session in ${st.monthLabel} instead. You can pick from any of our Grassroots or Development sessions that month.`,
      `2. Do nothing. ${st.childName} misses ${n === 1 ? 'that session' : 'those sessions'} and your ${st.monthLabel} Direct Debit is reduced to ${pounds(reduced)} (normally ${pounds(st.fullPricePence)}).`,
      '',
      `Choose here by ${longDate(st.replyBy)}:`,
      link,
      '',
      'Each session you swap is charged as normal, so your payment only drops for sessions you don\'t replace. The page shows the exact amount before you confirm. If we don\'t hear from you, we\'ll apply the reduced payment.'
    );
  } else {
    lines.push(
      reduced < st.fullPricePence
        ? `There is no other session available to swap to that month, so your ${st.monthLabel} Direct Debit is reduced to ${pounds(reduced)} (normally ${pounds(st.fullPricePence)}). You don't need to do anything.`
        : `Your ${st.monthLabel} Direct Debit stays at ${pounds(reduced)}, because ${st.childName} still has a full month of sessions. You don't need to do anything.`
    );
  }
  lines.push('', `Reference: ${r.reference}`, `Questions? Email ${YSP.contact.email}.`, '', 'Youth Sports Pathway');
  return { subject: `${st.childName}'s ${st.monthLabel} sessions: ${n === 1 ? 'one is' : 'some are'} not running`, text: lines.join('\n') };
}

/** Sent when a parent saves their make-up choices. `taken` is the list of sessions they chose (may be empty). */
function makeupConfirmed(r, st, taken, amountPence, link) {
  return {
    subject: `${st.childName}'s ${st.monthLabel} sessions are confirmed`,
    text: [
      `Hi ${r.parent_name},`,
      '',
      taken.length
        ? `Thanks. In place of the cancelled session${taken.length === 1 ? '' : 's'}, ${st.childName} is booked in for:`
        : `Thanks. ${st.childName} won't take a replacement session in ${st.monthLabel}.`,
      ...taken.map((o) => `  - ${sessionLine(o)}`),
      '',
      `Your ${st.monthLabel} Direct Debit will be ${pounds(amountPence)}${amountPence < st.fullPricePence ? ` (normally ${pounds(st.fullPricePence)})` : ''}.`,
      '',
      `Venue: ${venue()}`,
      `You can change this until ${longDate(st.replyBy)}: ${link}`,
      '',
      `Reference: ${r.reference}`,
      `Questions? Email ${YSP.contact.email}.`,
      '',
      'Youth Sports Pathway'
    ].join('\n')
  };
}

module.exports = { longDate, closureOffer, makeupConfirmed, tasterToYsp, tasterToParent, registrationToYsp, registrationToParent, enquiryToYsp, upfrontPaymentRequest, membershipConfirmed, oneToOneToYsp, oneToOneToParent, blockSessionToYsp, blockSessionToParent, blockLinkToParent };
