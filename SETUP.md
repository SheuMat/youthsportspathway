# YSP website: setup and operations

The site is still plain HTML/CSS/JS. The forms, free taster requests, membership registration and GoCardless are handled by a small Node.js backend in `api/`. On Vercel it runs as a serverless function (`api/handler.js`, with shared code in `api/_lib/`). Locally, `server/index.js` serves the pages and the same API. The site has no build step and no framework.

## Run locally

```bash
cp .env.example .env      # then fill in ADMIN_TOKEN (and GoCardless sandbox keys if testing payments)
npm install               # optional: only needed for email notifications (nodemailer)
npm run dev               # http://localhost:8000
npm test                  # automated tests (uses a mock GoCardless API)
npm run check             # static checks: links, headings, banned claims, secrets
```

Requires Node.js 22.13 or later. Locally, data is stored in SQLite at `DATABASE_PATH` (default `data/ysp.sqlite`). On Vercel it is stored in Postgres (`DATABASE_URL`); Neon includes point-in-time backups.

## Hosting (Vercel)

The main address is **https://www.youthsportspathway.co.uk**. `youthsportspathway.co.uk`, `youthsportspathway.com` and `www.youthsportspathway.com` all redirect there permanently (308), keeping the page path. Domains are managed in Vercel → Domains; DNS for both domains is at GoDaddy. The `.co.uk` zone also holds the Microsoft 365 email records (MX, autodiscover, DKIM, SPF, DMARC), which must not be changed when editing website records.

The site is deployed by Vercel from `main`. Vercel serves static pages directly and rewrites `/api/*` to `api/handler.js` (see `vercel.json`). Vercel has no persistent disk, so **the live site needs a Postgres database.** Until `DATABASE_URL` is set, the forms show "Online forms are temporarily unavailable — please email…".

One-time setup in the Vercel dashboard (project **youthsportspathway**):

1. **Storage → Create Database → Neon (Postgres)**, free plan, region London (or nearest). Connect it to the project for Production and Preview. This sets `DATABASE_URL`. Tables are created automatically on first use.
2. **Settings → Environment Variables** (Production; Preview too if you want to test there):
   - `ADMIN_TOKEN`: a long random string (`openssl rand -hex 24`).
   - `PUBLIC_BASE_URL`: `https://www.youthsportspathway.co.uk`
   - Email: `RESEND_API_KEY` (see "Email (Resend)" below).
   - GoCardless sandbox (when ready): `GOCARDLESS_ENVIRONMENT=sandbox`, `GOCARDLESS_ACCESS_TOKEN`, `GOCARDLESS_WEBHOOK_SECRET`.
3. **Deployments → Redeploy** the latest production deployment so the variables take effect.
4. Check `https://www.youthsportspathway.co.uk/api/health`. It should show `"database":"postgres"`.

Locally, the same code uses SQLite (`DATABASE_PATH`) unless `DATABASE_URL` is set. To run the tests against Postgres: `TEST_DATABASE_URL=postgres://user@host:port/postgres npm test`.

## Where things are configured

| What | Where |
|---|---|
| Programmes, session days and times, venue, prices, membership products | `js/site-data.js`, used by the timetable, programme cards, forms and server |
| Pause paid sign-ups for a programme (e.g. while sessions are being arranged) | set `paidRegistrationOpen: false` for it in `js/site-data.js`; both programmes are currently open |
| Partners / testimonials (currently empty) | `partners` / `testimonials` arrays in `js/site-data.js` |
| WhatsApp invite link (currently none) | `contact.whatsappUrl` in `js/site-data.js` |
| Secrets, GoCardless mode, billing switches | environment variables (`.env.example`) |

## Admin page

Go to `/admin.html`.

**First time:** the page asks you to set up an account. Enter the `ADMIN_TOKEN` value from Vercel, your name, email and a password of at least 12 characters, then scan the QR code with an authenticator app and enter its 6-digit code. Once an account exists, the set-up page closes and `ADMIN_TOKEN` no longer opens the admin area.

