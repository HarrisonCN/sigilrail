#include "ntfs-fixture.h"

namespace {
// Read-only preflight for the separate interactive standard-account smoke.
// Enabled-only membership tests can miss a deny-only Administrators SID.
bool standard_profile(HANDLE token) {
  DWORD used = 0;
  DWORD filtered = 0;
  TOKEN_ELEVATION elevation{};
  TOKEN_ELEVATION_TYPE type{};
  if (!GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &used) ||
      !GetTokenInformation(token, TokenElevationType, &type, sizeof(type), &used) ||
      !GetTokenInformation(token, TokenHasRestrictions, &filtered, sizeof(filtered), &used)) return false;
  if (elevation.TokenIsElevated || type != TokenElevationTypeDefault || filtered) return std::puts("other") >= 0;

  alignas(TOKEN_MANDATORY_LABEL) std::array<BYTE, sizeof(TOKEN_MANDATORY_LABEL) + SECURITY_MAX_SID_SIZE> label{};
  if (!GetTokenInformation(token, TokenIntegrityLevel, label.data(),
                           static_cast<DWORD>(label.size()), &used)) return false;
  const auto integrity = reinterpret_cast<TOKEN_MANDATORY_LABEL*>(label.data())->Label.Sid;
  if (!integrity || !IsValidSid(integrity)) return false;
  if (!IsWellKnownSid(integrity, WinMediumLabelSid)) return std::puts("other") >= 0;

  // Unusually large group sets fail qualification, not an unbounded allocation.
  alignas(TOKEN_GROUPS) std::array<BYTE, 16384> storage{};
  if (!GetTokenInformation(token, TokenGroups, storage.data(),
                           static_cast<DWORD>(storage.size()), &used)) return false;
  const auto groups = reinterpret_cast<TOKEN_GROUPS*>(storage.data());
  bool interactive = false;
  for (DWORD i = 0; i < groups->GroupCount; ++i) {
    const auto& group = groups->Groups[i];
    if (!group.Sid || !IsValidSid(group.Sid)) return false;
    if (IsWellKnownSid(group.Sid, WinBuiltinAdministratorsSid)) return std::puts("other") >= 0;
    if (IsWellKnownSid(group.Sid, WinInteractiveSid) && (group.Attributes & SE_GROUP_ENABLED) &&
        !(group.Attributes & SE_GROUP_USE_FOR_DENY_ONLY)) interactive = true;
  }
  if (!interactive) return std::puts("other") >= 0;
  // Unlike HKCU or the environment, this fails when the profile isn't loaded.
  DWORD flags = 0;
  if (!GetProfileType(&flags)) return false;
  return std::puts(flags == 0 ? "standard" : "other") >= 0;
}

bool run(std::string_view mode) {
  const bool create = mode == "init";
  const bool bootstrap = mode == "inspect-bootstrap" || mode == "inspect-seeded";
  const bool inspect = mode == "inspect-db" || mode == "inspect-live" || bootstrap;
  const bool provision = mode == "create-db" || mode == "create-journal";
  if (!create && !inspect && !provision && mode != "standard-profile" &&
      mode != "owner-profile" && mode != "probe" && mode != "hold") return false;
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
  if (mode == "standard-profile") return standard_profile(token.value);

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
    // Metadata-only observer. Even when the driver holds a separate sentinel,
    // these handles never confer writer ownership or authorize a transaction.
    constexpr DWORD access = FILE_READ_ATTRIBUTES | READ_CONTROL;
    constexpr DWORD shared = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
    Handle db{CreateFileW(kDb, access, shared, nullptr,
                          OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
    const auto kind = mode == "inspect-bootstrap" ? Object::BootstrapDatabase : Object::Database;
    if (!private_handle(db.value, user, kind)) return false;
    if (mode == "inspect-db") return true;
    Handle journal{CreateFileW(kJournal, access, shared, nullptr,
                               OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
    return private_handle(journal.value, user, bootstrap ? Object::BootstrapJournal : Object::Journal);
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
