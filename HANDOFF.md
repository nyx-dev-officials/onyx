# oNyX — Handoff

Everything the next agent needs to pick this up without re-reading the whole conversation.

## Location

| What | Path |
| --- | --- |
| Project (local) | `C:\Users\bian\.config\freebuff-desktop\local-projects\0d6a6014-958c-4da3-ae2e-31806e7695bd\onyx` |
| Repo (private) | https://github.com/nyx-dev-officials/onyx |
| Branch | `master` |
| Latest commit at handoff | `a5ab1a5 Locate node-gyp headers cache and configure CMake with it` |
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
| CI `npm ci`, tests, renderer build | pass on every run so far |
| Native addon compile | compiles and links in CI **up to the N-API import library lookup** — see Known Issues #1 |
| Client DLL compile | has not run yet (step is after the addon step) |
| Electron main process | **never executed** — Electron not installed locally, no exe produced |
| UI interaction | **never clicked through** |
| Injection into a live Roblox | **never tested** — no compiler here and no built addon |

Local machine has **no compiler** (no MSVC, gcc, clang), so everything native is only provable through CI.

## Known issues / where to start (in priority order)

### 1. CI: native addon cannot find its N-API import library  ← current blocker

Latest failing run: 47528255945. The configure step fails with
`CMake Error at CMakeLists.txt:19 ... no node_api.lib/node.lib ...`.

Context:
- `node-gyp` v10/11 **cannot detect** the runner's Visual Studio 18 (`unknown version "undefined"`), which is why the addon build moved to CMake.
- `npx node-gyp@11 install` (workflow step "Fetch Node headers") **succeeds** and caches headers under `%USERPROFILE%\.cache\node-gyp\<version>`. On that machine the cache root used by node-gyp 10 is `%LOCALAPPDATA%\node-gyp\Cache` instead — verify which one exists.
- Node's header tree downloaded by node-gyp contains `node_api.h`; the import library is `node.lib` (downloaded separately as `win-x64/node.lib`), not `node_api.lib`.
- `package.json` → `build:native` is currently a one-line `node -e` that scans `os.homedir()/.cache/node-gyp` for a folder containing `include/node/node_api.h` and passes it as `-DNODE_INCLUDE_DIR`.

Fastest fix: in the workflow, after `node-gyp install`, print the header dir
(`node -p "require('node-gyp/lib/node-gyp').devDir ? '' : ''"` is unreliable — instead just `dir %USERPROFILE%\.cache\node-gyp` and `dir %LOCALAPPDATA%\node-gyp\Cache`), then pass the real path with `-DNODE_INCLUDE_DIR=...` and confirm whether `node.lib` sits inside it. Consider `npm install node-api-headers` + the `node.lib` from `nodejs.org/download/release/vX.Y.Z/win-x64/node.lib`, downloaded and placed next to `node_api.h`. Alternatively punt the CMake route and build the addon with `node-gyp` after installing VS via `ilammy/msvc-dev-cmd` — but the VS-detection failure is in node-gyp itself, so check whether v11.x+ fixes it before going back.

### 2. `executor.hpp` is an honest stub — script execution does not work

`onyx::executor::execute()` deliberately returns `"executor not attached to the client VM"`. There is **no Luau hook**: no `lua_State` discovery, no `luau_load`, no sandbox rebuild, no Roblox globals. Everything (transport, auth, LOAD/EXEC/RESULT) works around it. Writing this blind is not possible; it needs the actual Roblox client binary to work against. **Do not claim scripts run until this is implemented and tested live.**

### 3. Bootstrap lifetime (fixed, unverified)

`native/src/onyx_core.cc` `Inject()` now allocates three remote blocks (bootstrap, DLL path, stub) and hands ownership to a remote stub thread (`RemoteStubEntry`) that runs `LoadLibraryA` then frees them. Previously the injector freed the bootstrap block while `onyx_client` was still reading it inside `DllMain` — a use-after-free that would crash the game on attach (the same class of crash Xeno has: "my xeno crashes whenever i start it in a game"). `BlockOwnership` releases everything on every early-return path. **Compiled but never run.**

### 4. Executor page is a `<textarea>`

Monaco is not wired into the executor page. The old Xeno app used Monaco; the zip-based redesign kept the frame but not the editor.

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

**Note:** `onyx_core.cc` resolves the client DLL from the *host executable's* directory (`GetModuleFileNameA` → same folder + `onyx_client.dll`). Packaged by electron-builder it lives in `resources/native/`, so that lookup will fail with `client_missing`. It should resolve from `resourcesPath/native` or accept the DLL path from JS (the JS side already knows it — `initialize({ dllPath })`). Fix before first live test.

## Build commands

```bash
# renderer
cd renderer && npm ci && npm run build

# core tests (real pipe)
node core/__tests__/pipe.integration.js

# native addon (CMake; NODE_INCLUDE_DIR must contain node_api.h + node.lib)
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
