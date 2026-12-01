# Auth, Sessions, Request Context, and Profile Storage / Encryption

This document describes the end-to-end authentication, session lifecycle,
request context, authorization policy, profile path resolution, encryption,
migration, synchronization, recovery, and onboarding architecture. Source paths
were audited and reconciled on **2026-11-28**.

For user-facing procedures, see [Authentication](../../user-guide/configuration-admin/authentication.md),
[Accounts and Security](../../user-guide/configuration-admin/accounts-security.md),
[Security and Trust](../../user-guide/configuration-admin/security-trust.md),
and [Multi-User Profiles](../../user-guide/advanced-features/multi-user-profiles.md).

## Ownership Map

| Surface | Canonical owners |
| --- | --- |
| Single API route table, method dispatch, and route policy | [`packages/core/src/api/router.ts`](../../../packages/core/src/api/router.ts) |
| Web HTTP/Astro ingress and cookie/CORS boundary | [`apps/site/src/middleware.ts`](../../../apps/site/src/middleware.ts), [`apps/site/src/pages/api/[...path].ts`](../../../apps/site/src/pages/api/%5B...path%5D.ts), [`packages/core/src/api/adapters/astro.ts`](../../../packages/core/src/api/adapters/astro.ts), [`packages/core/src/api/adapters/http.ts`](../../../packages/core/src/api/adapters/http.ts) |
| Mobile embedded HTTP server and native WebView shell | [`apps/react-native/nodejs-assets/nodejs-project/main.js`](../../../apps/react-native/nodejs-assets/nodejs-project/main.js), [`apps/react-native/scripts/build-backend.mjs`](../../../apps/react-native/scripts/build-backend.mjs), [`apps/react-native/App.tsx`](../../../apps/react-native/App.tsx) |
| Client HTTP transport and session/policy stores | [`apps/site/src/lib/client/api-config.ts`](../../../apps/site/src/lib/client/api-config.ts), [`apps/site/src/stores/security-policy.ts`](../../../apps/site/src/stores/security-policy.ts), [`apps/site/src/components/AuthGate.svelte`](../../../apps/site/src/components/AuthGate.svelte) |
| User registry, credentials, and reserved usernames | [`packages/core/src/users.ts`](../../../packages/core/src/users.ts), [`packages/core/src/user-resolver.ts`](../../../packages/core/src/user-resolver.ts), [`packages/core/src/api/handlers/auth.ts`](../../../packages/core/src/api/handlers/auth.ts), [`packages/core/src/api/handlers/profiles-manage.ts`](../../../packages/core/src/api/handlers/profiles-manage.ts) |
| Sessions and Coordinator profile selection | [`packages/core/src/sessions.ts`](../../../packages/core/src/sessions.ts) |
| Per-request AsyncLocalStorage and context wire serialization | [`packages/core/src/context.ts`](../../../packages/core/src/context.ts), [`packages/core/src/context-serialization.ts`](../../../packages/core/src/context-serialization.ts) |
| Role, cognitive-mode, trust, and graph auth policy | [`packages/core/src/security-policy.ts`](../../../packages/core/src/security-policy.ts), [`packages/core/src/policy.ts`](../../../packages/core/src/policy.ts), [`packages/core/src/trust-coupling.ts`](../../../packages/core/src/trust-coupling.ts), [`packages/core/src/identity.ts`](../../../packages/core/src/identity.ts), [`packages/core/src/nodes/routing/auth-check.node.ts`](../../../packages/core/src/nodes/routing/auth-check.node.ts), [`packages/core/src/nodes/cognitive/policy-loader.node.ts`](../../../packages/core/src/nodes/cognitive/policy-loader.node.ts) |
| Path resolution, validation, external storage, and storage client | [`packages/core/src/path-builder.ts`](../../../packages/core/src/path-builder.ts), [`packages/core/src/paths.ts`](../../../packages/core/src/paths.ts), [`packages/core/src/path-security.ts`](../../../packages/core/src/path-security.ts), [`packages/core/src/storage-client.ts`](../../../packages/core/src/storage-client.ts), [`packages/core/src/external-storage.ts`](../../../packages/core/src/external-storage.ts), [`packages/core/src/profile.ts`](../../../packages/core/src/profile.ts) |
| Encryption (AES-256, LUKS + Polkit, VeraCrypt) | [`packages/core/src/encryption.ts`](../../../packages/core/src/encryption.ts), [`packages/core/src/encryption-manager.ts`](../../../packages/core/src/encryption-manager.ts), [`packages/core/src/luks.ts`](../../../packages/core/src/luks.ts), [`packages/core/src/veracrypt.ts`](../../../packages/core/src/veracrypt.ts), [`scripts/polkit/metahuman-luks-helper`](../../../scripts/polkit/metahuman-luks-helper), [`scripts/polkit/50-metahuman-luks.rules`](../../../scripts/polkit/50-metahuman-luks.rules), [`scripts/polkit/com.metahuman.luks.policy`](../../../scripts/polkit/com.metahuman.luks.policy), [`scripts/setup-encryption.sh`](../../../scripts/setup-encryption.sh) |
| Profile migration and CLI profile administration | [`packages/core/src/profile-migration.ts`](../../../packages/core/src/profile-migration.ts), [`packages/core/src/api/handlers/profile-path.ts`](../../../packages/core/src/api/handlers/profile-path.ts), [`packages/core/src/api/handlers/profile-encryption.ts`](../../../packages/core/src/api/handlers/profile-encryption.ts), [`packages/cli/src/commands/profile.ts`](../../../packages/cli/src/commands/profile.ts) |
| Recovery codes, file locks, atomic writes, sync, onboarding, factory reset | [`packages/core/src/recovery-codes.ts`](../../../packages/core/src/recovery-codes.ts), [`packages/core/src/locks.ts`](../../../packages/core/src/locks.ts), [`packages/core/src/safe-file.ts`](../../../packages/core/src/safe-file.ts), [`packages/core/src/buffer-locks.ts`](../../../packages/core/src/buffer-locks.ts), [`packages/core/src/profile-sync.ts`](../../../packages/core/src/profile-sync.ts), [`brain/agents/profile-sync/core.ts`](../../../brain/agents/profile-sync/core.ts), [`packages/core/src/onboarding.ts`](../../../packages/core/src/onboarding.ts), [`packages/core/src/api/handlers/reset-factory.ts`](../../../packages/core/src/api/handlers/reset-factory.ts) |

