import { useCallback, useEffect, useRef, useState } from "react";
import { callHost, isTauriRuntime, type OrchCommandResult, type OrchDashboardData } from "../lib/api";
import { Icon } from "./Chrome";
import { ActivityScreen, BriefScreen, OverviewScreen, SetupScreen, UsageScreen } from "./coordinator-studio/OverviewScreens";
import { ClaimsScreen, PlansGoalsScreen, ProjectsScreen, QueueScreen, ReviewDeliveryScreen, RunsScreen, WorktreesScreen } from "./coordinator-studio/WorkScreens";
import { confirmAction } from "../lib/confirm";
import { pendingDetail, type Overview } from "./coordinator-studio/shared";
import "./coordinator-studio.css";

type Screen =
  | "overview"
  | "brief"
  | "setup"
  | "activity"
  | "queue"
  | "plans"
  | "runs"
  | "claims"
  | "worktrees"
  | "projects"
  | "settings"
  | "usage";

const SCREENS: Array<{ id: Screen; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "brief", label: "Session brief" },
  { id: "setup", label: "Setup" },
  { id: "activity", label: "Activity" },
  { id: "queue", label: "Queue" },
  { id: "plans", label: "Plans & Goals" },
  { id: "runs", label: "Runs" },
  { id: "claims", label: "Claims" },
  { id: "worktrees", label: "Worktrees" },
  { id: "projects", label: "Projects" },
  { id: "settings", label: "Review & Delivery" },
  { id: "usage", label: "Usage & quota" },
];

