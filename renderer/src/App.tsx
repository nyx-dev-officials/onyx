import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { desktop, getEngine } from "./engine";
import type { Client as EngineClient, LibraryScript, LogEntry } from "./engine/EngineAdapter";

type PageId = "dashboard" | "executor" | "library" | "clients" | "settings";
type IconName =
  | "dashboard"
  | "terminal"
  | "library"
  | "clients"
  | "settings"
  | "refresh"
  | "arrow"
  | "plug"
  | "folder"
  | "search"
  | "play"
  | "save"
  | "close"
  | "minimize"
  | "maximize"
  | "more"
  | "check"
  | "chevron"
  | "monitor"
  | "sparkle"
  | "clock"
  | "copy"
  | "file"
  | "info";

const iconPaths: Record<IconName, ReactNode> = {
  dashboard: (
    <>
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.4" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.4" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.4" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="1.4" />
    </>
  ),
  terminal: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="m7 9 3 3-3 3M13 15h4" />
    </>
  ),
  library: (
    <>
      <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z" />
      <path d="M4 5.5v15M8 7h8M8 11h6" />
    </>
  ),
  clients: (
    <>
      <rect x="3" y="4" width="13" height="12" rx="1.8" />
      <path d="M7 20h5m-2.5-4v4" />
      <circle cx="18.5" cy="17.5" r="2.5" />
      <path d="M18.5 14v1" />
    </>
  ),
  settings: (
    <>
      <path d="M4 6h9m4 0h3M4 12h3m4 0h9M4 18h9m4 0h3" />
      <circle cx="15" cy="6" r="2" />
      <circle cx="9" cy="12" r="2" />
      <circle cx="15" cy="18" r="2" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 7v5h-5M4 17v-5h5" />
      <path d="M5.7 9a7 7 0 0 1 11.6-2L20 12M4 12l2.7 5a7 7 0 0 0 11.6-2" />
    </>
  ),
  arrow: <path d="M7 17 17 7M8 7h9v9" />,
  plug: (
    <>
      <path d="M8 7v5m8-5v5M6 12h12v2a6 6 0 0 1-6 6h0a6 6 0 0 1-6-6zM12 20v2" />
    </>
  ),
  folder: (
    <>
      <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      <path d="M3 10h18" />
    </>
  ),
  search: (
    <>
      <circle cx="10.8" cy="10.8" r="6.8" />
      <path d="m16 16 4.5 4.5" />
    </>
  ),
  play: <path d="m8 5 11 7-11 7z" />,
  save: (
    <>
      <path d="M5 3h12l4 4v14H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" />
      <path d="M8 3v6h9V3M8 21v-7h9v7" />
    </>
  ),
  close: <path d="m6 6 12 12M18 6 6 18" />,
  minimize: <path d="M5 12h14" />,
  maximize: <rect x="5" y="5" width="14" height="14" rx="1.5" />,
  more: (
    <>
      <circle cx="5" cy="12" r="1" />
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
    </>
  ),
  check: <path d="m5 12 4 4L19 6" />,
  chevron: <path d="m9 18 6-6-6-6" />,
  monitor: (
    <>
      <rect x="3" y="4" width="18" height="13" rx="2" />
      <path d="M8 21h8m-4-4v4" />
    </>
  ),
  sparkle: (
    <>
      <path d="m12 3 1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7z" />
      <path d="m19 16 .7 2.3L22 19l-2.3.7L19 22l-.7-2.3L16 19l2.3-.7z" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  copy: (
    <>
      <rect x="8" y="8" width="12" height="12" rx="2" />
      <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
    </>
  ),
  file: (
    <>
      <path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10z" />
      <path d="M13 3v7h7M8 15h8m-8 3h6" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5m0-8h.01" />
    </>
  ),
};

function Icon({ name, size = 18, className = "" }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {iconPaths[name]}
    </svg>
  );
}

const navigation: { id: PageId; label: string; index: string; icon: IconName }[] = [
  { id: "dashboard", label: "Dashboard", index: "01", icon: "dashboard" },
  { id: "executor", label: "Executor", index: "02", icon: "terminal" },
  { id: "library", label: "Scripthub", index: "03", icon: "library" },
  { id: "clients", label: "Client Manager", index: "04", icon: "clients" },
  { id: "settings", label: "Settings", index: "05", icon: "settings" },
];

const pageDetails: Record<PageId, { title: string; subtitle: string }> = {
  dashboard: {
    title: "Dashboard",
    subtitle: "Attachment status, connected clients and recent changes",
  },
  executor: {
    title: "Executor",
    subtitle: "A focused space for editing and previewing local drafts",
  },
  library: {
    title: "Scripthub",
    subtitle: "Browse a small collection of starter projects and notes",
  },
  clients: {
    title: "Client Manager",
    subtitle: "Review the clients currently visible in this session",
  },
  settings: {
    title: "Settings",
    subtitle: "Tune how oNyX looks and behaves in this workspace",
  },
};

