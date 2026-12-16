#pragma once
// Isolated NTFS qualification. Fixed names in a trusted, disposable working
// directory only. Never integrated into a Gateway, CLI, or production store.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <userenv.h>
#ifdef _MSC_VER
#pragma comment(lib, "Userenv.lib")
#endif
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
enum class Object { Directory, EmptyFile, Database, Journal, BootstrapDatabase, BootstrapJournal, UnwrittenJournal };
bool private_handle(HANDLE handle, PSID expected, Object kind, bool* groupOwner = nullptr) {
  if (groupOwner) *groupOwner = false;
  const bool directory = kind == Object::Directory;
  const bool database = kind == Object::Database || kind == Object::BootstrapDatabase;
  const bool sqlite = database || kind == Object::Journal || kind == Object::BootstrapJournal ||
                      kind == Object::UnwrittenJournal;
  // Test diagnostics use fixed classes only: never print a SID, ACL or path.
  const auto reject = [sqlite, database](const char* reason) {
    if (sqlite) std::fprintf(stderr, "SQLite %s check failed: %s\n",
                            database ? "database" : "journal", reason);
    return false;
  };
  BY_HANDLE_FILE_INFORMATION info{};
  if (handle == INVALID_HANDLE_VALUE || GetFileType(handle) != FILE_TYPE_DISK ||
      !GetFileInformationByHandle(handle, &info) ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
      ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) != directory ||
      (!directory && (info.nNumberOfLinks != 1 || info.nFileSizeHigh))) return reject("metadata");
  if (kind == Object::EmptyFile && info.nFileSizeLow != 0) return false;
  // Only the standalone xOpen probe may observe an unwritten SQLite journal.
  if (kind == Object::UnwrittenJournal && info.nFileSizeLow) return reject("size");
  // Only for the empty first transaction in the synthetic restart control.
  // Never accept these bootstrap shapes via inspect-db or inspect-live.
  if (kind == Object::BootstrapDatabase && info.nFileSizeLow != 0) return reject("size");
  if (kind == Object::BootstrapJournal && (info.nFileSizeLow < 512 ||
      info.nFileSizeLow > 65536 || (info.nFileSizeLow & (info.nFileSizeLow - 1)))) return reject("size");
  if ((kind == Object::Database || kind == Object::Journal) && (info.nFileSizeLow < 4096 ||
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
  if (!EqualSid(owner, expected)) {
    const bool group = IsWellKnownSid(owner, WinBuiltinAdministratorsSid) != FALSE;
    if (groupOwner) *groupOwner = group;
    return reject(group ? "group-owner" : "owner");
  }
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
}  // namespace
