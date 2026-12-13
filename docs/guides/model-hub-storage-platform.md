# Model Hub durable storage: platform boundary

The encrypted Provider vault and persistent Universal Model Keys use private,
local POSIX SQLite stores. Native Windows can run the local Dashboard and
Model Hub with environment-backed or temporary memory Provider credentials
and an authorized Gateway API key; those modes **do not** persist pasted
credentials or enable `sk-si-` issuance. There is no native Windows equivalent
for either persistent store yet. The initializers and Gateway startup reject
these stores on Windows before reading a master key or opening a database.
The config format still accepts absolute POSIX paths only for these stores:
a Windows drive-letter path can fail configuration validation earlier.
A valid configuration is not evidence that the filesystem is supported.

## What must be established before native Windows is enabled

1. **Identity and scope.** Define the supported local volume and service
   account, query owner and effective permissions from handles, and cover
   ancestors, directory replacement rights, inherited grants, missing/NULL
   DACLs, reparse points, alternate paths, and hard links. Fail closed if
   ownership, path identity, or access cannot be established. Node's Windows
   [mode bits are not NTFS ACLs](https://nodejs.org/docs/latest-v24.x/api/fs.html#fschmodsyncpath-mode);
   use a reviewed native boundary, e.g.
   [handle-based security descriptors](https://learn.microsoft.com/en-us/windows/win32/secauthz/security-descriptor-operations).
2. **SQLite namespace and transactions.** Use a dedicated private directory
   with verified ACL inheritance for the database and rollback journal,
   reject unexpected sidecars, enforce stable file identity and exclusive
   writer ownership across processes, and validate atomic creation, recovery,
   and durability on the supported Windows SQLite VFS. Account for SQLite
   opening sidecars by path internally. Treat network storage as unsupported
   unless separately qualified. [SQLite commit assumptions](https://www.sqlite.org/atomiccommit.html)
   matter; the ability to open the file does not establish them.
3. **Key custody.** Bind wrapping keys to the dedicated service account and
   store identity; provision without plaintext CLI arguments or backups beside
   their encrypted data. User-scoped
   [Windows DPAPI](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata)
   has a native qualification primitive, not an implemented backend. Validate account/profile loading,
   backup and recovery separately; machine-wide decryption scope is not a
   substitute for per-service custody. Preserve AES-256-GCM and authenticated
   versions; whole-valid-snapshot rollback is not independently detectable
   with either current store.
4. **Native acceptance.** Run on actual Windows, from clean install and
   packaged CLI, under at least two unprivileged identities. Require unsupported
   ownership/namespace modes to fail closed, then verify positive persistence,
   rotation/revocation, competing-writer denial, interruption, hot-journal
   recovery, same-store restart and protected migration. Run macOS as a separate
   qualification target; sharing POSIX checks does not prove macOS behavior.

The Windows Dashboard CI checks that both incompatible stores refuse
initialization and startup with feature-specific diagnostics and no file
creation. That is a negative test, not successful Windows persistence.


## Native Windows DPAPI custody experiment

`experiments/windows-model-storage/dpapi-key-custody.cpp` uses the real Win32
DPAPI and system CNG random generator. It creates a new 256-bit key, wraps it
under the current Windows user account without interactive prompts, and binds
the wrapper to a canonical store UUID and either the Provider vault or Universal
Key purpose. The qualification driver checks across separate native processes
that the same account receives the same key, new keys are distinct, and the
wrong scope, an invalid blob and output redirected to a file are rejected.
Plaintext is not accepted over arguments or environment variables. This
experiment only accepts bounded data over private binary pipes controlled by
its test caller. It is not shipped or called by the Gateway and is not an
operator command. The Windows Dashboard workflow builds and runs this separate
qualification; its existing fail-closed storage tests still apply.

The DPAPI blob is not a trusted file identity, record integrity check, or
rollback detector. An independently authenticated store must still verify the
recovered key against its expected identity and integrity data, and protect the
wrapper from replacement. A successfully opened blob does not establish how
it was originally created (in particular, do not accept user-supplied blobs).
Public scope binding is not an additional secret. DPAPI does not isolate a service from
other code running as the same user, privileged recovery principals or
administrators. Service account profile, second-account denial, signature and
packaging checks, ACL/reparse/SQLite sidecar safeguards, crash recovery and
browser initialization are separate requirements. Do not copy DPAPI blobs
between hosts or substitute another account on failure.

### Interrupted encrypted writes: qualification only

The same Windows workflow now also exercises an isolated, single-row SQLite
fixture. The driver rereads a disposable provider-vault wrapper and starts a
new DPAPI helper for each transaction. It sends a 32-byte key, a test-only
expected payload digest and random test bytes to a separate Node process by
private pipe, never as command arguments. No provider account is used.
The worker binds AES-256-GCM to the store UUID, fixture format and revision,
uses a rollback journal, synchronous EXTRA and exclusive locking, and verifies
the authenticated row before replacing it.

The driver tests writer contention and terminates the worker at two barriers:
after staging the replacement but before COMMIT, and after COMMIT but before
closing. A new process must recover the original and replacement respectively.
It also tests wrong keys with the same DPAPI scope, mismatched store identity,
changed revision or tag, a missing row or file, and a restored old snapshot.
Only a digest retained outside the fixture by the test driver distinguishes
that otherwise valid old snapshot. This is not a durable rollback authority.

Run the portable control with
`node experiments/windows-model-storage/sqlite-restart.mjs` (Node 24).
It tests SQLite and AES-GCM with an ephemeral in-memory key, **not** DPAPI.
For native custody use the Windows Dashboard job's MSVC build and
`node scripts/omnigate/windows-dpapi-custody-smoke.mjs <absolute-helper-path>`.
The test assumes trusted temporary directories. It does not qualify Windows
path/ACL or journal protection, key provisioning or rotation, power loss, a
specific hot-journal state, second-account separation, or either Gateway
store. The production Windows refusal remains in place.
