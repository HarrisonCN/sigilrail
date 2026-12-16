// Standalone qualification control only. Never link to the Gateway or node:sqlite.
// The driver owns a fresh, trusted, disposable current directory and all ancestors.
#ifdef _WIN32
#include "ntfs-fixture.h"
#else
#include <cerrno>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif
#include <sqlite3.h>
#include <array>
#include <cstdio>
#include <cstring>
#include <string>
#include <string_view>
#include <vector>
#include <type_traits>

static_assert(SQLITE_VERSION_NUMBER == 3054001, "review the pinned VFS before changing SQLite");

namespace {
enum class Phase { Seed, Automatic, Readback, Spill, Reader, Recovery, Persist, Cold };
bool existing(Phase phase) {
  return phase == Phase::Reader || phase == Phase::Recovery || phase == Phase::Cold;
}

// Read only from the actual admitted file. Empty means failure; none of
// the page/journal snapshots in the recovery control can be empty.
using Image = std::vector<unsigned char>;
Image snapshot(sqlite3_file* file, int maximum) noexcept try {
  sqlite3_int64 bytes = 0;
  if (!file || !file->pMethods || !file->pMethods->xFileSize || !file->pMethods->xRead ||
      file->pMethods->xFileSize(file, &bytes) != SQLITE_OK || bytes < 4096 || bytes > maximum) return {};
  Image data(static_cast<size_t>(bytes));
  if (file->pMethods->xRead(file, data.data(), static_cast<int>(bytes), 0) != SQLITE_OK) return {};
  return data;
} catch (...) {
  return {};  // No exceptions through C callbacks.
}

#ifdef _WIN32
constexpr char kBacking[] = "win32";

struct Fixture {
  Handle parent, directory, sentinel;
  alignas(TOKEN_USER) std::array<BYTE, sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE> storage{};
  PSID user = nullptr;
  BY_HANDLE_FILE_INFORMATION root{}, db{}, journal{};
  bool group = false;
  bool acceptsAutomatic() const { return !group; }
  std::wstring prefix;

  bool provision(LPCWSTR path, BY_HANDLE_FILE_INFORMATION* identity, Handle& out) {
    Descriptor acl;
    if (!new_object_acl(user, false, acl)) return false;
    SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), acl.value, FALSE};
    out.value = CreateFileW(path, GENERIC_READ | GENERIC_WRITE, 0,
                            &attributes, CREATE_NEW, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    return private_handle(out.value, user, Object::EmptyFile) &&
           (!identity || GetFileInformationByHandle(out.value, identity));
  }

  bool init() {
    parent.value = CreateFileW(L".", FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
                               nullptr, OPEN_EXISTING, kDirFlags, nullptr);
    wchar_t fs[32]{};
    DWORD flags = 0, used = 0;
    Handle token;
    alignas(TOKEN_OWNER) std::array<BYTE, sizeof(TOKEN_OWNER) + SECURITY_MAX_SID_SIZE> info{};
    if (parent.value == INVALID_HANDLE_VALUE || GetDriveTypeW(nullptr) != DRIVE_FIXED ||
        !GetVolumeInformationByHandleW(parent.value, nullptr, 0, nullptr, nullptr, &flags, fs, 32) ||
        !(flags & FILE_PERSISTENT_ACLS) || std::wstring_view(fs) != L"NTFS" ||
        !OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value) ||
        !GetTokenInformation(token.value, TokenUser, storage.data(), static_cast<DWORD>(storage.size()), &used) ||
        !GetTokenInformation(token.value, TokenOwner, info.data(), static_cast<DWORD>(info.size()), &used)) return false;
    user = reinterpret_cast<TOKEN_USER*>(storage.data())->User.Sid;
    const auto owner = reinterpret_cast<TOKEN_OWNER*>(info.data())->Owner;
    if (!user || !owner || !IsValidSid(user) || !IsValidSid(owner)) return false;
    group = IsWellKnownSid(owner, WinBuiltinAdministratorsSid) != FALSE;
    if (!group && !EqualSid(owner, user)) return false;

