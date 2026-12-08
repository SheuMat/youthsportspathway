'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const B = require('../api/_lib/membership-billing');

const XMAS = [{ from: '2026-12-19', to: '2027-01-03', reason: 'Christmas' }];
const pounds = (p) => (p / 100).toFixed(2);

describe('calendar', () => {
  test('counts four- and five-session months', () => {
    assert.equal(B.sessionsInMonth('grassroots', ['Monday'], '2026-11').length, 5);
    assert.equal(B.sessionsInMonth('grassroots', ['Friday'], '2026-11').length, 4);
    assert.equal(B.sessionsInMonth('grassroots', ['Monday', 'Friday'], '2026-11').length, 9);
  });

  test('removes closures, including programme- and day-specific ones', () => {
    assert.deepEqual(B.sessionsInMonth('grassroots', ['Monday'], '2026-12', XMAS), ['2026-12-07', '2026-12-14']);
    const devFriOnly = [{ date: '2027-03-05', programmeId: 'development', day: 'Friday' }];
    assert.equal(B.sessionsInMonth('development', ['Friday'], '2027-03', devFriOnly).length, 3);
    assert.equal(B.sessionsInMonth('grassroots', ['Friday'], '2027-03', devFriOnly).length, 4, 'other programmes unaffected');
  });

  test('working days skip weekends and bank holidays', () => {
    assert.equal(B.addWorkingDays('2026-12-23', 2), '2026-12-29', '24 Dec, then skips 25-28 Dec');
    assert.equal(B.addWorkingDays('2026-11-27', 1), '2026-11-30', 'Friday to Monday');
  });
});

describe('first Direct Debit date', () => {
  test('uses the coming 1st when there is enough time', () => {
    const q = B.quote({ membershipId: 'grassroots-1', days: ['Monday'], startDate: '2026-11-23', today: '2026-11-17' });
    assert.equal(q.earliestChargeDate, '2026-11-26');
    assert.equal(q.firstCollectionDate, '2026-12-01');
    assert.equal(q.firstCollectionEstimated, true);
  });

  test('moves to the following 1st when the next 1st is too close', () => {
    const q = B.quote({ membershipId: 'grassroots-2', startDate: '2026-11-27', today: '2026-11-26' });
    assert.equal(q.firstCollectionDate, '2027-01-01');
  });

  test('uses the real GoCardless date when known, instead of the estimate', () => {
    const q = B.quote({ membershipId: 'grassroots-1', days: ['Monday'], startDate: '2026-11-23', today: '2026-11-17', earliestChargeDate: '2026-12-02' });
    assert.equal(q.firstCollectionEstimated, false);
    assert.equal(q.firstCollectionDate, '2027-01-01');
    assert.deepEqual(q.lines.map((l) => [l.month, l.amountPence]), [['2026-11', 1200], ['2026-12', 3000]]);
  });

  test('never collects before the membership starts', () => {
    assert.equal(B.firstCollectionDate({ startDate: '2027-01-14', earliestChargeDate: '2026-12-10' }), '2027-02-01');
  });
});

