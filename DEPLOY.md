# Deploying ChamaFlow

The app is a static PWA plus two Vercel functions (`api/mpesa/stk-push.js`,
`api/mpesa/callback.js`). Supabase is optional: without it the app works on one
phone with no account. Merging to `master` deploys to Vercel.

Order matters: **database first, then env vars, then merge the app.** Every new
client falls back to the older database functions, but the reverse is not true.

---

## 1. Supabase project

1. Create a project at <https://supabase.com> (region close to Kenya, e.g. `eu-west`
   or `af-south-1` if offered). Save the database password in a password manager.
2. **Project Settings → API**: note the *Project URL*, the *anon public* key and the
   *service_role* key. The service_role key bypasses all security: it goes only into
   Vercel as `SUPABASE_SERVICE_ROLE_KEY`, never into the app, never into a `VITE_*` var,
   never into git or chat.
3. **Authentication → Providers → Email**: enabled. Keep "Confirm email" on.
4. **Authentication → Email Templates → Magic Link**: the app asks people to type a
   6-digit code, so the template must contain the code. Replace the body with e.g.:

   ```html
   <h2>Your ChamaFlow sign-in code</h2>
   <p>Enter this code in ChamaFlow: <strong>{{ .Token }}</strong></p>
   <p>It expires in 1 hour. If you did not ask for it, ignore this email.</p>
   ```

   Do the same for the **Confirm signup** template (first sign-in of a new email).
5. **Authentication → URL Configuration**: *Site URL* = your production URL
   (e.g. `https://chamaflow.vercel.app`). Add the same URL with a trailing `/` to
   *Redirect URLs*, plus preview URLs if you test sign-in on previews
   (`https://*-yourteam.vercel.app/`).
6. **Authentication → SMTP**: the built-in sender is limited to a few emails per hour
   and is for testing only. Before real users, set a custom SMTP provider
   (Resend, Postmark, SendGrid, Amazon SES...) with a sender on your own domain.
7. **Authentication → Rate Limits**: defaults are fine to start; check "emails sent
   per hour" matches your SMTP plan.

## 2. Migrations (in this order)

Run each file in **SQL Editor → New query**, one at a time, in this order. Each file is
safe to run again.

| # | File | What it does |
|---|------|--------------|
| 1 | `supabase/schema.sql` | Fresh project only: `cloud_chamas` table, share-code RPCs, no direct table access. |
| 1b | `supabase/migrations/20261218000000_lock_cloud_chamas.sql` | Instead of #1 on an **existing** project that still has the old open policy. Same statements. |
| 2 | `supabase/migrations/20261219000000_idempotent_chama_push.sql` | Retry-safe pushes (`create_chama_v2`, `put_chama_v2`). |
| 3 | `supabase/migrations/20261220000000_accounts_roles_audit.sql` | Accounts, roles (chair / treasurer / secretary / member), invites, append-only server audit trail, ledger rules, safe board links, STK records. |

After #3, check in **Table Editor** that `chama_memberships`, `chama_invites`,
`chama_audit` and `mpesa_stk_requests` exist and show "RLS enabled".

Effect on existing data: nothing changes for existing groups until a signed-in
treasurer taps **Protect this group**. Unprotected groups keep working by share code,
exactly as before. Once protected, the share code alone is refused (old app versions
included) and only invited, signed-in people can open the group.

Before applying to production you can run the same files against a throwaway local
database:

```bash
npm run test:db           # SQL rules (Docker)
npm run test:integration  # the app's real ledger operations through the SQL rules (Docker)
```

## 3. Vercel environment variables

**Project → Settings → Environment Variables.** Names only here; values come from
Supabase and the Daraja portal. Set for *Production* (and *Preview* if you test there).

| Name | Where it is used | Required |
|------|------------------|----------|
| `VITE_SUPABASE_URL` | Browser (built into the app) | For cloud sync |
| `VITE_SUPABASE_ANON_KEY` | Browser (built into the app). Public by design | For cloud sync |
| `SUPABASE_URL` | Server (`/api/mpesa/*`). Falls back to `VITE_SUPABASE_URL` | Optional |
| `SUPABASE_ANON_KEY` | Server. Falls back to `VITE_SUPABASE_ANON_KEY` | Optional |
| `SUPABASE_SERVICE_ROLE_KEY` | Server only. Records STK prompts and callback results | For M-Pesa receipts |
| `MPESA_CONSUMER_KEY` | Server only | For live STK |
| `MPESA_CONSUMER_SECRET` | Server only | For live STK |
| `MPESA_SHORTCODE` | Server only. Paybill number, or the store number for a till | For live STK |
| `MPESA_PASSKEY` | Server only | For live STK |
| `MPESA_ENV` | `sandbox` or `production` | For live STK |
| `MPESA_CALLBACK_URL` | `https://<your-domain>/api/mpesa/callback` | Recommended |
| `MPESA_CALLBACK_TOKEN` | Random secret (see below) | For M-Pesa receipts |
| `MPESA_MAX_AMOUNT` | Max KES per prompt (default 100000, hard cap 250000) | Optional |
| `MPESA_PARTY_B` | Receiving number if different from `MPESA_SHORTCODE` (till number) | Optional |
| `MPESA_TRANSACTION_TYPE` | `CustomerPayBillOnline` (default) or `CustomerBuyGoodsOnline` (till) | Optional |
| `ALLOWED_ORIGINS` | Extra browser origins allowed to call `/api/mpesa/*`, comma-separated | Optional |