    Descriptor acl;
    if (!new_object_acl(user, true, acl)) return false;
    SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), acl.value, FALSE};
    if (!CreateDirectoryW(kDir, &attributes)) return false;
    directory.value = CreateFileW(kDir, FILE_READ_ATTRIBUTES | READ_CONTROL, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                  nullptr, OPEN_EXISTING, kDirFlags, nullptr);
    wchar_t path[1024]{};
    const DWORD n = GetFinalPathNameByHandleW(directory.value, path, 1024, 0);
    if (!n || n >= 1024 || !private_handle(directory.value, user, Object::Directory) ||
        !GetFileInformationByHandle(directory.value, &root)) return false;
    prefix.assign(path, n);
    Handle empty;
    return provision(kLock, nullptr, sentinel) && provision(kDb, &db, empty);
  }

  bool seedJournal() {
    Handle empty;
    return provision(kJournal, &journal, empty);
  }

  static bool absent() {
    return GetFileAttributesW(kJournal) == INVALID_FILE_ATTRIBUTES && GetLastError() == ERROR_FILE_NOT_FOUND;
  }

  // Inspect the residue after SQLite has released its own handles. Do not
  // follow a link, remove a failed-open journal or treat access denied as absent.
  bool cleanAfterClose(bool refusal) const {
    Handle residue;
    residue.value = CreateFileW(kJournal, FILE_READ_ATTRIBUTES, 0, nullptr,
                                OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (residue.value == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_FILE_NOT_FOUND;
    BY_HANDLE_FILE_INFORMATION info{};
    return refusal && GetFileType(residue.value) == FILE_TYPE_DISK &&
           GetFileInformationByHandle(residue.value, &info) &&
           info.dwVolumeSerialNumber == root.dwVolumeSerialNumber &&
           !(info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE)) &&
           info.nNumberOfLinks == 1 && !info.nFileSizeHigh && !info.nFileSizeLow;
  }

  static bool safePath(bool isDb, Phase phase) {
    if (!isDb && phase == Phase::Automatic) return absent();
    const auto attrs = GetFileAttributesW(isDb ? kDb : kJournal);
    return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT));
  }

  // Never CloseHandle or retain this borrowed HANDLE. Check the actual SQLite
  // file, not a separately opened path. The directory is held against rename.
  bool inspect(sqlite3_file* file, bool isDb, Phase phase, bool& denied) const {
    HANDLE h = INVALID_HANDLE_VALUE;
    BY_HANDLE_FILE_INFORMATION actual{};
    if (file->pMethods->xFileControl(file, SQLITE_FCNTL_WIN32_GET_HANDLE, &h) != SQLITE_OK ||
        !h || h == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(h, &actual) ||
        actual.dwVolumeSerialNumber != root.dwVolumeSerialNumber) return false;
    wchar_t path[1024]{};
    const DWORD n = GetFinalPathNameByHandleW(h, path, 1024, 0);
    if (!n || n >= 1024) return false;
    const std::wstring_view finalPath(path, n);
    if (finalPath.substr(0, prefix.size()) != prefix ||
        finalPath.substr(prefix.size()) != (isDb ? L"\\fixture.sqlite" : L"\\fixture.sqlite-journal")) return false;
    if (isDb || phase != Phase::Automatic) {
      const auto& id = isDb ? db : journal;
      if (id.dwVolumeSerialNumber != actual.dwVolumeSerialNumber ||
          id.nFileIndexHigh != actual.nFileIndexHigh || id.nFileIndexLow != actual.nFileIndexLow) return false;
      const auto kind = isDb ? (phase == Phase::Seed ? Object::EmptyFile : Object::Database)
                             : (existing(phase) ? Object::Journal : Object::EmptyFile);
      return private_handle(h, user, kind);
    }
    return private_handle(h, user, Object::UnwrittenJournal, &denied) && !group;
  }
};
#else
// The unix VFS control can prove wiring and rejection on an unsupported
// handle opcode. It is not a fallback for Windows or a filesystem qualifier.
constexpr char kBacking[] = "unix";
struct Fixture {
  static bool acceptsAutomatic() { return false; }
  static bool create(const char* path) {
    const int fd = open(path, O_CREAT | O_EXCL | O_RDWR, 0600);
    return fd >= 0 && close(fd) == 0;
  }
  static bool init() { return mkdir("model-store", 0700) == 0 && create("model-store/fixture.sqlite"); }
  static bool seedJournal() { return create("model-store/fixture.sqlite-journal"); }
  static bool absent() {
    struct stat s{};
    return lstat("model-store/fixture.sqlite-journal", &s) == -1 && errno == ENOENT;
  }
  static bool cleanAfterClose(bool refusal) {
    struct stat s{};
    if (lstat("model-store/fixture.sqlite-journal", &s) == -1) return errno == ENOENT;
    return refusal && S_ISREG(s.st_mode) && s.st_nlink == 1 && s.st_size == 0;
  }
  static bool safePath(bool db, Phase phase) { return db || phase != Phase::Automatic || absent(); }
  static bool inspect(sqlite3_file* file, bool db, Phase phase, bool& denied) {
    if (db || phase != Phase::Automatic) return true;
    void* h = nullptr;
    denied = file->pMethods->xFileControl(file, SQLITE_FCNTL_WIN32_GET_HANDLE, &h) == SQLITE_NOTFOUND && !h;
    return false;
  }
};
#endif