describe('upfront payment (each month costed, then shared across the sessions running that month)', () => {
  test('A: mid-month, one session a week: 2 of 5 Mondays = £12.00', () => {
    const q = B.quote({ membershipId: 'grassroots-1', days: ['Monday'], startDate: '2026-11-23', today: '2026-11-17' });
    assert.equal(q.totalPence, 1200);
    assert.deepEqual(q.lines[0].coveredSessionDates, ['2026-11-23', '2026-11-30']);
  });

  test('B: near month end, two a week, 1st too close: £11.11 + a five-session December £31.25 = £42.36', () => {
    const q = B.quote({ membershipId: 'grassroots-2', startDate: '2026-11-27', today: '2026-11-26', closures: XMAS });
    assert.deepEqual(q.lines.map((l) => [l.month, l.sessionsCovered, l.sessionsInMonth, l.amountPence]),
      [['2026-11', 2, 9, 1111], ['2026-12', 5, 5, 3125]]);
    assert.equal(pounds(q.totalPence), '42.36');
    assert.equal(q.coveredTo, '2026-12-31');
  });

  test('C: registering on the 1st pays that month by card; Direct Debit starts next month', () => {
    const q = B.quote({ membershipId: 'development-1', days: ['Thursday'], startDate: '2027-02-04', today: '2027-02-01' });
    assert.equal(q.firstCollectionDate, '2027-03-01');
    assert.equal(q.totalPence, 3000);
  });

  test('D: two sessions with a closure: 6 of 8 = £37.50', () => {
    const q = B.quote({ membershipId: 'development-2', startDate: '2027-01-14', today: '2027-01-12', closures: XMAS });
    assert.equal(q.lines[0].sessionsInMonth, 8, '1 January is closed');
    assert.equal(q.totalPence, 3750);
  });

  test('starting on the 1st with a feasible Direct Debit needs no card payment', () => {
    const q = B.quote({ membershipId: 'grassroots-1', days: ['Monday'], startDate: '2027-03-01', today: '2027-02-10' });
    assert.equal(q.firstCollectionDate, '2027-03-01');
    assert.equal(q.totalPence, 0);
    assert.equal(q.lines.length, 0);
    assert.equal(q.coveredFrom, null);
  });

  test('five-session month is shared over five', () => {
    const three = B.calculateUpfront({ membershipId: 'grassroots-1', days: ['Monday'], startDate: '2027-03-15', firstCollectionDate: '2027-04-01' });
    assert.deepEqual([three.lines[0].sessionsCovered, three.lines[0].sessionsInMonth, three.totalPence], [3, 5, 1800]);
    const four = B.calculateUpfront({ membershipId: 'grassroots-1', days: ['Monday'], startDate: '2027-03-08', firstCollectionDate: '2027-04-01' });
    assert.deepEqual([four.lines[0].sessionsCovered, four.totalPence], [4, 2400]);
  });

  test('closure month: the reduced month cost is what gets shared, so a joiner never pays more than a member', () => {
    const joiner = B.calculateUpfront({ membershipId: 'grassroots-1', days: ['Monday'], startDate: '2026-12-07', firstCollectionDate: '2027-01-01', closures: XMAS });
    const member = B.monthlyCharge({ membershipId: 'grassroots-1', days: ['Monday'], month: '2026-12', closures: XMAS });
    assert.equal(joiner.totalPence, 1500);
    assert.equal(joiner.totalPence, member.amountPence);
    const late = B.calculateUpfront({ membershipId: 'grassroots-1', days: ['Monday'], startDate: '2026-12-14', firstCollectionDate: '2027-01-01', closures: XMAS });
    assert.equal(late.totalPence, 750, '£15 month, 1 of 2 sessions');
  });

  test('rounds down to the penny using integer maths', () => {
    const q = B.calculateUpfront({ membershipId: 'grassroots-2', startDate: '2026-11-30', firstCollectionDate: '2026-12-01' });
    assert.deepEqual([q.lines[0].sessionsCovered, q.lines[0].sessionsInMonth], [1, 9]);
    assert.equal(q.totalPence, 555, '£50 × 1/9 = £5.555… -> £5.55');
    const odd = B.calculateUpfront({ membershipId: 'grassroots-1', days: ['Monday'], startDate: '2026-11-30', firstCollectionDate: '2026-12-01', monthlyPricePence: 3333 });
    assert.equal(odd.totalPence, 666, '£33.33 × 1/5 = £6.666 -> £6.66');
  });

  test('waives totals below the card minimum', () => {
    const q = B.calculateUpfront({ membershipId: 'grassroots-1', days: ['Monday'], startDate: '2026-11-30', firstCollectionDate: '2026-12-01', monthlyPricePence: 100 });
    assert.equal(q.calculatedPence, 20);
    assert.equal(q.waived, true);
    assert.equal(q.totalPence, 0);
  });

  test('a fully closed start month costs nothing for the part month', () => {
    const closures = [{ from: '2027-08-01', to: '2027-08-31' }];
    const q = B.calculateUpfront({ membershipId: 'grassroots-1', days: ['Monday'], startDate: '2027-08-16', firstCollectionDate: '2027-09-01', closures });
    assert.equal(q.totalPence, 0);
  });

  test('a changed plan price is used when given (admin-configured prices)', () => {
    const q = B.calculateUpfront({ membershipId: 'grassroots-1', days: ['Monday'], startDate: '2026-11-23', firstCollectionDate: '2026-12-01', monthlyPricePence: 3500 });
    assert.equal(q.totalPence, 1400);
  });
});

describe('no month is charged twice', () => {
  test('card coverage always ends the day before the first Direct Debit, for every start date and lead time', () => {
    const memberships = [['grassroots-1', ['Monday']], ['grassroots-1', ['Friday']], ['grassroots-2', []], ['development-1', ['Thursday']], ['development-2', []]];
    for (let offset = 0; offset < 120; offset++) {
      const today = new Date(Date.UTC(2026, 10, 1 + offset)).toISOString().slice(0, 10);
      for (const [id, days] of memberships) {
        for (const start of B.startDateOptions({ membershipId: id, days, today, closures: XMAS })) {
          const q = B.quote({ membershipId: id, days, startDate: start, today, closures: XMAS });
          assert.ok(q.firstCollectionDate >= start, 'Direct Debit never before start');
          assert.ok(q.firstCollectionDate >= q.earliestChargeDate, 'never an impossible collection date');
          assert.ok(q.firstCollectionDate.endsWith('-01'));
          const months = q.lines.map((l) => l.month);
          assert.equal(new Set(months).size, months.length, 'each month once');
          assert.ok(months.every((m) => m < q.firstCollectionDate.slice(0, 7)), 'card months end before the Direct Debit month');
          assert.ok(q.lines.every((l) => l.coveredSessionDates.every((d) => d >= start && d < q.firstCollectionDate)));
          assert.ok(Number.isInteger(q.totalPence) && q.totalPence >= 0);
        }
      }
    }
  });
});