**Signing in:** email, password and the current authenticator code. Sessions last 12 hours, in a secure HttpOnly cookie. Five wrong attempts lock the account for 15 minutes. Sign-ins, failures and settings changes are recorded in `audit_log`.

**Programmes & prices tab:** programme names, ages, descriptions, session days and times, capacities (blank = no limit), whether tasters and online paid registration are open, membership prices, closures and billing rules. Changes are saved in the database (`settings` table) and appear on the website within a couple of minutes. The built-in values in `js/site-data.js` are the defaults and are used if the database is unavailable. New prices apply to new registrations.

**Submissions tab:**

- **Taster requests:** confirm (emails the parent), decline, or mark attended.
- **Registrations:** view the registration, mandate, collection and last-payment status separately. You can make a registration active without waiting for the card payment, end a membership, or reject a registration.
- **Cancelled sessions and swaps:** when members lose a session in a month, the Monthly Direct Debit tab shows a banner. Choose a reply-by date and press the email button: each affected parent gets a private link listing the cancelled sessions, where they can swap each one for any other running Grassroots or Development session that month (with space), or take the reduced payment. A swap counts as a session in that month's amount. No reply means the reduced payment. Choices lock at the reply-by date or once that month is collected, so email first and collect after the reply-by date. The swap is only offered through this email.
- **Monthly Direct Debit:** there is no fixed GoCardless subscription, because the amount depends on the sessions running each month. Open this tab (this month or next month), check each member's sessions and amount, then press Collect. That creates one GoCardless payment per member, dated the 1st when GoCardless can still make that date, otherwise as soon as it can. Collect is safe to press again: a member is never charged twice for a month, and anyone who failed or joined the list later is picked up. If a session is cancelled after that month was collected, add the closure and the difference comes off the member's next payment. Check the closure dates on the Programmes & prices tab first: they decide the amounts.
- **Payments and enquiries:** view them.

If email isn't configured, nothing is emailed. Check this page for new submissions.

## Membership billing rules (agreed with the owner)

The calculator is `api/_lib/membership-billing.js` (tests: `tests/membership-billing.test.js`).

- Monthly Direct Debits are collected on the **1st** and cover that calendar month. The amount is always the full monthly price, even in months with closures.
- The first Direct Debit is the first 1st on or after both the start date and the earliest date GoCardless can collect. Before the mandate exists this is estimated (registration date + the lead time in working days, skipping weekends and bank holidays). After the mandate exists, GoCardless's real `next_possible_charge_date` is used.
- Every month before the first Direct Debit is paid upfront by card: the start month as that month's cost ÷ sessions running that month × sessions remaining; any later month at that month's cost. A month's cost is what the Direct Debit would take: the full price when 4 sessions (one a week) or 8 (two a week) or more are running, otherwise price × sessions ÷ 4 (or 8). Closures are removed first. Amounts are in whole pence, rounded down. Totals below the minimum card charge (default 30p) are waived.
- Start dates must be one of the child's session dates within the start window (default 28 days).
- Order: the parent sets up the Direct Debit first, then pays any upfront amount by card, using the recalculated amount.
- Failed payments: first failure → the Direct Debit is retried once automatically; second failure → the parent is emailed a reminder with a card payment link and the membership is flagged for review. No automatic cancellation.

### Cancellation policy (agreed draft)

- Cancel any time by emailing info@youthsportspathway.co.uk.
- Cancel at least 14 days before the 1st to stop that month's Direct Debit; otherwise that month is collected and the membership ends at the end of it.
- 14-day cooling-off for online sign-ups: if the child has already started, the upfront payment is refunded minus sessions attended. After 14 days, upfront payments are non-refundable.
- No refunds or credits for sessions a child misses. Sessions YSP cancels get a make-up session or credit.
- A Direct Debit cancelled at the bank without telling YSP counts as a cancellation; any amount owed is requested by payment link.
- No pausing for now.

