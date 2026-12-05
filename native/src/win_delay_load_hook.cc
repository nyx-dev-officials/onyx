// win_delay_load_hook.cc — make the addon's N-API imports resolve to the host.
//
// node.lib is an import library for "node.exe": every napi_* symbol becomes a
// normal PE import from a module called node.exe. Loaded by node.exe that is
// correct, but Electron's host image is electron.exe (or the packaged
// renamed executable), so the loader cannot resolve those imports and the
// process dies at require() with no JS error to catch.
//
// node-gyp solves this for gyp builds by linking with /DELAYLOAD:node.exe and
// installing this hook, which hands the loader the current executable for the
// "node.exe" request. A CMake build has to do it explicitly.

#include <windows.h>

#include <delayimp.h>
#include <string.h>

namespace {

FARPROC WINAPI loadForCurrentHost(unsigned notify, PDelayLoadInfo info) {
  if (notify != dliNotePreLoadLibrary || info == nullptr || info->szDll == nullptr) {
    return nullptr;
  }
  if (_stricmp(info->szDll, "node.exe") != 0) return nullptr;

  // The module that actually contains the N-API symbols is the process image.
  return reinterpret_cast<FARPROC>(GetModuleHandleW(nullptr));
}

}  // namespace

// Recognised by delayimp.lib; returning non-null short-circuits its own
// LoadLibrary call for the delayed module.
extern "C" const PfnDliHook __pfnDliNotifyHook2 = loadForCurrentHost;