## 1. Request Ingress, Transport, and Route Policy

```text
Browser / Mobile WebView
  -> apiFetch() (apps/site/src/lib/client/api-config.ts)
  -> Astro middleware.ts + pages/api/[...path].ts  OR  Mobile main.js (unified dist/http-adapter.js)
  -> adapters/astro.ts | adapters/http.ts
       ├── Parses mh_session HttpOnly cookie, resolves Session -> SafeUser
       ├── Verifies storage/encryption readiness (returns 401 encryptionLocked if locked)
       └── Wraps execution in AsyncLocalStorage via withUserContext()
  -> router.ts (single registry: literal paths precede RegExp patterns)
       ├── Enforces requiresAuth, guard ('owner'), public + publicReason allowlist
       └── Enforces local vs shared exposure and Origin/Host CSRF checks
  -> Core handler (defense-in-depth auth/role check + canonical domain owner)
```

### Transport Contracts

- **Single registry:** `packages/core/src/api/router.ts` owns all API routes and auth policy. All post-login `GET` routes carry explicit `requiresAuth: true`; all mutating routes require authentication unless explicitly declared `public: true` with `publicReason` on the bootstrap/bridge allowlist. `scripts/validate-security-routes.ts` AST-parses `router.ts` (including RegExp routes) to enforce these invariants.
- **Session cookies only:** Both web and mobile authenticate via the server-managed `HttpOnly` `mh_session` cookie. Client code does not mirror session tokens into `localStorage`.
- **Confirmation-password `401` vs. session expiry:** Authenticated password-reverification endpoints (`POST /api/auth/change-password`, `POST /api/auth/change-username`, `POST /api/profile-path`, `POST /api/profile-path/encrypt`, `POST /api/profile-path/decrypt`) keep HTTP `401` on wrong confirmation passwords while emitting header `X-Auth-Failure-Reason: invalid-password` and JSON `{ code: 'INVALID_PASSWORD', sessionExpired: false }`. `apiFetch` checks those markers before dispatching `mh:api-auth-failure` so mistyping a password in Settings never logs out a valid session, while real expired-session `401`s still clear client state and return to `AuthGate`.
- **Client URL & CORS discipline:** `api-config.ts` strips query/hash/path and rejects embedded credentials in `normalizeUrl`, re-validates saved `localStorage['mh_backend_url']`, and limits cross-origin `credentials: 'include'` defaults strictly to `/api/` paths. `middleware.ts` never echoes arbitrary credentialed CORS origins.
- **Mobile backend & WebView isolation:** `apps/react-native/scripts/build-backend.mjs` builds a single `dist/http-adapter.js` bundle so all mobile routes share `@metahuman/core` singletons. `main.js` enforces `isHostAllowed` on all routes and `OPTIONS`, supports multipart/binary bodies and SSE `AbortController` cleanup, manages per-user mobile agent lifecycle across login/logout/rename/self-delete, and reports fatal startup errors over `rn-bridge`. `apps/react-native/App.tsx` pins `originWhitelist` and `handleWebViewMessage` to `http://127.0.0.1:${httpPort}`, blocks non-HTTP(S) schemes and embedded credentials on `open-url` (matching `app-updater.ts` same-origin validation), and omits plaintext speech transcripts from release logs.