## GoCardless

The integration uses GoCardless Billing Requests with the hosted Billing Request Flow. Parents enter their bank details on GoCardless's own page, so YSP never handles them.

1. In the GoCardless **sandbox** dashboard (manage-sandbox.gocardless.com), go to Developers → Create → Access token (read-write). Put it in `GOCARDLESS_ACCESS_TOKEN`; it starts with `sandbox_`.
2. Go to Developers → Create → Webhook endpoint, with URL `https://www.youthsportspathway.co.uk/api/webhooks/gocardless`. Copy its secret into `GOCARDLESS_WEBHOOK_SECRET`.
3. Set `PUBLIC_BASE_URL` to the site's public HTTPS URL; it is used for the redirect back to `register-complete.html`.
4. Test using the sandbox's test bank details. Check that the webhooks update the admin page.
5. **Go-live, only with the owner's explicit approval:** create live credentials, then set `GOCARDLESS_ENVIRONMENT=live`, `GOCARDLESS_LIVE_APPROVED=true` and the live token and secret. The server refuses live mode without the approval flag, and refuses a mismatched sandbox or live token.

Keys stay on the server only and never appear in frontend files (`npm run check` scans for this).

### Lifecycle

```
register form (programme, days, start date, child's date of birth) → estimated quote stored
  → billing request + hosted flow → parent authorises the Direct Debit on GoCardless
  → billing_requests.fulfilled (webhook, or checked server-side when the parent returns) → mandate linked (NOT a payment)
  → final quote using the mandate's next_possible_charge_date
      upfront £0  → active straight away (monthly payments are then sent from the admin Monthly Direct Debit tab)
      upfront > £0 → registration 'awaiting_upfront_payment'; parent pays on Stripe Checkout
        → checkout.session.completed (Stripe webhook, or the session checked server-side) → active
  → webhook payments.* → payment status tracked (confirmed / paid_out / failed / charged_back…)
```

- Webhooks are verified by HMAC signature; an invalid signature gets HTTP 498.
- Each event ID is processed once, so duplicate deliveries are ignored.
- Monthly payments use one idempotency key per member per month, and Checkout one per attempt, so retries never create a second charge.
- A Checkout is reused while it is open; if the first Direct Debit date has moved, the amount is recalculated (and any open Checkout expired) before the parent can pay.
- Stripe webhooks are verified with the `Stripe-Signature` header (5-minute tolerance) and each event ID is processed once.
- Failed payments, failed or cancelled mandates email YSP when email is configured, and are always shown in admin.
- Parents who tick "I already pay YSP by Direct Debit" are **not** sent to GoCardless. They are flagged for review so no duplicate mandate is created.
- The same parent email, child and programme cannot be registered twice while a registration is active or pending.

## 1:1 coaching bookings (Stripe card payment)

Book Now → "Book a 1:1" (`book.html#one`). Prices, slots and how far ahead parents can book are in `js/site-data.js` under `oneToOne`.

```
parent picks single session / block of 5 / block of 10, a weekly slot and a date
  → booking saved as 'pending_payment'; the slot is held for 35 minutes
  → parent pays on Stripe Checkout
  → checkout.session.completed (Stripe webhook, or the session checked server-side on booking-complete.html) → 'paid', emails sent
  → not paid in time, or checkout.session.expired → 'expired', the slot is free again
```