// Non-default v1 VFS. The original implementation owns all file I/O and
// receives its own VFS pointer. Loadable extensions are compiled out.
struct Gate : sqlite3_vfs {
  sqlite3_vfs* base = sqlite3_vfs_find(kBacking);
  Fixture fixture;
  Phase phase = Phase::Seed;
  std::string database, journal;
  sqlite3_file* mainFile = nullptr;
  sqlite3_file* journalFile = nullptr;
  bool denied = false;
  int admittedDb = 0, admittedJournal = 0, rejected = 0;

  // The stock file stays in place. Override close to retire borrowed
  // references immediately; the pager may reuse the same address for
  // probe and playback, and sqlite3OsClose ignores the xClose result.
  struct Hook {
    sqlite3_io_methods methods;  // first member: recover this fixture's hook
    const sqlite3_io_methods* native;
    Gate* gate;
    bool probe;
  } dbHook{}, logHook{};
  static_assert(std::is_standard_layout_v<Hook>);
  enum class Next { None, Repair, Delete } next = Next::None;
  bool poisoned = false, badClose = false, inspected = false, outage = false;
  bool changeExpectationAfterProbe = false;
  int probes = 0, repairs = 0, deletes = 0, blocked = 0, mismatches = 0;
  Image expectedDb, expectedLog;

  static const Hook& hook(sqlite3_file* f) {
    return *reinterpret_cast<const Hook*>(f->pMethods);
  }
  static int firstByte(sqlite3_file* f, void* out, int bytes, sqlite3_int64 offset) {
    auto& g = *hook(f).gate;
    if (f == g.journalFile && bytes == 1 && offset == 0 && !g.inspected &&
        hook(f).native->xRead(f, out, bytes, offset) == SQLITE_OK &&
        *static_cast<unsigned char*>(out) == g.expectedLog[0]) {
      g.inspected = true;
      return SQLITE_OK;
    }
    g.poisoned = true;
    return SQLITE_IOERR_READ;
  }

  static int retire(sqlite3_file* f) {
    auto& g = *hook(f).gate;
    const bool probe = hook(f).probe;
    f->pMethods = hook(f).native;
    const bool log = f == g.journalFile;
    const bool valid = log || (f == g.mainFile && !g.journalFile);
    if (log) g.journalFile = nullptr;
    else g.mainFile = nullptr;
    const int rc = f->pMethods->xClose(f);
    if (rc != SQLITE_OK || !valid) g.badClose = true;
    if (probe && !g.inspected) g.poisoned = true;
    g.inspected = false;
    g.next = Next::None;
    if (log && !g.poisoned && !g.outage && !g.badClose) {
      if (probe && g.phase == Phase::Recovery && g.expectedLog[0]) {
        g.next = Next::Repair;
        // Negative control only: alter the fixture expectation, never
        // the file, after the pager's successful read-only check.
        if (g.changeExpectationAfterProbe) g.expectedLog[0] ^= 1;
      }
      if (!probe && g.phase != Phase::Persist) g.next = Next::Delete;
    }
    return rc;
  }

