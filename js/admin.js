(function () {
  'use strict';
  var out = document.getElementById('out');
  var who = document.getElementById('who');
  var WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  var tab = 'submissions';

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k.slice(0, 2) === 'on') n[k] = attrs[k];
      else if (k === 'value') n.value = attrs[k];
      else if (k === 'checked') n.checked = Boolean(attrs[k]);
      else if (attrs[k] !== null && attrs[k] !== undefined && attrs[k] !== false) n.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (k) { if (k) n.appendChild(typeof k === 'string' ? document.createTextNode(k) : k); });
    return n;
  }
  function api(method, url, body) {
    return fetch(url, { method: method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) { var e = new Error(j.error || r.status); e.status = r.status; e.body = j; throw e; } return j; }); });
  }
  function field(label, input, hint) { return el('div', {}, [el('label', {}, [label]), input, hint ? el('div', { class: 'hint' }, [hint]) : null]); }
  function msg(cls, text) { return el('div', { class: cls, role: cls === 'err' ? 'alert' : 'status' }, [text]); }
  var pounds = function (p) { return (p / 100).toFixed(2); };
  function toPence(v) {
    var m = /^\s*£?\s*(\d{1,4})(?:\.(\d{1,2}))?\s*$/.exec(String(v));
    return m ? Number(m[1]) * 100 + Number((m[2] || '0').padEnd(2, '0')) : NaN;
  }

  // ── Sign-in and first-time setup ──
  function showSetup() {
    who.textContent = '';
    out.innerHTML = '';
    var err = el('div');
    var token = el('input', { type: 'password', id: 'setup-token', autocomplete: 'off' });
    var name = el('input', { type: 'text', id: 'setup-name', autocomplete: 'name' });
    var email = el('input', { type: 'email', id: 'setup-email', autocomplete: 'username' });
    var pass = el('input', { type: 'password', id: 'setup-pass', autocomplete: 'new-password', minlength: '12' });
    var form = el('form', { class: 'card' }, [
      el('h2', {}, ['Set up your admin account']),
      el('p', {}, ['This is a one-time step. You need the ADMIN_TOKEN value from Vercel (Settings → Environment Variables).']),
      field('Setup token (ADMIN_TOKEN)', token),
      field('Your name', name),
      field('Email', email),
      field('New password', pass, 'At least 12 characters. Use a password manager.'),
      err,
      el('p', {}, [el('button', { type: 'submit', class: 'primary' }, ['Continue'])])
    ]);
    form.onsubmit = function (e) {
      e.preventDefault();
      err.innerHTML = '';
      api('POST', '/api/admin/auth/setup', { setupToken: token.value, name: name.value, email: email.value, password: pass.value })
        .then(function (r) { showSetupVerify(email.value, r); })
        .catch(function (e2) { err.appendChild(msg('err', e2.message)); });
    };
    out.appendChild(form);
  }

  function showSetupVerify(email, r) {
    out.innerHTML = '';
    var err = el('div');
    var code = el('input', { type: 'text', id: 'setup-code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6', pattern: '[0-9]{6}' });
    var qr = el('div', { class: 'qr' });
    qr.innerHTML = r.qrSvg || '';
    var form = el('form', { class: 'card' }, [
      el('h2', {}, ['Two-step verification']),
      el('p', {}, ['Scan this with an authenticator app (Google Authenticator, Microsoft Authenticator or 1Password), then enter the 6-digit code it shows.']),
      qr,
      el('p', { class: 'hint' }, ["Can't scan? Enter this key: ", el('code', {}, [r.secret])]),
      field('6-digit code', code),
      err,
      el('p', {}, [el('button', { type: 'submit', class: 'primary' }, ['Finish set-up'])])
    ]);
    form.onsubmit = function (e) {
      e.preventDefault();
      err.innerHTML = '';
      api('POST', '/api/admin/auth/setup/verify', { email: email, code: code.value.trim() }).then(start)
        .catch(function (e2) { err.appendChild(msg('err', e2.message)); });
    };
    out.appendChild(form);
    code.focus();
  }

  function showLogin(note) {
    who.textContent = '';
    out.innerHTML = '';
    var err = el('div');
    var email = el('input', { type: 'email', id: 'login-email', autocomplete: 'username' });
    var pass = el('input', { type: 'password', id: 'login-pass', autocomplete: 'current-password' });
    var code = el('input', { type: 'text', id: 'login-code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6' });
    var form = el('form', { class: 'card' }, [
      el('h2', {}, ['Sign in']),
      note ? msg('err', note) : null,
      field('Email', email),
      field('Password', pass),
      field('Authenticator code', code, 'The 6-digit code from your authenticator app.'),
      err,
      el('p', {}, [el('button', { type: 'submit', class: 'primary' }, ['Sign in'])])
    ]);
    form.onsubmit = function (e) {
      e.preventDefault();
      err.innerHTML = '';
      api('POST', '/api/admin/auth/login', { email: email.value, password: pass.value, code: code.value.trim() }).then(start)
        .catch(function (e2) { err.appendChild(msg('err', e2.message)); code.value = ''; });
    };
    out.appendChild(form);
    email.focus();
  }

  function signOut() { api('POST', '/api/admin/auth/logout', {}).then(function () { showLogin(); }); }

  function start() {
    api('GET', '/api/admin/auth/state').then(function (s) {
      if (s.signedIn) {
        who.innerHTML = '';
        who.appendChild(el('span', {}, [(s.user.name || s.user.email) + ' ']));
        who.appendChild(el('button', { type: 'button', onclick: signOut }, ['Sign out']));
        return showDashboard();
      }
      if (s.setupRequired) return s.setupAllowed ? showSetup() : (out.textContent = 'Admin is not configured yet: add ADMIN_TOKEN in Vercel, redeploy, then reload this page.');
      showLogin();
    }).catch(function (e) { out.textContent = 'Error: ' + e.message; });
  }

  // ── Dashboard ──
  function showDashboard() {
    out.innerHTML = '';
    var tabs = el('div', { class: 'tabs', role: 'group', 'aria-label': 'Admin sections' });
    [['submissions', 'Submissions'], ['monthly', 'Monthly Direct Debit'], ['settings', 'Programmes & prices']].forEach(function (t) {
      tabs.appendChild(el('button', { type: 'button', 'aria-pressed': String(tab === t[0]), onclick: function () { tab = t[0]; showDashboard(); } }, [t[1]]));
    });
    var body = el('div');
    out.appendChild(tabs);
    out.appendChild(body);
    if (tab === 'settings') return loadSettings(body);
    if (tab === 'monthly') return loadMonthly(body, monthlyMonth);
    api('GET', '/api/admin/overview').then(function (d) { renderSubmissions(body, d); })
      .catch(function (e) { if (e.status === 401) return showLogin('Your session has ended. Please sign in again.'); body.textContent = 'Error: ' + e.message; });
  }

  function act(method, url, body, confirmMsg) {
    return function () {
      if (confirmMsg && !window.confirm(confirmMsg)) return;
      api(method, url, body).then(showDashboard).catch(function (e) { alert(e.message); });
    };
  }
  function table(title, cols, rows, actions) {
    var head = el('tr', {}, cols.map(function (c) { return el('th', {}, [c[0]]); }).concat(actions ? [el('th', {}, ['Actions'])] : []));
    var body = rows.map(function (r) {
      return el('tr', {}, cols.map(function (c) { var v = r[c[1]]; return el('td', {}, [v == null ? '' : String(v)]); }).concat(actions ? [el('td', {}, actions(r))] : []));
    });
    return [el('h2', {}, [title + ' (' + rows.length + ')']), el('div', { class: 'wrap' }, [el('table', {}, [el('thead', {}, [head]), el('tbody', {}, body)])])];
  }
  // £1 card payment with the admin's own card, to prove card payments work end to end.
  var testPayResult = (/[?&]testpay=(paid|cancelled)\b/.exec(window.location.search) || [])[1] || '';
  if (testPayResult && window.history.replaceState) window.history.replaceState(null, '', window.location.pathname);
  function testPaymentBox(mode) {
    var live = mode === 'live';
    var note = el('div');
    if (testPayResult === 'paid') note.appendChild(msg('ok', 'Stripe says your £1 test payment went through. Within a minute you should get an email titled "Card payment test: £1.00 received" — that proves the website heard about it too. Then refund the £1 in your Stripe dashboard (Payments > the test payment > Refund).'));
    if (testPayResult === 'cancelled') note.appendChild(msg('err', 'The test payment was cancelled. Nothing was taken.'));
    testPayResult = '';
    var btn = el('button', { type: 'button', class: 'primary' }, ['Pay £1 test with my card']);
    btn.onclick = function () {
      if (!window.confirm((live ? 'This takes a REAL £1 from the card you enter. ' : 'Card payments are in test mode, so use the test card 4242 4242 4242 4242. ') + 'You will go to Stripe\'s payment page, then come back here.\n\nAfterwards, refund it in your Stripe dashboard. Continue?')) return;
      btn.disabled = true;
      api('POST', '/api/admin/test-payment', {}).then(function (r) { window.location.href = r.checkoutUrl; })
        .catch(function (e) { btn.disabled = false; note.innerHTML = ''; note.appendChild(msg('err', e.message)); });
    };
    return el('div', { class: 'card' }, [
      el('h2', {}, ['Test card payments']),
      el('p', {}, ['Pay £1 with your own card to check card payments work from start to finish. It isn\'t linked to any booking or member. ' + (live ? 'This is a real payment, so refund it in Stripe afterwards (Stripe keeps its small fee).' : 'Card payments are in test mode, so no real money moves.')]),
      note,
      el('p', {}, [btn])
    ]);
  }

  function renderSubmissions(out, d) {
    var b = [];
    b.push('GoCardless: ' + (d.gocardless.enabled ? d.gocardless.environment.toUpperCase() : 'DISABLED') + (d.gocardless.problems.length ? ' — ' + d.gocardless.problems.join('; ') : ''));
    var card = d.stripe || {};
    b.push('Card payments (Stripe): ' + (card.enabled ? card.mode.toUpperCase() + (card.webhookConfigured ? '' : ' — webhook secret missing') : 'OFF') + (card.problems && card.problems.length ? ' — ' + card.problems.join('; ') : ''));
    b.push('Email notifications: ' + (d.emailConfigured ? 'on' : 'OFF — check this page for new submissions'));
    window.YSP.programmes.forEach(function (p) { if (!p.paidRegistrationOpen) b.push(p.name + ': paid registration is closed (Programmes & prices tab)'); });
    b.forEach(function (t) { out.appendChild(el('div', { class: 'banner' }, [t])); });
    if (card.enabled && card.webhookConfigured) out.appendChild(testPaymentBox(card.mode));

    table('Taster requests', [['Ref', 'reference'], ['Status', 'status'], ['Programme', 'programme_id'], ['Day', 'day'], ['Date', 'preferred_date'], ['Child', 'child_name'], ['Age', 'child_age'], ['Parent', 'parent_name'], ['Email', 'parent_email'], ['Phone', 'parent_phone'], ['Repeat check', 'repeat_flag'], ['Photos', 'consent_photo'], ['Emergency', 'emergency_phone'], ['Notes', 'notes'], ['Marketing', 'marketing_consent']], d.tasters, function (r) {
      return [
        el('button', { onclick: act('POST', '/api/admin/tasters/' + r.id, { status: 'confirmed', notifyParent: true }, 'Confirm and email the parent?') }, ['Confirm']),
        el('button', { onclick: act('POST', '/api/admin/tasters/' + r.id, { status: 'declined', notifyParent: true }, 'Decline and email the parent?') }, ['Decline']),
        el('button', { onclick: act('POST', '/api/admin/tasters/' + r.id, { status: 'attended' }) }, ['Attended'])
      ];
    }).forEach(function (n) { out.appendChild(n); });

    // A block is one row with no date; each session booked from it is its own row pointing back at it.
    var allBookings = d.bookings || [], blockRef = {}, blockUsed = {};
    allBookings.forEach(function (r) {
      blockRef[r.id] = r.reference;
      if (r.block_id && r.status !== 'cancelled') blockUsed[r.block_id] = (blockUsed[r.block_id] || 0) + 1;
    });
    allBookings.forEach(function (r) {
      var slot = window.YSP.getOneToOneSlot(r.slot_id);
      var isBlock = r.sessions > 1 && !r.session_date;
      r.when = isBlock ? (blockUsed[r.id] || 0) + ' of ' + r.sessions + ' sessions booked' : r.session_date + (slot ? ' ' + slot.day + ' ' + slot.time : ' ' + r.slot_id);
      r.price = r.block_id ? 'In block' : window.YSP.formatPrice(r.amount_pence || 0);
      r.what = r.block_id ? 'Session from block ' + (blockRef[r.block_id] || '') : isBlock ? 'Block of ' + r.sessions : r.sessions > 1 ? 'Block of ' + r.sessions + ' (first session shown)' : 'Single session';
      r.isBlock = isBlock;
    });
    table('1:1 bookings', [['Ref', 'reference'], ['Status', 'status'], ['Booking', 'what'], ['Price', 'price'], ['Session', 'when'], ['Child', 'child_name'], ['Age', 'child_age'], ['Parent', 'parent_name'], ['Email', 'parent_email'], ['Phone', 'parent_phone'], ['Emergency', 'emergency_phone'], ['Medical', 'medical_info'], ['Photos', 'consent_photo'], ['Notes', 'notes'], ['Paid at', 'paid_at']], d.bookings || [], function (r) {
      if (['paid', 'requested', 'pending_payment', 'booked'].indexOf(r.status) === -1) return [];
      var a = [];
      if (r.status === 'requested') {
        a.push(el('button', { onclick: act('POST', '/api/admin/bookings/' + r.id + '/mark-paid', null,
          'Mark this as paid? Only do this once you have the money. The parent is emailed a confirmation' + (r.isBlock ? ' with their private link to book each session.' : '.')) }, ['Mark as paid']));
      }
      if (r.isBlock && r.status === 'paid') {
        a.push(el('button', { onclick: act('POST', '/api/admin/bookings/' + r.id + '/resend-link', null,
          'Email this parent their private link to book sessions again? It goes to ' + r.parent_email + '.') }, ['Resend link']));
      }
      var ask = r.block_id ? 'Cancel this session? The slot is freed and the session goes back into the parent\'s block so they can book another. The parent is NOT emailed — let them know.'
        : r.isBlock ? 'Cancel this whole block? The parent won\'t be able to book any more sessions from it. Sessions already booked stay booked unless you cancel them too.' + (r.status === 'paid' ? ' This does NOT refund the payment.' : '')
          : 'Cancel this booking and free the slot?' + (r.status === 'paid' ? ' This does NOT refund the card payment — refund it in your Stripe dashboard if needed.' : '');
      a.push(el('button', { onclick: act('POST', '/api/admin/bookings/' + r.id + '/cancel', null, ask) }, ['Cancel']));
      return a;
    }).forEach(function (n) { out.appendChild(n); });

    table('Registrations', [['Ref', 'reference'], ['Registration', 'registration_status'], ['Mandate', 'mandate_status'], ['Collection', 'subscription_status'], ['Last payment', 'payment_status'], ['Membership', 'membership_id'], ['Days', 'days'], ['Child', 'child_name'], ['Age', 'child_age'], ['Parent', 'parent_name'], ['Email', 'parent_email'], ['Phone', 'parent_phone'], ['Existing DD', 'existing_direct_debit'], ['Created', 'created_at']], d.registrations, function (r) {
      var a = [];
      if (r.gc_mandate_id && ['awaiting_direct_debit', 'awaiting_upfront_payment'].indexOf(r.registration_status) !== -1 && ['pending_submission', 'submitted', 'active'].indexOf(r.mandate_status) !== -1) {
        a.push(el('button', { onclick: act('POST', '/api/admin/registrations/' + r.id + '/subscribe', null, 'Make this membership active now, without waiting for the card payment? The parent is emailed a confirmation and the member joins the Monthly Direct Debit list.') }, ['Make active']));
      }
      if (r.registration_status === 'active') {
        a.push(el('button', { onclick: act('POST', '/api/admin/registrations/' + r.id + '/cancel', null, 'End this membership? It comes off the Monthly Direct Debit list. Payments already sent are not stopped, and this cannot be undone.') }, ['End membership']));
      }
      if (!r.gc_mandate_id) {
        a.push(el('button', { onclick: act('POST', '/api/admin/registrations/' + r.id + '/status', { status: 'rejected' }, 'Mark as rejected?') }, ['Reject']));
      }
      return a;
    }).forEach(function (n) { out.appendChild(n); });

    table('Payments', [['Payment', 'gc_payment_id'], ['Registration', 'registration_id'], ['Amount (p)', 'amount_pence'], ['Charge date', 'charge_date'], ['Status', 'status'], ['Updated', 'updated_at']], d.payments).forEach(function (n) { out.appendChild(n); });
    table('Enquiries', [['Ref', 'reference'], ['Type', 'type'], ['Name', 'first_name'], ['Surname', 'last_name'], ['Email', 'email'], ['Phone', 'phone'], ['Message', 'message'], ['Marketing', 'marketing_consent'], ['Received', 'created_at']], d.enquiries).forEach(function (n) { out.appendChild(n); });
  }

  // ── Monthly Direct Debit: check the list, then collect ──
  var monthlyMonth = '';
  function loadMonthly(body, month) {
    body.textContent = 'Loading…';
    api('GET', '/api/admin/monthly' + (month ? '?month=' + encodeURIComponent(month) : '')).then(function (d) { monthlyMonth = d.month; renderMonthly(body, d); })
      .catch(function (e) { if (e.status === 401) return showLogin('Your session has ended. Please sign in again.'); body.textContent = 'Error: ' + e.message; });
  }
  function renderMonthly(body, d) {
    body.innerHTML = '';
    var money = function (p) { return '£' + pounds(p); };
    var pick = el('div', { class: 'tabs', role: 'group', 'aria-label': 'Month' });
    d.months.forEach(function (m) {
      pick.appendChild(el('button', { type: 'button', 'aria-pressed': String(m.month === d.month), onclick: function () { loadMonthly(body, m.month); } }, [m.label]));
    });
    body.appendChild(el('h2', {}, ['Direct Debits for ' + d.monthLabel]));
    body.appendChild(pick);
    body.appendChild(el('p', { class: 'hint' }, ['Each member pays the full monthly price when at least 4 sessions run that month (8 on two sessions a week). With fewer, they pay price × sessions ÷ 4 (or 8). Sessions are taken from the closure dates on the Programmes & prices tab, so check those are right first. Nothing is taken until you press Collect.']));
    if (!d.canCollect) body.appendChild(el('div', { class: 'banner' }, ['GoCardless is not connected yet, so payments cannot be collected. You can still check the amounts.']));

    var state = function (l) {
      if (l.state === 'sent') return 'Sent' + (l.paymentStatus ? ' — ' + l.paymentStatus.replace(/_/g, ' ') : '') + (l.chargeDate ? ', ' + l.chargeDate : '');
      if (l.state === 'nothing_due') return 'Nothing to pay';
      if (l.state === 'blocked') return l.problem;
      return l.retry ? 'Failed last time, will retry' + (l.problem ? ': ' + l.problem : '') : 'To collect';
    };
    var rows = d.lines.map(function (l) {
      var known = l.sessions != null;
      return el('tr', {}, [
        el('td', {}, [l.childName]), el('td', {}, [l.parentName]), el('td', {}, [l.membership]), el('td', {}, [l.days.join(', ')]),
        el('td', {}, [known ? l.sessions + ' (full price from ' + l.minimumSessions + ')' + (l.makeUpSessions ? ', including ' + l.makeUpSessions + ' swapped' : '') : '']),
        el('td', {}, [!l.lostSessions ? '' : l.lostSessions + ' cancelled — ' + (!l.closureEmail ? 'not emailed' : l.closureEmail.responded ? 'parent has answered' : 'emailed, reply by ' + l.closureEmail.replyBy)]),
        el('td', {}, [known ? money(l.fullPricePence) : '']),
        el('td', {}, [known && l.creditPence ? '−' + money(l.creditPence) : '']),
        el('td', {}, [known ? el('strong', {}, [money(l.amountPence)]) : '']),
        el('td', {}, [state(l)])
      ]);
    });
    if (!rows.length) { body.appendChild(el('p', {}, ['No members have a Direct Debit due for ' + d.monthLabel + ' yet.'])); return; }
    body.appendChild(el('div', { class: 'wrap' }, [el('table', {}, [
      el('thead', {}, [el('tr', {}, ['Child', 'Parent', 'Membership', 'Days', 'Sessions', 'Cancelled sessions', 'Full price', 'Credit from earlier month', 'To pay', 'Status'].map(function (h) { return el('th', {}, [h]); }))]),
      el('tbody', {}, rows)])]));

    // Step 1 (optional): tell members who lose a session, and let them swap it before the amount is fixed.
    if (d.toEmail) {
      var by = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
      var replyBy = el('input', { type: 'date', value: by, 'aria-label': 'Parents must reply by' });
      var emailNote = el('div');
      var emailBtn = el('button', { type: 'button', onclick: function () {
        if (!replyBy.value) { alert('Choose the date parents must reply by.'); return; }
        if (!window.confirm('Email ' + d.toEmail + ' member' + (d.toEmail === 1 ? '' : 's') + ' who lose a session in ' + d.monthLabel + '?\n\nEach parent is told which sessions are not running and can swap to another session or take the reduced payment, until ' + replyBy.value + '. Collect after that date.')) return;
        emailBtn.disabled = true; emailNote.textContent = 'Sending…';
        api('POST', '/api/admin/monthly/closure-emails', { month: d.month, replyBy: replyBy.value }).then(function (r) {
          loadMonthly(body, d.month);
          alert(r.sent + ' email' + (r.sent === 1 ? '' : 's') + ' sent: ' + r.offered + ' offered a swap, ' + r.noticeOnly + ' told only (no other session available).');
        }).catch(function (e) { emailBtn.disabled = false; emailNote.innerHTML = ''; emailNote.appendChild(msg('err', e.message)); });
      } }, ['Email ' + d.toEmail + ' affected member' + (d.toEmail === 1 ? '' : 's')]);
      body.appendChild(el('div', { class: 'banner' }, [
        d.toEmail + ' member' + (d.toEmail === 1 ? ' loses' : 's lose') + ' a session in ' + d.monthLabel + ' and ' + (d.toEmail === 1 ? 'has' : 'have') + ' not been told. Email them first so they can swap to another session; collect after the reply-by date. Reply by: ',
        replyBy, ' ', emailBtn, emailNote]));
    }

    var summary = d.toCollect + ' payment' + (d.toCollect === 1 ? '' : 's') + ' to collect, ' + money(d.toCollectPence) + ' in total' + (d.alreadySent ? ' · ' + d.alreadySent + ' already done' : '') + (d.blocked ? ' · ' + d.blocked + ' cannot be collected' : '');
    body.appendChild(el('p', {}, [el('strong', {}, [summary])]));
    var note = el('div');
    var btn = el('button', { type: 'button', class: 'primary', disabled: (!d.canCollect || !d.toCollect) ? 'disabled' : null, onclick: function () {
      if (!window.confirm('Collect ' + d.toCollect + ' Direct Debit payment' + (d.toCollect === 1 ? '' : 's') + ' for ' + d.monthLabel + ', ' + money(d.toCollectPence) + ' in total?\n\nThis sends them to GoCardless and cannot be undone from here. Parents are emailed by GoCardless before the money is taken.')) return;
      btn.disabled = true; note.textContent = 'Sending…';
      api('POST', '/api/admin/monthly/collect', { month: d.month, expectedTotalPence: d.toCollectPence }).then(function (r) {
        loadMonthly(body, d.month);
        alert(r.sent + ' payment' + (r.sent === 1 ? '' : 's') + ' sent, ' + money(r.sentPence) + ' in total.' + (r.errors ? '\n' + r.errors + ' could not be sent. They are still in the list: press Collect to try them again.' : ''));
      }).catch(function (e) {
        if (e.status === 409) { alert(e.message); return loadMonthly(body, d.month); }
        btn.disabled = false; note.innerHTML = ''; note.appendChild(msg('err', e.message));
      });
    } }, ['Collect ' + d.monthLabel + ' payments']);
    body.appendChild(btn);
    body.appendChild(note);
  }

  // ── Programmes & prices ──
  function loadSettings(body) {
    api('GET', '/api/admin/settings').then(function (r) { renderSettings(body, r.settings); })
      .catch(function (e) { if (e.status === 401) return showLogin('Your session has ended. Please sign in again.'); body.textContent = 'Error: ' + e.message; });
  }

  function renderSettings(body, s) {
    body.innerHTML = '';
    var status = el('div', { 'aria-live': 'polite' });
    var read = [];

    s.programmes.forEach(function (p) {
      var f = {
        name: el('input', { type: 'text', value: p.name, maxlength: '80' }),
        ages: el('input', { type: 'text', value: p.ages, maxlength: '20' }),
        minAge: el('input', { type: 'number', value: p.minAge, min: '3', max: '18' }),
        maxAge: el('input', { type: 'number', value: p.maxAge, min: '3', max: '18' }),
        description: el('textarea', { maxlength: '1000' }, [p.description || '']),
        note: el('input', { type: 'text', value: p.note || '', maxlength: '300' }),
        taster: el('input', { type: 'checkbox', checked: p.tasterAvailable }),
        open: el('input', { type: 'checkbox', checked: p.paidRegistrationOpen })
      };
      var sessions = p.sessions.map(function (x) {
        return {
          day: el('select', {}, WEEKDAYS.map(function (d) { var o = el('option', { value: d }, [d]); if (d === x.day) o.selected = true; return o; })),
          start: el('input', { type: 'time', value: x.start }),
          end: el('input', { type: 'time', value: x.end }),
          capacity: el('input', { type: 'number', min: '1', max: '200', value: x.capacity == null ? '' : x.capacity, placeholder: 'No limit' })
        };
      });
      body.appendChild(el('div', { class: 'card wide' }, [
        el('h2', { style: 'margin-top:0' }, [p.name]),
        el('div', { class: 'grid' }, [field('Programme name', f.name), field('Ages (as shown)', f.ages), field('Minimum age', f.minAge), field('Maximum age', f.maxAge)]),
        field('Description', f.description),
        field('Note (optional)', f.note),
        el('label', {}, [f.taster, ' Free tasters available']),
        el('label', {}, [f.open, ' Online paid registration open']),
        el('div', { class: 'wrap' }, [el('table', {}, [
          el('thead', {}, [el('tr', {}, ['Session', 'Day', 'Start', 'End', 'Capacity'].map(function (h) { return el('th', {}, [h]); }))]),
          el('tbody', {}, sessions.map(function (x, i) {
            return el('tr', {}, [el('td', {}, [String(i + 1)]), el('td', {}, [x.day]), el('td', {}, [x.start]), el('td', {}, [x.end]), el('td', {}, [x.capacity])]);
          }))
        ])]),
        el('div', { class: 'hint' }, ['Leave capacity blank for no limit. Changing days or times updates the website timetable.'])
      ]));
      read.push(function (o) {
        o.programmes.push({
          id: p.id, name: f.name.value, ages: f.ages.value, minAge: Number(f.minAge.value), maxAge: Number(f.maxAge.value),
          description: f.description.value, note: f.note.value, tasterAvailable: f.taster.checked, paidRegistrationOpen: f.open.checked,
          sessions: sessions.map(function (x) { return { day: x.day.value, start: x.start.value, end: x.end.value, capacity: x.capacity.value === '' ? null : Number(x.capacity.value) }; })
        });
      });
    });

    var prices = s.memberships.map(function (m) {
      return { m: m, name: el('input', { type: 'text', value: m.name, maxlength: '80' }), price: el('input', { type: 'text', inputmode: 'decimal', value: pounds(m.amountPence), size: '8' }) };
    });
    body.appendChild(el('div', { class: 'card wide' }, [
      el('h2', { style: 'margin-top:0' }, ['Membership prices']),
      el('div', { class: 'wrap' }, [el('table', {}, [
        el('thead', {}, [el('tr', {}, ['Membership', 'Sessions', 'Monthly price (£)'].map(function (h) { return el('th', {}, [h]); }))]),
        el('tbody', {}, prices.map(function (x) { return el('tr', {}, [el('td', {}, [x.name]), el('td', {}, [x.m.daysLabel]), el('td', {}, [x.price])]); }))
      ])]),
      el('div', { class: 'hint' }, ['New prices apply to new registrations. Updating existing members’ Direct Debits comes in a later stage.'])
    ]));
    read.push(function (o) { o.memberships = prices.map(function (x) { return { id: x.m.id, name: x.name.value, amountPence: toPence(x.price.value) }; }); });

    var closureRows = el('tbody');
    var closures = [];
    function addClosure(c) {
      c = c || {};
      var r = {
        from: el('input', { type: 'date', value: c.from || '' }),
        to: el('input', { type: 'date', value: c.to || '' }),
        programme: el('select', {}, [el('option', { value: '' }, ['All programmes'])].concat(s.programmes.map(function (p) { var o = el('option', { value: p.id }, [p.name]); if (p.id === c.programmeId) o.selected = true; return o; }))),
        day: el('select', {}, [el('option', { value: '' }, ['Any day'])].concat(WEEKDAYS.map(function (d) { var o = el('option', { value: d }, [d]); if (d === c.day) o.selected = true; return o; }))),
        reason: el('input', { type: 'text', value: c.reason || '', maxlength: '100', placeholder: 'e.g. Christmas' })
      };
      var tr = el('tr', {}, [el('td', {}, [r.from]), el('td', {}, [r.to]), el('td', {}, [r.programme]), el('td', {}, [r.day]), el('td', {}, [r.reason]),
        el('td', {}, [el('button', { type: 'button', onclick: function () { closures.splice(closures.indexOf(r), 1); tr.remove(); } }, ['Remove'])])]);
      closures.push(r);
      closureRows.appendChild(tr);
    }
    (s.closures || []).forEach(addClosure);
    body.appendChild(el('div', { class: 'card wide' }, [
      el('h2', { style: 'margin-top:0' }, ['Closures']),
      el('p', { class: 'hint' }, ['Dates with no sessions. They are left out of start dates and part-month calculations. For a single day, use the same date in both boxes.']),
      el('div', { class: 'wrap' }, [el('table', {}, [
        el('thead', {}, [el('tr', {}, ['From', 'To', 'Programme', 'Day', 'Reason', ''].map(function (h) { return el('th', {}, [h]); }))]),
        closureRows
      ])]),
      el('p', {}, [el('button', { type: 'button', onclick: function () { addClosure(); } }, ['Add closure'])])
    ]));
    read.push(function (o) {
      o.closures = closures.map(function (r) { return { from: r.from.value, to: r.to.value || r.from.value, programmeId: r.programme.value, day: r.day.value, reason: r.reason.value }; });
    });

    var rules = s.billingRules;
    var lead = el('input', { type: 'number', min: '3', max: '15', value: rules.estimateLeadWorkingDays });
    var minCharge = el('input', { type: 'text', inputmode: 'decimal', value: pounds(rules.minimumCardChargePence), size: '8' });
    var windowDays = el('input', { type: 'number', min: '7', max: '60', value: rules.startWindowDays });
    body.appendChild(el('div', { class: 'card wide' }, [
      el('h2', { style: 'margin-top:0' }, ['Billing rules']),
      el('p', {}, ['Monthly Direct Debits are collected on the 1st of each month.']),
      el('div', { class: 'grid' }, [
        field('Direct Debit lead time (working days)', lead, 'Used for the estimate shown before the Direct Debit is set up. The real date always comes from GoCardless.'),
        field('Smallest card payment (£)', minCharge, 'Upfront amounts below this are waived.'),
        field('Start date window (days)', windowDays, 'How far ahead parents can choose a start date.')
      ])
    ]));
    read.push(function (o) {
      o.billingRules = { estimateLeadWorkingDays: Number(lead.value), minimumCardChargePence: toPence(minCharge.value), startWindowDays: Number(windowDays.value) };
    });

    var save = el('button', { type: 'button', class: 'primary' }, ['Save changes']);
    save.onclick = function () {
      var o = { programmes: [] };
      read.forEach(function (fn) { fn(o); });
      status.innerHTML = '';
      save.disabled = true;
      api('PUT', '/api/admin/settings', { settings: o }).then(function (r) {
        window.YSP.applySettings(r.settings);
        renderSettings(body, r.settings);
        body.insertBefore(msg('ok', 'Saved. The website shows the changes within a couple of minutes.'), body.firstChild);
      }).catch(function (e) {
        save.disabled = false;
        var list = (e.body && e.body.errors) || [e.message];
        status.appendChild(el('div', { class: 'err', role: 'alert' }, [el('p', {}, ['Not saved:']), el('ul', {}, list.map(function (t) { return el('li', {}, [t]); }))]));
      });
    };
    body.appendChild(status);
    body.appendChild(el('p', {}, [save]));
  }

  start();
})();