## 2. Users, Sessions, Context, and Security Policy

- **Users (`users.ts`):** Single `owner` account maximum; additional accounts are `standard` or the isolated `guest` role. Reserved usernames (including `guest`, `unauthenticated`, `anonymous`, system directory names) are rejected during registration, creation, and rename.
- **Sessions (`sessions.ts`):** Persisted in a system-level SQLite database (WAL mode, transactional mutations). Legacy JSON session snapshots are migrated once and retired.
  - `owner` and `standard` sessions persist without time expiry until explicit logout or account deletion; `guest` sessions carry a one-hour expiry and are opportunistically pruned on writes.
  - Activity timestamp persistence coalesces writes within `SESSION_ACTIVITY_WRITE_INTERVAL_MS` to avoid SQLite write lock contention on hot read paths, while `updateSessionMetadata()` merges metadata atomically inside a write transaction.
  - `sessions.ts` is the sole authority for the current Coordinator lifetime's selected profile (`beginAuthenticatedRuntime`, `selectAuthenticatedSession`). Server restart clears selection without deleting cookies; a storage-ready authenticated request restores selection without overriding an explicit login or revocation.
- **Request context (`context.ts`, `context-serialization.ts`):** `withUserContext()` binds `{ userId, username, role, activeProfile }` into `AsyncLocalStorage`. Legacy global context setters (`setUserContext`/`clearUserContext`) are removed. `context-serialization.ts` deduplicates repeated objects across wire checkpoints with literal `$ref` escaping, cycle tracking, and `Object.hasOwn` prototype-key guards.
- **Security policy & trust (`security-policy.ts`, `policy.ts`, `trust-coupling.ts`, `identity.ts`):**
  - Roles (`owner`, `standard`, `guest`) are enforced in Core; cognitive modes (`dual`, `agent`, `emulation`, `environment`) add behavioral restrictions without elevating roles.
  - Client store `apps/site/src/stores/security-policy.ts` uses monotonic `policyEpoch` + `AbortController` so logout, user switches, and cognitive-mode changes abort/discard stale fetches, and defaults `canWriteMemory` fail-closed (`false`).
  - `trust-coupling.json` and `persona/decision-rules.json` are read and written strictly through `storageClient` (respecting AES-256 encryption, locked-profile `423` errors, and read-only fallback blocks, with no fallback to global `etc/` and no write-on-read or corrupt-file clobbering).
  - Cognitive graph nodes `AuthCheckNode` (`auth_check`) and `PolicyLoaderNode` (`policy_loader`) resolve verified user identity and `SecurityPolicy` / `loadDecisionRules(context.username)` rather than assuming `owner` from truthy IDs.