  // A local simulated I/O outage on rollback, not a process or power
  // failure. Mutations from both admitted files must stop at this point.
  void cutWrites() {
    outage = true;
    for (auto* io : {&dbHook.methods, &logHook.methods}) {
      io->xWrite = [](sqlite3_file* f, const void*, int, sqlite3_int64) {
        ++hook(f).gate->blocked;
        return SQLITE_IOERR_WRITE;
      };
      io->xTruncate = [](sqlite3_file* f, sqlite3_int64) {
        ++hook(f).gate->blocked;
        return SQLITE_IOERR_TRUNCATE;
      };
    }
  }

  static Gate& get(sqlite3_vfs* v) { return *static_cast<Gate*>(v); }
  bool init() {
    if (!base || base != sqlite3_vfs_find(nullptr) || base->mxPathname <= 0 ||
        base->mxPathname >= 4096 || !fixture.init()) return false;
    char path[4096]{};
    if (base->xFullPathname(base, "model-store/fixture.sqlite", base->mxPathname + 1, path) != SQLITE_OK) return false;
    database = path;
    journal = database + "-journal";
    if (journal.size() >= static_cast<size_t>(base->mxPathname)) return false;
    iVersion = 1;
    szOsFile = base->szOsFile;
    mxPathname = base->mxPathname;
    zName = "sigilrail-fixture";
    xOpen = [](sqlite3_vfs* v, const char* name, sqlite3_file* f, int flags, int* out) {
      return get(v).admit(name, f, flags, out);
    };
    xDelete = [](sqlite3_vfs* v, const char* name, int sync) {
      auto& g = get(v);
      if (!name || g.journal != name || !g.mainFile || g.journalFile || g.next != Next::Delete ||
          g.denied || g.poisoned || g.outage) return SQLITE_IOERR_DELETE;
      g.next = Next::None;
      ++g.deletes;
      return g.base->xDelete(g.base, name, sync);
    };
    xAccess = [](sqlite3_vfs* v, const char* name, int mode, int* result) {
      auto* b = get(v).base;
      return b->xAccess(b, name, mode, result);
    };
    xFullPathname = [](sqlite3_vfs* v, const char* name, int n, char* out) {
      auto* b = get(v).base;
      return b->xFullPathname(b, name, n, out);
    };
    xRandomness = [](sqlite3_vfs* v, int n, char* out) { auto* b = get(v).base; return b->xRandomness(b, n, out); };
    xSleep = [](sqlite3_vfs* v, int us) { auto* b = get(v).base; return b->xSleep(b, us); };
    xCurrentTime = [](sqlite3_vfs* v, double* t) { auto* b = get(v).base; return b->xCurrentTime(b, t); };
    xGetLastError = [](sqlite3_vfs* v, int n, char* out) { auto* b = get(v).base; return b->xGetLastError(b, n, out); };
    return !sqlite3_vfs_find(zName) && sqlite3_vfs_register(this, 0) == SQLITE_OK;
  }

  bool sameImage(sqlite3_file* f, bool db) {
    if (!existing(phase)) return true;
    const auto data = snapshot(f, db ? 131072 : 262144);
    if (data.empty()) return false;
    if (data == (db ? expectedDb : expectedLog)) return true;
    ++mismatches;
    return false;
  }

