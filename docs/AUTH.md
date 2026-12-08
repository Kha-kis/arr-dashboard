# Authentication System

> Versioned developer reference for the authentication system.

## Overview

Three authentication methods (configured during setup):

| Method | Requires | Notes |
|--------|----------|-------|
| **Password** | Username + password | Requires verified linked OIDC sign-in before removal |
| **OIDC** | External provider (Keycloak, Authentik, etc.) | Can coexist with password |
| **Passkeys** | Password as prerequisite | WebAuthn/FIDO2 hardware keys |

**Key Files:**
- `apps/api/src/routes/auth.ts` - Password auth
- `apps/api/src/routes/auth-oidc.ts` - OIDC flow
- `apps/api/src/routes/auth-passkey.ts` - WebAuthn
- `apps/api/src/lib/auth/session.ts` - Session management
- `apps/api/src/lib/auth/password.ts` - Argon2id hashing
- `apps/api/src/lib/auth/encryption.ts` - AES-256-GCM
- `apps/api/src/lib/auth/passkey-service.ts` - WebAuthn wrapper

## Session Management

**Flow:**
1. Login -> Generate 32-byte token -> SHA-256 hash -> Store in DB
2. Signed HTTP-only cookie sent to client (`arr_session`)
3. Each request: Extract cookie -> Hash -> Lookup -> Validate expiry
4. `request.currentUser` populated by preHandler hook

**Cookie Configuration:**
```typescript
{
  httpOnly: true,
  sameSite: 'lax',      // CSRF protection
  secure: auto,          // Auto-detected: true when TRUST_PROXY=true, false for direct access
  maxAge: rememberMe ? 30 days : SESSION_TTL_HOURS
}
```

The `secure` flag is auto-detected: `COOKIE_SECURE=true` forces HTTPS-only, `COOKIE_SECURE=false` forces HTTP, and when unset it follows `TRUST_PROXY` (proxy implies HTTPS termination).

**Session Operations** (`apps/api/src/lib/auth/session.ts`):
```typescript
// Create session
const session = await app.sessionService.createSession(userId, rememberMe);
app.sessionService.attachCookie(reply, session.token, rememberMe);

// Invalidate
await app.sessionService.invalidateSession(token);
await app.sessionService.invalidateAllUserSessions(userId, exceptToken?);
```

## Password Authentication

**Hashing** (Argon2id):
- Memory: 19,456 KiB
- Iterations: 2
- Parallelism: 1

**Account Lockout:**
- 5 failed attempts -> 15-minute lockout
- 200ms delay on failed login (timing attack mitigation)
- Reset on successful login

**Validation** (`packages/shared/src/types/password.ts`):
```typescript
export const passwordSchemaStrict = z.string()
  .min(8).max(128)
  .regex(/[a-z]/, "lowercase required")
  .regex(/[A-Z]/, "uppercase required")
  .regex(/[0-9]/, "number required")
  .regex(/[^a-zA-Z0-9]/, "special char required");
```

## OIDC Authentication

**Library**: oauth4webapi

**Flow:**
1. `POST /auth/oidc/login` -> Generate state, nonce, PKCE verifier
   - When an authenticated admin starts the flow from Settings, the
     server-side state also records that admin's user ID as a linking intent.
2. Redirect to provider authorization URL
3. `GET /auth/oidc/callback` -> Validate state, exchange code
4. Verify ID token nonce, get user info
5. Create/link OIDCAccount, create session
   - With no users, the first OIDC identity creates the initial admin.
   - With an existing admin, a new OIDC identity is linked only from an
     authenticated, one-time Settings flow bound to the initiating session.
     Logging out or revoking that session invalidates the pending link.
   - **Test Account** only verifies an identity that is already linked; it never
     creates a new link.
   - Ordinary unlinked logins are rejected.

**Security:**
- PKCE (Proof Key for Code Exchange)
- State parameter (CSRF protection)
- Nonce validation (replay attack prevention)
- Subject claim consistency check
- Existing-admin linking is bound to expiring, single-use server-side state;
  usernames and email claims are never used to claim the admin account.

**Configuration** (`apps/api/src/routes/oidc-providers.ts`):
- Singleton pattern (only one provider)
- Client secret encrypted at rest
- Auto-generated redirect URI
- Creating an enabled provider starts account linking immediately; configured
  providers also expose their link status and a **Link Account** or **Test
  Account** action in Settings.

### Linking OIDC to an Existing Administrator

OIDC identities are never matched to an existing administrator by username or
email. To add OIDC after password setup:

1. Sign in with the existing administrator account.
2. Open **Settings → Auth** and choose **Configure OIDC**.
3. Enter the provider settings and select **Create & Link Account**.
4. Complete the provider login while the initiating dashboard session remains
   active.

An existing provider that has not been linked shows **Link Account** instead.
After linking, **Test Account** verifies the configured identity without
changing the link. A successful linked OIDC sign-in also verifies the fallback.
Active sessions for the same account can use that verification while the
verifying session, provider and link remain current. Credential removal still
requires the initiating session and the applicable credential checks.

## Passkey Authentication

**Library**: @simplewebauthn/server v13+

**Constraints:**
- Enrollment requires a password, including when OIDC is enabled. Existing passkeys continue to work after permitted password removal.
- Removing the last passkey requires a password or a verified linked OIDC sign-in. Use **Test Account** again if the provider, link, or verifying session changed, or the API restarted.

**Registration Flow:**
1. `POST /auth/passkey/register/options` -> Generate challenge (5min expiry)
2. Client creates credential via WebAuthn API
3. `POST /auth/passkey/register/verify` -> Verify, store credential

**Login Flow:**
1. `POST /auth/passkey/login/options` -> Generate challenge + temp sessionId
2. Client authenticates via WebAuthn API
3. `POST /auth/passkey/login/verify` -> Verify, validate counter, create session

**Counter Validation:**
```typescript
// Prevents replay attacks
if (credential.counter > 0 && response.counter <= credential.counter) {
  throw new Error("Counter not incremented - possible replay attack");
}
```

## Security Features

### Encryption

`apps/api/src/lib/auth/encryption.ts`:

```typescript
// Encrypt
const { value, iv } = app.encryptor.encrypt(plaintext);
// Store both value and iv in database

// Decrypt
const plaintext = app.encryptor.decrypt({ value, iv });
```

### Auto-Generated Secrets

`apps/api/src/lib/auth/secret-manager.ts`:

- `ENCRYPTION_KEY`: 32 bytes hex
- `SESSION_COOKIE_SECRET`: 32 bytes hex
- `installationId`: local deployment identity (excluded from app backup payloads)
- Persisted to `/config/secrets.json` (Docker) or `./secrets.json` (dev)
- Environment-provided cryptographic secrets are synchronized to this file so backups contain the active values.

### Session Invalidation Pattern

```typescript
// After credential changes, invalidate other sessions
if (request.sessionToken) {
  await app.sessionService.invalidateAllUserSessions(
    request.currentUser.id,
    request.sessionToken  // Keep current session
  );
} else {
  // Fallback: invalidate all sessions
  await app.sessionService.invalidateAllUserSessions(request.currentUser.id);
}
```