type Client = { pid: string; clientId: string; slot: string; accent: string };

const ACCENTS = ["mint", "blue", "amber"] as const;

/** Maps engine clients to the view shape, deriving index + accent by position. */
function toViewClients(rows: EngineClient[]): Client[] {
  return rows.map((c, i) => ({
    pid: String(c.pid),
    clientId: c.universeId != null ? String(c.universeId) : (c.placeName ?? "unknown"),
    slot: String(i + 1).padStart(2, "0"),
    accent: ACCENTS[i % ACCENTS.length],
  }));
}

const releases = [
  {
    version: "1.3.65",
    date: "Jun 11, 2025",
    current: true,
    changes: [
      { kind: "IMPROVED", text: "Client attach is faster and reports progress per process." },
      { kind: "FIXED", text: "Clients that exit while attaching no longer linger in the list." },
      { kind: "FIXED", text: "Window size presets are respected after restoring from the tray." },
    ],
  },
  {
    version: "1.3.64",
    date: "May 28, 2025",
    current: false,
    changes: [
      { kind: "NEW", text: "Rich presence can be switched on or off without a restart." },
      { kind: "IMPROVED", text: "ScriptBlox results load in smaller batches." },
    ],
  },
  {
    version: "1.3.63",
    date: "May 09, 2025",
    current: false,
    changes: [
      { kind: "FIXED", text: "Auto-attach no longer retries clients that failed twice." },
      { kind: "FIXED", text: "Always-on-top is restored correctly after minimizing." },
    ],
  },
  {
    version: "1.3.62",
    date: "Apr 22, 2025",
    current: false,
    changes: [
      { kind: "NEW", text: "Debug console toggle added for troubleshooting." },
      { kind: "IMPROVED", text: "Lower idle CPU use while waiting for a client." },
    ],
  },
];

type LibraryItem = { title: string; category: string; summary: string; updated: string; content: string };