  int admit(const char* name, sqlite3_file* f, int flags, int* out) {
    f->pMethods = nullptr;
    if (out) *out = 0;
    const bool reader = phase == Phase::Reader || phase == Phase::Cold;
    const bool db = name && database == name &&
      flags == (SQLITE_OPEN_MAIN_DB | (reader ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE));
    const bool probe = existing(phase) && next == Next::None &&
      flags == (SQLITE_OPEN_MAIN_JOURNAL | SQLITE_OPEN_READONLY);
    const bool repair = phase == Phase::Recovery && next == Next::Repair &&
      flags == (SQLITE_OPEN_MAIN_JOURNAL | SQLITE_OPEN_READWRITE);
    const bool create = !existing(phase) && phase != Phase::Readback &&
      flags == (SQLITE_OPEN_MAIN_JOURNAL | SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);
    const bool log = name && journal == name && (create || probe || repair);
    if ((!db && !log) || (db ? mainFile != nullptr : !mainFile || journalFile) ||
        (denied && phase != Phase::Readback) || poisoned || badClose || outage || !fixture.safePath(db, phase)) {
      poisoned = true;
      return SQLITE_IOERR_ACCESS;
    }

    int actual = 0;
    const int rc = base->xOpen(base, name, f, flags, &actual);
    const auto* io = f->pMethods;
    const int access = SQLITE_OPEN_READWRITE | SQLITE_OPEN_READONLY;
    if (rc != SQLITE_OK || !io || !io->xClose || !io->xFileControl ||
        (actual & access) != (flags & access) || !fixture.inspect(f, db, phase, denied) ||
        !sameImage(f, db)) {
      ++rejected;
      const int closed = !io ? SQLITE_OK : io->xClose ? io->xClose(f) : SQLITE_IOERR_CLOSE;
      f->pMethods = nullptr;
      if (closed != SQLITE_OK) { badClose = true; return SQLITE_IOERR_CLOSE; }
      // hasHotJournal treats CANTOPEN as a possible hot journal. Never
      // let a refused existing-file check promote itself to playback.
      if (existing(phase)) poisoned = true;
      if (poisoned) return SQLITE_IOERR_ACCESS;
      return rc == SQLITE_OK ? SQLITE_CANTOPEN : rc;
    }
    Hook& h = db ? dbHook : logHook;
    h = {*io, io, this, probe};
    h.methods.xClose = retire;
    f->pMethods = &h.methods;
    if (probe) h.methods.xRead = firstByte;
    next = Next::None;
    if (db) { ++admittedDb; mainFile = f; }
    else {
      ++admittedJournal;
      if (probe) ++probes;
      if (repair) ++repairs;
      journalFile = f;
    }
    if (out) *out = actual;
    return SQLITE_OK;
  }

  bool attached(sqlite3* connection, bool log) const {
    sqlite3_file* actual = nullptr;
    return sqlite3_file_control(connection, "main", log ? SQLITE_FCNTL_JOURNAL_POINTER : SQLITE_FCNTL_FILE_POINTER,
                                &actual) == SQLITE_OK && actual && actual == (log ? journalFile : mainFile);
  }
};

bool scalar(sqlite3* db, const char* sql, const char* wanted) {
  sqlite3_stmt* s = nullptr;
  const bool ok = sqlite3_prepare_v2(db, sql, -1, &s, nullptr) == SQLITE_OK &&
    sqlite3_step(s) == SQLITE_ROW && sqlite3_column_type(s, 0) != SQLITE_NULL && sqlite3_column_text(s, 0) &&
    std::strcmp(reinterpret_cast<const char*>(sqlite3_column_text(s, 0)), wanted) == 0 &&
    sqlite3_step(s) == SQLITE_DONE;
  return sqlite3_finalize(s) == SQLITE_OK && ok;
}

