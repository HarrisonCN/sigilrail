# Windows writer qualification (experimental, not shipped)

Build the standalone helper on native Windows with an MSVC developer shell and
Node 24. Use a disposable runner with a trusted fixed NTFS temporary directory:

```powershell
$build = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("sigilrail-" + [guid]::NewGuid()))
$writer = Join-Path $build.FullName 'ntfs-writer-qualification.exe'
cl.exe /nologo /std:c++17 /W4 /WX /EHsc /O2 /MT /GS /guard:cf "/Fo:$($build.FullName)\writer.obj" "/Fe:$writer" experiments/windows-model-storage/ntfs-writer-qualification.cpp Advapi32.lib /link /DYNAMICBASE /NXCOMPAT
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/omnigate/windows-ntfs-writer-smoke.mjs $writer
```

The first set of checks uses empty isolated fixtures. A fresh process opens the same
non-inheritable sentinel handle with exclusive sharing, inspects the actual
owner and protected one-principal DACL on directory and file handles, and
rejects additional grants, hard links and a junction in place of the private
directory. The driver requires a competing process to be refused while the
original writer holds the lock, terminates that writer, and checks that the
same sentinel can be reopened without recreation. The driver fails on other
platforms. The helper itself is not a storage command; do not run it inside
a real store.

This sentinel-only test assumes trusted ancestors and a trusted test account.
It does not qualify hostile path replacement, multiple unprivileged accounts,
administrator or same-user isolation, SQLite sidecar ownership/durability,
recovery of actual data, or safe integration with the DPAPI primitive.
The Gateway must continue to reject unsupported native Windows stores.

## Live SQLite rollback journal (isolated qualification)

The same Windows-only smoke entry point also runs two one-integer SQLite
fixtures in isolated private directories. While the sentinel helper is alive,
Node 24 stages a change using 4096-byte pages, a 32-page database limit,
DELETE journaling, EXCLUSIVE locking and synchronous EXTRA. A read-only native
observer must open the real database and nonempty rollback journal by fixed
name. Each must be a non-reparse disk file with one link, bounded size, the
current user as owner and a single full-control ACE for that user. SQLite
children can inherit this grant from the verified directory. The explicit,
protected directory and sentinel requirements are unchanged.

The process token's default owner is classified before opening either fixture.
The first checks the database created with Node's normal file API. The second
uses a database created with explicit account ownership and checks three
separate open/write/rollback/close cycles on that same database:

1. SQLite creates its journal normally.
2. The helper creates an empty, explicitly user-owned journal with
   `CREATE_NEW` before reopening. SQLite must populate this same file,
   checked by volume, file ID and creation time, not silently replace it.
3. After the preceding close removes the journal, SQLite creates a new one
   without helper provisioning.

Where the token's default owner is the Administrators group, **each default
creation must be rejected specifically for group ownership**. The pre-created
positive control must still pass. This is a negative qualification of the
automatic path on such hosts, not evidence that native persistence is safe.
Where the default owner is the account, all three checks must pass. Any
other profile, mismatch or ambiguous result fails the test. The probe never
changes the account, process token or ownership of existing files.

In the pre-created control containing no secrets, a read grant to the local
Administrators group on the live journal must cause rejection while the
database still passes. Removing that test grant must restore the positive
result on the live file. The driver rolls back, confirms the old integer,
closes SQLite, checks for journal removal and separately tests a widened
database ACL. This is inspection at specific points, not prevention of
writes or a production lock: the sentinel owner and SQLite writer are
different processes. Trusted temporary ancestors and a trusted account
are required. The test does not cover hostile replacement, alternate data
streams, WAL/SHM, crash recovery, power loss, other accounts, DPAPI, or
Gateway storage. A failed check is a qualification failure, never an ACL
repair or a reason to enable Windows persistence.

## Pre-provisioned commit control (same account only)

After the original rollback checks, the explicit fixture is already initialized,
closed and has no journal. Two further transactions each start with a new
user-owned journal made by the existing create-only helper. They commit
the integer from 1 to 2 and back to 1. Each must preserve the prepared file
identity and pass native owner and ACL checks on both live files before
and after COMMIT. A fresh read-only Node process must encounter SQLite BUSY
while the writer holds its exclusive transaction; after clean close a separate
reader must see exactly one row with the committed revision. The reader receives
no expected result; it reports only BUSY or the test integer 1 or 2. The journal must
be gone and database identity unchanged. No check repairs a journal or retries
a denied read.

This narrow control does not validate first creation of a store, an interrupted
or hot journal, access by a different or non-administrator account, independent
rollback detection, encryption, or native Gateway persistence. It does not
replace the negative tests of automatic creation. Windows storage remains off.