## 3. Profile Storage, Path Security, and Encryption

### Path Resolution & Isolation

- `path-builder.ts` and `paths.ts` resolve profile roots from `users.ts` storage configuration (`profiles/<username>` by default, or configured custom/encrypted mount paths).
- `path-security.ts` validates custom paths (rejecting traversal, symlinks escaping boundaries, system directories, and reserved names).
- `storage-client.ts` is the canonical profile I/O boundary: it checks encryption/mount readiness, enforces read-only fallback restrictions when external storage is unavailable, transparently encrypts/decrypts AES-256 files, and uses atomic writes.
- `persona-icon.ts` enforces authentication and restricts icon reads strictly to relative image files inside the user's `persona/` directory through `storageClient`.

### Encryption Modes

1. **AES-256 application-level encryption (`encryption.ts`, `encryption-manager.ts`):**
   - Encrypts profile data files to `.enc` (keeping `etc/`, `memory/index/`, and `logs/run/` excluded per policy).
   - Unlocked keys live in the in-memory `keyCache` (`encryption-manager.ts`) for the active server lifetime; locked profiles fail closed (`423` / `encryptionLocked: true` on auth check) and never fabricate empty plaintext defaults.
2. **LUKS volume encryption (`luks.ts`, `scripts/polkit/*`, `scripts/setup-encryption.sh`):**
   - Sparse `.luks` container files are created in pure Node (`fs.promises.open` + `truncate`, no shell `dd`).
   - Privileged `cryptsetup`/`mount`/`mkfs`/`chown` operations execute through `pkexec /usr/local/bin/metahuman-luks-helper` under Polkit action `com.metahuman.luks.manage`.
   - `50-metahuman-luks.rules` preserves headless/SSH server unlock for members of the `metahuman` group; `com.metahuman.luks.policy` omits `allow_gui` so `DISPLAY`/`XAUTHORITY` are not passed to root.
   - `metahuman-luks-helper` enforces strict `$PKEXEC_UID` ownership binding on every non-root operation: target `.luks` files and mapped loop backing files must be owned by `$PKEXEC_UID`, `mount` rejects already-mounted paths (`mountpoint -q`) and mounts with `-o nosuid,nodev`, and `chown` permits only exact `${CALLER_UID}:${CALLER_GID}` on a caller-owned mounted mapper.
   - `scripts/setup-encryption.sh` installs the helper, policy, and rules atomically as `root:root` (`install -o root -g root`), rejects symlinks and `root` target users (`--user <username>`), and supports `polkitd pkexec` on modern Debian/Ubuntu.
3. **VeraCrypt container encryption (`veracrypt.ts`):**
   - Invokes `veracrypt` via `execFileSync` (no shell), passes passwords strictly over `--stdin` (never argv), rejects leading `-` flag injection, cleans up partial containers on failure, and parses real `--text --list` mount records.

### Profile Migration and CLI (`profile-migration.ts`, `packages/cli/src/commands/profile.ts`)

- `findOverlappingProfileOwner()` in `profile-migration.ts` canonicalizes existing ancestor symlinks and checks both profile roots and `encryption.mountPoint` so neither HTTP (`handlers/profile-path.ts`) nor CLI (`mh profile path set`) can overwrite, nest inside, or wrap another user's storage.
- `migrateProfile()` validates destination overlap, emptiness, and lock state before creating containers or copying files, rolls back newly created containers on failure, aborts before updating `users.json` or deleting sources if any file fails, handles AES-256 decrypt/re-encrypt without `.enc.enc` double encryption, and performs clean `keyCache` handoff.
- `mh profile` commands are awaited, reject `guest` accounts, require explicit `--user` on multi-user installs, inspect `migrateProfile` failure states (exiting `1` on failure), report encryption/lock status, and send `--user` banners to `stderr` so machine-readable flags like `--voice-config` stay clean.

