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

/**
 * Browser-only engine. Used for `npm run dev` without Electron so the UI is
 * developable on its own. It never pretends to talk to Roblox: attach returns
 * a clearly-labelled failure instead of a fake success.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const POOL: [string, string, string, number, string][] = [
  ["Auto Farm", "Universal", "Verified", 18240, "Remotes every enemy in radius and re-gathers on death."],
  ["Speed Hub", "Universal", "Not patched", 9310, "Movement speed with smoothing and keybinds."],
  ["ESP Lite", "Universal", "Verified", 41250, "Boxes and health bars drawn through Drawing at 30fps."],
  ["Blox Fruits Autofarm", "Blox Fruits", "Key system", 22480, "Grinds levels and inventory, resumes after respawn."],
  ["Doors Entity Radar", "Doors", "Verified", 7830, "Compass overlay pointing at the nearest hostile."],
  ["TDS Auto Place", "Tower Defense Sim", "Not patched", 5610, "Places a loadout sequence on wave start."],
  ["Bee Swarm Macro", "Bee Swarm", "Key system", 3340, "Field hopping with pollen cap detection."],
  ["Arsenal Silent Aim", "Arsenal", "Patched", 15760, "Aim smoothing config; may desync on high ping."],
  ["UI Library", "Library", "Verified", 6280, "Minimal window library for other scripts."],
  ["Teleport GUI", "Universal", "Verified", 11940, "Saved-place teleport list with named slots."],
  ["FPS Unlocker", "Universal", "Verified", 20110, "Raises the client FPS cap and reports the result."],
  ["Rejoin Server", "Universal", "Not patched", 8820, "Rejoins the same server, retries on full lobbies."],
];

const PLACES: [string, number, string][] = [
  ["Arsenal", 286090429, "onyx_dev"],
  ["Blox Fruits", 2753915549, "sea_curse"],
  ["Doors", 6516141723, "lantern"],
  ["Tower Defense Sim", 3260590327, "scout"],
  ["Bee Swarm", 1537690962, "honey"],
];

export class MockEngine implements Engine {
  private clients: Client[] = [];
  private listeners = new Set<(c: Client[]) => void>();
  private logListeners = new Set<(e: LogEntry) => void>();
  private timer: number | undefined;

  constructor() {
    this.clients = PLACES.slice(0, 3).map(([place, universe, player], i) => ({
      pid: 18244 + i * 2852,
      clientId: `onyx-${18244 + i * 2852}`,
      status: "attached" as const,
      placeName: place,
      universeId: universe,
      playerName: player,
      version: "0.1.0-dev",
      attachedAt: Date.now() - (i + 1) * 90_000,
    }));
  }

  private emit() {
    const snapshot = this.clients.map((c) => ({ ...c }));
    this.listeners.forEach((fn) => fn(snapshot));
  }

  async info(): Promise<EngineInfo> {
    await sleep(60);
    return { version: "0.1.0-dev (mock)", initialized: false, transport: "none" };
  }

  async getClients(): Promise<Client[]> {
    await sleep(40);
    return this.clients.map((c) => ({ ...c }));
  }

  subscribeClients(fn: (clients: Client[]) => void): () => void {
    this.listeners.add(fn);
    fn(this.clients.map((c) => ({ ...c })));
    return () => {
      this.listeners.delete(fn);
    };
  }

  subscribeLogs(fn: (entry: LogEntry) => void): () => void {
    this.logListeners.add(fn);
    return () => {
      this.logListeners.delete(fn);
    };
  }

  async attach(): Promise<Attachment> {
    await sleep(300);
    return {
      ok: false,
      error: "Browser preview: the native core is not running. Start the Electron app to attach.",
    };
  }

  async kill(pid: number) {
    const before = this.clients.length;
    this.clients = this.clients.filter((c) => c.pid !== pid);
    if (this.clients.length !== before) this.emit();
    return { ok: true, killed: this.clients.length !== before };
  }

  async killAll() {
    const had = this.clients.length > 0;
    this.clients = [];
    this.emit();
    return { ok: true, killed: had };
  }

  async execute(_clientIds: string[], source: string): Promise<ExecResult[]> {
    await sleep(180);
    if (!source.trim()) return [{ ok: false, error: "empty script", durationMs: 0 }];
    return [
      {
        ok: false,
        error: "Browser preview: no client is connected to run this.",
        durationMs: 180,
      },
    ];
  }

  async setSetting(): Promise<void> {
    await sleep(20);
  }

  async searchScripts(query?: string): Promise<LibraryScript[]> {
    await sleep(220);
    const q = (query ?? "").trim().toLowerCase();
    return POOL.filter(([name, game]) => !q || `${name} ${game}`.toLowerCase().includes(q)).map(
      ([name, game, tag, views, description], i) => ({
        id: `s-${i}`,
        name,
        game,
        tag,
        views,
        description,
        author: ["rizve", "onyx_dev", "lantern", "scout"][i % 4],
        updated: Date.now() - i * 3_600_000,
        source: `-- ${name}\nprint("${name}")`,
      }),
    );
  }

  async getWorkspace(): Promise<Workspace> {
    try {
      const raw = window.localStorage.getItem("onyx-mock-workspace");
      if (raw) return JSON.parse(raw) as Workspace;
    } catch {
      /* ignore */
    }
    return {
      active: "sheet-1",
      sheets: [{ id: "sheet-1", name: "Script 1", data: '-- oNyX draft\n\nprint("Hello from oNyX")\n' }],
    };
  }

  async saveWorkspace(workspace: Workspace): Promise<boolean> {
    try {
      window.localStorage.setItem("onyx-mock-workspace", JSON.stringify(workspace));
      return true;
    } catch {
      return false;
    }
  }

  dispose() {
    if (this.timer !== undefined) window.clearInterval(this.timer);
    this.listeners.clear();
    this.logListeners.clear();
  }
}
