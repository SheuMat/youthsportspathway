// Form handling: enquiries, newsletter, free tasters, membership registration.
// All submissions go to the YSP server (/api/*). Nothing here holds secrets.
(function () {
  'use strict';
  var Y = window.YSP;
  var EMAIL = (Y && Y.contact.email) || 'info@youthsportspathway.co.uk';
  var params = new URLSearchParams(window.location.search);

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function formData(form) {
    var out = {};
    Array.prototype.forEach.call(form.elements, function (el) {
      if (!el.name || el.disabled) return;
      if (el.name === 'days') {
        out.days = out.days || [];
        if (el.checked) out.days.push(el.value);
      } else if (el.type === 'checkbox') {
        out[el.name] = el.checked;
      } else if (el.type === 'radio') {
        if (el.checked) out[el.name] = el.value;
      } else out[el.name] = el.value.trim();
    });
    return out;
  }
  function setStatus(form, msg, isError) {
    var el = form.querySelector('.form-status');
    if (!el) return;
    el.textContent = msg || '';
    el.className = 'form-status' + (isError ? ' error' : '');
  }
  function busy(form, on, label) {
    var btn = form.querySelector('[type=submit]');
    if (!btn) return;
    if (on) { btn.dataset.label = btn.textContent; btn.textContent = label || 'Sending…'; }
    else if (btn.dataset.label) btn.textContent = btn.dataset.label;
    btn.disabled = on;
  }
  function post(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) {
          var e = new Error(j.error || 'Something went wrong.');
          e.fields = j.fields; e.code = j.code; throw e;
        }
        return j;
      });
    });
  }
  function failMsg(err) {
    if (err && err.message && err.message !== 'Failed to fetch' && !/NetworkError|Load failed/.test(err.message)) return err.message;
    return 'We couldn\'t send this right now. Please try again, or email us at ' + EMAIL + '.';
  }
  function replaceWith(form, title, html) {
    form.innerHTML = '<div class="result-box"><div style="font-size:3rem;margin-bottom:16px;" aria-hidden="true">✅</div><h3>' + esc(title) + '</h3>' + html + '</div>';
    form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function checkValidity(form) {
    if (form.checkValidity()) return true;
    var bad = form.querySelector(':invalid');
    setStatus(form, 'Please complete the highlighted fields.', true);
    if (bad) { bad.focus(); if (bad.reportValidity) bad.reportValidity(); }
    return false;
  }

  // ── Contact / enquiry form ──
  var contact = document.getElementById('contact-form');
  if (contact) {
    var t = params.get('type');
    var sel = contact.querySelector('[name=type]');
    if (t && sel && sel.querySelector('option[value="' + t.replace(/[^a-z]/g, '') + '"]')) sel.value = t;
    contact.addEventListener('submit', function (e) {
      e.preventDefault();
      if (!checkValidity(contact)) return;
      busy(contact, true); setStatus(contact, '');
      post('/api/enquiries', formData(contact)).then(function () {
        replaceWith(contact, 'Message Sent', '<p>Thanks for getting in touch. We aim to reply within 24 hours on weekdays.</p>');
      }).catch(function (err) { busy(contact, false); setStatus(contact, failMsg(err), true); });
    });
  }

  // ── Newsletter ──
  var news = document.getElementById('email-form');
  if (news) {
    news.addEventListener('submit', function (e) {
      e.preventDefault();
      if (!checkValidity(news)) return;
      var d = formData(news); d.type = 'newsletter'; d.privacyAck = true; d.message = 'Newsletter sign-up' + (d.role ? ' (' + d.role + ')' : '');
      busy(news, true); setStatus(news, '');
      post('/api/enquiries', d).then(function () {
        replaceWith(news, 'You\'re Signed Up', '<p>Thanks — we\'ll keep you posted. You can unsubscribe at any time.</p>');
      }).catch(function (err) { busy(news, false); setStatus(news, failMsg(err), true); });
    });
  }

  if (!Y) return;

  // ── Shared programme/day pickers ──
  function renderProgrammeChoices(form, onChange) {
    var box = form.querySelector('[data-ysp="programme-choices"]');
    box.innerHTML = Y.programmes.map(function (p) {
      return '<label class="choice"><input type="radio" name="programmeId" value="' + esc(p.id) + '" required />' +
        '<strong>' + esc(p.name) + '</strong><span>Ages ' + esc(p.ages) + ' · ' + esc(p.sessions.map(function (s) { return s.day; }).join(' & ')) + '</span></label>';
    }).join('');
    box.addEventListener('change', onChange);
    var pre = params.get('programme');
    var input = pre && box.querySelector('input[value="' + pre.replace(/[^a-z]/g, '') + '"]');
    if (input) { input.checked = true; onChange(); }
  }
  function selectedProgramme(form) {
    var el = form.querySelector('[name=programmeId]:checked');
    return el ? Y.getProgramme(el.value) : null;
  }
  function renderDays(box, p, type, preDay) {
    box.innerHTML = p.sessions.map(function (s) {
      return '<label class="choice"><input type="' + type + '" name="days" value="' + esc(s.day) + '"' + (type === 'radio' ? ' required' : '') +
        (preDay === s.day ? ' checked' : '') + ' /><strong>' + esc(s.day) + '</strong><span>' + esc(s.time) + '</span></label>';
    }).join('');
  }

  // ── Free taster ──
  var taster = document.getElementById('taster-form');
  if (taster) {
    var dayBox = taster.querySelector('[data-ysp="day-choices"]');
    var dateInput = taster.querySelector('[name=preferredDate]');
    var ageInput = taster.querySelector('[name=childAge]');
    var today = new Date(); today.setDate(today.getDate() + 1);
    dateInput.min = today.toISOString().slice(0, 10);
    renderProgrammeChoices(taster, function () {
      var p = selectedProgramme(taster);
      if (!p) return;
      var pre = params.get('day');
      renderDays(dayBox, p, 'radio', p.sessions.some(function (s) { return s.day === pre; }) ? pre : null);
      ageInput.min = p.minAge; ageInput.max = p.maxAge;
      checkDate();
    });
    function checkDate() {
      var dayEl = taster.querySelector('[name=days]:checked');
      dateInput.setCustomValidity('');
      if (!dayEl || !dateInput.value) return;
      var d = new Date(dateInput.value + 'T12:00:00Z');
      var name = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d.getUTCDay()];
      if (name !== dayEl.value) dateInput.setCustomValidity('Please choose a date that falls on a ' + dayEl.value + '.');
    }
    dateInput.addEventListener('change', checkDate);
    dayBox.addEventListener('change', checkDate);
    taster.addEventListener('submit', function (e) {
      e.preventDefault();
      checkDate();
      if (!selectedProgramme(taster)) { setStatus(taster, 'Please choose a programme.', true); return; }
      if (!taster.querySelector('[name=days]:checked')) { setStatus(taster, 'Please choose a session day.', true); return; }
      if (!checkValidity(taster)) return;
      var d = formData(taster); d.day = d.days && d.days[0]; delete d.days;
      busy(taster, true); setStatus(taster, '');
      post('/api/tasters', d).then(function (r) {
        var p = Y.getProgramme(d.programmeId);
        replaceWith(taster, 'Taster Request Received',
          '<p>Thanks — we\'ve received your request for a free <strong>' + esc(p.name) + '</strong> taster on <strong>' + esc(d.day) + ' ' + esc(d.preferredDate) + '</strong>.</p>' +
          '<p style="margin-top:12px;">This is not yet a confirmed place. We\'ll contact you to confirm the date. Your reference is <strong>' + esc(r.reference) + '</strong>.</p>');
      }).catch(function (err) {
        busy(taster, false);
        setStatus(taster, failMsg(err), true);
        if (err.code === 'taster_already_used') {
          var st = taster.querySelector('.form-status');
          var a = document.createElement('a');
          a.href = 'book.html?mode=join#join'; a.setAttribute('data-mode', 'join');
          a.className = 'btn btn-primary'; a.style.marginTop = '12px'; a.style.display = 'inline-block';
          a.textContent = 'See membership options';
          st.appendChild(document.createElement('br')); st.appendChild(a);
        }
      });
    });
  }

  // ── Membership registration ──
  function money(p) { return '£' + (p / 100).toFixed(2); }
  // The first Direct Debit can be less than the monthly price when sessions are cancelled that month.
  function firstDdPence(q) { return typeof q.firstMonthPence === 'number' ? q.firstMonthPence : q.monthlyPence; }
  function firstDdWhy(q) {
    if (firstDdPence(q) >= q.monthlyPence || typeof q.firstMonthSessions !== 'number') return '';
    return ' for the ' + q.firstMonthSessions + ' session' + (q.firstMonthSessions === 1 ? '' : 's') + ' running that month';
  }
  function niceDate(iso, opts) {
    return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', Object.assign({ weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }, opts || {}));
  }
  function monthName(key) { return new Date(key + '-01T12:00:00Z').toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }); }
  function quoteLines(lines) {
    return lines.map(function (l) {
      return '<li>' + esc(monthName(l.month)) + ': ' + esc(l.fullMonth ? 'full month, ' + l.sessionsCovered + ' session' + (l.sessionsCovered === 1 ? '' : 's') : l.sessionsCovered + ' of ' + l.sessionsInMonth + ' sessions') + ' — <strong>' + esc(money(l.amountPence)) + '</strong></li>';
    }).join('');
  }

  var reg = document.getElementById('register-form');
  if (reg) {
    var memBox = reg.querySelector('[data-ysp="membership-choices"]');
    var dayFs = reg.querySelector('[data-ysp="day-fieldset"]');
    var regDayBox = reg.querySelector('[data-ysp="day-choices"]');
    var startFs = reg.querySelector('[data-ysp="start-fieldset"]');
    var startSel = reg.querySelector('[data-ysp="start-date"]');
    var summary = reg.querySelector('[data-ysp="reg-summary"]');
    var dob = reg.querySelector('[name=childDob]');
    if (dob) dob.max = new Date().toISOString().slice(0, 10);
    var quoteSeq = 0;

    function selectedMembership() {
      var el = reg.querySelector('[name=membershipId]:checked');
      return el ? Y.getMembership(el.value) : null;
    }
    function chosenDays(p, m) {
      if (!p || !m) return [];
      return m.sessionsPerWeek === 2 ? Y.programmeDays(p.id) : Array.prototype.map.call(reg.querySelectorAll('[name=days]:checked'), function (x) { return x.value; });
    }
    function setSummary(html) { summary.innerHTML = '<h4>Your Membership</h4>' + html; }

    function updateSummary() {
      var p = selectedProgramme(reg), m = selectedMembership();
      if (!p || !m) { setSummary('<p>Choose a programme, membership and start date to see your payments.</p>'); return; }
      var days = chosenDays(p, m);
      var head = '<p><strong>' + esc(m.name) + '</strong> — ' + esc(Y.formatPrice(m.amountPence)) + ' per month</p>' +
        '<p>Session day(s): ' + esc(days.length ? days.join(' and ') : 'not chosen yet') + ' · ' + esc(Y.venue.short) + '</p>';
      if (!p.paidRegistrationOpen) {
        reg.querySelector('[type=submit]').textContent = 'Submit Registration';
        setSummary(head + '<p style="margin-top:8px;"><strong>Please note:</strong> places in ' + esc(p.name) + ' are being finalised. We\'ll save your registration and contact you to confirm before any payment is set up.</p>');
        return;
      }
      reg.querySelector('[type=submit]').textContent = 'Continue to Secure Direct Debit';
      if (!startSel.value) { setSummary(head + '<p>Choose a start date to see your first payments.</p>'); return; }
      var seq = ++quoteSeq;
      setSummary(head + '<p>Working out your payments…</p>');
      fetch('/api/registrations/quote?membershipId=' + encodeURIComponent(m.id) + '&days=' + encodeURIComponent(days.join(',')) + '&startDate=' + encodeURIComponent(startSel.value))
        .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'quote'); return j; }); })
        .then(function (q) {
          if (seq !== quoteSeq) return;
          var upfront = q.upfrontPence > 0
            ? '<p><strong>To pay by card now: ' + esc(money(q.upfrontPence)) + '</strong> for ' + esc(q.sessionsCovered) + ' session' + (q.sessionsCovered === 1 ? '' : 's') + ' before your first Direct Debit:</p><ul style="margin:6px 0 0 18px;">' + quoteLines(q.lines) + '</ul>'
            : '<p><strong>Nothing to pay by card</strong>' + (q.upfrontWaived ? ' (the small amount for your first sessions is waived)' : '') + '.</p>';
          setSummary(head +
            '<p>First session: <strong>' + esc(niceDate(q.startDate)) + '</strong></p>' + upfront +
            '<p style="margin-top:8px;">First Direct Debit: <strong>' + esc(money(firstDdPence(q))) + ' on ' + esc(niceDate(q.firstCollectionDate, { year: 'numeric' })) + '</strong>' + firstDdWhy(q) + (q.firstCollectionEstimated ? ' (we\'ll confirm this once your Direct Debit is set up)' : '') + ', then ' + esc(money(q.monthlyPence)) + ' on the 1st of each month. If sessions are cancelled or we are closed and fewer than ' + esc(String(m.sessionsPerWeek * 4)) + ' sessions run in a month, you pay less that month.</p>');
        })
        .catch(function () { if (seq === quoteSeq) setSummary(head + '<p>We couldn\'t work out your payments just now. You\'ll see them before you pay anything.</p>'); });
    }

    function loadStartDates() {
      var p = selectedProgramme(reg), m = selectedMembership();
      var days = chosenDays(p, m);
      if (!p || !m || !p.paidRegistrationOpen || (m.sessionsPerWeek === 1 && !days.length)) {
        startFs.hidden = true; startSel.innerHTML = ''; startSel.required = false; updateSummary(); return;
      }
      startFs.hidden = false; startSel.required = true;
      startSel.innerHTML = '<option value="">Loading dates…</option>';
      fetch('/api/registrations/start-dates?membershipId=' + encodeURIComponent(m.id) + '&days=' + encodeURIComponent(days.join(',')))
        .then(function (r) { return r.json(); })
        .then(function (d) {
          var dates = (d && d.dates) || [];
          startSel.innerHTML = dates.length
            ? dates.map(function (x) { return '<option value="' + esc(x) + '">' + esc(niceDate(x)) + '</option>'; }).join('')
            : '<option value="">No sessions available in the next few weeks — please contact us</option>';
          updateSummary();
        })
        .catch(function () { startSel.innerHTML = '<option value="">Couldn\'t load dates — please try again</option>'; updateSummary(); });
    }

    function renderMemberships() {
      var p = selectedProgramme(reg);
      if (!p) return;
      memBox.innerHTML = Y.memberships.filter(function (m) { return m.programmeId === p.id; }).map(function (m) {
        return '<label class="choice"><input type="radio" name="membershipId" value="' + esc(m.id) + '" required />' +
          '<strong>' + esc(Y.formatPrice(m.amountPence)) + '/month</strong><span>' + esc(m.sessionsPerWeek === 1 ? 'One weekly session — ' : 'Two weekly sessions — ') + esc(m.daysLabel) + '</span></label>';
      }).join('');
      var pre = params.get('membership');
      var inp = pre && memBox.querySelector('input[value="' + pre.replace(/[^a-z0-9-]/g, '') + '"]');
      if (inp) inp.checked = true;
      renderDayPicker();
    }
    function renderDayPicker() {
      var p = selectedProgramme(reg), m = selectedMembership();
      if (!p || !m || m.sessionsPerWeek === 2) { dayFs.hidden = true; regDayBox.innerHTML = ''; loadStartDates(); return; }
      dayFs.hidden = false;
      renderDays(regDayBox, p, 'radio', null);
      loadStartDates();
    }
    renderProgrammeChoices(reg, renderMemberships);
    memBox.addEventListener('change', renderDayPicker);
    regDayBox.addEventListener('change', loadStartDates);
    startSel.addEventListener('change', updateSummary);

    // Lets the Book Now plan cards preselect a membership in this form.
    window.YSPSelectMembership = function (membershipId) {
      var m = Y.getMembership(membershipId);
      if (!m) return;
      var pInput = reg.querySelector('[name=programmeId][value="' + m.programmeId + '"]');
      if (pInput) pInput.checked = true;
      renderMemberships();
      var mInput = memBox.querySelector('[name=membershipId][value="' + m.id + '"]');
      if (mInput) mInput.checked = true;
      renderDayPicker();
      setStatus(reg, '');
    };

    reg.addEventListener('submit', function (e) {
      e.preventDefault();
      var p = selectedProgramme(reg), m = selectedMembership();
      if (!p) { setStatus(reg, 'Please choose a programme.', true); return; }
      if (!m) { setStatus(reg, 'Please choose a membership.', true); return; }
      if (!checkValidity(reg)) return;
      var d = formData(reg);
      if (m.sessionsPerWeek === 2) d.days = Y.programmeDays(p.id);
      var err = Y.validateMembershipDays(m.id, d.days || []);
      if (err) { setStatus(reg, err, true); return; }
      busy(reg, true, 'Please wait…'); setStatus(reg, '');
      post('/api/registrations', d).then(function (r) {
        if (r.authorisationUrl) {
          setStatus(reg, 'Taking you to GoCardless to set up your Direct Debit…');
          window.location.assign(r.authorisationUrl);
          return;
        }
        replaceWith(reg, 'Registration Received',
          '<p>' + esc(r.message) + '</p><p style="margin-top:12px;">Your reference is <strong>' + esc(r.reference) + '</strong>. No payment has been taken.</p>');
      }).catch(function (err2) { busy(reg, false); setStatus(reg, failMsg(err2), true); });
    });
  }

  // ── 1:1 coaching (card payment through Stripe) ──
  var one = document.getElementById('one-form');
  if (one && Y.oneToOne) {
    var O = Y.oneToOne;
    var site = { cardPayments: false, today: Y.ukToday() };
    var productBox = one.querySelector('[data-ysp="one-products"]');
    var slotBox = one.querySelector('[data-ysp="one-slots"]');
    var dateSel = one.querySelector('[name=sessionDate]');
    var dateLabel = one.querySelector('[data-ysp="one-date-label"]');
    var oneSummary = one.querySelector('[data-ysp="one-summary"]');
    var payNote = one.querySelector('[data-ysp="one-pay-note"]');
    var taken = [];

    productBox.innerHTML = O.products.map(function (p) {
      var each = p.sessions > 1 ? Y.formatPrice(Math.round(p.amountPence / p.sessions)) + ' a session' : 'One hour';
      return '<label class="choice"><input type="radio" name="productId" value="' + esc(p.id) + '" required />' +
        '<strong>' + esc(Y.formatPrice(p.amountPence)) + '</strong><span>' + esc(p.sessions === 1 ? 'Single session' : 'Block of ' + p.sessions) + ' · ' + esc(each) + '</span></label>';
    }).join('');
    slotBox.innerHTML = O.slots.map(function (s) {
      return '<label class="choice"><input type="radio" name="slotId" value="' + esc(s.id) + '" required />' +
        '<strong>' + esc(s.day) + '</strong><span>' + esc(s.time) + '</span></label>';
    }).join('');

    var chosenProduct = function () { var el = one.querySelector('[name=productId]:checked'); return el ? Y.getOneToOneProduct(el.value) : null; };
    var chosenSlot = function () { var el = one.querySelector('[name=slotId]:checked'); return el ? Y.getOneToOneSlot(el.value) : null; };
    var renderDates = function () {
      var s = chosenSlot(), keep = dateSel.value;
      if (!s) { dateSel.disabled = true; return; }
      var dates = Y.oneToOneDates(s.id, site.today, taken);
      dateSel.disabled = !dates.length;
      dateSel.innerHTML = dates.length
        ? '<option value="">Choose a date</option>' + dates.map(function (d) { return '<option value="' + esc(d) + '"' + (d === keep ? ' selected' : '') + '>' + esc(Y.formatDate(d)) + '</option>'; }).join('')
        : '<option value="">No free dates for this time — please try another</option>';
    };
    var blockNote = one.querySelector('[data-ysp="one-block-note"]');
    var dateGroup = one.querySelector('[data-ysp="one-date-group"]');
    var renderOne = function () {
      var p = chosenProduct(), s = chosenSlot();
      // A block is paid for first; its sessions are booked afterwards, one at a time, so there's no day or date to pick here.
      var block = !!(p && p.sessions > 1);
      blockNote.hidden = !block; slotBox.style.display = block ? 'none' : ''; dateGroup.style.display = block ? 'none' : '';
      Array.prototype.forEach.call(slotBox.querySelectorAll('input'), function (el) { el.disabled = block; });
      if (block) dateSel.disabled = true; else renderDates();
      dateLabel.textContent = 'Date *';
      var btn = one.querySelector('[type=submit]');
      if (btn && !btn.disabled) btn.textContent = site.cardPayments ? 'Continue to Secure Card Payment' : 'Request Booking';
      payNote.textContent = site.cardPayments
        ? 'You\'ll be taken to Stripe\'s secure page to pay by card. YSP never sees your card details.' + (block ? '' : ' Your slot is held for 30 minutes while you pay.')
        : 'Online card payment isn\'t available just now. Send your request and we\'ll contact you to ' + (block ? 'arrange payment.' : 'confirm the session and arrange payment.');
      var pay = site.cardPayments && p ? '<p style="margin-top:8px;"><strong>To pay today by card: ' + esc(Y.formatPrice(p.amountPence)) + '</strong></p>' : '';
      if (block) {
        oneSummary.innerHTML = '<h4>Your Booking</h4>' +
          '<p><strong>' + esc(p.name) + '</strong> — ' + esc(Y.formatPrice(p.amountPence)) + '</p>' +
          '<p>' + p.sessions + ' one-hour sessions at ' + esc(Y.venue.short) + '. You choose the day and time for each one after paying — no need to book them all at once.</p>' + pay;
        return;
      }
      if (!p || !s || !dateSel.value) { oneSummary.innerHTML = '<h4>Your Booking</h4><p>Choose an option, a time and a date to see your booking.</p>'; return; }
      oneSummary.innerHTML = '<h4>Your Booking</h4>' +
        '<p><strong>' + esc(p.name) + '</strong> — ' + esc(Y.formatPrice(p.amountPence)) + '</p>' +
        '<p>' + esc(Y.formatDate(dateSel.value)) + ', ' + esc(s.time) + ' · ' + esc(Y.venue.short) + '</p>' + pay;
    };
    // The server says which slots are gone, whether card payments are on, and today's UK date.
    var loadTaken = function () {
      return fetch('/api/one-to-one/availability').then(function (r) { return r.ok ? r.json() : null; }).then(function (a) {
        if (!a) return;
        taken = a.taken || [];
        site.cardPayments = !!a.cardPayments;
        if (/^\d{4}-\d{2}-\d{2}$/.test(a.today || '')) site.today = a.today;
        renderDates(); renderOne();
      }).catch(function () {});
    };
    productBox.addEventListener('change', renderOne);
    slotBox.addEventListener('change', function () { dateSel.value = ''; renderDates(); renderOne(); });
    dateSel.addEventListener('change', renderOne);
    loadTaken(); renderOne();

    one.addEventListener('submit', function (e) {
      e.preventDefault();
      if (!chosenProduct()) { setStatus(one, 'Please choose a single session or a block.', true); return; }
      if (chosenProduct().sessions === 1 && !chosenSlot()) { setStatus(one, 'Please choose a day and time.', true); return; }
      if (!checkValidity(one)) return;
      busy(one, true, 'Please wait…'); setStatus(one, '');
      post('/api/one-to-one', formData(one)).then(function (r) {
        if (r.checkoutUrl) {
          setStatus(one, 'Taking you to Stripe to pay by card…');
          window.location.assign(r.checkoutUrl);
          return;
        }
        replaceWith(one, 'Request Received', '<p>' + esc(r.message) + '</p><p style="margin-top:12px;">Your reference is <strong>' + esc(r.reference) + '</strong>.</p>');
      }).catch(function (err) {
        busy(one, false); setStatus(one, failMsg(err), true);
        if (err.code === 'slot_taken') { dateSel.value = ''; loadTaken(); }
      });
    });
  }

  // ── Return from Stripe after a 1:1 payment ──
  var bookingBox = document.getElementById('booking-status');
  if (bookingBox) {
    var bref = params.get('ref');
    if (!bref) {
      bookingBox.innerHTML = '<p>We couldn\'t find a booking reference. If you\'ve just paid, please check your email or contact ' + esc(EMAIL) + '.</p>';
    } else {
      fetch('/api/one-to-one/status?ref=' + encodeURIComponent(bref)).then(function (r) {
        if (!r.ok) throw new Error();
        return r.json();
      }).then(function (s) {
        bookingBox.innerHTML = '<div style="font-size:3rem;margin-bottom:16px;" aria-hidden="true">' + (s.status === 'paid' || s.status === 'requested' ? '✅' : 'ℹ️') + '</div>' +
          '<h3>' + esc(s.headline) + '</h3><p>' + esc(s.message) + '</p>' +
          '<p style="margin-top:16px;font-size:0.9rem;"><strong>' + esc(s.product) + '</strong> · ' + esc(s.when) + ' · ' + esc(s.venue) + '</p>' +
          '<p style="margin-top:8px;font-size:0.9rem;">Reference: <strong>' + esc(s.reference) + '</strong></p>' +
          (s.status === 'expired' || s.status === 'pending_payment' ? '<p style="margin-top:20px;"><a class="btn btn-primary" href="book.html?mode=one">Back to 1:1 Booking</a></p>' : '');
      }).catch(function () {
        bookingBox.innerHTML = '<p>We couldn\'t load your booking just now. If you completed the payment, it has been received — we\'ll email you. Questions? ' + esc(EMAIL) + '</p>';
      });
    }
  }

  // ── A parent's block of 1:1 sessions: what's left, and booking the next one ──
  var mine = document.getElementById('my-sessions');
  if (mine && Y.oneToOne) {
    var mref = params.get('ref');
    var mTaken = [], mToday = Y.ukToday(), mNote = '';
    var loadMine = function () {
      return Promise.all([
        fetch('/api/one-to-one/block?ref=' + encodeURIComponent(mref)).then(function (r) { if (!r.ok) throw new Error(); return r.json(); }),
        fetch('/api/one-to-one/availability').then(function (r) { return r.ok ? r.json() : {}; }).catch(function () { return {}; })
      ]).then(function (out) {
        mTaken = out[1].taken || [];
        if (/^\d{4}-\d{2}-\d{2}$/.test(out[1].today || '')) mToday = out[1].today;
        renderMine(out[0]);
      }).catch(function () { lostLink('We couldn\'t find these sessions.'); });
    };
    // No link, or one that doesn't work: send it again to the address the block was bought with.
    var lostLink = function (lead) {
      mine.innerHTML = '<h3>Find Your Sessions</h3><p>' + esc(lead) + ' Enter the email address you booked with and we\'ll send your booking link to it.</p>' +
        '<form id="resend-form" novalidate style="margin-top:20px;"><div class="form-group"><label for="resend-email">Email *</label>' +
        '<input type="email" id="resend-email" name="email" required maxlength="200" autocomplete="email" /></div>' +
        '<input type="text" name="website" class="hp-field" tabindex="-1" autocomplete="off" aria-hidden="true" />' +
        '<p class="form-status" role="status" aria-live="polite"></p>' +
        '<button type="submit" class="btn btn-primary form-submit">Email Me My Link</button></form>' +
        '<p style="font-size:0.85rem;margin-top:20px;opacity:0.8;">Still stuck? Contact ' + esc(EMAIL) + '.</p>';
      var rf = document.getElementById('resend-form');
      rf.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!checkValidity(rf)) return;
        busy(rf, true); setStatus(rf, '');
        post('/api/one-to-one/block/resend', formData(rf)).then(function (r) {
          replaceWith(rf, 'Check Your Email', '<p>' + esc(r.message) + '</p>');
        }).catch(function (err) { busy(rf, false); setStatus(rf, failMsg(err), true); });
      });
    };
    var renderMine = function (b) {
      var booked = b.sessions.length
        ? '<ul class="book-path-points" style="margin:12px 0 0;">' + b.sessions.map(function (s) { return '<li' + (s.past ? ' style="opacity:0.6;"' : '') + '>' + esc(s.when) + '</li>'; }).join('') + '</ul>'
        : '<p>None booked yet.</p>';
      var picker = !b.canBook ? '' :
        '<form id="block-form" novalidate><fieldset class="form-fieldset"><legend>Book a Session</legend>' +
        '<div class="choice-grid">' + Y.oneToOne.slots.map(function (s) {
          return '<label class="choice"><input type="radio" name="slotId" value="' + esc(s.id) + '" required /><strong>' + esc(s.day) + '</strong><span>' + esc(s.time) + '</span></label>';
        }).join('') + '</div>' +
        '<div class="form-group" style="margin-top:20px;"><label for="block-date">Date *</label>' +
        '<select id="block-date" name="sessionDate" required disabled><option value="">Choose a day and time first</option></select>' +
        '<p style="font-size:0.8rem;margin-top:6px;opacity:0.75;">Dates that are already booked are not shown.</p></div></fieldset>' +
        '<p class="form-status" role="status" aria-live="polite"></p>' +
        '<button type="submit" class="btn btn-primary form-submit">Book This Session</button></form>';
      mine.innerHTML =
        '<h3>' + esc(b.headline) + '</h3>' +
        (mNote ? '<p class="form-status" style="margin:12px 0;">' + esc(mNote) + '</p>' : '') +
        '<p>' + esc(b.message) + '</p>' +
        '<div class="summary-box" style="margin:20px 0;"><h4>' + esc(b.child) + '\'s Sessions</h4>' +
        '<p><strong>' + esc(b.product) + '</strong> · ' + esc(b.venue) + '</p>' +
        '<p>' + (b.total - b.left) + ' of ' + b.total + ' booked · <strong>' + b.left + ' left</strong></p>' + booked + '</div>' +
        picker +
        '<p style="font-size:0.85rem;margin-top:20px;opacity:0.8;">Reference: <strong>' + esc(b.reference) + '</strong>. Need to change a session? Email ' + esc(EMAIL) + '. Keep this page\'s link private — anyone who has it can use your sessions.</p>';
      var form = document.getElementById('block-form');
      if (!form) return;
      var sel = form.querySelector('[name=sessionDate]');
      form.querySelector('.choice-grid').addEventListener('change', function () {
        var el = form.querySelector('[name=slotId]:checked');
        var dates = el ? Y.oneToOneDates(el.value, mToday, mTaken) : [];
        sel.disabled = !dates.length;
        sel.innerHTML = dates.length
          ? '<option value="">Choose a date</option>' + dates.map(function (d) { return '<option value="' + esc(d) + '">' + esc(Y.formatDate(d)) + '</option>'; }).join('')
          : '<option value="">No free dates for this time — please try another</option>';
      });
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!form.querySelector('[name=slotId]:checked')) { setStatus(form, 'Please choose a day and time.', true); return; }
        if (!checkValidity(form)) return;
        busy(form, true, 'Booking…'); setStatus(form, '');
        var d = formData(form); d.ref = mref;
        post('/api/one-to-one/block/book', d).then(function (r) {
          mNote = 'Booked: ' + r.when + '. A confirmation email is on its way.';
          return loadMine().then(function () { mine.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
        }).catch(function (err) {
          busy(form, false); setStatus(form, failMsg(err), true);
          if (err.code === 'slot_taken' || err.code === 'no_sessions_left') { mNote = failMsg(err); loadMine(); }
        });
      });
    };
    if (!mref) lostLink('To book from your block you need the private link from your confirmation email.');
    else loadMine();
  }

  // ── Return from GoCardless / Stripe: registration status ──
  var statusBox = document.getElementById('registration-status');
  if (statusBox) {
    var ref = params.get('ref');
    var polls = 0;
    var tick = function (ok) { return ok ? '<span aria-hidden="true">✅</span> ' : '<span aria-hidden="true">⏳</span> '; };
    function details(s) {
      return '<ul class="status-details" style="margin:16px 0 0 18px;font-size:0.92rem;">' +
        '<li>Player: <strong>' + esc(s.childName) + '</strong></li>' +
        '<li>' + esc(s.programme) + ': ' + esc(s.times.join(' and ')) + ', ' + esc(s.venue) + '</li>' +
        '<li>Membership: ' + esc(s.membership) + ' — ' + esc(money(s.monthlyPence)) + ' a month</li>' +
        (s.startDate ? '<li>First session: ' + esc(niceDate(s.startDate)) + '</li>' : '') +
        (s.firstCollectionDate ? '<li>First Direct Debit: ' + esc(money(firstDdPence(s))) + ' on ' + esc(niceDate(s.firstCollectionDate, { year: 'numeric' })) + firstDdWhy(s) + ', then ' + esc(money(s.monthlyPence)) + ' on the 1st of each month (less in months when fewer sessions run)</li>' : '') +
        '<li>Reference: ' + esc(s.reference) + '</li></ul>';
    }
    function button(label, onClick) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'btn btn-primary'; b.style.marginTop = '20px'; b.textContent = label;
      b.addEventListener('click', onClick);
      return b;
    }
    function goTo(path, b, wait) {
      b.disabled = true; b.textContent = wait;
      post(path, { ref: ref }).then(function (r) {
        if (r.url) { window.location.assign(r.url); return; }
        load();
      }).catch(function (err) { b.disabled = false; b.textContent = 'Try again'; alert(failMsg(err)); });
    }
    function render(s) {
      var html, action = null;
      if (s.stage === 'active') {
        html = '<div style="font-size:3rem;margin-bottom:12px;" aria-hidden="true">✅</div><h3>Membership Confirmed</h3>' +
          '<p>' + esc(s.childName) + '\'s place is confirmed and a confirmation email is on its way.</p>' +
          '<p style="margin-top:8px;">' + (s.upfrontStatus === 'paid' ? tick(true) + 'First payment of ' + esc(money(s.upfrontPence)) + ' received by card.' : tick(true) + 'No card payment was needed.') + '</p>' +
          '<p>' + tick(true) + 'Direct Debit set up. Your first collection is scheduled, not taken yet; GoCardless will email you before each one.</p>' + details(s);
      } else if (s.stage === 'payment_due') {
        var paidReturn = params.get('paid') === '1' && polls < 10;
        html = '<h3>' + (paidReturn ? 'Confirming Your Payment…' : 'One Last Step: Your First Payment') + '</h3>' +
          '<p>' + tick(true) + 'Direct Debit set up. No money has been taken by Direct Debit yet.</p>' +
          (params.get('cancelled') === '1' ? '<p style="margin-top:8px;"><strong>Your card payment wasn\'t completed.</strong> You can try again below.</p>' : '') +
          (s.upfrontError ? '<p style="margin-top:8px;"><strong>Your last card attempt didn\'t go through:</strong> ' + esc(s.upfrontError) + '</p>' : '') +
          '<p style="margin-top:12px;"><strong>' + esc(money(s.upfrontPence)) + '</strong> covers your sessions before the first Direct Debit:</p>' +
          '<ul style="margin:6px 0 0 18px;">' + quoteLines(s.upfrontLines) + '</ul>' + details(s) +
          (s.cardPaymentAvailable ? '' : '<p style="margin-top:12px;">Online card payment isn\'t available right now. We\'ll contact you to arrange this payment.</p>');
        if (s.cardPaymentAvailable && !paidReturn) action = button('Pay ' + money(s.upfrontPence) + ' securely by card', function () { goTo('/api/registrations/checkout', this, 'Opening secure payment…'); });
        if (paidReturn) { polls++; setTimeout(load, 3000); }
      } else if (s.stage === 'direct_debit_pending') {
        html = '<h3>Your Direct Debit Isn\'t Set Up Yet</h3><p>We saved your registration, but the Direct Debit wasn\'t completed. You can carry on where you left off.</p>' + details(s);
        action = button('Continue to Direct Debit set-up', function () { goTo('/api/registrations/resume', this, 'Opening GoCardless…'); });
        if (params.get('exit') !== '1' && polls < 5) { polls++; setTimeout(load, 3000); }
      } else if (s.stage === 'processing') {
        html = '<h3>Setting Up Your Membership…</h3><p>Your Direct Debit has been received. This usually takes a few seconds.</p>';
        if (polls < 20) { polls++; setTimeout(load, 3000); }
      } else if (s.stage === 'direct_debit_failed') {
        html = '<h3>Direct Debit Not Completed</h3><p>Your Direct Debit couldn\'t be set up, so your membership isn\'t active. Please email ' + esc(s.contact) + ' and we\'ll help.</p>';
      } else {
        html = '<h3>Registration Received</h3><p>We\'ve received your registration and will be in touch. Questions? ' + esc(s.contact) + '</p>';
      }
      statusBox.innerHTML = html;
      if (action) statusBox.appendChild(action);
    }
    function load() {
      fetch('/api/registrations/status?ref=' + encodeURIComponent(ref), { cache: 'no-store' }).then(function (r) {
        if (!r.ok) throw new Error();
        return r.json();
      }).then(render).catch(function () {
        statusBox.innerHTML = '<p>We couldn\'t load your registration just now. Please refresh this page in a moment. Questions? ' + esc(EMAIL) + '</p>';
      });
    }
    if (!ref) statusBox.innerHTML = '<p>We couldn\'t find a registration reference. Please check your email or contact ' + esc(EMAIL) + '.</p>';
    else load();
  }

  // ── A member's cancelled sessions for a month: swap each for another session, or take the reduced payment ──
  var changes = document.getElementById('session-changes');
  if (changes) {
    var cRef = params.get('ref'), cMonth = params.get('month');
    var cGone = function () {
      changes.innerHTML = '<h3>Link Not Found</h3><p>We couldn\'t find this page. Please use the link in your most recent email from us, or contact ' + esc(EMAIL) + '.</p>';
    };
    var renderChanges = function (st, saved) {
      var optLabel = function (o) { return niceDate(o.date, { year: 'numeric' }) + ', ' + o.time + ' — ' + o.programme; };
      var lostList = '<ul style="margin:12px 0 0 20px;list-style:disc;">' + st.lost.map(function (l) { return '<li>' + esc(niceDate(l.date, { year: 'numeric' })) + '</li>'; }).join('') + '</ul>';
      var one = st.lost.length === 1;
      var html = '<h3>' + esc(st.childName) + ': ' + esc(st.monthLabel) + '</h3>' +
        '<p>' + (one ? 'This session is' : 'These sessions are') + ' not running:</p>' + lostList;

      if (!st.options.length && !st.locked) {
        changes.innerHTML = html + '<p style="margin-top:20px;">There is no other session available to swap to in ' + esc(st.monthLabel) + '. Your Direct Debit for ' + esc(st.monthLabel) + ' will be <strong>' + esc(money(st.amounts[0])) + '</strong>' +
          (st.amounts[0] < st.fullPricePence ? ' instead of ' + esc(money(st.fullPricePence)) : '') + '. You don\'t need to do anything.</p>';
        return;
      }
      if (st.locked) {
        var kept = st.lost.filter(function (l) { return l.choice && l.choice !== 'decline'; }).map(function (l) {
          var o = st.options.filter(function (x) { return x.key === l.choice; })[0];
          return o ? '<li>' + esc(optLabel(o)) + '</li>' : '';
        }).join('');
        changes.innerHTML = html + '<p style="margin-top:20px;">' + esc(st.lockedReason) + '</p>' +
          (kept ? '<p style="margin-top:12px;"><strong>Booked instead:</strong></p><ul class="book-path-points" style="margin:8px 0 0;">' + kept + '</ul>' : '<p style="margin-top:12px;">No replacement session was chosen.</p>') +
          '<p style="margin-top:16px;">Need help? Contact ' + esc(EMAIL) + '.</p>';
        return;
      }

      var selects = st.lost.map(function (l, i) {
        return '<div class="form-group"><label for="swap-' + i + '">Instead of ' + esc(niceDate(l.date, { year: 'numeric' })) + '</label>' +
          '<select id="swap-' + i + '" data-closed="' + esc(l.date) + '">' +
          '<option value="decline">No replacement — reduce my payment</option>' +
          st.options.map(function (o) { return '<option value="' + esc(o.key) + '"' + (l.choice === o.key ? ' selected' : '') + '>' + esc(optLabel(o)) + '</option>'; }).join('') +
          '</select></div>';
      }).join('');
      changes.innerHTML = html +
        '<p style="margin-top:20px;">For ' + (one ? 'it' : 'each one') + ', choose another session in ' + esc(st.monthLabel) + ' to come to instead, or take a reduced payment. Any Grassroots or Development session with space is available.</p>' +
        (saved ? '<p class="form-status" role="status" style="margin-top:12px;">Saved. We\'ve emailed you a confirmation.</p>' : '') +
        '<form id="changes-form" novalidate style="margin-top:20px;">' + selects +
        '<p id="changes-amount" style="margin:8px 0 16px;"></p>' +
        '<p class="form-status" role="status" aria-live="polite"></p>' +
        '<button type="submit" class="btn btn-primary form-submit">' + (st.responded ? 'Update My Choices' : 'Confirm My Choices') + '</button></form>' +
        '<p style="font-size:0.85rem;margin-top:20px;opacity:0.8;">You can change this until ' + esc(niceDate(st.replyBy, { year: 'numeric' })) + '. If we don\'t hear from you, the reduced payment applies. Questions? ' + esc(EMAIL) + '</p>';

      var cf = document.getElementById('changes-form');
      var picks = function () { return Array.prototype.map.call(cf.querySelectorAll('select'), function (s) { return { closedDate: s.getAttribute('data-closed'), option: s.value }; }); };
      var showAmount = function () {
        var n = picks().filter(function (p) { return p.option !== 'decline'; }).length;
        var amount = st.amounts[n];
        document.getElementById('changes-amount').innerHTML = 'Your ' + esc(st.monthLabel) + ' Direct Debit will be <strong>' + esc(money(amount)) + '</strong>' +
          (amount < st.fullPricePence ? ' instead of ' + esc(money(st.fullPricePence)) + '.' : ', your normal amount.');
      };
      cf.addEventListener('change', showAmount);
      showAmount();
      cf.addEventListener('submit', function (e) {
        e.preventDefault();
        var chosen = picks().filter(function (p) { return p.option !== 'decline'; }).map(function (p) { return p.option; });
        if (chosen.some(function (k, i) { return chosen.indexOf(k) !== i; })) { setStatus(cf, 'Please choose a different session for each cancelled one.', true); return; }
        busy(cf, true, 'Saving…'); setStatus(cf, '');
        post('/api/session-changes', { ref: cRef, month: cMonth, choices: picks() }).then(function (r) { renderChanges(r, true); changes.scrollIntoView({ behavior: 'smooth', block: 'start' }); })
          .catch(function (err) {
            if (err.code === 'option_gone') { loadChanges(err.message); return; }
            busy(cf, false); setStatus(cf, failMsg(err), true);
          });
      });
    };
    var loadChanges = function (note) {
      fetch('/api/session-changes?ref=' + encodeURIComponent(cRef) + '&month=' + encodeURIComponent(cMonth), { cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error(); return r.json(); })
        .then(function (st) {
          renderChanges(st, false);
          var cf = document.getElementById('changes-form');
          if (note && cf) setStatus(cf, note, true);
        }).catch(cGone);
    };
    if (!cRef || !cMonth) cGone(); else loadChanges();
  }
})();
