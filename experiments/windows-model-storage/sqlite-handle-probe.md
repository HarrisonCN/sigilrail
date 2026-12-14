# SQLite handle-admission probe (private qualification only)

This is a stand-alone, one-process VFS exercise for a **fresh, trusted,
disposable directory** containing no Gateway, user data or secrets. It is
not linked into Node or either store, and does not change any supported OS.
Do not run it in a deployment, at startup, or as an installation step.

## Inputs

Use the unmodified amalgamation from
[Node v24.24.0](https://github.com/nodejs/node/tree/5ce7963b998f5e944b6f18def1dbe23e7e2e164d/deps/sqlite)
(SQLite 3.54.1). Verify the exact bytes **before compilation**; no download
or prebuilt executable is part of the C++ fixture.

| Input | SHA-256 |
| --- | --- |
| sqlite3.c | `0c657666d819f261cc4007526ad57e1669de9949df7a8ea847aa284a2bf0ee52` |
| sqlite3.h | `d6c84557261893439b341d2e6c35187ae3ea24fbfd843ad94616f72d89242b8c` |

Compile SQLite separately as C with SQLITE_OMIT_LOAD_EXTENSION and
SQLITE_THREADSAFE=1. Use only its matching header and object, no system
SQLite, plugins, DLL search or fallback. Compile the fixture as C++17;
native Windows requires the Windows SDK and Advapi32. The Linux control
below uses `src` as an absolute scratch directory containing the verified
inputs, and runs no Windows checks:

```sh
set -e
cc -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_THREADSAFE=1 -c "$src/sqlite3.c" -o "$src/si-probe-sqlite.o"
c++ -std=c++17 -Wall -Wextra -Werror -pedantic -I "$src" \
  experiments/windows-model-storage/sqlite-handle-probe.cpp "$src/si-probe-sqlite.o" \
  -lm -pthread -o "$src/handle-probe"
dir="$(mktemp -d)"
(cd "$dir" && "$src/handle-probe" --portable-control)
```

## Assertion boundary

* The named non-default VFS wraps the stock platform VFS. Only the exact
  main DB and its rollback journal pass the filename, mode and flag checks.
  File operations belong to the stock VFS. The fixture accepts no SQL,
  database path, filename URI or connection configuration from its caller.
* On Windows `--ntfs-handle-control`, the parent, NTFS directory and
  exclusive writer sentinel are held throughout. The pre-created empty
  DB and journal use explicit ACLs and their original file IDs. For the
  second writer connection the journal **must be absent** before SQLite
  creates it. In xOpen, before returning success to the pager, the gate
  uses the underlying file's own xFileControl and
  [SQLITE_FCNTL_WIN32_GET_HANDLE](https://www.sqlite.org/c3ref/c_fcntl_begin_atomic_write.html)
  to check the borrowed handle's canonical location, volume, file type,
  link count, size, owner and DACL. No independent reopen authorizes
  access. Only the new automatic journal can use the unwritten SQLite
  journal class. Unsupported or denied opens are closed by the underlying
  methods and [return no methods](https://www.sqlite.org/c3ref/vfs.html).
* The positive control commits revisions 1 and 2 on one EXCLUSIVE
  connection. A single journal open is expected, not a fresh authorization
  on every transaction. FILE_POINTER and JOURNAL_POINTER must identify the
  gated sqlite3_file objects during use. A second connection attempts to
  advance to 3 with an automatic journal. A user-owned private journal
  must pass. If the creating token defaults to Administrators ownership,
  the negative control requires that **specific** refusal; a generic
  failure is not a pass. Unix tests the negative case using the actual
  unsupported Win32 handle opcode instead. A third connection must
  observe integrity_check=ok and exactly revision 3 or 2 respectively.
* Immediately after **each** close (including readback), the gate checks
  the phase-specific DB, journal and refusal counts. Seed and successful
  automatic commits require the journal to be absent. After a refused
  automatic open, only absence or a single-link, zero-byte regular file
  on the fixture volume is acceptable on Windows. The separate post-close
  check opens with FILE_FLAG_OPEN_REPARSE_POINT, rejects reparse points
  and never follows, repairs, adopts or deletes residue. Portable checks
  use lstat. Missing file is distinct from e.g. access denied. Existing
  fixtures are never reused. Discard the whole disposable workspace.

## Existing rollback-journal control (separate private experiment)

Run the same executable with `--portable-recovery` in a **second fresh**
directory for the Linux pager control. Its Windows counterpart is
`--ntfs-recovery`; they are mutually exclusive at build time. The Windows
path requires independent evidence. The old #439 check cannot establish
this result: its source pin deliberately excludes these changes.

The separate `qual-sqlite-recovery.yml` is disposable wiring, **not for
merge**. It accepts only the opening event (first attempt) of the
owner-authored same-repository Draft from `qual/si-win-recovery-ci-1214`
to `qual/si-win-handle-ci-1214` at #439's pinned head. It verifies all
four source digests before MSVC compilation in a new hosted Windows
directory. Only `--ntfs-recovery` runs. It requires the complete output
including spill, two mismatch refusals, read-only refusal, exact recovery
and cold control, not just a successful build or an exit code. The job
has no repository permissions and makes no account or privilege changes.

This single-process fixture combines #436's forced dirty-page spill with
#439's held-file checks. The DB and every journal are pre-provisioned.
No supplied state, credential, dynamic SQL, filesystem repair, or automatic
journal adoption. It does **not** kill a process. It simulates an I/O outage
on close by rejecting writes and truncates through the two VFS files and
refusing deletion. At least one real rollback mutation must be blocked.

1. Save all 8,192 committed bytes (revision 2). Force the uncommitted
   revision 3 to disk with cache spill. Require growth, dirty page 2 and
   the hot journal signature, original page count and 4,096-byte page size.
   Full snapshots use the actual file's xRead, capped at 128 KiB for the
   database and 256 KiB for the journal. Both remain private in memory.
2. On reopening, inspect each existing handle independently. On Windows,
   both journal opens must still match the provisioned ID, NTFS and DACL
   checks before any snapshot read. Compare exact images, requested flags
   and returned access. Never retain or close a borrowed Win32 HANDLE.
3. For the pinned pager (`hasHotJournal`, `sqlite3PagerSharedLock`), a
   successful one-byte READONLY journal probe **and successful close** on
   the recovering connection permit one READWRITE attempt without CREATE.
   A failed open poisons that connection and returns IOERR_ACCESS instead
   of CANTOPEN, which SQLite can interpret as possible hot state. Change
   only the expected bytes to test rejection first at the probe and then
   between probe close and playback. Neither may repair or delete. A new
   read-only connection must report SQLITE_READONLY_ROLLBACK. A subsequent
   writable connection must restore all committed bytes, pass integrity
   checking and leave the DELETE journal absent.
4. Commit revision 4 with a clean PERSIST journal in EXCLUSIVE mode. The
   retained nonempty zero-header journal must receive a READONLY probe
   but no playback or deletion. PERSIST is a test contrast only.
5. The fixture copies each stock I/O method table to track actual closes;
   the pager may reuse the same file pointer. Close faults are sticky.
   Deletion requires a closed writable journal, a live database and a
   single-use permission which ends at database close. This is **not**
   protection against a hostile path swap at deletion.

A successful portable run only verifies the pager path and byte checks
with the stock unix VFS, not Windows ownership, POSIX security, startup
recovery from external state, #436's abrupt process death, power loss,
or either actual Gateway store. Discard each whole scratch directory.

## Earlier scoped native check (#439 only)

The separate qual-sqlite-handle workflow is for the stacked Draft only,
not for merging. It accepts a same-repository, owner-authored Draft from
qual/si-win-handle-ci-1214 to the pinned #437 branch, only on the first
attempt of an eligible PR event. No checkout or repository permissions
are needed: it reads only the two public fixture blobs at the event head
and the two pinned SQLite sources above, refuses redirects, verifies all
four SHA-256 digests, then compiles in a fresh hosted x64 Windows scratch
directory with MSVC. It does not create accounts or change token ownership.

On this runner the pre-owned commit **and** specific Administrators-owner
refusal are both required, with integrity and revision 2 readback. A
user-owned automatic commit, an unsupported handle opcode, or a generic
error cannot satisfy this hosted profile. Neither that refusal nor a
successful portable run proves ordinary-user Windows storage support.

The probe does **not** prevent a hostile same-account change, establish
parent/reparse race safety before stock win32 opens a name, protect
path-based deletes, check ACLs afresh on every write or qualify hot
journal recovery, directory sync or power loss. A clean reopen is not a
crash test. Nor does a user-owned journal prove a standard interactive
profile. The #436 crash control, #437 ordinary-user control and #438
production POSIX seam address separate questions. Native qualification
and a reviewed integration with both production stores are still required.
