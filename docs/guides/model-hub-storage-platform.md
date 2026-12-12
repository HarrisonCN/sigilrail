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
   is a candidate, not an implemented backend. Validate account/profile loading,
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
