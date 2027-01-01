// Standalone Win32 test harness; the header is extracted from the pinned patch.
#include <windows.h>

#include <array>
#include <string>

#include "guard.inc"

int wmain(int argc, wchar_t** argv) {
  return argc == 2 && IsResearchDirectory(argv[1]) ? 0 : 78;
}