describe('monthly Direct Debit amount (full price at 4 or 8 sessions, reduced below that)', () => {
  const charge = (membershipId, days, month, closures = []) => B.monthlyCharge({ membershipId, days, month, closures });

  test('one session a week: full price for four sessions, and no extra for five', () => {
    const four = charge('grassroots-1', ['Friday'], '2026-11');
    assert.equal(four.sessions, 4);
    assert.equal(four.amountPence, 3000);
    assert.equal(four.reduced, false);
    const five = charge('grassroots-1', ['Monday'], '2026-11');
    assert.equal(five.sessions, 5);
    assert.equal(five.amountPence, 3000);
  });

  test('one session a week: a five-session month that loses one still pays full price', () => {
    const c = charge('grassroots-1', ['Monday'], '2026-11', [{ date: '2026-11-09' }]);
    assert.equal(c.sessions, 4);
    assert.equal(c.amountPence, 3000);
    assert.equal(c.reduced, false);
  });

  test('one session a week: under four sessions is price x sessions / 4', () => {
    const three = charge('grassroots-1', ['Friday'], '2026-11', [{ date: '2026-11-13' }]);
    assert.equal(three.sessions, 3);
    assert.equal(three.minimumSessions, 4);
    assert.equal(pounds(three.amountPence), '22.50');
    assert.equal(three.reduced, true);
    const xmas = charge('grassroots-1', ['Monday'], '2026-12', XMAS);
    assert.deepEqual(xmas.sessionDates, ['2026-12-07', '2026-12-14']);
    assert.equal(pounds(xmas.amountPence), '15.00');
  });

  test('two sessions a week: full price for eight or more, price x sessions / 8 below', () => {
    assert.equal(charge('grassroots-2', [], '2027-02').sessions, 8);
    assert.equal(charge('grassroots-2', [], '2027-02').amountPence, 5000);
    assert.equal(charge('grassroots-2', [], '2026-11').sessions, 9);
    assert.equal(charge('grassroots-2', [], '2026-11').amountPence, 5000);
    const seven = charge('grassroots-2', [], '2027-02', [{ date: '2027-02-15' }]);
    assert.equal(seven.sessions, 7);
    assert.equal(pounds(seven.amountPence), '43.75');
    const xmas = charge('grassroots-2', [], '2026-12', XMAS);
    assert.equal(xmas.sessions, 5);
    assert.equal(pounds(xmas.amountPence), '31.25');
  });

  test('a month with no sessions costs nothing', () => {
    const c = charge('grassroots-1', ['Monday'], '2027-02', [{ from: '2027-02-01', to: '2027-02-28' }]);
    assert.equal(c.sessions, 0);
    assert.equal(c.amountPence, 0);
  });

  test('a closure for one programme leaves the other at full price', () => {
    const devOnly = [{ from: '2027-02-01', to: '2027-02-14', programmeId: 'development' }];
    assert.equal(charge('grassroots-1', ['Monday'], '2027-02', devOnly).amountPence, 3000);
  });

  test('part pennies round down, and bad input is refused', () => {
    const c = B.monthlyCharge({ membershipId: 'grassroots-1', days: ['Friday'], month: '2026-11', closures: [{ date: '2026-11-13' }], monthlyPricePence: 3333 });
    assert.equal(c.amountPence, 2499);
    assert.throws(() => charge('grassroots-1', ['Monday'], '2026-13'));
    assert.throws(() => charge('nope', ['Monday'], '2026-11'));
  });
});

describe('start dates', () => {
  test('only the chosen weekday, within the window, excluding closures', () => {
    const opts = B.startDateOptions({ membershipId: 'grassroots-1', days: ['Monday'], today: '2026-12-10', closures: XMAS });
    assert.deepEqual(opts, ['2026-12-14', '2027-01-04']);
  });

  test('two-session memberships offer both days', () => {
    const opts = B.startDateOptions({ membershipId: 'development-2', today: '2027-02-01' });
    assert.ok(opts.includes('2027-02-04') && opts.includes('2027-02-05'));
    assert.ok(opts.every((d) => ['Thursday', 'Friday'].includes(new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' }))));
  });
});