## 4. Recovery Codes, Locks, Sync, Onboarding, and Factory Reset

- **Recovery codes (`recovery-codes.ts`, `handlers/recovery-codes.ts`):** Stored as PBKDF2-HMAC-SHA256 hashes in lock-safe `persona/recovery-codes/<userId>.json` (`0o700`/`0o600`, atomic writes) so password recovery works even when a profile's encrypted storage is locked. Legacy plaintext files migrate once and are unlinked. Verification uses `crypto.timingSafeEqual` under `acquireLock` to prevent single-use TOCTOU replay. `GET /api/recovery-codes` returns counts only (`hasCodes`, `total`, `remaining`, `used`, `codes: []`); plaintext codes are returned once at creation or `POST` regeneration (`Cache-Control: no-store`).
- **Locks and atomic JSON (`locks.ts`, `safe-file.ts`, `buffer-locks.ts`):** File locks validate lock names, verify `dev`/`ino` before stale unlinking, detect zombie/reused PIDs and aged 0-byte locks, and bound retries. `safe-file.ts` rejects unserializable `undefined`, validates JSON before backup/restore without recursion, and enforces `0o600` on sensitive filenames.
- **Profile sync (`profile-sync.ts`, `brain/agents/profile-sync/`, `SyncManager.svelte`):**
  - Outbound sync URLs reject embedded credentials, link-local/metadata/`0.0.0.0` targets, and HTTP redirects (`redirect: 'error'`).
  - `applySyncableCredentials()` and remote credential sync require local `owner` role so `standard` users cannot overwrite system-wide `etc/llm-backend.json`.
  - Both desktop CLI (`cli.ts`, wiring `SIGTERM`/`SIGINT` to `AbortController`) and mobile in-process (`core.ts:run()`) execute inside `withUserContext` and reject `guest` accounts.
  - Client `sync-settings.ts` checks only `connection.type` (never `effectiveType`) so desktop Chromium Ethernet/WiFi is not misclassified as cellular; `SyncManager.svelte` emits `--full` for "All memories", provides a "Stop waiting" abort control, and supersedes overlapping config reads.
- **Onboarding (`onboarding.ts`, `handlers/onboarding*.ts`, `OnboardingWizard.svelte`, `Step1`..`Step6`):** Enforces `401`/`403` guest guards across all 6 endpoints, validates ingest filenames (`savedAs` rather than raw host paths), writes survey data through `storageClient`, uses a non-HTTPS `crypto.randomUUID` fallback in `Step5_Goals.svelte`, and guards against concurrent/stale saves.
- **Factory memory reset (`handlers/reset-factory.ts`):** Requires explicit owner confirmation, refuses locked/fallback storage and active queued/running work, clears profile memories, buffers, Agency history, and `state/memory-metrics.json` (invalidating metrics cache), and preserves encrypted README/schema metadata, persona identity, configuration, sessions, and training artifacts.

## Verification

- Route policy AST check (all literal and RegExp routes): `pnpm validate:security-routes`
- User-agnostic runtime source check: `pnpm validate:user-agnostic`
- Core, API, CLI, and UI auth/storage regression suites: `pnpm validate:streams`
- Additional encryption, sync, session, lock, and mobile suites:
  - `packages/core/src/{encryption-manager,path-builder-encryption,storage-client,external-storage,security-policy,sessions,locks,safe-file,context-serialization,profile-sync,profile-sync-buffer,trust-auth-edges}.spec.ts`
  - `packages/core/src/queue/authenticated-recovery.spec.ts`
  - `packages/cli/src/commands/profile.spec.ts`
  - `brain/agents/profile-sync/core.spec.ts`
  - `apps/site/src/lib/client/profile-sync.spec.ts`
  - `apps/react-native/nodejs-assets/nodejs-project/mobile-agent-lifecycle.spec.js` and `pnpm --dir apps/react-native test`
- Shell helper & installer syntax: `bash -n scripts/polkit/metahuman-luks-helper && bash -n scripts/setup-encryption.sh`
