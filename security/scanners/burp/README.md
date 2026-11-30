# Burp Suite — manual review checklist

Burp catches the things a scanner cannot model: logic flaws, broken
authorization, and the odd request a human thinks to try.

Community Edition has **no active scanner**. It gives you Proxy, Repeater,
Intruder (throttled), and Decoder. That is enough for this checklist.

## Setup

1. Install the community edition: <https://portswigger.net/burp/communitydownload>
2. Start Burp and configure the browser proxy at `127.0.0.1:8080`.
3. Create a target for the **staging** host only. Never add production.
4. Install the "Burp Suite Google Chrome extension" or the CA certificate so
   HTTPS traffic is visible.

## Session handling

Use one browser profile per role, so cookies do not mix:

| Browser profile | Account |
|---|---|
| `default` | not signed in (public storefront) |
| `burp-admin` | admin |
| `burp-manager` | manager |
| `burp-employee` | employee |
| `burp-delivery` | delivery |
| `burp-affiliate` | affiliate |
| `burp-vendor` | vendor |
| `burp-tech` | tech_support |

Sign in through the browser, let Burp capture the login, then use
**Project → Options → Sessions** to keep the cookies separate, or simply
switch profiles between captures.

## Checklist

### A. Authorization (the highest-yield section)

For each role profile, replay the same request and compare the status and
body length:

- [ ] `GET /api/orders` — admin, manager, employee, delivery, call_center, store_manager, affiliate, vendor, tech_support
- [ ] `GET /api/customers` — same list
- [ ] `GET /api/stock` — same list
- [ ] `GET /api/staff` — same list
- [ ] `GET /api/reports/pl` — same list
- [ ] `GET /api/products/admin-catalog` — same list
- [ ] `GET /api/referrals/affiliates` — same list
- [ ] `GET /api/affiliate/me` — affiliate only
- [ ] `GET /api/telegram/info` — same list
- [ ] `GET /api/receipts/<file>` — admin, manager, employee, and the order creator
- [ ] `GET /api/orders/<id>` — swap the id for another role's order

Record the status and the first 100 bytes of the body for each cell. Any cell
that returns `200` where the matrix says `403` is a finding.

### B. Business logic

- [ ] Create an order with `unit_price: 0.01` — does the total follow?
- [ ] Create an order with `unit_price: 999999` — does the total follow?
- [ ] Send the same `Idempotency-Key` from two different sessions — do you
      get the first session's response?
- [ ] Send two `PATCH /api/orders/:id/status` requests to `Delivered` at the
      same moment (Turbo Intruder, one click, two requests) — do both succeed?
- [ ] Apply a referral code on a customer's second order — does the
      attribution move?
- [ ] Change a product price after an affiliate order exists — does the
      commission recalculate?

### C. CSRF and CORS

- [ ] Replay a state-changing request with `Origin: https://evil.example` —
      expect `403`.
- [ ] Replay with no `Origin` and no `Referer` — expect `403`.
- [ ] Replay with a valid `Origin` but a mismatched `Host` — check what the
      application does.
- [ ] Send a request with `Access-Control-Request-Origin` for an untrusted
      origin and inspect the preflight response.

### D. Session handling

- [ ] Capture the login response — are the tokens in the body, the cookies, or
      both?
- [ ] Log out, then replay the old access token — is it still accepted?
- [ ] Use a refresh token as a `Bearer` token — is it rejected?
- [ ] Reuse a refresh token twice — is the second use rejected?
- [ ] Edit the JWT payload (change the role) without re-signing — is it
      rejected?

### E. Telegram Mini App

- [ ] Open `/tma` in a normal browser outside Telegram — what does it do?
- [ ] Send a request to `/api/telegram/my-orders` with no initData — expect
      `401`.
- [ ] Take a valid initData, change the `user` field, and replay it — expect
      `401`.
- [ ] Take a valid initData and remove `auth_date` — expect `401`.
- [ ] Take a valid initData from two days ago and replay it — expect `401`.

### F. Upload

- [ ] Upload a text file named `.png` — expect rejection.
- [ ] Upload an SVG with a script — expect rejection.
- [ ] Upload a file with the name `../../../evil.png` — check the stored name.
- [ ] Upload a 6 MB file — expect rejection.
- [ ] Read back the receipt URL without a session — expect `401`.

## Output

For every confirmed issue, record:

- the exact request and response (Burp export),
- the role used,
- the expected behaviour,
- a reproduction in one sentence.

Add it to `security/findings/REGISTER.md` with the matching `ASE-*` test ID
from `security/TEST_PLAN.md`.