## Interrupted write on a pre-provisioned journal

The same smoke now separately reuses the clean, two-page test database. A
child updates the committed row and creates enough temporary **test data in
the main database** to spill dirty pages before COMMIT. It pauses with the
transaction open. The parent requires a busy reader and inspects both live
files, then forcibly terminates the child. Before opening SQLite for recovery
it checks that:

- The database and journal retain their identities and pass the native NTFS
  checks, including owner and grants.
- The database grew **and** the existing sample page changed. The journal
  header has the expected magic, original page count and page size.
- A new read-only process reports [SQLITE_READONLY_ROLLBACK](https://www.sqlite.org/rescode.html#readonly_rollback),
  not just BUSY. Neither file changes and both pass native inspection again.

A bounded read uses the same descriptor for validation and reading, checking
its identity, size, modification time and path identity around the read.
A separate recovery process checks both inspected identity-and-byte digests before its
writable open, lets **SQLite** roll back the transaction, runs integrity_check
and reads the revision. The parent requires the original database identity,
unchanged committed bytes, no journal, a valid owner and ACL, and the original
revision from a further read-only process. No test code removes or repairs a
journal to make the recovery succeed.

This tests process interruption in a trusted, disposable same-account fixture,
not power failure, automatic provisioning, privileged-path replacement,
unprivileged-account acceptance, DPAPI integration or either production store.
SQLite reopens by name; the check does not defend against a hostile account
swapping paths. The parent digests correlate the fixture, not a trusted
recovery checkpoint.

For the portable SQLite lifecycle control only, run
`node experiments/windows-model-storage/sqlite-live-journal.mjs`.
A portable pass is not evidence that Windows ACLs, ownership, or native
sharing semantics work; those require the Windows Dashboard job.

## Ordinary account: automatic journals across clean restarts

This separate control **requires an existing, interactive, non-administrator
account** on a disposable Windows machine. Use its normal desktop and a trusted
local fixed NTFS temporary directory. Build the helper as above, without an
elevated shell, then run from the checkout:

```powershell
node experiments/windows-model-storage/sqlite-standard-restart.mjs $writer
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```

A successful run exits 0. Exit 2 means **blocked**, not qualified: the native
preflight did not find the specified account profile. Other failures also
block qualification. Do not retry with administrative privileges or change
the machine's account settings. The preflight checks the inherited process
token, not an account name: no elevation, linked token or prior filtering,
medium integrity, enabled interactive group and no local Administrators SID
(even deny-only). The native helper also requires a loaded, ordinary profile:
[GetProfileType](https://learn.microsoft.com/en-us/windows/win32/api/userenv/nf-userenv-getprofiletype)
must succeed with no temporary, mandatory or roaming profile flags.
Group information is bounded at 16 KiB. Each worker also requires the token's
default owner to be the user. No account is created or impersonated. The
existing smoke accepts a reported blocked profile only as a **negative**
result; the [GitHub-hosted Windows image](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#administrative-privileges)
normally runs as an administrator with UAC disabled.

Four sequential Node processes create the SQLite fixture, commit revision
1 → 2, commit 2 → 3 and read revision 3 back read-only. The first process
lets SQLite itself create the database in an empty slot. The seed and both
updates start without a journal and check the automatically created database
and journal handles before and after COMMIT. EXCLUSIVE locking retains
the DELETE journal until close. Only the seed transaction gets dedicated
checks for an initially empty database and a sector-sized header journal;
normal database and journal size checks remain mandatory for the updates.
Every close must remove the journal. The parent compares database identity
across all four processes. Journal IDs are compared only within one write:
file IDs and timestamps can be reused following deletion. A stale sidecar
is rejected before opening SQLite, not consumed as part of this test.

The sentinel is probed before each open, not held by the SQLite writer.
Trusted temporary ancestors and a trusted account are required. No account
provisioning or cross-user DPAPI test is performed. There is no prepared
file, permission repair, real credential, forced crash, concurrency or
power-loss test in this control. It does not enable Gateway storage.

On another OS, `node experiments/windows-model-storage/sqlite-standard-restart.mjs --sqlite-control-only`
checks only the four-process SQLite sequence. That flag is refused on Windows.

## Separate handle and rollback controls

The [standalone SQLite VFS probe](sqlite-handle-probe.md) reuses the same
NTFS metadata checks but runs in its own disposable directories. It examines
the SQLite VFS's borrowed file handles and injects a rollback I/O interruption;
it is **not** the real process kill above. The two controls do not establish
protection against a hostile process running as the same user. The Gateway
still rejects native Windows Provider Vault and SI Key persistence.
