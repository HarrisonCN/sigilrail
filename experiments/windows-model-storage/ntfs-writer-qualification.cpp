// Isolated NTFS qualification. Only an empty sentinel in a trusted, disposable
// working directory. No SQLite, credentials, or production storage enablement.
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
constexpr DWORD kDirFlags = FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS;

struct Handle {
  HANDLE value = INVALID_HANDLE_VALUE;
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};
struct Descriptor {
  PSECURITY_DESCRIPTOR value = nullptr;
  ~Descriptor() { if (value) LocalFree(value); }
};

// A deliberately narrow profile. Do not treat unknown ACE types, an inherited
// DACL or even an extra read grant as equivalent to this single-principal ACL.
bool private_handle(HANDLE handle, PSID expected, bool directory) {
  BY_HANDLE_FILE_INFORMATION info{};
  if (handle == INVALID_HANDLE_VALUE || GetFileType(handle) != FILE_TYPE_DISK ||
      !GetFileInformationByHandle(handle, &info) ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
      ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) != directory ||
      (!directory && (info.nNumberOfLinks != 1 || info.nFileSizeHigh || info.nFileSizeLow))) return false;

  PSID owner = nullptr;
  PACL dacl = nullptr;
  Descriptor security;
  SECURITY_DESCRIPTOR_CONTROL control{};
  DWORD revision = 0;
  if (GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                      &owner, nullptr, &dacl, nullptr, &security.value) != ERROR_SUCCESS ||
      !security.value || !IsValidSecurityDescriptor(security.value) ||
      !GetSecurityDescriptorControl(security.value, &control, &revision) ||
      !(control & SE_DACL_PRESENT) || !(control & SE_DACL_PROTECTED) ||
      !owner || !IsValidSid(owner) || !EqualSid(owner, expected) ||
      !dacl || !IsValidAcl(dacl) || dacl->AceCount != 1) return false;

  void* entry = nullptr;
  if (!GetAce(dacl, 0, &entry) || !entry) return false;
  const auto* header = static_cast<ACE_HEADER*>(entry);
  const auto flags = static_cast<BYTE>(directory ? (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) : 0);
  if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != flags ||
      static_cast<size_t>(header->AceSize) != offsetof(ACCESS_ALLOWED_ACE, SidStart) + GetLengthSid(expected)) return false;
  auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(entry);
  return ace->Mask == FILE_ALL_ACCESS && IsValidSid(&ace->SidStart) && EqualSid(&ace->SidStart, expected);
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
  if (!create && mode != "probe" && mode != "hold") return false;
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
  if (!private_handle(directory.value, user, true)) return false;

  Descriptor lock_acl;
  if (create && !new_object_acl(user, false, lock_acl)) return false;
  SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), lock_acl.value, FALSE};
  // Keep the exclusive, non-inheritable handle for the entire simulated write.
  // Recovery never recreates or removes the sentinel, even if a writer died.
  Handle lock{CreateFileW(kLock, GENERIC_READ | GENERIC_WRITE, 0, create ? &attributes : nullptr,
                          create ? CREATE_NEW : OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
  if (!private_handle(lock.value, user, false)) return false;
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
