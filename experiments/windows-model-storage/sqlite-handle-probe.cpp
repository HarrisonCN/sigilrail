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

static_assert(SQLITE_VERSION_NUMBER == 3054001, "review the pinned VFS before changing SQLite");

namespace {
enum class Phase { Seed, Automatic, Readback };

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
    if (isDb || phase == Phase::Seed) {
      const auto& id = isDb ? db : journal;
      if (id.dwVolumeSerialNumber != actual.dwVolumeSerialNumber ||
          id.nFileIndexHigh != actual.nFileIndexHigh || id.nFileIndexLow != actual.nFileIndexLow) return false;
      return private_handle(h, user, phase == Phase::Seed ? Object::EmptyFile : Object::Database);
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
    if (db || phase == Phase::Seed) return true;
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
      return name && g.journal == name && g.journalFile && !g.denied
        ? g.base->xDelete(g.base, name, sync) : SQLITE_IOERR_DELETE;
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

  int admit(const char* name, sqlite3_file* f, int flags, int* out) {
    f->pMethods = nullptr;
    if (out) *out = 0;
    const bool db = name && database == name && flags == (SQLITE_OPEN_MAIN_DB | SQLITE_OPEN_READWRITE);
    const bool log = name && journal == name && phase != Phase::Readback &&
        flags == (SQLITE_OPEN_MAIN_JOURNAL | SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);
    if ((!db && !log) || (db ? mainFile != nullptr : !mainFile || journalFile) ||
        (denied && phase != Phase::Readback) || !fixture.safePath(db, phase)) return SQLITE_CANTOPEN;

    int actual = 0;
    const int rc = base->xOpen(base, name, f, flags, &actual);
    const auto* io = f->pMethods;
    if (rc != SQLITE_OK || !io || !io->xClose || !io->xFileControl ||
        !(actual & SQLITE_OPEN_READWRITE) || (actual & SQLITE_OPEN_READONLY) ||
        !fixture.inspect(f, db, phase, denied)) {
      ++rejected;
      const int closed = !io ? SQLITE_OK : io->xClose ? io->xClose(f) : SQLITE_IOERR_CLOSE;
      f->pMethods = nullptr;
      if (closed != SQLITE_OK) return SQLITE_IOERR_CLOSE;
      return rc == SQLITE_OK ? SQLITE_CANTOPEN : rc;
    }
    if (db) { ++admittedDb; mainFile = f; }
    else { ++admittedJournal; journalFile = f; }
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
    gate.mainFile = gate.journalFile = nullptr;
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
}  // namespace

int main(int argc, char** argv) {
#ifdef _WIN32
  constexpr char kMode[] = "--ntfs-handle-control";
#else
  constexpr char kMode[] = "--portable-control";
#endif
  if (argc != 2 || std::string_view(argv[1]) != kMode ||
      std::strcmp(sqlite3_sourceid(), SQLITE_SOURCE_ID) ||
      !sqlite3_compileoption_used("OMIT_LOAD_EXTENSION")) return 1;
  Gate gate{};
  if (!gate.init()) return 1;
  const bool ok = run(gate);
  if (sqlite3_vfs_unregister(&gate) != SQLITE_OK || !ok) return 1;
#ifdef _WIN32
  std::puts(gate.fixture.acceptsAutomatic()
    ? "SQLite handle control: pre-owned and automatic journal accepted; revision 3"
    : "SQLite handle control: pre-owned accepted; Administrators-owned journal rejected; revision 2");
#else
  std::puts("Portable VFS control: pre-owned accepted; unsupported handle opcode rejected; revision 2. NOT Windows.");
#endif
  return 0;
}