bool transaction(Gate& gate, sqlite3* db) {
  const auto exec = [db](const char* sql) { return sqlite3_exec(db, sql, nullptr, nullptr, nullptr); };
  const bool allowed = gate.fixture.acceptsAutomatic();
  if (!gate.attached(db, false) || !scalar(db, "PRAGMA locking_mode=EXCLUSIVE", "exclusive") ||
      !scalar(db, "PRAGMA journal_mode=DELETE", "delete") ||
      exec("PRAGMA page_size=4096;PRAGMA temp_store=MEMORY;PRAGMA synchronous=EXTRA;") != SQLITE_OK ||
      !scalar(db, "PRAGMA synchronous", "3") || !scalar(db, "PRAGMA max_page_count=32", "32")) return false;
  if (gate.phase == Phase::Readback) {
    return scalar(db, "PRAGMA integrity_check", "ok") &&
           scalar(db, "SELECT revision FROM fixture", allowed ? "3" : "2");
  }
  // On an empty DB BEGIN EXCLUSIVE itself can initialize page 1.
  if (gate.phase == Phase::Seed && !gate.fixture.seedJournal()) return false;
  if (exec("BEGIN EXCLUSIVE") != SQLITE_OK) return false;
  if (gate.phase == Phase::Seed) {
    // Pre-owned positive control. EXCLUSIVE can reuse the same journal.
    if (exec("CREATE TABLE fixture(revision INTEGER);INSERT INTO fixture VALUES(1)") != SQLITE_OK ||
        !gate.attached(db, true) || exec("COMMIT;BEGIN EXCLUSIVE") != SQLITE_OK) return false;
  }
  const int result = exec("UPDATE fixture SET revision=revision+1");
  if (gate.phase == Phase::Automatic && !allowed) {
    return result == SQLITE_CANTOPEN && gate.denied && !gate.journalFile &&
      (sqlite3_get_autocommit(db) || exec("ROLLBACK") == SQLITE_OK);
  }
  return result == SQLITE_OK && gate.attached(db, true) && exec("COMMIT") == SQLITE_OK &&
    scalar(db, "SELECT revision FROM fixture", gate.phase == Phase::Seed ? "2" : "3");
}

bool run(Gate& gate) {
  const bool allowed = gate.fixture.acceptsAutomatic();
  for (const Phase phase : {Phase::Seed, Phase::Automatic, Phase::Readback}) {
    gate.phase = phase;
    if (phase == Phase::Automatic && !gate.fixture.absent()) return false;
    sqlite3* db = nullptr;
    const bool ok = sqlite3_open_v2(gate.database.c_str(), &db, SQLITE_OPEN_READWRITE, gate.zName) == SQLITE_OK &&
      transaction(gate, db);
    const int close = sqlite3_close(db);
    if (gate.mainFile || gate.journalFile || gate.poisoned || gate.badClose ||
        gate.next != Gate::Next::None) return false;
    // A refused automatic open may leave only an unwritten journal. Check
    // this before reopening: subsequent SQLite activity cannot mask a leak.
    const bool refusal = phase != Phase::Seed && !allowed;
    const bool clean = close == SQLITE_OK && gate.fixture.cleanAfterClose(refusal);
    const int expectedDb = phase == Phase::Seed ? 1 : phase == Phase::Automatic ? 2 : 3;
    if (!ok || !clean || gate.admittedDb != expectedDb ||
        gate.admittedJournal != (phase != Phase::Seed && allowed ? 2 : 1) ||
        gate.rejected != (refusal ? 1 : 0) || gate.denied != refusal) {
      std::fprintf(stderr, "fixture phase %d failed (%d/%d/%d)\n", static_cast<int>(phase),
                   gate.admittedDb, gate.admittedJournal, gate.rejected);
      return false;
    }
    if (phase == Phase::Seed) std::puts("SQLite control: pre-owned commits passed; journal absent after close");
  }
  return true;
}

