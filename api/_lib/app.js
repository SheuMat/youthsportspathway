'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const validate = require('./validate');
const gocardless = require('./gocardless');
const stripeMod = require('./stripe');
const billingMod = require('./billing');
const monthlyMod = require('./monthly-collection');
const makeupsMod = require('./makeups');
const bookingsMod = require('./bookings');
const notifyMod = require('./notify');
const dbMod = require('./db');
const emails = require('./emails');
const settingsMod = require('./settings');
const adminAuthMod = require('./admin-auth');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml'
};
const PUBLIC_DIRS = ['css', 'js', 'assets'];
const ROOT_FILES = ['robots.txt', 'sitemap.xml'];
const MAX_BODY = 32 * 1024;
const MAX_WEBHOOK_BODY = 512 * 1024;
const TEST_PAYMENT_KIND = 'admin_test';
const TEST_PAYMENT_PENCE = 100;

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
};

function createApp({ config, db, gc, stripe, notify, log = console, now = () => new Date() }) {
  // db === null means "email-only" mode: submissions are emailed but not stored.
  if (db === undefined) db = dbMod.open(config.databaseUrl || config.databasePath);
  notify = notify || notifyMod.create(config.email, log);
  if (gc === undefined) gc = config.gocardless.enabled && db ? gocardless.client(config.gocardless) : null;
  if (stripe === undefined) stripe = config.stripe && config.stripe.enabled && db ? stripeMod.client(config.stripe) : null;
  const monthly = db ? monthlyMod.create({ db, gc, notify, log, now }) : null;
  const makeups = db ? makeupsMod.create({ db, config, monthly, notify, now }) : null;
  const billing = db ? billingMod.create({ db, config, gc, stripe, monthly, notify, log, now }) : null;
  const bookings = db ? bookingsMod.create({ db, config, stripe, notify, log, now }) : null;
  const emailOnly = !db;
  const settings = settingsMod.create(db, { now: () => now().getTime() });
  const adminAuth = db ? adminAuthMod.create({ db, config, now }) : null;
  const UNAVAILABLE = 'We couldn\'t send your form just now. Please try again, or email ' + validate.YSP.contact.email + '.';
  const hits = new Map();

  function send(res, status, body, headers = {}) {
    const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
    res.writeHead(status, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', ...(isJson ? { 'Content-Type': 'application/json; charset=utf-8' } : {}), ...headers });
    res.end(isJson ? JSON.stringify(body) : body);
  }
  function readBody(req, limit) {
    // Some hosts hand over an already-buffered body.
    const pre = req.rawBody;
    if (Buffer.isBuffer(pre) || typeof pre === 'string') {
      const buf = Buffer.isBuffer(pre) ? pre : Buffer.from(pre);
      if (buf.length > limit) return Promise.reject(Object.assign(new Error('Request too large'), { status: 413 }));
      return Promise.resolve(buf);
    }
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }
  async function readJson(req) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw Object.assign(new Error('Expected JSON'), { status: 415 });
    const raw = await readBody(req, MAX_BODY);
    try { return JSON.parse(raw.toString('utf8') || '{}'); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
  }
  function rateLimited(req, bucket, max = 10, windowMs = 10 * 60 * 1000) {
    const ip = req.socket.remoteAddress || 'unknown';
    const key = `${bucket}:${ip}`; const t = now().getTime();
    const list = (hits.get(key) || []).filter((x) => t - x < windowMs);
    list.push(t); hits.set(key, list);
    if (hits.size > 5000) hits.clear();
    return list.length > max;
  }
  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try { return new URL(origin).host === req.headers.host || origin === config.publicBaseUrl; } catch { return false; }
  }
  // Legacy shared token: accepted only until the first admin account (with two-step verification) exists.
  function tokenAdmin(req) {
    if (!config.adminToken) return false;
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m) return false;
    const a = crypto.createHash('sha256').update(m[1]).digest();
    const b = crypto.createHash('sha256').update(config.adminToken).digest();
    return crypto.timingSafeEqual(a, b);
  }
  function invalid(res, c) { return send(res, 422, { error: c.message, fields: c.fields }); }

  // ── Public API ──
  async function postEnquiry(req, res) {
    const b = await readJson(req);
    if (b.website) return send(res, 200, { ok: true, reference: 'YSPE-OK' }); // honeypot
    const { c, v } = validate.enquiry(b);
    if (!c.ok) return invalid(res, c);
    const reference = billingMod.newReference('YSPE');
    if (db) {
      await db.run('INSERT INTO enquiries (reference, type, first_name, last_name, email, phone, message, marketing_consent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        reference, v.type, v.firstName, v.lastName, v.email, v.phone, v.message, v.marketingConsent ? 1 : 0);
    }
    const m = emails.enquiryToYsp(v, reference);
    const delivered = await notify.toYsp(m.subject, m.text, v.email);
    if (emailOnly && !delivered) return send(res, 503, { error: UNAVAILABLE });
    send(res, 201, { ok: true, reference });
  }

  async function postTaster(req, res) {
    const b = await readJson(req);
    if (b.website) return send(res, 200, { ok: true, reference: 'YSPT-OK' });
    const { c, v } = validate.taster(b, now().toISOString().slice(0, 10));
    if (!c.ok) return invalid(res, c);
    const reference = billingMod.newReference('YSPT');
    const warnings = [];
    if (db) {
      // One free taster per child. Exact repeat (same child + same parent email or phone) is refused;
      // looser matches are allowed but flagged to YSP. Declined requests don't count.
      const cKey = validate.childKey(v.childName);
      const pKey = validate.phoneKey(v.parentPhone);
      const email = v.parentEmail.toLowerCase();
      const exact = await db.get(`SELECT reference FROM tasters WHERE child_key = ? AND (lower(parent_email) = ? OR parent_phone_key = ?)
        AND status <> 'declined' ORDER BY id LIMIT 1`, cKey, email, pKey);
      if (exact) {
        return send(res, 409, {
          error: `Our records show ${v.childName} has already booked a free taster (reference ${exact.reference}). There's one free taster per child — you can join as a member below, or contact us if you think this is a mistake.`,
          code: 'taster_already_used', reference: exact.reference
        });
      }
      const similar = await db.all(`SELECT reference, child_name, child_age, parent_email, preferred_date, status FROM tasters
        WHERE status <> 'declined' AND (lower(parent_email) = ? OR parent_phone_key = ? OR (child_key = ? AND child_age BETWEEN ? AND ?))
        ORDER BY id DESC LIMIT 10`, email, pKey, cKey, v.childAge - 1, v.childAge + 1);
      for (const s of similar) {
        const sameChild = validate.childKey(s.child_name) === cKey;
        warnings.push(sameChild
          ? `Same child name and age as ${s.reference} (${s.child_name}, ${s.child_age}, booked by ${s.parent_email} for ${s.preferred_date}, ${s.status}) but different contact details.`
          : `Same parent email or phone as ${s.reference} (${s.child_name}, ${s.child_age}, ${s.preferred_date}, ${s.status}) — possibly a sibling.`);
      }
      const member = await db.get(`SELECT reference, membership_id, registration_status FROM registrations
        WHERE lower(parent_email) = ? AND lower(child_name) = lower(?) AND registration_status NOT IN ('rejected', 'cancelled') LIMIT 1`, email, v.childName);
      if (member) warnings.push(`This child already has a membership registration (${member.reference}, ${member.membership_id}, ${member.registration_status.replace(/_/g, ' ')}).`);

      const r = await db.run(`INSERT INTO tasters (reference, programme_id, day, preferred_date, parent_name, parent_email, parent_phone, child_name, child_age, notes, marketing_consent,
        emergency_name, emergency_phone, medical_info, consent_participation, consent_medical, consent_photo, child_key, parent_phone_key, repeat_flag)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`, reference, v.programmeId, v.day, v.preferredDate, v.parentName, v.parentEmail, v.parentPhone, v.childName, v.childAge, v.notes, v.marketingConsent ? 1 : 0,
        v.emergencyName, v.emergencyPhone, v.medicalInfo, 1, 1, v.photoConsent, cKey, pKey, warnings.length ? warnings.join(' | ') : null);
      await db.audit('taster', Number(r.rows[0].id), 'created', warnings.length ? 'requested (possible repeat)' : 'requested');
    }
    const toYsp = emails.tasterToYsp(v, reference, warnings);
    const delivered = await notify.toYsp(toYsp.subject, toYsp.text, v.parentEmail);
    if (emailOnly && !delivered) return send(res, 503, { error: UNAVAILABLE });
    const ack = emails.tasterToParent(v, reference);
    await notify.toParent(v.parentEmail, ack.subject, ack.text);
    send(res, 201, { ok: true, reference, status: 'requested' });
  }

  async function postRegistration(req, res) {
    const b = await readJson(req);
    if (b.website) return send(res, 200, { ok: true, reference: 'YSPM-OK', message: 'Thanks.' });
    const { c, v } = validate.registration(b, now().toISOString().slice(0, 10));
    if (!c.ok) return invalid(res, c);
    if (billing) {
      const out = await billing.register(v);
      return send(res, 201, { ok: true, ...out });
    }
    // Email-only: no Direct Debit without a database to track it.
    const reference = billingMod.newReference('YSPM');
    const message = v.existingDirectDebit
      ? "Thanks — we've received your registration. As you already pay YSP by Direct Debit, we'll review your existing arrangement rather than setting up a second one."
      : v.programme.paidRegistrationOpen
        ? "Thanks — we've received your registration. We'll email you a secure GoCardless link to set up your monthly Direct Debit."
        : `Thanks — we've received your registration for ${v.programme.name}. Places are being finalised, and we'll contact you to confirm before any Direct Debit is set up.`;
    const status = v.programme.paidRegistrationOpen ? (v.existingDirectDebit ? 'existing_customer_review' : 'submitted') : 'awaiting_operational_approval';
    const toYsp = emails.registrationToYsp(v, reference, status);
    const delivered = await notify.toYsp(toYsp.subject, toYsp.text, v.parentEmail);
    if (!delivered) return send(res, 503, { error: UNAVAILABLE });
    const ack = emails.registrationToParent(v, reference, message);
    await notify.toParent(v.parentEmail, ack.subject, ack.text);
    send(res, 201, { ok: true, status, reference, message });
  }

  async function postStripeWebhook(req, res) {
    if (!billing || !stripe) return send(res, 503, { error: 'Card payments not configured' });
    if (!config.stripe.webhookSecret) return send(res, 503, { error: 'Webhooks not configured' });
    const raw = await readBody(req, MAX_WEBHOOK_BODY);
    if (!stripeMod.verifySignature(raw, req.headers['stripe-signature'], config.stripe.webhookSecret, Math.floor(now().getTime() / 1000))) {
      return send(res, 400, { error: 'Invalid signature' });
    }
    let ev;
    try { ev = JSON.parse(raw.toString('utf8')); } catch { return send(res, 400, { error: 'Invalid JSON' }); }
    // 1:1 bookings and admin test payments label their Stripe objects; everything else is a membership payment.
    const obj = ev && ev.data && ev.data.object;
    if (obj && obj.metadata && obj.metadata.ysp_kind === TEST_PAYMENT_KIND) return send(res, 200, await onTestPayment(ev));
    if (obj && obj.metadata && obj.metadata.ysp_kind === bookingsMod.KIND) return send(res, 200, await bookings.handleStripeWebhook(ev));
    send(res, 200, await billing.handleStripeWebhook(ev));
  }

  // ── Admin card payment test ──
  // A £1 payment an admin makes with their own card, to prove the live key and the webhook both work.
  // It is not linked to any booking or member; refund it in the Stripe dashboard afterwards.
  async function createTestPayment(user) {
    if (!stripe || !config.stripe.webhookConfigured) throw Object.assign(new Error('Card payments are not switched on.'), { status: 503, expose: true });
    const metadata = { ysp_kind: TEST_PAYMENT_KIND, ysp_by: user.email };
    let session;
    try {
      session = await stripe.createCheckoutSession({
        mode: 'payment',
        payment_method_types: ['card'],
        line_items: [{ quantity: 1, price_data: { currency: 'gbp', unit_amount: TEST_PAYMENT_PENCE, product_data: { name: 'YSP card payment test', description: 'A £1 test of the website\'s card payments. Refund it in Stripe afterwards.' } } }],
        customer_email: /@/.test(user.email) ? user.email : undefined,
        metadata,
        payment_intent_data: { metadata, description: 'YSP website card payment test' },
        success_url: `${config.publicBaseUrl}/admin.html?testpay=paid`,
        cancel_url: `${config.publicBaseUrl}/admin.html?testpay=cancelled`,
        expires_at: Math.floor(now().getTime() / 1000) + 30 * 60
      }, `ysp-test-${now().getTime()}-${crypto.randomBytes(4).toString('hex')}`);
    } catch (err) {
      log.error(`[test payment] Stripe error: ${err.message}`);
      throw Object.assign(new Error(`Stripe refused the test payment: ${err.message}`), { status: 502, expose: true });
    }
    await db.audit('test_payment', null, 'checkout_created', `${user.email} ${session.id}`);
    return { checkoutUrl: session.url, mode: config.stripe.mode };
  }

  async function onTestPayment(ev) {
    const s = ev.data.object;
    const paid = (ev.type === 'checkout.session.completed' || ev.type === 'checkout.session.async_payment_succeeded') && s.payment_status === 'paid';
    if (!paid) return { ok: true, test: true, ignored: ev.type };
    const amount = `£${((s.amount_total || TEST_PAYMENT_PENCE) / 100).toFixed(2)}`;
    await db.audit('test_payment', null, 'paid', `${s.metadata.ysp_by || ''} ${s.id}`);
    await notify.toYsp(`Card payment test: ${amount} received`, [
      `The website's ${config.stripe.mode === 'live' ? 'LIVE' : 'test-mode'} card payments are working: Stripe took ${amount} and told the website about it.`,
      '',
      `Started by: ${s.metadata.ysp_by || 'an admin'}`,
      `Stripe checkout: ${s.id}`,
      '',
      'This was only a test, so refund it: Stripe dashboard > Payments > find the payment "YSP website card payment test" > Refund.'
    ].join('\n'));
    return { ok: true, test: true, paid: true };
  }

  // ── 1:1 coaching ──
  async function postOneToOne(req, res) {
    const b = await readJson(req);
    if (b.website) return send(res, 200, { ok: true, reference: 'YSP1-OK', message: 'Thanks.' });
    const { c, v } = validate.oneToOne(b, validate.YSP.ukToday(now()));
    if (!c.ok) return invalid(res, c);
    if (bookings) {
      const out = await bookings.book(v);
      return send(res, 201, { ok: true, ...out });
    }
    // Email-only: nothing is stored, so the slot can't be held and no card payment is taken.
    const reference = billingMod.newReference('YSP1');
    const toYsp = emails.oneToOneToYsp(v, reference, false);
    const delivered = await notify.toYsp(toYsp.subject, toYsp.text, v.parentEmail);
    if (!delivered) return send(res, 503, { error: UNAVAILABLE });
    const ack = emails.oneToOneToParent(v, reference, false);
    await notify.toParent(v.parentEmail, ack.subject, ack.text);
    send(res, 201, { ok: true, status: 'requested', reference, message: 'Thanks — we\'ve received your 1:1 booking request. No payment has been taken. We\'ll contact you to confirm the session and arrange payment.' });
  }
  async function oneToOneRoutes(req, res, url) {
    if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
    if (url.pathname === '/api/one-to-one/availability') {
      // What the booking form needs: which slots are gone, and whether card payment is on. Holds no personal data.
      return send(res, 200, { today: validate.YSP.ukToday(now()), taken: bookings ? await bookings.taken() : [], cardPayments: Boolean(bookings && bookings.cardReady()) });
    }
    const ref = String(url.searchParams.get('ref') || '').slice(0, 64);
    const st = !bookings ? null : url.pathname === '/api/one-to-one/block' ? await bookings.blockStatus(ref) : await bookings.publicStatus(ref);
    return st ? send(res, 200, st) : send(res, 404, { error: 'Not found' });
  }
  /** A parent who lost their booking link asks for it again. The answer is the same whether or not the address is known. */
  async function postBlockResend(req, res) {
    const b = await readJson(req);
    const email = validate.str(b.email, 200).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 422, { error: 'Please enter the email address you booked with.', fields: { email: 'Please enter a valid email address.' } });
    if (bookings && !b.website) await bookings.resendLinksTo(email);
    send(res, 200, { ok: true, message: 'Thanks. If that address has a paid block of 1:1 sessions, we\'ve just emailed the booking link to it. Please check your inbox and junk folder.' });
  }
  /** A parent books one session out of a block they have already paid for. The private link (`ref`) is their proof. */
  async function postBlockSession(req, res) {
    const b = await readJson(req);
    if (!bookings) return send(res, 404, { error: 'Not found' });
    const { c, v } = validate.blockSession(b, validate.YSP.ukToday(now()));
    if (!c.ok) return invalid(res, c);
    const out = await bookings.bookFromBlock(String(b.ref || '').slice(0, 64), v);
    send(res, 201, { ok: true, ...out });
  }

  /** A member's private link from the "sessions not running" email: see the cancelled sessions and swap or decline. */
  async function sessionChangeRoutes(req, res, url) {
    if (!makeups) return send(res, 404, { error: 'Not found' });
    if (req.method === 'GET') {
      const st = await makeups.status(String(url.searchParams.get('ref') || '').slice(0, 64), String(url.searchParams.get('month') || '').slice(0, 7));
      return st ? send(res, 200, st) : send(res, 404, { error: 'Not found' });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST' });
    if (!sameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    if (rateLimited(req, 'session-changes', 30)) return send(res, 429, { error: 'Too many attempts. Please wait a few minutes.' });
    const b = await readJson(req);
    const choices = (Array.isArray(b.choices) ? b.choices : []).slice(0, 20).map((c) => ({ closedDate: validate.str((c && c.closedDate) || '', 10), option: validate.str((c && c.option) || '', 40) }));
    return send(res, 200, { ok: true, ...(await makeups.choose(String(b.ref || '').slice(0, 64), String(b.month || '').slice(0, 7), choices)) });
  }

  // Membership journey helpers used by the Book Now page and the confirmation page.
  async function membershipRoutes(req, res, url) {
    const p = url.pathname;
    if (!billing) return send(res, 404, { error: 'Not found' });
    const days = (v) => String(v || '').split(',').map((d) => validate.str(d, 12)).filter(Boolean);
    if (req.method === 'GET' && p === '/api/registrations/start-dates') {
      return send(res, 200, { dates: billing.startDates({ membershipId: validate.str(url.searchParams.get('membershipId') || '', 30), days: days(url.searchParams.get('days')) }) });
    }
    if (req.method === 'GET' && p === '/api/registrations/quote') {
      return send(res, 200, billing.previewQuote({ membershipId: validate.str(url.searchParams.get('membershipId') || '', 30), days: days(url.searchParams.get('days')), startDate: validate.str(url.searchParams.get('startDate') || '', 10) }));
    }
    if (req.method === 'GET' && p === '/api/registrations/status') {
      const ref = String(url.searchParams.get('ref') || '').slice(0, 64);
      if (!rateLimited(req, 'status-sync', 60)) await billing.sync(ref).catch((err) => log.warn('[billing] sync failed:', err.message));
      const st = await billing.publicStatus(ref);
      return st ? send(res, 200, st) : send(res, 404, { error: 'Not found' });
    }
    if (req.method === 'POST' && p === '/api/registrations/resume') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
      if (rateLimited(req, 'resume', 20)) return send(res, 429, { error: 'Too many attempts. Please wait a few minutes.' });
      const b = await readJson(req);
      return send(res, 200, await billing.resumeDirectDebit(validate.str(b.ref || '', 64)));
    }
    if (req.method === 'POST' && p === '/api/registrations/checkout') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
      if (rateLimited(req, 'checkout', 20)) return send(res, 429, { error: 'Too many attempts. Please wait a few minutes.' });
      const b = await readJson(req);
      return send(res, 200, await billing.startCheckout(validate.str(b.ref || '', 64)));
    }
    return null;
  }

  async function postWebhook(req, res) {
    if (!billing) return send(res, 503, { error: 'Database not configured' });
    if (!config.gocardless.webhookSecret) return send(res, 503, { error: 'Webhooks not configured' });
    const raw = await readBody(req, MAX_WEBHOOK_BODY);
    if (!gocardless.verifySignature(raw, req.headers['webhook-signature'], config.gocardless.webhookSecret)) {
      return send(res, 498, { error: 'Invalid signature' });
    }
    let payload;
    try { payload = JSON.parse(raw.toString('utf8')); } catch { return send(res, 400, { error: 'Invalid JSON' }); }
    const result = await billing.handleWebhook(payload);
    send(res, 200, result);
  }

  // ── Admin API ──
  async function adminAuthRoutes(req, res, p) {
    const ip = req.socket.remoteAddress || 'unknown';
    if (req.method === 'GET' && p === '/api/admin/auth/state') {
      const user = await adminAuth.authenticate(req);
      return send(res, 200, { ...(await adminAuth.state()), signedIn: Boolean(user), user });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
    if (!sameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    if (p === '/api/admin/auth/logout') {
      const out = await adminAuth.logout(req);
      return send(res, 200, { ok: true }, { 'Set-Cookie': out.setCookie });
    }
    if (rateLimited(req, 'admin-auth', 10)) return send(res, 429, { error: 'Too many attempts. Please wait 10 minutes.' });
    const b = await readJson(req);
    const out = p === '/api/admin/auth/setup' ? await adminAuth.beginSetup(b)
      : p === '/api/admin/auth/setup/verify' ? await adminAuth.finishSetup(b)
        : p === '/api/admin/auth/login' ? await adminAuth.login(b, ip)
          : { status: 404, error: 'Not found' };
    if (out.error) return send(res, out.status, { error: out.error });
    if (out.uri) out.qrSvg = await require('qrcode').toString(out.uri, { type: 'svg', margin: 1, width: 200 });
    const { status, setCookie, ...body } = out;
    return send(res, status, { ok: true, ...body }, setCookie ? { 'Set-Cookie': setCookie } : {});
  }

  async function admin(req, res, url) {
    if (!db) return send(res, 503, { error: 'Admin needs a database (set DATABASE_URL)' });
    const p = url.pathname;
    if (p.startsWith('/api/admin/auth/')) return adminAuthRoutes(req, res, p);
    let user = await adminAuth.authenticate(req);
    if (!user && tokenAdmin(req) && !(await adminAuth.anyActiveAdmin())) user = { id: null, email: 'admin-token' };
    if (!user) return send(res, 401, { error: 'Unauthorised' });
    if (req.method !== 'GET' && !sameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    if (p === '/api/admin/settings') {
      if (req.method === 'GET') return send(res, 200, { settings: validate.YSP.exportSettings(), defaults: validate.YSP.defaults });
      if (req.method === 'PUT') {
        const out = await settings.save((await readJson(req)).settings, user.email);
        if (out.errors) return send(res, 422, { error: out.errors[0], errors: out.errors });
        await db.audit('settings', null, 'updated', user.email);
        return send(res, 200, { ok: true, settings: validate.YSP.exportSettings() });
      }
      return send(res, 405, { error: 'Method not allowed' });
    }
    if (req.method === 'GET' && p === '/api/admin/overview') {
      return send(res, 200, {
        database: db.kind,
        emailProvider: notify.provider,
        gocardless: { enabled: config.gocardless.enabled, environment: config.gocardless.environment, problems: config.gocardless.problems },
        stripe: { enabled: Boolean(stripe), mode: config.stripe.mode, webhookConfigured: config.stripe.webhookConfigured, problems: config.stripe.problems },
        emailConfigured: notify.configured,
        bookings: await db.all('SELECT id, reference, status, product_id, sessions, amount_pence, slot_id, session_date, block_id, parent_name, parent_email, parent_phone, child_name, child_age, emergency_name, emergency_phone, medical_info, consent_photo, notes, paid_at, created_at FROM bookings ORDER BY id DESC LIMIT 300'),
        enquiries: await db.all('SELECT * FROM enquiries ORDER BY id DESC LIMIT 200'),
        tasters: await db.all('SELECT * FROM tasters ORDER BY id DESC LIMIT 200'),
        registrations: await db.all('SELECT id, reference, membership_id, programme_id, days, amount_pence, parent_name, parent_email, parent_phone, child_name, child_age, notes, marketing_consent, existing_direct_debit, registration_status, mandate_status, subscription_status, payment_status, gc_mandate_id, gc_subscription_id, created_at, updated_at FROM registrations ORDER BY id DESC LIMIT 500'),
        payments: await db.all('SELECT * FROM payments ORDER BY updated_at DESC LIMIT 200')
      });
    }
    if (req.method === 'GET' && p === '/api/admin/monthly') {
      const list = await monthly.preview(validate.str(url.searchParams.get('month') || '', 7));
      // Who loses a session that month, and whether they have been emailed about it and answered.
      const emailed = await makeups.summary(list.month);
      for (const l of list.lines) {
        const r = await db.get('SELECT * FROM registrations WHERE id = ?', l.registrationId);
        l.lostSessions = r ? makeups.lostDates(r, list.month).length : 0;
        l.closureEmail = emailed[l.registrationId] || null;
      }
      list.toEmail = list.lines.filter((l) => l.state === 'due' && !l.retry && l.lostSessions && !l.closureEmail).length;
      return send(res, 200, list);
    }
    if (req.method === 'POST' && p === '/api/admin/monthly/closure-emails') {
      const b = await readJson(req);
      return send(res, 200, { ok: true, ...(await makeups.sendOffers(validate.str(b.month || '', 7), validate.str(b.replyBy || '', 10), user.email)) });
    }
    if (req.method === 'POST' && p === '/api/admin/test-payment') {
      return send(res, 200, { ok: true, ...(await createTestPayment(user)) });
    }
    if (req.method === 'POST' && p === '/api/admin/monthly/collect') {
      const b = await readJson(req);
      return send(res, 200, { ok: true, ...(await monthly.collect(validate.str(b.month || '', 7), { expectedTotalPence: b.expectedTotalPence, by: user.email })) });
    }
    let m;
    if (req.method === 'POST' && (m = /^\/api\/admin\/tasters\/(\d+)$/.exec(p))) {
      const b = await readJson(req);
      if (!['requested', 'confirmed', 'declined', 'attended', 'no_show'].includes(b.status)) return send(res, 422, { error: 'Invalid status' });
      const t = await db.get('SELECT * FROM tasters WHERE id = ?', Number(m[1]));
      if (!t) return send(res, 404, { error: 'Not found' });
      await db.run('UPDATE tasters SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', b.status, t.id);
      await db.audit('taster', t.id, `status_${b.status}`);
      if (b.notifyParent && (b.status === 'confirmed' || b.status === 'declined')) {
        const prog = validate.YSP.getProgramme(t.programme_id);
        await notify.toParent(t.parent_email, `Your YSP free taster (${t.reference})`, b.status === 'confirmed'
          ? `Hi ${t.parent_name},\n\n${t.child_name}'s free ${prog.name} taster is confirmed for ${t.day} ${t.preferred_date}, ${prog.sessions.find((s) => s.day === t.day).time}.\n\nVenue: ${validate.YSP.venue.name}, ${validate.YSP.venue.address}\n\nSee you there!\nYouth Sports Pathway`
          : `Hi ${t.parent_name},\n\nUnfortunately we can't offer the taster on ${t.day} ${t.preferred_date}. We'll be in touch about another date.\n\nYouth Sports Pathway`);
      }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && (m = /^\/api\/admin\/bookings\/(\d+)\/(cancel|mark-paid|resend-link)$/.exec(p))) {
      const out = await { cancel: bookings.cancel, 'mark-paid': bookings.markPaidByAdmin, 'resend-link': bookings.resendLink }[m[2]](Number(m[1]));
      return send(res, 200, { ok: true, ...out });
    }
    if (req.method === 'POST' && (m = /^\/api\/admin\/registrations\/(\d+)\/(subscribe|cancel|status)$/.exec(p))) {
      const id = Number(m[1]);
      if (m[2] === 'status') {
        const b = await readJson(req);
        if (!['submitted', 'awaiting_operational_approval', 'existing_customer_review', 'rejected', 'cancelled'].includes(b.status)) return send(res, 422, { error: 'Invalid status' });
        await db.run('UPDATE registrations SET registration_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', b.status, id);
        await db.audit('registration', id, `admin_status_${b.status}`);
        return send(res, 200, { ok: true });
      }
      if (!gc) return send(res, 503, { error: 'GoCardless is not configured' });
      const out = m[2] === 'subscribe' ? await billing.createSubscription(id) : await billing.cancelSubscription(id);
      return send(res, 200, { ok: true, ...out });
    }
    send(res, 404, { error: 'Not found' });
  }

  // ── Static files ──
  function serveStatic(req, res, url) {
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'Bad request', { 'Content-Type': 'text/plain' }); }
    if (rel === '/') rel = '/index.html';
    const clean = path.posix.normalize(rel).replace(/^\/+/, '');
    const top = clean.split('/')[0];
    const allowed = (!clean.includes('/') && clean.endsWith('.html')) || PUBLIC_DIRS.includes(top) || ROOT_FILES.includes(clean);
    if (!allowed || clean.includes('..') || clean.split('/').some((s) => s.startsWith('.'))) return notFound(res);
    const file = path.join(config.root, clean);
    if (!file.startsWith(config.root + path.sep)) return notFound(res);
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) return notFound(res);
      const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': /^(text\/html|text\/css|text\/javascript)/.test(type) ? 'no-cache' : 'public, max-age=86400' });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
  }
  function notFound(res) { send(res, 404, '<!doctype html><title>Not found</title><p>Page not found. <a href="/">Return to the homepage</a>.</p>', { 'Content-Type': 'text/html; charset=utf-8' }); }

  async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) {
        if (url.pathname === '/api/webhooks/gocardless' && req.method === 'POST') return await postWebhook(req, res);
        if (url.pathname.startsWith('/api/admin/')) return await admin(req, res, url);
        if (db) await settings.load().catch((err) => log.warn('[settings] using defaults:', err.message));
        if (url.pathname === '/api/settings.js') {
          return send(res, 200, settings.publicScript(), { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=0, must-revalidate', 'Vercel-CDN-Cache-Control': 'max-age=60, stale-while-revalidate=60' });
        }
        if (url.pathname === '/api/health') return send(res, 200, { ok: true, database: db ? db.kind : 'none (email-only)', email: notify.provider, gocardless: config.gocardless.enabled ? config.gocardless.environment : 'disabled', admin: db ? ((await adminAuth.anyActiveAdmin()) ? 'accounts' : config.adminToken ? 'setup-available' : 'not-configured') : false });
        if (url.pathname === '/api/webhooks/stripe' && req.method === 'POST') return await postStripeWebhook(req, res);
        if (['/api/registrations/start-dates', '/api/registrations/quote', '/api/registrations/status', '/api/registrations/checkout', '/api/registrations/resume'].includes(url.pathname)) {
          const handled = await membershipRoutes(req, res, url);
          if (handled !== null) return handled;
          return send(res, 405, { error: 'Method not allowed' });
        }
        if (['/api/one-to-one/availability', '/api/one-to-one/status', '/api/one-to-one/block'].includes(url.pathname)) return await oneToOneRoutes(req, res, url);
        if (url.pathname === '/api/session-changes') return await sessionChangeRoutes(req, res, url);
        const routes = { '/api/enquiries': postEnquiry, '/api/tasters': postTaster, '/api/registrations': postRegistration, '/api/one-to-one': postOneToOne, '/api/one-to-one/block/book': postBlockSession, '/api/one-to-one/block/resend': postBlockResend };
        const fn = routes[url.pathname];
        if (!fn) return send(res, 404, { error: 'Not found' });
        if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
        if (!sameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
        if (rateLimited(req, url.pathname)) return send(res, 429, { error: 'Too many submissions. Please try again later or email info@youthsportspathway.co.uk.' });
        return await fn(req, res);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', { 'Content-Type': 'text/plain' });
      return serveStatic(req, res, url);
    } catch (err) {
      // `expose` marks a 5xx whose message was written for the parent to read (e.g. "couldn't open the payment page").
      const status = err.status && (err.status < 500 || err.expose === true) ? err.status : 500;
      if (status === 500) log.error('[server]', err);
      // `code` lets the page react to a specific problem, such as a 1:1 slot that has just been taken.
      if (!res.headersSent) send(res, status, status === 500 ? { error: 'Something went wrong. Please try again or email info@youthsportspathway.co.uk.' } : { error: err.message, ...(typeof err.code === 'string' ? { code: err.code } : {}) });
    }
  }

  return { handler, db, billing, bookings, notify };
}

module.exports = { createApp };