Rules:

- Anything named `VITE_*` is shipped to every browser. Only the URL and anon key go there.
- `VITE_*` values are read at build time: after changing them, **redeploy**.
- With no `MPESA_*` values the STK button runs in demo mode (no charge).

### The M-Pesa callback secret

Daraja does not sign its callbacks, so `/api/mpesa/callback` only trusts a request
that carries `?token=<MPESA_CALLBACK_TOKEN>`. `stk-push.js` adds it to the
callback URL it gives Safaricom.

- Generate it once: `openssl rand -hex 32`. Paste it straight into Vercel; do not
  keep it in files or chat.
- Callback results (status, receipt, amount) are written to the database only when
  **both** `MPESA_CALLBACK_TOKEN` and `SUPABASE_SERVICE_ROLE_KEY` are set, and only for
  prompts that `stk-push` itself recorded; the first result wins.
- To rotate: set the new value in Vercel and redeploy. Prompts sent before the redeploy
  carry the old token, so their results are refused (the treasurer can still confirm
  by M-Pesa message).
- The receipt is shown to the treasurer, who confirms the contribution. Nothing is
  credited automatically.

## 4. Daraja: sandbox, then production

**Sandbox** (no real money):

1. Create an app at <https://developer.safaricom.co.ke> with *M-Pesa Express (STK)*.
2. Use the sandbox test credentials: shortcode `174379`, the sandbox passkey shown in
   the portal's M-Pesa Express simulator, and your app's consumer key and secret.
3. Vercel *Preview* env: `MPESA_ENV=sandbox`, those four values, `MPESA_CALLBACK_URL`
   pointing at the preview domain, `MPESA_CALLBACK_TOKEN`.
4. Test with a Safaricom test phone from the portal. Check **Vercel → Logs** for
   `[mpesa callback]` lines with `resultCode`.

**Production** (real money):

1. The group or business needs its own M-Pesa **Paybill** or **Till (Buy Goods)**
   number, registered in the name of whoever receives the money (the chama, its
   SACCO, or your company as a collection agent). Collecting other people's money
   on your own number has legal and tax consequences: get advice first.
2. On the Daraja portal: **Go Live**, choose the shortcode, verify with the OTP sent
   to the shortcode's administrator phone (M-Pesa organisation portal access needed).
3. Safaricom emails the production **passkey**; the production app gives new
   consumer key and secret.
4. Set on Vercel *Production*: `MPESA_ENV=production`, the production
   `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_PASSKEY`, `MPESA_SHORTCODE`;
   for a **till**: `MPESA_TRANSACTION_TYPE=CustomerBuyGoodsOnline`,
   `MPESA_SHORTCODE` = store number, `MPESA_PARTY_B` = till number.
   `MPESA_CALLBACK_URL=https://<production-domain>/api/mpesa/callback`.
5. Redeploy and send one small prompt (KES 1-10) to your own phone. Confirm the
   receipt appears under *Check payment result* in the app.

## 5. Go-live checklist

Database

- [ ] Migrations 1 (or 1b), 2, 3 applied in order; the four new tables show "RLS enabled".
- [ ] `select count(*) from cloud_chamas;` works in the SQL editor; in the browser the
      anon key cannot read the table (only RPCs).
- [ ] Point-in-time recovery or daily backups on (paid plan) before real money.

Auth

- [ ] Email templates contain `{{ .Token }}`; a test sign-in receives a 6-digit code.
- [ ] Custom SMTP set up; Site URL and Redirect URLs are the production domain.

Vercel

- [ ] `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` set, then redeployed.
- [ ] `SUPABASE_SERVICE_ROLE_KEY` and `MPESA_*` set only as server variables.
- [ ] No secret in git: `git grep -n -E "service_role|sk_live|PASSKEY="` finds only docs.

App (on a real phone)

- [ ] Treasurer: sign in, create group, add members, **Protect this group**.
- [ ] Invite a second phone as member; it is read only and sees its own statement.
- [ ] A correction shows as a reversing entry; History shows the cloud record.
- [ ] Share the *board link* (`#/b/...`), not the share code. Old `#/live/CODE` links
      stop working once the group is protected.
- [ ] Export CSV/PDF and a JSON backup; restore the backup as a copy.
- [ ] Airplane mode: the app opens and records; pushes when back online.
- [ ] STK: one small real prompt, receipt visible, contribution confirmed from it.

## 6. Operations

- **Lost treasurer phone:** sign in on a new phone with the same email; the group
  is in *My cloud groups*. The chair can remove the old account under *People and roles*.
- **Leaked board link:** *New board link* in the account panel; the old link stops working.
- **Leaked invite link:** invites work once and expire after 3 days. Up to 50 open invites per group.
- **Erasure request (data protection):** the audit trail cannot be edited or deleted
  by any app user. An operator, in the SQL editor:

  ```sql
  begin;
  set local chamaflow.allow_purge = 'on';
  delete from public.cloud_chamas where share_code = 'XXXXXXXX';  -- cascades to memberships, invites, audit, stk
  commit;
  ```

  Record who asked, when and why outside the database.
- **Rolling back the app:** promote the previous Vercel deployment. The database
  stays; older app versions cannot open protected groups (they show an error) but
  cannot damage them.
