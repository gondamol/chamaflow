# ChamaFlow

**Banks digitize money. We digitize the meeting and the trust.**

WhatsApp-native group trust software for informal African savings groups (chamas / ROSCAs / ASCAs). Soft ledger first — bank optional.

## Features

- Soft ledger: members, contributions, payouts, fines (local-first)
- **Safe live board** (`#/b/<link>`): read-only board link that is not the group's password
- **Public cycle board** + optional **live cloud board** (`#/live/CODE`)
- **WhatsApp reminders** + payment claims (Nililipa)
- **Merry-go-round** order, skip, cycle calendar
- **Cloud multi-device** (Supabase): sign in by email code, invite people with roles (chair / treasurer / secretary / member), enforced by the database
- **Table banking loans** — issue, guarantors, repayments, pot math
- **M-Pesa STK / partners** — Till/Paybill labels + Daraja STK API (demo without secrets)
- Treasurer landing, Free/Pro pricing, EN + Swahili CTA
- **Trust ledger:** every change goes into an append-only, hash-chained history (who, what, when). Money entries are never edited or deleted; mistakes are fixed with reversing entries that stay visible
- **Statements:** group statement plus per-member statements (screen, PDF, CSV, WhatsApp text) in English or Kiswahili
- **Exports and backup:** full ledger / history / summary CSV; JSON backup and restore (checksummed, restores as a separate copy)
- **Offline:** installable PWA; the app opens with no network and the ledger stays on the phone

## Run

```bash
npm install
npm run dev
```

## Cloud setup (optional)

Full instructions (Supabase project, sign-in email, migrations in order, Vercel
env vars, Daraja sandbox to production, go-live checklist): **[DEPLOY.md](DEPLOY.md)**.

Short version for local development:

```bash
cp .env.example .env.local   # set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY
npm run dev
```

Without Supabase the app is fully local (one phone). With Supabase:

- **Share code only (old way):** anyone with the 8-character code can read and write the group.
- **Protected group (recommended):** the treasurer signs in with an email code and taps
  *Protect this group*. From then on only invited, signed-in people can open it, each with
  a role, and the share code alone no longer works.

| Role | Can do |
|------|--------|
| Chair | Everything, including giving roles and removing people |
| Treasurer | All money entries and corrections, invite secretaries and members |
| Secretary | Members, payment claims, cycle and schedule. No money entries |
| Member | Read only: dashboard, own statement, history. Can pay their own contribution by M-Pesa prompt |

The database enforces these roles and the ledger rules (money entries are never edited
or deleted, every change has a history entry), not just the app.

## M-Pesa STK (optional)

Server-only Vercel env vars (never `VITE_*`): `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`,
`MPESA_SHORTCODE`, `MPESA_PASSKEY`, `MPESA_ENV`, `MPESA_CALLBACK_URL`, `MPESA_CALLBACK_TOKEN`,
plus optional `MPESA_MAX_AMOUNT`, `MPESA_PARTY_B`, `MPESA_TRANSACTION_TYPE`,
`SUPABASE_SERVICE_ROLE_KEY`. See DEPLOY.md.

Without them, STK runs in **demo mode** (no real charge). The treasurer always confirms
the contribution; with the service key and callback token set, the M-Pesa receipt is shown
to confirm against.

## Tests

```bash
npm test                  # unit tests
npm run test:db           # SQL rules in a throwaway Postgres container (Docker)
npm run test:integration  # app ledger operations through the real SQL rules (Docker)
```

## Deploy

Merging to `master` deploys on Vercel. Apply database migrations **before** merging
app changes that use them (see DEPLOY.md).

## Monetization

- **Free:** soft ledger, public board, small groups  
- **Pro (~KSh 299–499/group/mo):** multi-admin cloud, loans, STK, bulk tools  
- **Setup:** treasurer training fee  

## Stack

React + TypeScript + Vite · Supabase (optional) · lucide-react · jsPDF · Vercel serverless (`/api/mpesa/*`)
