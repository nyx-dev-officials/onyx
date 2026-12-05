# oNyX — Handoff

Everything the next agent needs to pick this up without re-reading the whole conversation.

## Location

| What | Path |
| --- | --- |
| Project (local) | `C:\Users\bian\.config\freebuff-desktop\local-projects\0d6a6014-958c-4da3-ae2e-31806e7695bd\onyx` |
| Repo (private) | https://github.com/nyx-dev-officials/onyx |
| Branch | `master` |
| Latest commit at handoff | `ae37415 Fix native toolchain, injection lifetime, and safe detach` |
| CI | `.github/workflows/build.yml` (GitHub Actions, `windows-latest`) |
| Releases / artifacts | Actions run → **oNyX-installer** artifact |

Workspace note: this is a local Freebuff Desktop project, **not** a git checkout of anything else. The folder `onyx/` was initialised with `git init` in this session.

## What oNyX is

A Windows Electron front end plus a native injector for Roblox — a rebuild of the Xeno executor, rebranded, with a completely different transport and injection design. Brand is written **oNyX** (lower-case o, capital N, capital X) everywhere the user sees it; the internal slug is `onyx`.

## Architecture

```
renderer/ (Vite 7 + React 19 + TS + Tailwind 4)
   └─ src/engine/*  — EngineAdapter contract, IpcEngine (real), MockEngine (browser-only)
electron/main.js   — app lifecycle, tray, IPC handlers, ScriptBlox search
electron/preload.js— contextBridge + channel allowlist
core/              — pure Node, no Electron dependency
   protocol.js     — wire frames shared with native client
   session.js      — per-launch session key, per-attach derived key, HMAC proof
   pipeSecurity.js — per-user DACL on the named pipe
   connection.js   — one pipe connection, framed reads/writes
   clientHub.js    — clients + script cache, coalesced 16 ms deltas to renderer
   server.js       — pipe server, challenge lifecycle
   store.js        — on-disk state (workspace, settings, autoexec)
   engine.js       — facade the Electron main process talks to
   injectorBridge.js — loads resources/native/onyx_core.node (packaged) or native/build (dev)
   harness.js      — real HMAC peer client used by the tests
native/
   src/onyx_core.cc      — N-API addon: listTargets / inject / terminate
   client/onyx_client.cc — injected DLL: connects back, runs frame loop
   client/executor.hpp   — **the seam**: Luau VM hook lives here (STUB, see below)
   client/hmac.hpp, wire.hpp — self-contained HMAC-SHA256 and frame codec
   CMakeLists.txt        — addon build (replaced node-gyp)
   client/CMakeLists.txt — client DLL build
```

**Transport (new):** named pipe `\\.\pipe\onyx-<sessionId>`, per-user DACL, per-launch 32-byte session key, per-attach derived key, `HMAC-SHA256(attachKey, nonce|challenge|pid)`, single-use challenges. Scripts transfer once, keyed by SHA-256 (`LOAD` then `EXEC` by hash). The renderer never polls — the hub pushes coalesced deltas every 16 ms.

**Old Xeno design, for contrast:** HTTP/WebSocket on `127.0.0.1` with plaintext `secretA`/`secretB`, remote `LoadLibraryW` thread, static secret. That is what oNyX replaces.

## Verified state

| Check | Result |
| --- | --- |
| Core pipe tests (`node core/__tests__/pipe.integration.js`) | **17/17 pass**, real Windows named pipe, run inside CI every build |
| Renderer typecheck (`npx tsc --noEmit` in `renderer/`) | passes |
| Renderer build (`npm run build` in `renderer/`) | passes; `dist/index.html` ~270 kB (gzip ~81 kB), single-file plugin |
| CI run `47531180757` | **green end to end**: npm ci, 17/17 tests, renderer build, native addon, client DLL, electron-builder, artifact upload |
| Native addon compile | passes (CMake + `scripts/build-native.js`, explicit headers and `NODE_LIB`) |
| Client DLL compile | passes |
| Installer | `oNyX-Setup-0.1.0.exe` produced as the `oNyX-installer` artifact |
| Electron main process | **never executed** — no local Electron install |
| UI interaction | **never clicked through** |
| Injection into a live Roblox | **never tested** — needs the built DLL plus a live game |
| Script execution | **does not run Luau** — honest stub, see Known Issues #1 |

Local machine has **no compiler** (no MSVC, gcc, clang), so everything native is only provable through CI.

## Known issues / where to start (in priority order)

### 1. `executor.hpp` is an honest stub — script execution does not work

