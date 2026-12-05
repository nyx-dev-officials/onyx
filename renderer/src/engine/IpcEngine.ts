import type {
  Attachment,
  Client,
  Engine,
  EngineInfo,
  ExecResult,
  LibraryScript,
  LogEntry,
  Workspace,
} from "./EngineAdapter";

/** Shape installed by preload as window.onyxEngine. */
interface Bridge {
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  on: (channel: string, fn: (payload: unknown) => void) => () => void;
}

export class IpcEngine implements Engine {
  constructor(private bridge: Bridge) {}

  async info(): Promise<EngineInfo> {
    return (await this.bridge.invoke("engine:info")) as EngineInfo;
  }

  async getClients(): Promise<Client[]> {
    const rows = (await this.bridge.invoke("engine:clients")) as Client[];
    return Array.isArray(rows) ? rows : [];
  }

  subscribeClients(fn: (clients: Client[]) => void): () => void {
    return this.bridge.on("engine:clients", (payload) => {
      if (Array.isArray(payload)) fn(payload as Client[]);
    });
  }

  subscribeLogs(fn: (entry: LogEntry) => void): () => void {
    return this.bridge.on("engine:log", (payload) => {
      if (payload && typeof payload === "object") fn(payload as LogEntry);
    });
  }

  async attach(): Promise<Attachment> {
    return (await this.bridge.invoke("engine:attach")) as Attachment;
  }

  async kill(pid: number) {
    return (await this.bridge.invoke("engine:kill", pid)) as { ok: boolean; killed: boolean };
  }

  async killAll() {
    return (await this.bridge.invoke("engine:killAll")) as { ok: boolean; killed: boolean };
  }

  async execute(clientIds: string[], source: string): Promise<ExecResult[]> {
    const rows = (await this.bridge.invoke("engine:execute", { clientIds, source })) as ExecResult[];
    return Array.isArray(rows) ? rows : [];
  }

  async setSetting(key: "AutoAttach" | "Autoexec" | "DiscordRPC", value: boolean): Promise<void> {
    await this.bridge.invoke("engine:setSetting", { key, value });
  }

  async searchScripts(query?: string): Promise<LibraryScript[]> {
    const rows = (await this.bridge.invoke("engine:searchScripts", query ?? "")) as LibraryScript[];
    return Array.isArray(rows) ? rows : [];
  }

  async getWorkspace(): Promise<Workspace> {
    return (await this.bridge.invoke("engine:getWorkspace")) as Workspace;
  }

  async saveWorkspace(workspace: Workspace): Promise<boolean> {
    return Boolean(await this.bridge.invoke("engine:saveWorkspace", workspace));
  }
}