// #436's real dirty-page spill on #439's pre-owned files. No directory
// contents or SQL can be furnished by a caller.
bool spill(Gate& gate, sqlite3* db, const Image& committed) {
  const auto exec = [db](const char* sql) { return sqlite3_exec(db, sql, nullptr, nullptr, nullptr) == SQLITE_OK; };
  if (!scalar(db, "PRAGMA locking_mode=EXCLUSIVE", "exclusive") ||
      !scalar(db, "PRAGMA journal_mode=DELETE", "delete") ||
      !exec("PRAGMA trusted_schema=OFF;PRAGMA synchronous=EXTRA;PRAGMA cache_size=3;PRAGMA cache_spill=ON") ||
      !scalar(db, "PRAGMA synchronous", "3") || !scalar(db, "PRAGMA max_page_count=32", "32") ||
      !gate.fixture.seedJournal() || !exec("BEGIN EXCLUSIVE") ||
      !scalar(db, "SELECT rootpage FROM sqlite_schema WHERE name='fixture'", "2") ||
      !exec("UPDATE fixture SET revision=3 WHERE revision=2") || sqlite3_changes(db) != 1 ||
      !exec("CREATE TABLE spill(payload BLOB NOT NULL) STRICT")) return false;
  for (int i = 0; i < 12; ++i) if (!exec("INSERT INTO spill VALUES(zeroblob(3000))")) return false;
  if (!scalar(db, "SELECT revision FROM fixture", "3") || sqlite3_get_autocommit(db) ||
      !gate.attached(db, true)) return false;
  gate.expectedDb = snapshot(gate.mainFile, 131072);
  gate.expectedLog = snapshot(gate.journalFile, 262144);
  const auto& dirty = gate.expectedDb;
  const auto& hot = gate.expectedLog;
  if (dirty.size() <= committed.size() || !std::memcmp(dirty.data() + 4096, committed.data() + 4096, 4096) ||
      hot.empty() || std::memcmp(hot.data(), "\xd9\xd5\x05\xf9\x20\xa1\x63\xd7", 8) ||
      std::memcmp(hot.data() + 16, "\0\0\0\2", 4) || std::memcmp(hot.data() + 24, "\0\0\x10\0", 4)) return false;
  gate.cutWrites();
  return true;
}

bool recovery(Gate& g) {
  // One SQLite connection at a time. Never reuse live or failed file
  // objects. No automatic creation in this control.
  const auto step = [&g](Phase phase, auto operation, bool reject = false) {
    g.phase = phase;
    sqlite3* db = nullptr;
    const int mode = phase == Phase::Reader || phase == Phase::Cold ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE;
    const bool ok = sqlite3_open_v2(g.database.c_str(), &db, mode, g.zName) == SQLITE_OK &&
      g.attached(db, false) && operation(db);
    const int rc = sqlite3_close(db);
    if (!ok || rc != SQLITE_OK || g.mainFile || g.journalFile || g.badClose ||
        g.next != Gate::Next::None || g.poisoned != reject) {
      std::fprintf(stderr, "phase %d failed (%d/%d/%d probes=%d repairs=%d deletes=%d blocked=%d)\n",
        static_cast<int>(phase), g.admittedDb, g.admittedJournal, g.rejected, g.probes, g.repairs, g.deletes, g.blocked);
      return false;
    }
    return true;
  };

  Image committed;
  if (!step(Phase::Seed, [&](sqlite3* db) {
        if (!transaction(g, db)) return false;
        committed = snapshot(g.mainFile, 131072);
        return committed.size() == 8192;
      }) || !g.fixture.absent() || g.deletes != 1 ||
      !step(Phase::Spill, [&](sqlite3* db) { return spill(g, db, committed); }) ||
      !g.blocked || g.deletes != 1) return false;
  g.outage = false;
  std::printf("Rollback outage: dirty DB %zu, hot journal %zu bytes, %d mutation(s) blocked\n",
              g.expectedDb.size(), g.expectedLog.size(), g.blocked);

  const auto refused = [](sqlite3* db, int expected) {
    return sqlite3_extended_result_codes(db, 1) == SQLITE_OK &&
      sqlite3_exec(db, "SELECT revision FROM fixture", nullptr, nullptr, nullptr) == expected;
  };
  // Verify a refusal at each open: a failed probe cannot authorize a
  // repair, and a successful probe is not approval of the next handle.
  g.expectedLog[0] ^= 1;
  if (!step(Phase::Recovery, [&](sqlite3* db) { return refused(db, SQLITE_IOERR_ACCESS); }, true) ||
      g.rejected != 1 || g.mismatches != 1 || g.probes || g.repairs || g.deletes != 1) return false;
  g.expectedLog[0] ^= 1;
  g.poisoned = false;
  g.changeExpectationAfterProbe = true;
  if (!step(Phase::Recovery, [&](sqlite3* db) { return refused(db, SQLITE_IOERR_ACCESS); }, true) ||
      g.rejected != 2 || g.mismatches != 2 || g.probes != 1 || g.repairs || g.deletes != 1) return false;
  g.expectedLog[0] ^= 1;
  g.changeExpectationAfterProbe = false;
  g.poisoned = false;
  if (!step(Phase::Reader, [&](sqlite3* db) { return refused(db, SQLITE_READONLY_ROLLBACK); }) ||
      g.probes != 2 || g.repairs || g.deletes != 1 ||
      !step(Phase::Recovery, [&](sqlite3* db) {
        return scalar(db, "SELECT revision FROM fixture", "2") && scalar(db, "PRAGMA integrity_check", "ok") &&
          snapshot(g.mainFile, 131072) == committed;
      }) || g.probes != 3 || g.repairs != 1 || g.deletes != 2 || !g.fixture.absent()) return false;
  std::puts("Rejected mismatches at probe and playback; read-only rollback required; restored all 8192 bytes");

  // A clean retained PERSIST journal takes the read-only probe only.
  if (!step(Phase::Persist, [&](sqlite3* db) {
        if (!scalar(db, "PRAGMA locking_mode=EXCLUSIVE", "exclusive") ||
            !scalar(db, "PRAGMA journal_mode=PERSIST", "persist") ||
            !scalar(db, "PRAGMA max_page_count=32", "32") ||
            sqlite3_exec(db, "PRAGMA synchronous=EXTRA", nullptr, nullptr, nullptr) != SQLITE_OK ||
            !g.fixture.seedJournal() ||
            sqlite3_exec(db, "UPDATE fixture SET revision=4", nullptr, nullptr, nullptr) != SQLITE_OK ||
            !g.attached(db, true)) return false;
        g.expectedDb = snapshot(g.mainFile, 131072);
        g.expectedLog = snapshot(g.journalFile, 262144);
        return g.expectedDb.size() == committed.size() && !g.expectedLog.empty() && g.expectedLog[0] == 0;
      }) || !step(Phase::Cold, [](sqlite3* db) {
        return scalar(db, "PRAGMA locking_mode=EXCLUSIVE", "exclusive") &&
          scalar(db, "SELECT revision FROM fixture", "4");
      }) ||
      g.probes != 4 || g.repairs != 1 || g.deletes != 2 || g.admittedDb != 8 || g.admittedJournal != 8 ||
      g.rejected != 2) {
    std::fprintf(stderr, "cold control failed (%d/%d/%d probes=%d repairs=%d deletes=%d)\n",
                  g.admittedDb, g.admittedJournal, g.rejected, g.probes, g.repairs, g.deletes);
    return false;
  }
  std::puts("Cold PERSIST: read-only probe, no playback or deletion, revision 4");
  return true;
}
}  // namespace

