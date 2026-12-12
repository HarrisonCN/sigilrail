// Qualification primitive only. No Gateway/CLI dispatch and no filesystem access.
// Stdout is a single private binary response. Stderr never contains secret data.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <dpapi.h>
#include <bcrypt.h>
#include <array>
#include <cstdio>
#include <cstring>
#include <string>
#include <string_view>

namespace {
constexpr DWORD kKeySize = 32;
constexpr DWORD kBlobLimit = 4096;
constexpr std::string_view kFrame = "Sigilrail DPAPI key custody v1";
constexpr std::string_view kDomain = "sigilrail:model-storage:dpapi:v1:";
constexpr DWORD kFrameSize = static_cast<DWORD>(kFrame.size()) + kKeySize;

template <size_t N> struct WipedBuffer {
  std::array<BYTE, N> bytes{};
  ~WipedBuffer() { SecureZeroMemory(bytes.data(), bytes.size()); }
};
struct OwnedBlob {
  DATA_BLOB value{};
  ~OwnedBlob() {
    if (value.pbData != nullptr) {
      SecureZeroMemory(value.pbData, value.cbData);
      LocalFree(value.pbData);
    }
  }
};

bool canonical_uuid(std::string_view value) {
  if (value.size() != 36) return false;
  for (size_t i = 0; i < value.size(); ++i) {
    const char c = value[i];
    if (i == 8 || i == 13 || i == 18 || i == 23) {
      if (c != '-') return false;
    } else if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) {
      return false;
    }
  }
  return value != "00000000-0000-0000-0000-000000000000";
}

bool write_blob(HANDLE pipe, const BYTE* bytes, DWORD count) {
  DWORD written = 0;
  return WriteFile(pipe, bytes, count, &written, nullptr) && written == count;
}

bool read_blob(HANDLE pipe, WipedBuffer<kBlobLimit + 1>& storage, DWORD& size) {
  size = 0;
  while (size <= kBlobLimit) {
    DWORD count = 0;
    if (!ReadFile(pipe, storage.bytes.data() + size, kBlobLimit + 1 - size, &count, nullptr)) {
      if (GetLastError() != ERROR_BROKEN_PIPE) return false;
      break;
    }
    if (!count) break;
    size += count;
  }
  return size > 0 && size <= kBlobLimit;
}

bool read_empty(HANDLE pipe) {
  WipedBuffer<1> byte;
  DWORD count = 0;
  if (!ReadFile(pipe, byte.bytes.data(), 1, &count, nullptr)) return GetLastError() == ERROR_BROKEN_PIPE;
  return count == 0;
}

bool run(int argc, char** argv) {
  if (argc != 4) return false;
  const std::string_view mode(argv[1]), purpose(argv[2]), store(argv[3]);
  if ((mode != "create" && mode != "open") ||
      (purpose != "provider-vault" && purpose != "universal-keys") ||
      !canonical_uuid(store)) return false;

  const HANDLE input = GetStdHandle(STD_INPUT_HANDLE), output = GetStdHandle(STD_OUTPUT_HANDLE);
  // Only for use by a trusted caller with dedicated inherited pipes. Never
  // print a key to a terminal or accept an inherited disk output handle.
  if (GetFileType(input) != FILE_TYPE_PIPE || GetFileType(output) != FILE_TYPE_PIPE || input == output) return false;

  std::string context(kDomain);
  context.append(purpose).append(":").append(store);
  DATA_BLOB entropy{static_cast<DWORD>(context.size()), reinterpret_cast<BYTE*>(context.data())};
  OwnedBlob result;
  if (mode == "create") {
    if (!read_empty(input)) return false;
    WipedBuffer<kFrameSize> frame;
    std::memcpy(frame.bytes.data(), kFrame.data(), kFrame.size());
    if (BCryptGenRandom(nullptr, frame.bytes.data() + kFrame.size(), kKeySize, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) return false;
    DATA_BLOB clear{kFrameSize, frame.bytes.data()};
    // User scope only: intentionally never use CRYPTPROTECT_LOCAL_MACHINE.
    return CryptProtectData(&clear, nullptr, &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &result.value) &&
           result.value.pbData != nullptr && result.value.cbData > 0 && result.value.cbData <= kBlobLimit &&
           write_blob(output, result.value.pbData, result.value.cbData);
  }

  WipedBuffer<kBlobLimit + 1> ciphertext;
  DWORD size = 0;
  if (!read_blob(input, ciphertext, size)) return false;
  DATA_BLOB sealed{size, ciphertext.bytes.data()};
  if (!CryptUnprotectData(&sealed, nullptr, &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &result.value) ||
      result.value.pbData == nullptr || result.value.cbData != kFrameSize ||
      std::memcmp(result.value.pbData, kFrame.data(), kFrame.size()) != 0) return false;
  return write_blob(output, result.value.pbData + kFrame.size(), kKeySize);
}
} // namespace

int main(int argc, char** argv) {
  if (run(argc, argv)) return 0;
  std::fputs("Windows model storage key custody unavailable\n", stderr);
  return 1;
}