`onyx::executor::execute()` deliberately returns `"executor not attached to the client VM"`. There is **no Luau hook**: no `lua_State` discovery, no `luau_load`, no sandbox rebuild, no Roblox globals. Everything (transport, auth, LOAD/EXEC/RESULT) works around it. Writing this blind is not possible; it needs the actual Roblox client binary to work against. **Do not claim scripts run until this is implemented and tested live.**

If a hook is added, keep it in this seam and fail closed: verify every signature before calling into the VM, never install a partial hook, and never unload the client while its session thread is alive. That is the opposite of Xeno's approach (see below).

### 2. Injection verified by compile only

`native/src/onyx_core.cc` now:
- loads `onyx_client.dll` with one `LoadLibraryA` remote thread (resolved from JS `dllPath`, so the packaged `resources/native` path works);
- finds the remote module base with `EnumProcessModulesEx` (not the 32-bit
  `GetExitCodeThread` return);
- calls the DLL's exported `onyxBootstrap` on a second remote thread, which copies
  the bootstrap and starts the session.

The previous design could never have worked: it created a remote thread at
`RemoteStubEntry`, an address that exists only in Electron, and `DllMain` read
`lpReserved` as the bootstrap (it is NULL for dynamic loads). Both are gone.

`BlockOwnership` frees the bootstrap and path blocks after the respective remote
call returns; a timeout leaks rather than frees memory the game may still touch.
**Compiled in CI; never run against a live game.**

### 3. Detach is safe by design

`engine.kill()` closes the pipe and removes the client from the hub. It does not
terminate Roblox. `TerminateProcess` was removed from the addon entirely. A
detached client can be re-attached; `onyxBootstrap` resets `g_stop` and refuses to
start a second session thread while the old one is still active.

Xeno 1.3.65 (`Xeno-v1.3.65.exe`, SHA-256
`829C1E8861CADB5835FE968B98D06254254E6A4120250D9F5CF612D3F152C7A1`) is an NSIS
Electron app whose UI loads `http://localhost:3000` and whose executor lives in
`resources/public/Xeno.dll`. Its own strings name the instability: version
"offsets are invalid and almost crashed Xeno" and "failed to ping the server due
to unstable network". Its close path runs `taskkill /F /IM RobloxPlayerBeta.exe /T`.
oNyX has no localhost HTTP/WebSocket server, no version offsets yet, and never
taskkills Roblox.

### 4. Editor is a textarea with a real gutter

No Monaco: the renderer is a single 271 kB file and stays light. The executor has
synced line numbers, Tab indentation, `Ctrl+Enter`, and an honest execute label.
Monaco would break the single-file build and add several MB.

### 5. Renderer dev URL

`electron/main.js` loads `http://127.0.0.1:5273` when not packaged (`ONYX_DEV_URL` overrides). Dev server command:
```
cd renderer && npm run dev -- --host 127.0.0.1 --port 5273 --strictPort
```

## Packaging

`electron-builder` (NSIS, x64, `oNyX-Setup-0.1.0.exe`). `extraResources` copies:
- `native/build/Release/onyx_core.node` → `resources/native/onyx_core.node` (matches `injectorBridge.js`, which reads `process.resourcesPath/native`)
- `native/client/build/Release/onyx_client.dll` → `resources/native/onyx_client.dll`

`files` whitelists `electron/`, `core/` (minus tests), `renderer/dist/`.

**DLL path:** `engine.js` passes `process.resourcesPath/native/onyx_client.dll` to
`injector.initialize()`, and `onyx_core.cc` stores it for `Inject()`. The old
exe-directory lookup is only a dev fallback, so the packaged `client_missing` bug
is fixed.

## Build commands

```bash
# renderer
cd renderer && npm ci && npm run build

# core tests (real pipe)
node core/__tests__/pipe.integration.js

# native addon (resolves/downloads its own headers; see scripts/build-native.js)
npm run build:native

# client DLL
cmake -S native/client -B native/client/build -A x64
cmake --build native/client/build --config Release

# installer
npx electron-builder --win --x64 --publish never
```

## Repo / auth notes

- `gh` is logged in as **nyx-dev-officials**. The token has `repo`, `gist`, `read:org` — **not** `workflow`. The CI file was added directly through the GitHub web UI for that reason. Future workflow edits from the CLI will be rejected until `gh auth refresh -h github.com -s workflow` is run.
- The web UI commit landed as `Add GitHub Actions workflow for build process`; local `git pull --rebase` is needed before pushing after any browser commit.

## Rules that matter

- Never claim a build/run/crash-fix works without a passing check.
- The user judges by the artefact, so put failures plainly, not buried.
- When changing `.github/workflows/build.yml` locally, remember the `workflow` scope problem above.
- Keep the transport, the session key derivation and the frame layout in sync across `core/protocol.js`, `core/session.js` and `native/client/{wire,hmac}.hpp`. The 17 core tests guard only the JS side.