export function CoordinatorStudio({
  repoPath,
  onClose,
}: {
  repoPath: string;
  onClose: () => void;
}) {
  const [screen, setScreen] = useState<Screen>("overview");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">("loading");
  const [loadError, setLoadError] = useState("");
  const [dashboard, setDashboard] = useState<OrchDashboardData | null>(null);
  const [dashboardError, setDashboardError] = useState("");
  const [pending, setPending] = useState<Array<Record<string, unknown>>>([]);
  const [pendingError, setPendingError] = useState("");
  const refreshGen = useRef(0);
  const busyRef = useRef(false);
  const refreshInFlight = useRef(false);
  busyRef.current = busy;

  const run = useCallback(async (command: string, args: Record<string, unknown> = {}, announce = false) => {
    setBusy(true);
    setError("");
    try {
      const result = await callHost<OrchCommandResult>(command, args);
      if (result && result.ok === false) {
        setError(result.text || result.error || `${command} failed`);
      } else if (announce) {
        setStatus(result?.text ? result.text.slice(0, 240) : `${command} completed`);
      } else {
        setStatus("");
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      return null;
    } finally {
      setBusy(false);
    }
  }, []);

  const refresh = useCallback(async (quiet = false) => {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    const gen = ++refreshGen.current;
    if (!quiet) setBusy(true);
    try {
      const waitingCall = callHost<OrchCommandResult>("orch_foreman_pending_list").then(
        (value) => ({ ok: true as const, value }),
        (err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
      );
      void waitingCall.then((waitingNow) => {
        if (gen !== refreshGen.current) return;
        if (waitingNow.ok && waitingNow.value?.ok !== false) {
          const rows = waitingNow.value?.output && typeof waitingNow.value.output === "object" && Array.isArray((waitingNow.value.output as { pending?: unknown }).pending)
            ? (waitingNow.value.output as { pending: Array<Record<string, unknown>> }).pending
            : [];
          setPending(rows);
          setPendingError("");
        } else {
          setPendingError(waitingNow.ok ? (waitingNow.value?.text || waitingNow.value?.error || "Pending owner actions failed to load.") : waitingNow.error);
        }
      });
      const [snap, dash] = await Promise.all([
        callHost<OrchCommandResult>("orch_studio_overview", { repo: repoPath }).then(
          (value) => ({ ok: true as const, value }),
          (err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
        ),
        callHost<OrchDashboardData>("orch_dashboard").then(
          (value) => ({ ok: true as const, value }),
          (err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
        ),
      ]);
      if (gen !== refreshGen.current) return;
      if (snap.ok && snap.value?.output && typeof snap.value.output === "object") {
        const next = snap.value.output as Overview;
        setOverview(next);
        const failed = Object.entries(next).filter(([, part]) => part && part.ok === false).map(([label]) => label);
        setLoadState("ready");
        setLoadError(snap.value.ok === false || failed.length ? (snap.value.text || `Studio overview failed: ${failed.join(", ")}`) : "");
      } else {
        setLoadState("failed");
        setLoadError(snap.ok ? (snap.value?.text || snap.value?.error || "Studio overview failed") : snap.error);
      }
      if (dash.ok) {
        setDashboard(dash.value);
        setDashboardError("");
      } else {
        setDashboardError(dash.error);
      }
      await waitingCall;
    } catch (err) {
      if (gen !== refreshGen.current) return;
      setLoadState("failed");
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      refreshInFlight.current = false;
      if (!quiet && gen === refreshGen.current) setBusy(false);
    }
  }, [repoPath]);

  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible" || busyRef.current || refreshInFlight.current) return;
      void refresh(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function mutate(command: string, args: Record<string, unknown> = {}) {
    await run(command, args, true);
    await refresh();
  }

  const screenProps = { overview, loadState, loadError, busy, run, mutate, setError };

  return (
    <div className="coordinator-studio" role="dialog" aria-label="Coordinator studio">
      <nav className="coordinator-studio-nav" aria-label="Coordinator screens">
        <h2>Coordinator</h2>
        <p className="coordinator-studio-muted">Conversation stays available. These screens operate the bundled orch control plane for this machine.</p>
        {SCREENS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={screen === item.id ? "selected" : ""}
            onClick={() => { setScreen(item.id); setStatus(""); setError(""); }}
          >
            {item.label}
          </button>
        ))}
        <button type="button" onClick={onClose}>Back to chat</button>
      </nav>
      <div className="coordinator-studio-main">
        {pendingError ? <p className="coordinator-studio-muted" role="alert">{pendingError}</p> : null}
        {pending.length ? (
          <section className="coordinator-studio-card">
            <h3>Waiting for your confirmation</h3>
            <p className="coordinator-studio-muted">{isTauriRuntime() ? "An agent prepared these owner actions. Nothing runs until you confirm." : "An agent prepared these owner actions. Confirm or dismiss them in the desktop app, or with orch foreman pending confirm."}</p>
            <ul>
              {pending.map((row) => (
                <li key={String(row.id)}>
                  <div>{String(row.summary || row.id)}</div>
                  <pre>{pendingDetail(row)}</pre>
                  <div className="coordinator-studio-muted">{String(row.id)} · requested by {String(row.requestedBy || "mcp")}</div>
                  {isTauriRuntime() && row.status !== "confirming" ? (
                    <div className="coordinator-studio-actions">
                      <button type="button" className="native-button" disabled={busy} onClick={async () => {
                        if (!await confirmAction(`Confirm this owner action?\n${String(row.summary || row.id)}\n${pendingDetail(row)}`)) return;
                        void mutate("orch_foreman_pending_confirm", { id: String(row.id) });
                      }}>Confirm</button>
                      <button type="button" className="native-button" disabled={busy} onClick={() => void mutate("orch_foreman_pending_dismiss", { id: String(row.id) })}>Dismiss</button>
                    </div>
                  ) : row.status === "confirming" ? (
                    <div className="coordinator-studio-muted">Confirmation is still running.</div>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <header className="coordinator-studio-header">
          <div>
            <strong>{SCREENS.find((item) => item.id === screen)?.label}</strong>
            <div className="coordinator-studio-muted">{repoPath}</div>
          </div>
          <div className="coordinator-studio-actions">
            <button type="button" className="native-button" disabled={busy} onClick={() => void refresh()}>
              <Icon name="refresh" size={15} /> Refresh
            </button>
            <button type="button" className="native-button" onClick={onClose}>Close</button>
          </div>
        </header>
        <div className="coordinator-studio-body">
          {loadError ? <div className="native-notice error" role="alert">{loadError}</div> : null}
          {(error || status) && (
            <div className={error ? "native-notice error" : "native-notice"} role={error ? "alert" : "status"}>
              {error || status}
            </div>
          )}
          {dashboardError && screen === "setup" ? <div className="native-notice error" role="alert">{dashboardError}</div> : null}
          {loadState === "loading" && <p className="coordinator-studio-muted">Loading coordinator state…</p>}
          <div hidden={screen !== "overview"}><OverviewScreen {...screenProps} /></div>
          <div hidden={screen !== "brief"}><BriefScreen {...screenProps} /></div>
          <div hidden={screen !== "setup"}><SetupScreen {...screenProps} dashboard={dashboard} dashboardError={dashboardError} /></div>
          <div hidden={screen !== "activity"}><ActivityScreen {...screenProps} /></div>
          <div hidden={screen !== "queue"}><QueueScreen {...screenProps} /></div>
          <div hidden={screen !== "plans"}><PlansGoalsScreen {...screenProps} /></div>
          <div hidden={screen !== "runs"}><RunsScreen {...screenProps} /></div>
          <div hidden={screen !== "claims"}><ClaimsScreen {...screenProps} /></div>
          <div hidden={screen !== "worktrees"}><WorktreesScreen {...screenProps} /></div>
          <div hidden={screen !== "projects"}><ProjectsScreen {...screenProps} repoPath={repoPath} /></div>
          <div hidden={screen !== "settings"}><ReviewDeliveryScreen {...screenProps} /></div>
          <div hidden={screen !== "usage"}><UsageScreen {...screenProps} /></div>
        </div>
      </div>
    </div>
  );
}