- One child per slot: the database refuses a second booking for the same date and time.
- **Blocks are paid for first, with no day chosen.** After paying, the parent is emailed a private link (`my-sessions.html?ref=…`) showing how many sessions are left. They book one session at a time, any free slot, whenever they like. Each booking emails YSP and the parent. Anyone holding the link can use the sessions, so it is only ever emailed to the parent.
- In the database a block is one `bookings` row with no date; each session booked from it is its own row with `block_id` set and status `booked`. Sessions left = block size − those rows.
- **Lost link:** opening `my-sessions.html` without a link (or with a wrong one) shows "Email Me My Link". The link is sent only to the address the block was bought with, and the page gives the same answer whether or not the address is known. Admin also has **Resend link** on a paid block.
- Cancelling a block session in admin frees the slot and puts the session back in the block. The parent is not emailed.
- A `requested` booking (taken while card payments were off) has a **Mark as paid** button in admin for money received another way. For a block this is what emails the parent their booking link.
- Dates closed for the whole site (Admin → closures with no programme chosen) are not offered.
- If card payments are not ready (no `STRIPE_SECRET_KEY` or no `STRIPE_WEBHOOK_SECRET`), the form still works: the booking is saved as `requested`, nothing is charged, and YSP is emailed to confirm and arrange payment.
- Admin → "1:1 bookings" lists them. **Cancel** frees the slot; it does **not** refund — refund in the Stripe dashboard.
- Uses the same Stripe keys and the same webhook endpoint as the upfront membership payment. No extra setup.

## Email (Resend)

Every booking, membership registration and enquiry is emailed to **info@youthsportspathway.co.uk** (`NOTIFY_TO`). Replying to one of these emails goes straight to the parent. Parents get an acknowledgement email; their replies go to info@.

**Email-only mode:** if `RESEND_API_KEY` is set but `DATABASE_URL` isn't, the forms still work. Submissions are emailed but not stored, there's no admin page, and no Direct Debit is set up. If the email to YSP fails, the parent sees "please try again" rather than a false confirmation.

Setup:
1. Create a Resend account at resend.com, then go to **Domains → Add Domain** → `youthsportspathway.co.uk` (region EU / Ireland).
2. Add the DNS records Resend shows at GoDaddy (DNS for youthsportspathway.co.uk). They are on the `send` and `resend._domainkey` names, so they **don't affect the Microsoft 365 email** on the main domain. Leave the existing MX/SPF/DKIM/DMARC records alone.
3. Once Resend shows the domain as Verified, create an API key (Sending access) and add these in Vercel → Settings → Environment Variables (Production):
   - `RESEND_API_KEY` = the key
   - `EMAIL_FROM` = `Youth Sports Pathway <bookings@youthsportspathway.co.uk>` (the default)
   - `NOTIFY_TO` = `info@youthsportspathway.co.uk` (the default)
4. Redeploy. `/api/health` should show `"email":"resend"`.

SMTP (`SMTP_*`, requires `npm install`) is supported as a fallback if Resend isn't used.

## Book Now page

`book.html` is the single booking page (the red **Book Now** menu button):
- **Book a Free Taster:** the free taster request form.
- **Join & Pay Monthly:** four membership plans (Grassroots or Development, 1 or 2 sessions a week). Choosing one opens the membership form with that plan selected.

`taster.html` and `register.html` redirect here. Links can open a path directly:
- `book.html?mode=taster&programme=grassroots&day=Monday`
- `book.html?mode=join&membership=development-2`

## One free taster per child

Checked when a database is connected (in email-only mode there's no history to check):
- **Refused:** the same child (name compared ignoring case, spacing and accents) with the same parent email **or** phone (`+44`/`07…` treated as the same number). The parent is told there's one free taster per child and offered the membership options.
- **Allowed but flagged:** the same parent email or phone with a different child (likely a sibling), the same child name and age with different contact details, or a child who already has a membership registration. The email to info@ starts "⚠ Possible repeat", and the reason shows in the admin "Repeat check" column.
- **Declined** taster requests don't count, so the family can rebook.

## Booking form consents

The Book Now (free taster) and membership forms collect:
- **Emergency contact** name and telephone (required).
- **Medical conditions, allergies or additional needs** (optional).
- **Consent:**
  - Required: parent/guardian permission to take part.
  - Required: emergency first aid and medical treatment.
  - Required: an explicit yes or no for photo and video use.
  - Required: the privacy acknowledgement.
  - Optional: marketing emails.

All of these are stored with the booking (when a database is connected) and included in the email to YSP. A "NO" to photos is shown prominently.
