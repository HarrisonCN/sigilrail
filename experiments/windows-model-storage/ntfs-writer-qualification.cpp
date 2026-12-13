// Isolated NTFS qualification. Fixed names in a trusted, disposable working
// directory only. Never integrated into a Gateway, CLI, or production store.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <array>
#include <cstddef>
#include <cstdio>
#include <string>
#include <string_view>

namespace {
constexpr wchar_t kDir[] = L"model-store";
constexpr wchar_t kLock[] = L"model-store\\writer.lock";
constexpr wchar_t kDb[] = L"model-store\\fixture.sqlite";
constexpr wchar_t kJournal[] = L"model-store\\fixture.sqlite-journal";
constexpr DWORD kDirFlags = FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS;

struct Handle {
  HANDLE value = INVALID_HANDLE_VALUE;
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};
struct Descriptor {
  PSECURITY_DESCRIPTOR value = nullptr;
  ~Descriptor() { if (value) LocalFree(value); }
};

// Directory and sentinel still require protected, explicit DACLs. SQLite's
// own children may inherit only the same single account's full-control ACE.
enum class Object { Directory, EmptyFile, Database, Journal };
bool private_handle(HANDLE handle, PSID expected, Object kind) {
  const bool directory = kind == Object::Directory;
  const bool sqlite = kind == Object::Database || kind == Object::Journal;
  // Test diagnostics use fixed classes only: never print a SID, ACL or path.
  const auto reject = [sqlite, kind](const char* reason) {
    if (sqlite) std::fprintf(stderr, "SQLite %s check failed: %s\n",
                            kind == Object::Database ? "database" : "journal", reason);
    return false;
  };
  BY_HANDLE_FILE_INFORMATION info{};
  if (handle == INVALID_HANDLE_VALUE || GetFileType(handle) != FILE_TYPE_DISK ||
      !GetFileInformationByHandle(handle, &info) ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
      ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) != directory ||
      (!directory && (info.nNumberOfLinks != 1 || info.nFileSizeHigh))) return reject("metadata");
  if (kind == Object::EmptyFile && info.nFileSizeLow != 0) return false;
  if (sqlite && (info.nFileSizeLow < 4096 ||
      info.nFileSizeLow > (kind == Object::Database ? 131072u : 262144u))) return reject("size");

  PSID owner = nullptr;
  PACL dacl = nullptr;
  Descriptor security;
  SECURITY_DESCRIPTOR_CONTROL control{};
  DWORD revision = 0;
  if (GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                      &owner, nullptr, &dacl, nullptr, &security.value) != ERROR_SUCCESS ||
      !security.value || !IsValidSecurityDescriptor(security.value) ||
      !GetSecurityDescriptorControl(security.value, &control, &revision) ||
      !(control & SE_DACL_PRESENT) || (!sqlite && !(control & SE_DACL_PROTECTED)) ||
      !owner || !IsValidSid(owner) || !dacl || !IsValidAcl(dacl)) return reject("security");
  if (!EqualSid(owner, expected)) return reject(IsWellKnownSid(owner, WinBuiltinAdministratorsSid) ? "group-owner" : "owner");
  if (dacl->AceCount != 1) return reject("grant-count");

  void* entry = nullptr;
  if (!GetAce(dacl, 0, &entry) || !entry) return reject("grant");
  const auto* header = static_cast<ACE_HEADER*>(entry);
  const auto flags = static_cast<BYTE>(directory ? (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) : 0);
  if (header->AceType != ACCESS_ALLOWED_ACE_TYPE ||
      (header->AceFlags != flags && !(sqlite && header->AceFlags == INHERITED_ACE)) ||
      static_cast<size_t>(header->AceSize) != offsetof(ACCESS_ALLOWED_ACE, SidStart) + GetLengthSid(expected)) return reject("grant");
  auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(entry);
  if (ace->Mask != FILE_ALL_ACCESS || !IsValidSid(&ace->SidStart) || !EqualSid(&ace->SidStart, expected)) return reject("rights");
  return true;
}

bool new_object_acl(PSID user, bool directory, Descriptor& result) {
  LPWSTR raw_sid = nullptr;
  if (!ConvertSidToStringSidW(user, &raw_sid)) return false;
  const std::wstring sid(raw_sid);
  LocalFree(raw_sid);
  const auto sddl = L"O:" + sid + L"D:P(A;" + (directory ? L"OICI" : L"") + L";FA;;;" + sid + L")";
  return ConvertStringSecurityDescriptorToSecurityDescriptorW(
      sddl.c_str(), SDDL_REVISION_1, &result.value, nullptr) != FALSE;
}

