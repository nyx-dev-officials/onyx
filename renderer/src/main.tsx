import { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";

/**
 * A renderer exception used to unmount the whole tree and leave the window as a
 * near-black rectangle — indistinguishable from a hung app. Every failure now
 * renders something the user can read and act on, and is reported to the main
 * process log (%LOCALAPPDATA%\oNyX\logs\main.log).
 */

function report(message: string, detail: unknown) {
  try {
    window.onyxWindow?.reportError?.({ message, detail: String(detail) });
  } catch {
    /* logging must never throw */
  }
  console.error(message, detail);
}

interface BoundaryState {
  error: Error | null;
}

class ErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    report("UI crashed while rendering", `${error.stack || error.message}\n${info.componentStack}`);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div
        style={{
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          padding: "32px",
          background: "#090b0a",
          color: "#e8eee8",
          fontFamily: "Manrope, Segoe UI, system-ui, sans-serif",
        }}
      >
        <div style={{ maxWidth: "680px", width: "100%" }}>
          <div
            style={{
              fontSize: "11px",
              letterSpacing: ".18em",
              textTransform: "uppercase",
              color: "#d5b16e",
              marginBottom: "10px",
            }}
          >
            interface error
          </div>
          <h1 style={{ fontSize: "26px", margin: "0 0 12px" }}>oNyX hit an error while drawing the UI</h1>
          <p style={{ color: "#bec6bf", lineHeight: 1.6, margin: "0 0 18px" }}>
            The core is unaffected. Details are in <code>%LOCALAPPDATA%\oNyX\logs\main.log</code>.
          </p>
          <pre
            style={{
              background: "#101312",
              border: "1px solid rgba(222,232,224,0.12)",
              borderRadius: "10px",
              padding: "14px",
              fontSize: "12px",
              color: "#f0b6b6",
              whiteSpace: "pre-wrap",
              maxHeight: "220px",
              overflow: "auto",
            }}
          >
            {error.message}
          </pre>
          <button
            onClick={() => window.location.reload()}
            style={{
              marginTop: "18px",
              background: "#86e2b2",
              color: "#07110c",
              border: 0,
              borderRadius: "8px",
              padding: "10px 18px",
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            Reload interface
          </button>
        </div>
      </div>
    );
  }
}

window.addEventListener("error", (event) => {
  report("uncaught error in the renderer", event.error?.stack || event.message);
});
window.addEventListener("unhandledrejection", (event) => {
  report("unhandled promise rejection in the renderer", String(event.reason));
});

const root = document.getElementById("root");

if (root) {
  try {
    createRoot(root).render(
      <StrictMode>
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </StrictMode>
    );
  } catch (error) {
    report("the UI could not be mounted", error);
    root.textContent = `oNyX could not start its interface: ${String(error)}`;
  }
}