int main(int argc, char** argv) {
#ifdef _WIN32
  constexpr char kMode[] = "--ntfs-handle-control";
  constexpr char kRecovery[] = "--ntfs-recovery";
#else
  constexpr char kMode[] = "--portable-control";
  constexpr char kRecovery[] = "--portable-recovery";
#endif
  const bool recover = argc == 2 && std::string_view(argv[1]) == kRecovery;
  if (argc != 2 || (!recover && std::string_view(argv[1]) != kMode) ||
      std::strcmp(sqlite3_sourceid(), SQLITE_SOURCE_ID) ||
      !sqlite3_compileoption_used("THREADSAFE=1") || !sqlite3_compileoption_used("OMIT_LOAD_EXTENSION")) return 1;
  Gate gate{};
  if (!gate.init()) return 1;
  const bool ok = recover ? recovery(gate) : run(gate);
  if (sqlite3_vfs_unregister(&gate) != SQLITE_OK || !ok) return 1;
  if (recover) {
#ifdef _WIN32
    std::puts("Pre-owned NTFS handle control only; NOT Gateway qualification.");
#else
    std::puts("Portable pager control only. NOT Windows.");
#endif
    return 0;
  }
#ifdef _WIN32
  std::puts(gate.fixture.acceptsAutomatic()
    ? "SQLite handle control: pre-owned and automatic journal accepted; revision 3"
    : "SQLite handle control: pre-owned accepted; Administrators-owned journal rejected; revision 2");
#else
  std::puts("Portable VFS control: pre-owned accepted; unsupported handle opcode rejected; revision 2. NOT Windows.");
#endif
  return 0;
}