bool run(std::string_view mode) {
  const bool create = mode == "init";
  const bool inspect = mode == "inspect-db" || mode == "inspect-live";
  const bool provision = mode == "create-db" || mode == "create-journal";
  if (!create && !inspect && !provision && mode != "owner-profile" && mode != "probe" && mode != "hold") return false;
  // Only the driver selects the trusted working directory. No caller-supplied
  // file or relative path. Parent replacement and hostile ancestors are out of scope.
  Handle parent{CreateFileW(L".", FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
                            nullptr, OPEN_EXISTING, kDirFlags, nullptr)};
  wchar_t filesystem[32]{};
  DWORD flags = 0;
  if (parent.value == INVALID_HANDLE_VALUE || GetDriveTypeW(nullptr) != DRIVE_FIXED ||
      !GetVolumeInformationByHandleW(parent.value, nullptr, 0, nullptr, nullptr, &flags,
                                     filesystem, 32) ||
      !(flags & FILE_PERSISTENT_ACLS) || std::wstring_view(filesystem) != L"NTFS") return false;

  Handle token;
  alignas(TOKEN_USER) std::array<BYTE, sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE> storage{};
  DWORD used = 0;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value) ||
      !GetTokenInformation(token.value, TokenUser, storage.data(),
                           static_cast<DWORD>(storage.size()), &used)) return false;
  const auto user = reinterpret_cast<TOKEN_USER*>(storage.data())->User.Sid;
  if (!user || !IsValidSid(user)) return false;

  if (create) {
    Descriptor directory_acl;
    if (!new_object_acl(user, true, directory_acl)) return false;
    SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), directory_acl.value, FALSE};
    if (!CreateDirectoryW(kDir, &attributes)) return false;
  }
  Handle directory{CreateFileW(kDir, FILE_READ_ATTRIBUTES | READ_CONTROL, FILE_SHARE_READ | FILE_SHARE_WRITE,
                               nullptr, OPEN_EXISTING, kDirFlags, nullptr)};
  if (!private_handle(directory.value, user, Object::Directory)) return false;

  if (mode == "owner-profile") {
    // Classify the expected creator *before* opening any SQLite files. Never
    // change privileges, token ownership or the permissions of existing data.
    alignas(TOKEN_OWNER) std::array<BYTE, sizeof(TOKEN_OWNER) + SECURITY_MAX_SID_SIZE> profile{};
    if (!GetTokenInformation(token.value, TokenOwner, profile.data(),
                             static_cast<DWORD>(profile.size()), &used)) return false;
    const auto owner = reinterpret_cast<TOKEN_OWNER*>(profile.data())->Owner;
    if (!owner || !IsValidSid(owner)) return false;
    if (EqualSid(owner, user)) return std::puts("user") >= 0;
    if (IsWellKnownSid(owner, WinBuiltinAdministratorsSid)) return std::puts("group") >= 0;
    return false;
  }

  if (provision) {
    // Positive control only. Never take ownership of an existing fixture.
    Descriptor file_acl;
    if (!new_object_acl(user, false, file_acl)) return false;
    SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), file_acl.value, FALSE};
    Handle file{CreateFileW(mode == "create-db" ? kDb : kJournal, GENERIC_READ | GENERIC_WRITE, 0,
                            &attributes, CREATE_NEW, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
    return private_handle(file.value, user, Object::EmptyFile);
  }

  if (inspect) {
    // Metadata-only observer. The driver holds a distinct sentinel process;
    // these handles never confer writer ownership or authorize a transaction.
    constexpr DWORD access = FILE_READ_ATTRIBUTES | READ_CONTROL;
    constexpr DWORD shared = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
    Handle db{CreateFileW(kDb, access, shared, nullptr,
                          OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
    if (!private_handle(db.value, user, Object::Database)) return false;
    if (mode == "inspect-db") return true;
    Handle journal{CreateFileW(kJournal, access, shared, nullptr,
                               OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
    return private_handle(journal.value, user, Object::Journal);
  }

  Descriptor lock_acl;
  if (create && !new_object_acl(user, false, lock_acl)) return false;
  SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), lock_acl.value, FALSE};
  // Keep the exclusive, non-inheritable handle for the entire simulated write.
  // Recovery never recreates or removes the sentinel, even if a writer died.
  Handle lock{CreateFileW(kLock, GENERIC_READ | GENERIC_WRITE, 0, create ? &attributes : nullptr,
                          create ? CREATE_NEW : OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
  if (!private_handle(lock.value, user, Object::EmptyFile)) return false;
  if (mode == "hold") {
    const HANDLE output = GetStdHandle(STD_OUTPUT_HANDLE);
    DWORD written = 0;
    if (GetFileType(output) != FILE_TYPE_PIPE || !WriteFile(output, "1", 1, &written, nullptr) ||
        written != 1) return false;
    Sleep(30000);  // Hard ceiling if the test driver disappears.
  }
  return true;
}
}  // namespace

int main(int argc, char** argv) {
  if (argc == 2 && run(argv[1])) return 0;
  std::fputs("Windows writer qualification unavailable\n", stderr);
  return 1;
}
