/**
 * oNyX engine contract.
 *
 * The renderer never imports a concrete implementation. Two exist:
 *   - IpcEngine  (real)    — talks to the Electron main process over preload
 *   - MockEngine (dev/preview) — no native code, used in a plain browser
 *
 * Every method returns a Promise. Subscriptions return an unsubscribe fn.
 * The renderer never polls: the core pushes.
 */

export type ClientStatus = "none" | "waiting" | "attaching" | "attached" | "failed";

export interface Client {
  pid: number;
  clientId: string;
  status: ClientStatus;
  placeName: string | null;
  universeId: number | null;
  playerName: string | null;
  version: string | null;
  attachedAt: number;
}

export interface ExecResult {
  ok: boolean;
  error: string | null;
  durationMs: number;
}

export interface LogEntry {
  clientId: string;
  level: "info" | "warn" | "error";
  text: string;
  at: number;
}

export interface EngineInfo {
  version: string | null;
  initialized: boolean;
  transport?: string | null;
  error?: string | null;
}

export interface LibraryScript {
  id: string;
  name: string;
  game: string;
  tag: string;
  views: number;
  description: string;
  author: string;
  updated: number;
  source?: string;
}

export interface Workspace {
  sheets: { id: string; name: string; data: string }[];
  active: string | null;
}

export interface Attachment {
  ok: boolean;
  attached?: number;
  candidates?: number;
  error?: string;
}

export interface Engine {
  info(): Promise<EngineInfo>;
  getClients(): Promise<Client[]>;
  subscribeClients(fn: (clients: Client[]) => void): () => void;
  attach(): Promise<Attachment>;
  kill(pid: number): Promise<{ ok: boolean; killed: boolean }>;
  killAll(): Promise<{ ok: boolean; killed: boolean }>;
  execute(clientIds: string[], source: string): Promise<ExecResult[]>;
  subscribeLogs(fn: (entry: LogEntry) => void): () => void;
  setSetting(key: "AutoAttach" | "Autoexec" | "DiscordRPC", value: boolean): Promise<void>;
  searchScripts(query?: string): Promise<LibraryScript[]>;
  getWorkspace(): Promise<Workspace>;
  saveWorkspace(workspace: Workspace): Promise<boolean>;
}
