import type { Engine } from "./EngineAdapter";
import { IpcEngine } from "./IpcEngine";
import { MockEngine } from "./MockEngine";

/**
 * Resolves the engine once per window.
 *
 * In Electron, preload installs `window.onyxEngine` — a narrow bridge whose
 * only job is to forward calls to the main process. Without it, the mock is
 * used and every action reports that no core is running rather than faking
 * a success.
 */

interface Bridge {
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  on: (channel: string, fn: (payload: unknown) => void) => () => void;
}

declare global {
  interface Window {
    onyxEngine?: Bridge;
    onyxWindow?: {
      minimize: () => void;
      maximize: () => void;
      close: () => void;
      readyToShow: () => void;
      setTaskbarStatus: (p: unknown) => void;
      setMinimizeToTray: (v: boolean) => void;
      getDebugConsole: () => Promise<boolean>;
      setDebugConsole: (v: boolean) => void;
      openWorkspaceDir: () => Promise<{ ok: boolean }>;
      openAutoexecDir: () => Promise<{ ok: boolean }>;
      restartApp: () => void;
      reportError?: (payload: { message: string; detail?: string }) => void;
      onMaximizeChange: (cb: (m: boolean) => void) => void;
    };
  }
}

let cached: Engine | null = null;

export function getEngine(): Engine {
  if (cached) return cached;
  const bridge = typeof window !== "undefined" ? window.onyxEngine : undefined;
  cached = bridge ? new IpcEngine(bridge) : new MockEngine();
  return cached;
}

export const isDesktop = (): boolean =>
  typeof window !== "undefined" && typeof window.onyxEngine !== "undefined";

export const desktop = (typeof window !== "undefined" ? window.onyxWindow : undefined) ?? null;