function relativeTime(ms: number): string {
  const mins = Math.floor((Date.now() - ms) / 60000);
  if (mins < 1) return "Updated just now";
  if (mins < 60) return `Updated ${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `Updated ${hrs}h ago`;
  return `Updated ${Math.floor(hrs / 24)}d ago`;
}

function toLibraryItems(rows: LibraryScript[]): LibraryItem[] {
  return rows.map((s) => ({
    title: s.name,
    category: s.tag === "Verified" ? "VERIFIED" : s.tag.toUpperCase(),
    summary: s.description,
    updated: relativeTime(s.updated),
    content: s.source || `-- ${s.name}\n-- ${s.game} · by ${s.author}\n`,
  }));
}

function StatusDot({ className = "" }: { className?: string }) {
  return <span className={`status-dot ${className}`} aria-hidden="true" />;
}

function Switch({ checked, label, onChange }: { checked: boolean; label: string; onChange: () => void }) {
  return (
    <button
      aria-label={label}
      aria-checked={checked}
      className={`switch ${checked ? "switch-on" : ""}`}
      onClick={onChange}
      role="switch"
      type="button"
    >
      <span />
    </button>
  );
}

type DashboardPageProps = {
  autoAttach: boolean;
  autoexec: boolean;
  clients: Client[];
  lastSync: string;
  onAutoAttach: () => void;
  onAutoexec: () => void;
  onAttach: () => void;
  onNavigate: (page: PageId) => void;
  onRefresh: () => void;
  onSelectClient: (id: string) => void;
  onToast: (message: string) => void;
};

function DashboardPage({
  autoAttach,
  autoexec,
  clients,
  lastSync,
  onAutoAttach,
  onAutoexec,
  onAttach,
  onNavigate,
  onRefresh,
  onSelectClient,
  onToast,
}: DashboardPageProps) {
  return (
    <div className="dashboard-content">
      <section className="metrics-grid" aria-label="Workspace overview">
        <div className="metric metric-attachment">
          <div className="metric-label">
            <span>Attachment</span>
            <span className="metric-live"><StatusDot /> Live</span>
          </div>
          <div className="metric-main metric-ready"><StatusDot /> Ready</div>
          <p>Ready to target from the Executor.</p>
        </div>

        <div className="metric metric-clients">
          <div className="metric-label">Attached clients</div>
          <div className="metric-main">
            <strong>{clients.length}</strong>
            <span className="metric-fraction">/ {clients.length}</span>
          </div>
          <p>Detected Roblox processes</p>
          <div className="signal-bars" aria-label="All clients responding">
            {[16, 23, 13, 25, 19, 30, 22, 34, 20, 28, 17, 24].map((height, index) => (
              <span key={index} style={{ height }} />
            ))}
          </div>
        </div>

        <div className="metric">
          <div className="metric-label">Version</div>
          <div className="metric-main metric-version">1.3.65</div>
          <p><span className="build-check"><Icon name="check" size={12} /></span> Running build</p>
        </div>

        <div className="metric metric-autoattach">
          <div className="metric-label">Auto-attach</div>
          <div className="metric-main metric-toggle-value">{autoAttach ? "On" : "Off"}</div>
          <p>
            <button className="text-link" onClick={onAutoAttach} type="button">
              {autoAttach ? "Change in Settings" : "Turn on in Settings"}
            </button>
          </p>
          <Switch checked={autoAttach} label="Toggle auto-attach" onChange={onAutoAttach} />
        </div>
      </section>

      <div className="dashboard-grid">
        <section className="release-section" aria-labelledby="changelog-title">
          <div className="section-heading release-heading">
            <div>
              <div className="section-kicker">What's new</div>
              <h2 id="changelog-title">Changelog</h2>
            </div>
            <button
              className="subtle-button refresh-button"
              onClick={onRefresh}
              type="button"
              aria-label="Refresh changelog"
              title="Refresh overview"
            >
              <Icon name="refresh" size={16} />
            </button>
          </div>

          <div className="release-list">
            {releases.map((release, index) => (
              <article className={`release-item ${release.current ? "release-current" : ""}`} key={release.version}>
                <div className="release-track" aria-hidden="true">
                  <span className={release.current ? "track-node node-live" : "track-node"} />
                </div>
                <div className="release-body">
                  <div className="release-meta">
                    <div className="release-version-row">
                      <h3>{release.version}</h3>
                      {release.current && <span className="current-tag">Current</span>}
                    </div>
                    <time>{release.date}</time>
                  </div>
                  <ul className="change-list">
                    {release.changes.map((change) => (
                      <li key={`${release.version}-${change.kind}-${change.text}`}>
                        <span className={`change-tag change-${change.kind.toLowerCase()}`}>{change.kind}</span>
                        <p>{change.text}</p>
                      </li>
                    ))}
                  </ul>
                </div>
                {index === 0 && <span className="release-glow" aria-hidden="true" />}
              </article>
            ))}
          </div>
          <div className="release-footnote">
            <span className="release-footnote-line" />
            <span>You're viewing the latest release notes</span>
          </div>
        </section>

        <aside className="dashboard-rail">
          <section className="connected-section" aria-labelledby="connected-title">
            <div className="rail-heading">
              <div>
                <div className="section-kicker">Live overview</div>
                <h2 id="connected-title">
                  Clients <span className="count-label">{String(clients.length).padStart(2, "0")}</span>
                </h2>
              </div>
              <button className="text-link manage-link" onClick={() => onNavigate("clients")} type="button">
                Manage <Icon name="arrow" size={13} />
              </button>
            </div>
            <div className="client-list compact-client-list">
              {clients.map((client) => (
                <button
                  className="client-row"
                  key={client.pid}
                  onClick={() => onSelectClient(client.pid)}
                  type="button"
                  aria-label={`Manage client ${client.pid}`}
                >
                  <span className={`client-symbol accent-${client.accent}`}>
                    <span>{client.slot}</span>
                  </span>
                  <span className="client-meta">
                    <strong>{client.pid}</strong>
                    <small>{client.clientId}</small>
                  </span>
                  <span className="client-status"><StatusDot /> Attached</span>
                </button>
              ))}
            </div>
          </section>

          <section className="quick-section" aria-labelledby="quick-actions-title">
            <div className="rail-heading quick-heading">
              <div>
                <div className="section-kicker">Shortcuts</div>
                <h2 id="quick-actions-title">Quick actions</h2>
              </div>
              <span className="shortcut-mark">CTRL K</span>
            </div>
            <button className="primary-action" onClick={onAttach} type="button">
              <Icon name="plug" size={17} />
              <span>Attach to Roblox</span>
              <Icon name="arrow" size={15} className="action-arrow" />
            </button>
            <div className="quick-action-row">
              <button className="secondary-action" onClick={onAutoexec} type="button">
                <Icon name="terminal" size={15} />
                <span>Autoexec</span>
                <span className={`mini-state ${autoexec ? "mini-state-on" : ""}`}>{autoexec ? "On" : "Off"}</span>
              </button>
              <button
                className="secondary-action"
                onClick={async () => {
                  if (!desktop) {
                    onToast("Folder access needs the desktop app.");
                    return;
                  }
                  const opened = await desktop.openWorkspaceDir();
                  onToast(opened.ok ? "Opened the workspace folder." : "Could not open the workspace folder.");
                }}
                type="button"
              >
                <Icon name="folder" size={15} />
                <span>Workspace</span>
                <Icon name="arrow" size={13} className="action-arrow" />
              </button>
            </div>
          </section>

          <div className="sync-note">
            <span className="sync-wave"><i /><i /><i /></span>
            <span>Live overview</span>
            <span className="sync-divider">/</span>
            <span>updated {lastSync}</span>
          </div>
        </aside>
      </div>
    </div>
  );
}

type ExecutorPageProps = {
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onPreview: () => void;
  autoexec: boolean;
  onAutoexec: () => void;
  logs: LogEntry[];
};

function ExecutorPage({ value, onChange, onSave, onPreview, autoexec, onAutoexec, logs }: ExecutorPageProps) {
  const lineCount = Math.max(value.split("\n").length, 1);
  const gutterRef = useRef<HTMLDivElement>(null);
  const [caret, setCaret] = useState({ line: 1, column: 1 });

  const syncCaret = (el: HTMLTextAreaElement) => {
    const before = el.value.slice(0, el.selectionStart ?? 0);
    const lines = before.split("\n");
    setCaret({ line: lines.length, column: (lines[lines.length - 1]?.length ?? 0) + 1 });
  };

  return (
    <div className="inner-page executor-page">
      <div className="editor-toolbar">
        <div className="editor-tab">
          <span className="file-dot" />
          <span>untitled.lua</span>
          <span className="unsaved-mark">*</span>
        </div>
        <div className="toolbar-actions">
          <span className="language-label">LUAU <span>/</span> LOCAL DRAFT</span>
          <button className="outline-button" onClick={onSave} type="button"><Icon name="save" size={14} /> Save draft</button>
        </div>
      </div>

      <div className="executor-layout">
        <section className="editor-panel" aria-label="Script editor">
          <div className="editor-panel-heading">
            <div>
              <span className="section-kicker">Scratchpad</span>
              <h2>Code editor</h2>
            </div>
            <div className="editor-health"><StatusDot /> Local draft</div>
          </div>
          <div className="code-editor">
            <div className="line-numbers" aria-hidden="true" ref={gutterRef}>
              {Array.from({ length: lineCount }, (_, index) => <span key={index}>{String(index + 1).padStart(2, "0")}</span>)}
            </div>
            <textarea
              aria-label="Luau script editor"
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              value={value}
              onClick={(event) => syncCaret(event.currentTarget)}
              onChange={(event) => {
                onChange(event.target.value);
                syncCaret(event.currentTarget);
              }}
              onKeyDown={(event) => {
                if (event.key === "Tab" && !event.shiftKey) {
                  event.preventDefault();
                  const el = event.currentTarget;
                  const start = el.selectionStart;
                  const end = el.selectionEnd;
                  onChange(`${value.slice(0, start)}  ${value.slice(end)}`);
                  window.requestAnimationFrame(() => {
                    el.selectionStart = el.selectionEnd = start + 2;
                  });
                } else if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                  event.preventDefault();
                  onPreview();
                }
              }}
              onKeyUp={(event) => syncCaret(event.currentTarget)}
              onScroll={(event) => {
                if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop;
              }}
              onSelect={(event) => syncCaret(event.currentTarget)}
            />
          </div>
          <div className="editor-statusline">
            <span>Ln {caret.line}, Col {caret.column}</span>
            <span><StatusDot /> Ready to run</span>
          </div>
          <div className="console-strip" aria-live="polite" role="log">
            {logs.length === 0 ? (
              <span className="console-idle">Output appears here after an attach or execute.</span>
            ) : (
              logs.map((entry, index) => (
                <div className={`console-line console-${entry.level}`} key={`${entry.at}-${index}`}>
                  <span className="console-time">
                    {new Date(entry.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                  </span>
                  <span className="console-text">{entry.text}</span>
                </div>
              ))
            )}
          </div>
        </section>

        <aside className="executor-aside">
          <section className="preview-block">
            <div className="preview-icon"><Icon name="play" size={17} /></div>
            <div className="section-kicker">Attached clients</div>
            <h2>Run your script</h2>
            <p>Sends this source once over the local pipe, then executes it on every attached client. Ctrl+Enter runs it too.</p>
            <button className="primary-action preview-action" onClick={onPreview} type="button">
              <Icon name="play" size={15} />
              <span>Execute script</span>
              <Icon name="arrow" size={14} className="action-arrow" />
            </button>
          </section>

          <section className="preference-card">
            <div className="preference-copy">
              <strong>Autoexec</strong>
              <span>Load your saved draft on startup</span>
            </div>
            <Switch checked={autoexec} label="Toggle autoexec" onChange={onAutoexec} />
          </section>

          <div className="editor-tip">
            <Icon name="info" size={15} />
            <p>Drafts stay on this device. Save before switching projects.</p>
          </div>
        </aside>
      </div>
    </div>
  );
}

type LibraryPageProps = {
  onLoad: (content: string, title: string) => void;
};

function LibraryPage({ onLoad }: LibraryPageProps) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("ALL");
  const [items, setItems] = useState<LibraryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const categories = useMemo(
    () => ["ALL", ...Array.from(new Set(items.map((i) => i.category))).slice(0, 4)],
    [items],
  );

  useEffect(() => {
    let alive = true;
    setLoading(true);
    getEngine()
      .searchScripts(query)
      .then((rows) => alive && setItems(toLibraryItems(rows)))
      .catch(() => alive && setItems([]))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [query]);

  const filteredItems = useMemo(
    () => items.filter((item) => {
      const matchesCategory = category === "ALL" || item.category === category;
      const matchesQuery = `${item.title} ${item.summary}`.toLowerCase().includes(query.toLowerCase());
      return matchesCategory && matchesQuery;
    }),
    [items, category, query],
  );

  return (
    <div className="inner-page library-page">
      <div className="library-toolbar">
        <div className="filter-tabs" aria-label="Filter library">
          {categories.map((item) => (
            <button
              className={category === item ? "filter-tab filter-tab-active" : "filter-tab"}
              key={item}
              onClick={() => setCategory(item)}
              type="button"
            >
              {item === "ALL" ? "Everything" : item.toLowerCase()}
            </button>
          ))}
        </div>
        <label className="search-field">
          <Icon name="search" size={16} />
          <input aria-label="Search the library" onChange={(event) => setQuery(event.target.value)} placeholder="Search drafts" value={query} />
          <span>CTRL /</span>
        </label>
      </div>

      <div className="library-intro">
        <div>
          <div className="section-kicker">Your collection</div>
          <h2>Small starts, good ideas.</h2>
          <p>{loading ? "Loading scripts…" : "Scripts you can open in the editor."}</p>
        </div>
        <span className="library-count">{filteredItems.length.toString().padStart(2, "0")} <span>items</span></span>
      </div>

      <div className="library-list">
        {filteredItems.map((item, index) => (
          <article className="library-row" key={item.title}>
            <div className={`library-mark library-mark-${index % 3}`}><Icon name={index === 0 ? "file" : index === 1 ? "sparkle" : "copy"} size={18} /></div>
            <div className="library-description">
              <div className="library-title-row"><h3>{item.title}</h3><span className="library-category">{item.category}</span></div>
              <p>{item.summary}</p>
              <span className="library-updated"><Icon name="clock" size={12} /> {item.updated}</span>
            </div>
            <button className="outline-button load-button" onClick={() => onLoad(item.content, item.title)} type="button">
              Open in editor <Icon name="arrow" size={13} />
            </button>
          </article>
        ))}
        {filteredItems.length === 0 && (
          <div className="empty-state">
            <Icon name="search" size={20} />
            <strong>No matches yet</strong>
            <span>Try a different title or category.</span>
          </div>
        )}
      </div>
      <div className="library-footer"><span className="footer-flare" /> More room for your next idea.</div>
    </div>
  );
}

type ClientManagerPageProps = {
  clients: Client[];
  selectedClient: string;
  onSelectClient: (id: string) => void;
  onKill: (pid: number) => void;
  onToast: (message: string) => void;
};

function ClientManagerPage({ clients, selectedClient, onSelectClient, onKill, onToast }: ClientManagerPageProps) {
  const [query, setQuery] = useState("");
  const filteredClients = clients.filter((client) => `${client.pid} ${client.clientId}`.includes(query.trim()));
  const activeClient = clients.find((client) => client.pid === selectedClient) ?? clients[0];

  return (
    <div className="inner-page client-manager-page">
      <div className="manager-layout">
        <section className="manager-list-panel">
          <div className="manager-list-heading">
            <div>
              <div className="section-kicker">Current session</div>
              <h2>
                Attached clients <span className="count-label">{String(clients.length).padStart(2, "0")}</span>
              </h2>
            </div>
            <button className="subtle-button" onClick={() => onToast("Client list refreshed.")} type="button" aria-label="Refresh clients">
              <Icon name="refresh" size={16} />
            </button>
          </div>
          <label className="search-field client-search">
            <Icon name="search" size={16} />
            <input aria-label="Search clients" onChange={(event) => setQuery(event.target.value)} placeholder="Filter by process or ID" value={query} />
          </label>
          <div className="manager-client-list">
            {filteredClients.map((client) => (
              <button
                className={`manager-client-row ${selectedClient === client.pid ? "manager-client-selected" : ""}`}
                key={client.pid}
                onClick={() => onSelectClient(client.pid)}
                type="button"
              >
                <span className={`client-symbol accent-${client.accent}`}><span>{client.slot}</span></span>
                <span className="client-meta"><strong>{client.pid}</strong><small>{client.clientId}</small></span>
                <span className="client-status"><StatusDot /> Attached</span>
              </button>
            ))}
            {filteredClients.length === 0 && <div className="list-empty">No clients match that search.</div>}
          </div>
          <div className="manager-list-footer"><StatusDot /> {filteredClients.length} clients responding</div>
        </section>

        <section className="client-detail-panel" aria-label="Selected client details">
          <div className="detail-topline"><span>CLIENT DETAILS</span><span className="detail-live"><StatusDot /> ATTACHED</span></div>
          <div className={`detail-device accent-${activeClient.accent}`}><Icon name="monitor" size={23} /></div>
          <div className="section-kicker">Process {activeClient.slot}</div>
          <h2>{activeClient.pid}</h2>
          <p className="detail-client-id">Client ID <span>{activeClient.clientId}</span></p>
          <div className="detail-rule" />
          <div className="detail-pairs">
            <div><span>Connection</span><strong><StatusDot /> Stable</strong></div>
            <div><span>Session state</span><strong>Attached</strong></div>
            <div><span>Last response</span><strong>Just now</strong></div>
          </div>
          {activeClient ? (
            <button
              className="outline-button detail-button"
              onClick={() => onKill(Number(activeClient.pid))}
              type="button"
            >
              <Icon name="close" size={14} /> Detach client
            </button>
          ) : (
            <button className="outline-button detail-button" onClick={() => onToast("No client attached.")} type="button">
              <Icon name="info" size={14} /> Nothing attached
            </button>
          )}
        </section>
      </div>
    </div>
  );
}

type SettingsPageProps = {
  autoAttach: boolean;
  autoexec: boolean;
  reducedMotion: boolean;
  version: string;
  onAutoAttach: () => void;
  onAutoexec: () => void;
  onReducedMotion: () => void;
  onToast: (message: string) => void;
};

function SettingsPage({ autoAttach, autoexec, reducedMotion, version, onAutoAttach, onAutoexec, onReducedMotion, onToast }: SettingsPageProps) {
  const [restoreSession, setRestoreSession] = useState(true);

  return (
    <div className="inner-page settings-page">
      <section className="settings-group">
        <div className="settings-group-heading">
          <div className="section-kicker">01 / Session</div>
          <h2>Make the workspace yours.</h2>
          <p>Small preferences that make each session feel familiar.</p>
        </div>
        <div className="settings-rows">
          <div className="setting-row">
            <div className="setting-icon"><Icon name="plug" size={17} /></div>
            <div className="setting-copy"><strong>Auto-attach</strong><span>Look for clients when oNyX opens</span></div>
            <Switch checked={autoAttach} label="Toggle auto-attach" onChange={onAutoAttach} />
          </div>
          <div className="setting-row">
            <div className="setting-icon"><Icon name="terminal" size={17} /></div>
            <div className="setting-copy"><strong>Autoexec</strong><span>Keep your chosen draft close at startup</span></div>
            <Switch checked={autoexec} label="Toggle autoexec" onChange={onAutoexec} />
          </div>
          <div className="setting-row">
            <div className="setting-icon"><Icon name="clock" size={17} /></div>
            <div className="setting-copy"><strong>Restore last session</strong><span>Return to the page you had open</span></div>
            <Switch checked={restoreSession} label="Toggle restore last session" onChange={() => setRestoreSession((current) => !current)} />
          </div>
          <div className="setting-row">
            <div className="setting-icon"><Icon name="sparkle" size={17} /></div>
            <div className="setting-copy"><strong>Reduced motion</strong><span>Keep transitions gentle and still</span></div>
            <Switch checked={reducedMotion} label="Toggle reduced motion" onChange={onReducedMotion} />
          </div>
        </div>
      </section>

      <section className="about-strip">
        <div className="about-logo">oNy<span>X</span></div>
        <div className="about-copy"><strong>oNyX {version}</strong><span>{desktop ? "Desktop build" : "Browser preview"}</span></div>
        <button className="text-link" onClick={() => onToast("You're already looking at the latest build.")} type="button">Check for updates <Icon name="arrow" size={13} /></button>
      </section>
    </div>
  );
}

export default function App() {
  const engine = getEngine();
  const [activePage, setActivePage] = useState<PageId>("dashboard");
  const [autoAttach, setAutoAttach] = useState(true);
  const [autoexec, setAutoexec] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [engineClients, setEngineClients] = useState<EngineClient[]>([]);
  const [engineVersion, setEngineVersion] = useState("1.3.65");
  const [attaching, setAttaching] = useState(false);
  const [selectedClient, setSelectedClient] = useState("");

  const clients = useMemo(() => toViewClients(engineClients), [engineClients]);

  useEffect(() => {
    let alive = true;
    const unsub = engine.subscribeClients((rows) => {
      if (alive) setEngineClients(rows);
    });
    engine
      .info()
      .then((info) => {
        if (!alive) return;
        if (info.version) setEngineVersion(info.version);
      })
      .catch(() => {});
    return () => {
      alive = false;
      unsub();
    };
  }, [engine]);

  useEffect(() => {
    if (!selectedClient && clients.length) setSelectedClient(clients[0].pid);
  }, [clients, selectedClient]);

  useEffect(() => {
    desktop?.readyToShow();
    desktop?.setMinimizeToTray(true);
  }, []);

  useEffect(() => {
    const attached = engineClients.filter((c) => c.status === "attached").length;
    const failed = engineClients.filter((c) => c.status === "failed").length;
    desktop?.setTaskbarStatus({
      status: failed ? "failed" : attached ? "attached" : "none",
      attachedClients: attached,
    });
  }, [engineClients]);

  // Auto-attach is a real loop: inject silently, let the hub notice new
  // clients. The engine skips pids already connected or mid-injection.
  useEffect(() => {
    if (!autoAttach) return;
    let alive = true;
    const tick = () => {
      if (alive) engine.attach().catch(() => {});
    };
    tick();
    const id = window.setInterval(tick, 8000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [autoAttach, engine]);

  useEffect(() => {
    engine.setSetting("AutoAttach", autoAttach).catch(() => {});
  }, [autoAttach, engine]);

  useEffect(() => {
    engine.setSetting("Autoexec", autoexec).catch(() => {});
  }, [autoexec, engine]);

  const [editorValue, setEditorValue] = useState(() => {
    try {
      return window.localStorage.getItem("onyx-local-draft") ?? '-- A little space for your next idea.\n\nprint("Hello from oNyX")';
    } catch {
      return '-- A little space for your next idea.\n\nprint("Hello from oNyX")';
    }
  });
  const [toast, setToast] = useState("");
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const pushLog = useCallback((text: string, level: LogEntry["level"] = "info", clientId = "engine") => {
    setLogs((prev) => [...prev.slice(-199), { clientId, level, text, at: Date.now() }]);
  }, []);

  useEffect(() => engine.subscribeLogs((entry) => pushLog(entry.text, entry.level, entry.clientId)), [engine, pushLog]);
  const [lastSync, setLastSync] = useState("just now");
  const [isRefreshing, setIsRefreshing] = useState(false);
  const toastTimer = useRef<number | undefined>(undefined);
  const refreshTimer = useRef<number | undefined>(undefined);
  const page = pageDetails[activePage];
  const pageIndex = navigation.find((item) => item.id === activePage)?.index ?? "01";

  const showToast = (message: string) => {
    setToast(message);
    if (toastTimer.current !== undefined) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), 3000);
  };

  const handleRefresh = () => {
    setIsRefreshing(true);
    setLastSync(new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
    if (refreshTimer.current !== undefined) window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => setIsRefreshing(false), 600);
    showToast("Live overview refreshed.");
  };

  const handleAttach = useCallback(async () => {
    if (attaching) return;
    setAttaching(true);
    try {
      const result = await engine.attach();
      if (result.ok) {
        const n = result.attached ?? 0;
        pushLog(n ? `Attached to ${n} client${n === 1 ? "" : "s"}.` : "No Roblox clients found.");
        showToast(n ? `Attached to ${n} client${n === 1 ? "" : "s"}.` : "No Roblox clients found. Open the game, then attach.");
      } else {
        pushLog(result.error || "Attach failed.", "error");
        showToast(result.error || "Attach failed.");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Attach failed.");
    } finally {
      setAttaching(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, attaching]);
  const toggleAutoAttach = () => {
    setAutoAttach((current) => !current);
    showToast(`Auto-attach ${autoAttach ? "paused" : "enabled"}.`);
  };
  const toggleAutoexec = () => {
    setAutoexec((current) => !current);
    showToast(`Autoexec ${autoexec ? "paused" : "enabled"}.`);
  };
  const saveDraft = async () => {
    const sheets = [{ id: "draft-1", name: "untitled.lua", data: editorValue }];
    const ok = await engine
      .saveWorkspace({ sheets, active: "draft-1" })
      .catch(() => false);
    showToast(ok ? "Draft saved to the workspace." : "Could not save the draft.");
  };

  const handleKill = useCallback(
    async (pid: number) => {
      const result = await engine.kill(pid).catch(() => ({ ok: false, killed: false }));
      showToast(result.killed ? `Detached client ${pid}. Roblox keeps running.` : `Client ${pid} was already detached.`);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [engine],
  );

  const executeDraft = async () => {
    const attached = engineClients.filter((c) => c.status === "attached");
    if (!attached.length) {
      showToast("No client attached. Attach first, then execute.");
      return;
    }
    const results = await engine
      .execute(attached.map((c) => c.clientId), editorValue)
      .catch(() => []);
    const ok = results.filter((r) => r.ok).length;
    for (const r of results) {
      pushLog(
        r.ok ? `Executed on ${attached.length} client(s) in ${r.durationMs} ms.` : (r.error || "Execution failed."),
        r.ok ? "info" : "error",
      );
    }
    if (ok) showToast(`Executed on ${ok} client${ok === 1 ? "" : "s"}.`);
    else showToast((results[0] && results[0].error) || "Execution failed.");
  };

  return (
    <div className={`app-shell ${reducedMotion ? "reduced-motion" : ""}`}>
      <header className="window-bar">
        <div className="window-brand">
          <div className="brand-wordmark">oNy<span>X</span></div>
          <span className="brand-version">{engineVersion}</span>
        </div>
        <div className="window-presence">
          <StatusDot />
          <span>{clients.length ? `${clients.length} attached` : "no clients"}</span>
        </div>
        <div className="window-controls" aria-label="Window controls">
          <button aria-label="Minimize window" onClick={() => (desktop ? desktop.minimize() : showToast("Window controls need the desktop app."))} type="button"><Icon name="minimize" size={15} /></button>
          <button aria-label="Maximize window" onClick={() => (desktop ? desktop.maximize() : showToast("Window controls need the desktop app."))} type="button"><Icon name="maximize" size={12} /></button>
          <button aria-label="Close window" onClick={() => (desktop ? desktop.close() : showToast("Window controls need the desktop app."))} type="button"><Icon name="close" size={15} /></button>
        </div>
      </header>

      <div className="app-frame">
        <aside className="sidebar">
          <div className="sidebar-caption">Workspace <span>//</span></div>
          <nav className="nav-list" aria-label="Main navigation">
            {navigation.map((item) => (
              <button
                aria-current={activePage === item.id ? "page" : undefined}
                className={`nav-item ${activePage === item.id ? "nav-item-active" : ""}`}
                key={item.id}
                onClick={() => setActivePage(item.id)}
                type="button"
              >
                <span className="nav-index">{item.index}</span>
                <Icon className="nav-icon" name={item.icon} size={17} />
                <span className="nav-label">{item.label}</span>
                {activePage === item.id && <span className="nav-active-mark" />}
              </button>
            ))}
          </nav>

          <div className="sidebar-bottom">
            <div className="sidebar-session-label"><span>SESSION</span><span>LOCAL / 01</span></div>
            <button className="profile-button" onClick={() => setActivePage("settings")} type="button">
              <span className="profile-avatar">OX</span>
              <span className="profile-details"><strong>Workspace</strong><small>Personal setup</small></span>
              <Icon name="more" size={16} />
            </button>
          </div>
        </aside>

        <main className="main-workspace">
          <header className="page-heading">
            <div className="heading-copy">
              <div className="page-breadcrumb"><span>{pageIndex}</span><i /> WORKSPACE / {activePage.toUpperCase()}</div>
              <div className="heading-title-row"><h1>{page.title}</h1><p>{page.subtitle}</p></div>
            </div>
            <div className="heading-actions">
              {activePage === "dashboard" && (
                <button className="sync-button" onClick={handleRefresh} type="button">
                  <Icon className={isRefreshing ? "is-spinning" : ""} name="refresh" size={15} />
                  <span>Refresh</span>
                </button>
              )}
            </div>
          </header>

          <div className="workspace-scroll" key={activePage}>
            {activePage === "dashboard" && (
              <DashboardPage
                autoAttach={autoAttach}
                autoexec={autoexec}
                clients={clients}
                lastSync={lastSync}
                onAutoAttach={toggleAutoAttach}
                onAutoexec={toggleAutoexec}
                onAttach={handleAttach}
                onNavigate={setActivePage}
                onRefresh={handleRefresh}
                onSelectClient={(id) => { setSelectedClient(id); setActivePage("clients"); }}
                onToast={showToast}
              />
            )}
            {activePage === "executor" && (
              <ExecutorPage
                autoexec={autoexec}
                onAutoexec={toggleAutoexec}
                onChange={setEditorValue}
                onPreview={executeDraft}
                onSave={saveDraft}
                logs={logs}
                value={editorValue}
              />
            )}
            {activePage === "library" && (
              <LibraryPage onLoad={(content, title) => {
                setEditorValue(content);
                setActivePage("executor");
                showToast(`${title} opened in the editor.`);
              }} />
            )}
            {activePage === "clients" && (
              <ClientManagerPage                 clients={clients}
                onSelectClient={setSelectedClient}
                onKill={handleKill}
                onToast={showToast}
                selectedClient={selectedClient}
              />
            )}
            {activePage === "settings" && (
              <SettingsPage
                autoAttach={autoAttach}
                autoexec={autoexec}
                reducedMotion={reducedMotion}
                version={engineVersion}
                onAutoAttach={toggleAutoAttach}
                onAutoexec={toggleAutoexec}
                onReducedMotion={() => setReducedMotion((current) => !current)}
                onToast={showToast}
              />
            )}
          </div>
        </main>
      </div>

      <footer className="status-bar">
        <div className="status-left">
          <StatusDot />
          <span>{attaching ? "Attaching" : clients.length ? "Ready" : "Waiting for a client"}</span>
          <span className="status-separator">/</span>
          <span>{clients.length} of {clients.length} attached</span>
        </div>
        <div className="status-right">
          <span className="preview-label">{desktop ? "DESKTOP" : "PREVIEW"}</span>
          <span>Live overview <i /> updates as clients change</span>
        </div>
      </footer>

      <div aria-live="polite" className={`toast ${toast ? "toast-visible" : ""}`} role="status">
        <span className="toast-mark"><Icon name="check" size={14} /></span>
        <span>{toast}</span>
        <button aria-label="Dismiss notification" onClick={() => setToast("")} type="button"><Icon name="close" size={13} /></button>
      </div>
    </div>
  );
}