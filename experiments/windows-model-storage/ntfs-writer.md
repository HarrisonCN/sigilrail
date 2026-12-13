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

The same Windows-only smoke entry point also runs a separate, one-integer
SQLite fixture under a private directory. While the sentinel helper is alive,
Node 24 stages a change using 4096-byte pages, a 32-page database limit,
DELETE journaling, EXCLUSIVE locking and synchronous EXTRA. A read-only native
observer must open the real database and nonempty rollback journal by fixed
name. Each must be a non-reparse disk file with one link, bounded size, the
current user as owner and a single full-control ACE for that user. SQLite
children can inherit this grant from the verified directory. The explicit,
protected directory and sentinel requirements are unchanged. A group owner
on an elevated host is not silently accepted.

In a temporary fixture containing no secrets, a read grant to the local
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

For the portable SQLite lifecycle control only, run
`node experiments/windows-model-storage/sqlite-live-journal.mjs`.
A portable pass is not evidence that Windows ACLs, ownership, or native
sharing semantics work; those require the Windows Dashboard job.
