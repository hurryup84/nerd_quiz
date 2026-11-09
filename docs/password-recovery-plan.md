# Password Recovery via Email Code (Plan)

Status: **planned, not started** · Created: 2026-11-06

## Goal

Users who forgot their password (or username) can request a **6-digit code** sent to the email address
registered for their account, enter it together with a new password, and log in again.

## Decisions made

| Topic | Decision | Reason |
|---|---|---|
| Auth system | Keep the existing NestJS + Passport + JWT auth and Prisma users | No migration needed; codes are generated and verified in our own backend |
| Supabase | **Not used** in nerd_quiz | Keep projects separate (ferienhaus uses Supabase Auth's mailer, nerd_quiz will not) |
| Mail provider | **Resend** (free tier: ~3,000 mails/month, 100/day; check current limits) | Clean HTTP API + Node SDK; we own a domain |
| Strato SMTP | Not used | Render free tier blocks outbound SMTP ports (25/465/587), so it would fail in production |
| Domain / DNS | Domain hosted at **Strato**; only DNS records are added there | Resend sends; Strato just hosts the DNS |
| Sending address | Subdomain, e.g. `noreply@mail.<domain>.de` | Doesn't interfere with any Strato mailbox / SPF on the main domain |
| Provider coupling | All sending goes through one `MailService` | Switching provider later = change one file |

## Open decisions

- [ ] Is email **required** at registration, or **optional** (existing users add it in settings)?
  Existing users have no email, so they need a way to add one either way.
- [ ] Verify the email address with a code when it is set or changed? (Recommended: yes, using the same code mechanism.)
- [ ] Invalidate existing sessions after a password reset (`tokenVersion` in JWT)? JWTs currently live 30 days.
- [ ] Wording/language of the email and UI texts.

---

## Implementation steps

### Step 0: Resend + Strato DNS setup (manual, outside the code)

1. Create an account at resend.com → **Domains → Add Domain** → use a subdomain like `mail.<domain>.de`.
2. Copy the DNS records Resend shows (DKIM TXT `resend._domainkey…`, MX + SPF TXT on `send…`, optional DMARC TXT).
3. Add them in Strato: **Domains → Verwalten → DNS-Einstellungen** (create the subdomain first if needed;
   Strato edits TXT/MX records per subdomain).
4. Click **Verify** in Resend (Strato DNS can take minutes to hours to propagate).
5. Create an API key with **"Sending access"** only.
6. Add env vars to `backend/.env` (local) and to the Render backend service:
   ```
   RESEND_API_KEY=re_...
   MAIL_FROM="Nerd Quiz <noreply@mail.<domain>.de>"
   ```
   Until the domain is verified, Resend can only send to the account owner's own address, which is enough for local testing.

### Step 1: Database schema

File: [backend/prisma/schema.prisma](../backend/prisma/schema.prisma)

- `User`: add
  - `email String? @unique`
  - `emailVerifiedAt DateTime?`
  - (optional, see open decisions) `tokenVersion Int @default(0)`
  - relation `resetCodes PasswordResetCode[]`
- New model:
  ```prisma
  model PasswordResetCode {
    id        Int       @id @default(autoincrement())
    userId    Int
    purpose   String    // "RESET_PASSWORD" | "VERIFY_EMAIL"
    codeHash  String
    expiresAt DateTime
    attempts  Int       @default(0)
    usedAt    DateTime?
    createdAt DateTime  @default(now())

    user User @relation(fields: [userId], references: [id], onDelete: Cascade)

    @@index([userId, purpose])
  }
  ```
- Add a checked-in migration: `backend/prisma/migrations/<timestamp>_add_email_and_reset_codes/migration.sql`.
  SQLite can't add a UNIQUE column via `ALTER TABLE`, so add `email` as a plain column and create a
  separate `CREATE UNIQUE INDEX "User_email_key" ON "User"("email")`.
- **Important for Turso/Render:** [backend/scripts/bootstrap-db.cjs](../backend/scripts/bootstrap-db.cjs) applies
  incremental changes **by hand** (see the `missingTeamExcludedCategory` / `missingPlayCount` checks). Add:
  - a check for the missing `User.email` column → `ALTER TABLE "User" ADD COLUMN "email" TEXT;` + unique index,
    `emailVerifiedAt`, (`tokenVersion`)
  - a check for the missing `PasswordResetCode` table → `CREATE TABLE IF NOT EXISTS …` + index
  - add `PasswordResetCode` to `REQUIRED_TABLES` only if that doesn't break the "incremental update" path
    (check the order of the checks in `hasRequiredSchema` / `bootstrapLibsqlSchema`).
- Run `npx prisma generate` and apply the change locally (`nvm use 22` first).

### Step 2: Mail module (backend)

- `npm install resend` in `backend/`.
- New `backend/src/mail/mail.module.ts` + `mail.service.ts`:
  - reads `RESEND_API_KEY`, `MAIL_FROM` via `ConfigService`
  - `sendCode(to: string, code: string, purpose, username)`: plain-text + simple HTML email
  - **dev fallback:** if `RESEND_API_KEY` is not set, log the code to the console instead of sending
    (so local dev works without a key)
- Register `MailModule` in [app.module.ts](../backend/src/app.module.ts) and import it in `AuthModule`.

### Step 3: Code generation and verification (backend)

New service, e.g. `backend/src/auth/reset-code.service.ts`:

- `createCode(userId, purpose)`:
  - delete or invalidate previous unused codes for that user and purpose
  - `crypto.randomInt(0, 1_000_000).toString().padStart(6, '0')`
  - store **only a hash** (sha256 with a server-side secret/pepper, or argon2), `expiresAt = now + 15 min`
  - return the plain code (only to hand to `MailService`)
- `verifyCode(userId, purpose, code)`:
  - find the latest unused, unexpired code
  - if `attempts >= 5` → reject (code is burned)
  - wrong code → `attempts++`, reject
  - correct → set `usedAt`, accept
- Optional: a cooldown so a new code can be requested at most every 60 s per user.

### Step 4: Auth endpoints (backend)

File: [backend/src/auth/auth.controller.ts](../backend/src/auth/auth.controller.ts) (+ service)

- `POST /auth/forgot-password { email }`
  - normalize the email (trim + lowercase)
  - if a user with a **verified** email exists → create code + send mail (include the **username** in the mail too)
  - **always** return `200 { message: "If the address is registered, a code was sent." }` (no user enumeration)
- `POST /auth/reset-password { email, code, newPassword }`
  - validate with DTOs (`@IsEmail`, `@Length(6, 6)`, `@MinLength(4)` same as register)
  - verify the code → `argon2.hash(newPassword)` → update `passwordHash` (+ `tokenVersion++` if chosen)
  - generic error on failure ("Invalid or expired code")
- Rate limiting: `npm install @nestjs/throttler`; tight limits on both endpoints (e.g. 5 per 15 min per IP).
- If `tokenVersion` is used: include it in the JWT payload in `login()` and compare it in
  [jwt.strategy.ts](../backend/src/auth/jwt.strategy.ts).

### Step 5: Managing the email (backend)

- `RegisterDto`: add `email` (`@IsEmail()`, optional or required depending on the open decision); normalize it;
  return `409` if it is already taken (same pattern as unique usernames in
  [users.service.ts](../backend/src/users/users.service.ts)).
- `PUT /auth/email { email }` (JWT protected) → store as unverified, send a `VERIFY_EMAIL` code
- `POST /auth/email/verify { code }` (JWT protected) → set `emailVerifiedAt`
- `GET /auth/me` → also return `email` and `emailVerified` so the UI can show status/hints.

### Step 6: Frontend

- [frontend/src/api/client.ts](../frontend/src/api/client.ts): add `forgotPassword`, `resetPassword`, `setEmail`, `verifyEmail`.
- [LoginPage.tsx](../frontend/src/pages/LoginPage.tsx): add a **"Forgot password?"** link → `/forgot-password`.
- New `ForgotPasswordPage.tsx` (public route in [App.tsx](../frontend/src/App.tsx)):
  1. enter email → "code sent" message (same message regardless of whether the address exists)
  2. enter 6-digit code + new password + repeat → on success, redirect to `/login` with a success notice
- [RegisterPage.tsx](../frontend/src/pages/RegisterPage.tsx): email field.
- Settings: email section (set/change + verify code) next to or inside
  [ChangePasswordPage.tsx](../frontend/src/pages/ChangePasswordPage.tsx) (route `/settings/password`),
  or a new `/settings/email` page.
- Optional: a hint/banner for logged-in users without a verified email ("Add an email to be able to recover your account").

### Step 7: Admin fallback (optional, quick win)

- In [AdminUsersPage.tsx](../frontend/src/pages/AdminUsersPage.tsx): show the user's email and add an
  "admin sets new password" action, for users who never added an email.

### Step 8: Testing

- Unit tests for the reset-code service: expiry, max attempts, single use, old codes invalidated.
- e2e test in `backend/test/`: forgot → (code from mocked `MailService`) → reset → login with the new password.
- Manual test locally with the console-log fallback, then with the real Resend key (to your own address).

### Step 9: Rollout

1. Set `RESEND_API_KEY` and `MAIL_FROM` on Render.
2. Deploy the backend; check the logs to confirm the bootstrap applied the incremental schema changes on Turso.
3. Deploy the frontend.
4. Tell existing users to add and verify their email in settings.
5. Update [README.md](../README.md): new env vars + Resend/Strato DNS setup.
6. Update the website ([website/datenschutz.html](../website/datenschutz.html): email address as account data,
   sending via Resend, Inc., USA; [website/support.html](../website/support.html): "forgot password" answer),
   then `npx wrangler deploy`.
