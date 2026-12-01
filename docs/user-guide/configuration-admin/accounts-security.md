# Accounts and Security

This chapter covers account roles, profile visibility, profile storage, recovery, and the operational evidence needed to protect a multi-user installation.

## Roles

- **Owner** — can administer the installation and owner-only surfaces.
- **Standard** — a named authenticated account with its own writable profile
  boundary, subject to policy.
- **Guest** — an authenticated, read-only role limited to public profiles. The
  one-hour temporary guest session uses this same role.

Role checks are enforced by server handlers. Hiding a button is not the security boundary.

## Account Controls

**System → Security** provides username, password, display-name and email updates. Changing a username or password requires the account's current password; mistyping a confirmation password returns an error without terminating the active session. Display name and email can be cleared explicitly.

The profile deletion list uses **Refresh profiles** to load changes after creating or renaming accounts. Owners can delete other non-owner profiles except the special guest profile; standard accounts can delete themselves. Enter the target's exact username to confirm. An acknowledged self-deletion returns to the login page immediately. Deletion removes the profile's configured storage directory, which may be outside the repository. A list-refresh error remains visible alongside an acknowledged deletion.

## Profile Isolation

Persona, memory, tasks, voice assets, training data, configuration, and state are resolved for the active profile. Never construct a profile path by joining `profiles/` with an unvalidated username. Custom storage can move a profile outside the repository, and encrypted storage has additional readiness requirements.

Use supported UI and CLI operations. For diagnostics, resolve the current path through the profile owner:

```bash
./bin/mh --user USERNAME profile path
```

Private profile data must not be committed even when an internal profile happens to live below the repository directory.

## Profile Visibility

Owners can mark a profile public or private through the profile controls.

- **Private** profiles are available only to authorized named accounts.
- **Public** profiles may appear in the guest profile chooser.

Public visibility does not grant write permission and does not make the underlying profile files public repository content.

## Storage Types

The profile-location controls support installation-owned storage modes such as internal, external, and encrypted locations. Configure the location through the UI so the path is validated and the profile owner records the intended policy.

Before moving a profile:

1. back up the profile securely;
2. validate the destination and available space;
3. stop active writes or follow the UI's migration flow;
4. verify the resolved path after the change;
5. verify persona, memory, and encryption readiness before removing the old copy.

Do not treat a fallback location as a successful encrypted or external mount. The UI reports when a fallback is active.

## Encryption

Encrypted profile storage supports application-level AES-256 encryption, LUKS containers (via Polkit on Linux), and VeraCrypt containers. Login attempts to unlock supported encrypted storage before establishing the session; locked profiles fail closed rather than falling back to plaintext files.

For LUKS volume encryption on Linux, install or upgrade the Polkit helper and policy with:

```bash
sudo ./scripts/setup-encryption.sh --user USERNAME
```

You can also inspect or upgrade the installed helper via `./bin/mh setup encryption --force`. The Polkit helper binds non-root container operations to the calling user's `$PKEXEC_UID` and blocks mounting over an already-mounted path.

There is no safe hidden fallback for a lost encryption secret. Keep recovery material outside the repository and test recovery while a backup exists. A successful account password reset does not necessarily recover independently encrypted data.

## Recovery Codes

Account creation produces 10 single-use recovery codes stored as PBKDF2-HMAC-SHA256 hashes in lock-safe storage so password recovery remains available even when a profile's encrypted storage is locked. Plaintext codes are shown only at account creation or explicit regeneration; viewing Security Settings afterward shows only how many codes remain. Using a code to reset a password invalidates the old set and produces a new set. Never store recovery codes in source control, shared logs, screenshots, or the user guide.

## Reset Profile Memory

In **System → Security & Account Settings**, the owner can use **Reset profile
memory** for the signed-in profile. Enter that profile's exact username to confirm.
This permanently clears stored memories, conversation and inner-dialogue buffers,
card-response history, queued speech, saved workflow history, and profile logs.
Agency desires are also erased, including their plans, reviews, execution history,
scratchpads, legacy records, migration backups, and accumulated metrics.
The confirmed reset also ends inactive conversations and workflows waiting for
input or authorization. An empty work queue can still contain such saved workflows;
they do not need to be cancelled separately before a reset.

The account, persona identity, tasks, projects, settings (including Agency configuration),
and previously generated training
datasets and models remain. Model assignments and learned model weights are not
reset. Other profiles, shared sessions, process receipts, and shared audit logs
remain intact. This is a memory reset, not account deletion or secure disk erasure.

Finish or cancel queued or running work in the right sidebar's **Queue** tab, and stop
training in **AI Training** before resetting. Pending or uncertain execution
results must be resolved first. The reset refuses locked, unavailable, or shared
profile storage. If a filesystem error interrupts deletion, the UI reports an
incomplete reset; resolve that error before explicitly retrying. Completed resets
and failures are recorded in the shared audit log.
The Queue tab remains available while viewing Security Settings and refreshes its
saved workflows and work history when reset removes them.

This operation clears local memory. It does not remove remote profile-sync copies,
exports, backups, or training artifacts; subsequently importing or synchronizing
old data can restore it.

## Remote Access

Cloudflare controls are in **System → Network**, linked from Security. Remote access expands the trust boundary. Use HTTPS, restrict who can reach the origin, keep owner endpoints authenticated, and expose guest access only when at least one intentionally public profile exists.

Cloud model and training providers receive the data submitted to them. Local-first operation does not mean every configured workflow stays on the machine.

## Security Checklist

- use a strong, unique owner password;
- store recovery codes and encryption secrets securely;
- keep private profiles private;
- review pending approvals before authorizing actions;
- keep runtime data, credentials, and model weights out of Git;
- verify remote endpoints and TLS before entering credentials;
- inspect audit and terminal failure states instead of accepting apparent success;
- update dependencies and the application through deliberate, reviewed changes.

## Related Guides

- [Authentication](/user-guide#authentication)
- [Security and Trust](/user-guide#security-trust)
- [Deployment and Remote Access](/user-guide#deployment)
- [Configuration Ownership](/user-guide#configuration-files)
