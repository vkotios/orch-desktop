import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callHost, type OrchCommandResult, type OrchDashboardData } from "../lib/api";
import { Icon } from "./Chrome";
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

type SnapshotPart = OrchCommandResult & { label?: string };
type Overview = Record<string, SnapshotPart>;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asList(value: unknown, key?: string): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>;
  if (key) {
    const nested = asRecord(value)[key];
    if (Array.isArray(nested)) return nested.filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>;
  }
  return [];
}

function pretty(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function partOutput(part: SnapshotPart | undefined): unknown {
  return part?.output ?? null;
}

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
  const [itemJson, setItemJson] = useState('{\n  "project": "",\n  "title": "",\n  "handoff": "Describe the change and how to verify it.",\n  "allowlist": ["path/to/file"],\n  "acceptance": [{ "kind": "command", "argv": ["npm", "test"] }],\n  "task": { "version": 1, "type": "helper", "class": "C2", "size": "S", "risk": "standard", "tools": [], "modalities": ["text"], "contextTokens": 32000, "capability": "code" }\n}');
  const [planJson, setPlanJson] = useState('{\n  "project": "",\n  "goal": { "id": "", "text": "" },\n  "items": []\n}');
  const [projectId, setProjectId] = useState("");
  const [setupSession, setSetupSession] = useState("");
  const [setupConfig, setSetupConfig] = useState("");
  const [setupResult, setSetupResult] = useState("");
  const [resumeRunId, setResumeRunId] = useState("");
  const [resumeHandoff, setResumeHandoff] = useState("");
  const [resumeBy, setResumeBy] = useState("");
  const [reviewItem, setReviewItem] = useState("");
  const [reviewRequest, setReviewRequest] = useState('{\n  "version": { "round": 1, "snapshot": "" }\n}');
  const [reviewReason, setReviewReason] = useState("");
  const [planReviewReason, setPlanReviewReason] = useState("");
  const [resumeQuota, setResumeQuota] = useState("normal");
  const [resumeApproved, setResumeApproved] = useState(false);
  const detailGen = useRef(0);
  const [checkId, setCheckId] = useState("");
  const [verdict, setVerdict] = useState("progressing");
  const [verdictReason, setVerdictReason] = useState("");
  const [planReviewId, setPlanReviewId] = useState("");
  const [planReviewHead, setPlanReviewHead] = useState("");
  const [planReviewReceipt, setPlanReviewReceipt] = useState("");
  const [deliveryDetail, setDeliveryDetail] = useState("");
  const [selectedItem, setSelectedItem] = useState("");
  const [itemDetail, setItemDetail] = useState("");
  const [planDetail, setPlanDetail] = useState("");
  const [wp, setWp] = useState("");
  const [gateMode, setGateMode] = useState("");
  const [pending, setPending] = useState<Array<Record<string, unknown>>>([]);
  const [pendingError, setPendingError] = useState("");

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

  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      const [snap, dash, waiting] = await Promise.all([
        callHost<OrchCommandResult>("orch_studio_overview", { repo: repoPath }),
        callHost<OrchDashboardData>("orch_dashboard").then(
          (value) => ({ ok: true as const, value }),
          (err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
        ),
        callHost<OrchCommandResult>("orch_foreman_pending_list").then(
          (value) => ({ ok: true as const, value }),
          (err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
        ),
      ]);
      if (waiting.ok && waiting.value?.ok !== false) {
        const rows = waiting.value?.output && typeof waiting.value.output === "object" && Array.isArray((waiting.value.output as { pending?: unknown }).pending)
          ? (waiting.value.output as { pending: Array<Record<string, unknown>> }).pending
          : [];
        setPending(rows);
        setPendingError("");
      } else {
        setPending([]);
        setPendingError(waiting.ok ? (waiting.value?.text || waiting.value?.error || "Pending owner actions failed to load.") : waiting.error);
      }
      if (snap?.output && typeof snap.output === "object") {
        const next = snap.output as Overview;
        setOverview(next);
        const failed = Object.entries(next).filter(([, part]) => part && part.ok === false).map(([label]) => label);
        setLoadState("ready");
        setLoadError(snap.ok === false || failed.length ? (snap.text || `Studio overview failed: ${failed.join(", ")}`) : "");
      } else {
        setLoadState("failed");
        setLoadError(snap?.text || snap?.error || "Studio overview failed");
      }
      if (dash.ok) {
        setDashboard(dash.value);
        setDashboardError("");
      } else {
        setDashboardError(dash.error);
      }
    } catch (err) {
      setLoadState("failed");
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [repoPath]);

  useEffect(() => { void refresh(); }, [refresh]);

  const brief = asRecord(partOutput(overview?.brief));
  const foreman = asRecord(partOutput(overview?.foreman));
  const items = asList(partOutput(overview?.items), "items");
  const plans = asList(partOutput(overview?.plans), "plans");
  const claims = asList(partOutput(overview?.claims), "claims").length
    ? asList(partOutput(overview?.claims), "claims")
    : asList(partOutput(overview?.claims));
  const worktrees = asList(partOutput(overview?.worktrees), "worktrees").length
    ? asList(partOutput(overview?.worktrees), "worktrees")
    : asList(partOutput(overview?.worktrees));
  const runs = asList(partOutput(overview?.runs), "runs").length
    ? asList(partOutput(overview?.runs), "runs")
    : asList(partOutput(overview?.runs));
  const projects = asList(partOutput(overview?.projects), "projects");
  const goals = asList(partOutput(overview?.goals), "goals");
  const attention = asList(partOutput(overview?.attention), "attention");
  const settings = asRecord(partOutput(overview?.settings));
  const usage = partOutput(overview?.usage);
  const quota = partOutput(overview?.quota);
  const checklist = asRecord(brief.checklist);
  const harnesses = dashboard?.harnesses ?? [];
  const partUnavailable = (part: SnapshotPart | undefined): boolean =>
    loadState !== "ready" || !part || part.ok === false;
  const mutationLocked = (part: SnapshotPart | undefined): boolean => busy || partUnavailable(part);
  const partNote = (part: SnapshotPart | undefined, label: string): string | null => {
    if (loadState === "loading") return `${label} is not loaded.`;
    if (loadState === "failed") return loadError || `${label} failed to load.`;
    if (!part || part.ok === false) return part?.text || `${label} failed to load.`;
    return null;
  };

  const liveItems = useMemo(
    () => items.filter((item) => !["done", "archived"].includes(String(item.state || ""))),
    [items],
  );

  async function mutate(command: string, args: Record<string, unknown> = {}) {
    await run(command, args, true);
    await refresh();
  }

  async function overrideReview(command: string) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(reviewRequest || "{}") as Record<string, unknown>;
    } catch {
      setError("Request JSON is not valid");
      return;
    }
    await mutate(command, { item: reviewItem, request: JSON.stringify({ ...parsed, reason: reviewReason }) });
  }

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
            onClick={() => { detailGen.current += 1; setScreen(item.id); setStatus(""); setError(""); setItemDetail(""); setPlanDetail(""); setSelectedItem(""); setDeliveryDetail(""); }}
          >
            {item.label}
          </button>
        ))}
        <button type="button" disabled={busy} onClick={onClose}>Back to chat</button>
      </nav>
      <div className="coordinator-studio-main">
        {pendingError ? <p className="coordinator-studio-muted" role="alert">{pendingError}</p> : null}
        {pending.length ? (
          <section className="coordinator-studio-card">
            <h3>Waiting for your confirmation</h3>
            <p className="coordinator-studio-muted">An agent prepared these owner actions. Nothing runs until you confirm.</p>
            <ul>
              {pending.map((row) => (
                <li key={String(row.id)}>
                  <div>{String(row.summary || row.id)}</div>
                  <div className="coordinator-studio-muted">{String(row.id)} · requested by {String(row.requestedBy || "mcp")}</div>
                  <div className="coordinator-studio-actions">
                    <button type="button" className="native-button" disabled={busy} onClick={() => {
                      if (!window.confirm(`Confirm this owner action?\n${String(row.summary || row.id)}`)) return;
                      void mutate("orch_foreman_pending_confirm", { id: String(row.id) });
                    }}>Confirm</button>
                    <button type="button" className="native-button" disabled={busy} onClick={() => void mutate("orch_foreman_pending_dismiss", { id: String(row.id) })}>Dismiss</button>
                  </div>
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
            <button type="button" className="native-button" disabled={busy} onClick={onClose}>Close</button>
          </div>
        </header>
        <div className="coordinator-studio-body">
          {(error || status || loadError || dashboardError) && (
            <div className={error || loadError || dashboardError ? "native-notice error" : "native-notice"} role={error || loadError || dashboardError ? "alert" : "status"}>
              {error || loadError || dashboardError || status}
            </div>
          )}
          {loadState === "loading" && <p className="coordinator-studio-muted">Loading coordinator state…</p>}

          {screen === "overview" && (
            <>
              <section className="coordinator-studio-card">
                <h3>Foreman</h3>
                {partNote(overview?.foreman, "Foreman status") ? <p className="coordinator-studio-muted">{partNote(overview?.foreman, "Foreman status")}</p> : <p className="coordinator-studio-muted">
                  {foreman.running ? "Running" : "Not running"}
                  {foreman.paused ? " · paused" : ""}
                  {typeof foreman.pending_checks === "number" ? ` · ${foreman.pending_checks} pending checks` : ""}
                </p>}
                <div className="coordinator-studio-actions">
                  <button type="button" className="native-button" disabled={mutationLocked(overview?.foreman)} onClick={() => void mutate("orch_foreman_pause")}>Pause queue</button>
                  <button type="button" className="native-button" disabled={mutationLocked(overview?.foreman)} onClick={() => void mutate("orch_foreman_unpause")}>Resume queue</button>
                </div>
                {!partNote(overview?.foreman, "Foreman status") && <pre>{pretty(foreman.counts || foreman)}</pre>}
              </section>
              <section className="coordinator-studio-card">
                <h3>Needs attention</h3>
                {partNote(overview?.attention, "Attention") ? <p className="coordinator-studio-muted">{partNote(overview?.attention, "Attention")}</p> : attention.length === 0 ? <p className="coordinator-studio-muted">No attention items.</p> : (
                  <ul>{attention.map((entry, index) => <li key={index}>{pretty(entry)}</li>)}</ul>
                )}
              </section>
              <section className="coordinator-studio-card">
                <h3>Session checklist</h3>
                {partNote(overview?.brief, "Session brief") ? <p className="coordinator-studio-muted">{partNote(overview?.brief, "Session brief")}</p> : <pre>{pretty(checklist.needs_onboarding || checklist.needsOnboarding || brief.checklist || brief)}</pre>}
              </section>
            </>
          )}

          {screen === "brief" && (
            <section className="coordinator-studio-card">
              <h3>Read-only session brief</h3>
              <p className="coordinator-studio-muted">Adoption, claims, worktrees, Foreman queue and review policy for this repository.</p>
              {partNote(overview?.brief, "Session brief") ? <p className="coordinator-studio-muted">{partNote(overview?.brief, "Session brief")}</p> : <pre>{pretty(partOutput(overview?.brief))}</pre>}
            </section>
          )}

          {screen === "setup" && (
            <>
              <section className="coordinator-studio-card">
                <h3>Installed harnesses</h3>
                <p className="coordinator-studio-muted">Setup never installs or logs in a CLI. Discovery is passive.</p>
                <table>
                  <thead><tr><th>CLI</th><th>Installed</th><th>Auth</th></tr></thead>
                  <tbody>
                    {dashboardError || !dashboard ? (
                      <tr><td colSpan={3}>{dashboardError || (loadState === "loading" ? "Harness discovery is not loaded." : "Harness discovery failed.")}</td></tr>
                    ) : harnesses.map((harness) => (
                      <tr key={harness.id}>
                        <td>{harness.label || harness.id}</td>
                        <td>{harness.installed ? "yes" : "no"}</td>
                        <td>{harness.authHint}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
              <section className="coordinator-studio-card">
                <h3>Setup session</h3>
                <div className="coordinator-studio-form">
                  <label>Session directory<input value={setupSession} onChange={(e) => setSetupSession(e.target.value)} /></label>
                  <label>Private config<input value={setupConfig} onChange={(e) => setSetupConfig(e.target.value)} /></label>
                  <button type="button" className="native-button" disabled={busy || !setupSession} onClick={() => void run("orch_setup_status", { session: setupSession }).then((res) => setSetupResult(pretty(res?.output || res?.text)))}>Read status</button>
                  <button type="button" className="native-button" disabled={busy || !setupSession || !setupConfig} onClick={() => void run("orch_setup_health", { session: setupSession, config: setupConfig }).then((res) => setSetupResult(pretty(res?.output || res?.text)))}>Read health</button>
                </div>
                {setupResult && <pre>{setupResult}</pre>}
              </section>
            </>
          )}

          {screen === "activity" && (
            <section className="coordinator-studio-card">
              <h3>Attention and recent queue</h3>
              {partNote(overview?.attention, "Attention") || partNote(overview?.items, "Queue") || partNote(overview?.runs, "Runs")
                ? <p className="coordinator-studio-muted">{partNote(overview?.attention, "Attention") || partNote(overview?.items, "Queue") || partNote(overview?.runs, "Runs")}</p>
                : <pre>{pretty({ attention, items: liveItems.slice(0, 20), runs: runs.slice(0, 20) })}</pre>}
            </section>
          )}

          {screen === "queue" && (
            <>
              <section className="coordinator-studio-card">
                <h3>Enqueue work</h3>
                <div className="coordinator-studio-form">
                  <label>Item JSON<textarea value={itemJson} onChange={(e) => setItemJson(e.target.value)} /></label>
                  <button type="button" className="native-button" disabled={mutationLocked(overview?.items)} onClick={() => void mutate("orch_enqueue", { item: itemJson })}>Enqueue item</button>
                </div>
                <div className="coordinator-studio-form">
                  <label>Plan JSON<textarea value={planJson} onChange={(e) => setPlanJson(e.target.value)} /></label>
                  <button type="button" className="native-button" disabled={mutationLocked(overview?.plans)} onClick={() => void mutate("orch_foreman_plan_submit", { plan: planJson })}>Submit plan</button>
                </div>
              </section>
              <section className="coordinator-studio-card">
                <h3>Work items</h3>
                <table>
                  <thead><tr><th>Id</th><th>State</th><th>Title</th><th></th></tr></thead>
                  <tbody>
                    {partNote(overview?.items, "Queue") ? (
                      <tr><td colSpan={4}>{partNote(overview?.items, "Queue")}</td></tr>
                    ) : items.map((item) => (
                      <tr key={String(item.id)}>
                        <td>{String(item.id)}</td>
                        <td>{String(item.state || "")}</td>
                        <td>{String(item.title || "")}</td>
                        <td>
                          <button type="button" className="native-button" disabled={mutationLocked(overview?.items)} onClick={() => { const gen = ++detailGen.current; setSelectedItem(String(item.id)); void run("orch_foreman_item", { item: item.id }).then((res) => { if (gen === detailGen.current) setItemDetail(pretty(res?.output || res?.text)); }); }}>Open</button>
                          <button type="button" className="native-button" disabled={mutationLocked(overview?.items)} onClick={() => void mutate("orch_foreman_park", { item: item.id, reason: "parked from CHO Desktop" })}>Park</button>
                          <button type="button" className="native-button" disabled={mutationLocked(overview?.items)} onClick={() => void mutate("orch_foreman_requeue", { item: item.id })}>Requeue</button>
                          <button type="button" className="native-button" disabled={mutationLocked(overview?.items)} onClick={() => void mutate("orch_foreman_accept", { item: item.id })}>Accept</button>
                          <button type="button" className="native-button" disabled={mutationLocked(overview?.items)} onClick={() => void mutate("orch_foreman_archive", { item: item.id })}>Archive</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {selectedItem && <pre>{itemDetail}</pre>}
              </section>
            </>
          )}

          {screen === "plans" && (
            <>
              <section className="coordinator-studio-card">
                <h3>Plans</h3>
                <table>
                  <thead><tr><th>Id</th><th>State</th><th>Goal</th><th></th></tr></thead>
                  <tbody>
                    {partNote(overview?.plans, "Plans") ? (
                      <tr><td colSpan={4}>{partNote(overview?.plans, "Plans")}</td></tr>
                    ) : plans.map((plan) => (
                      <tr key={String(plan.id)}>
                        <td>{String(plan.id)}</td>
                        <td>{String(plan.state || "")}</td>
                        <td>{String(plan.goal || plan.goal_id || "")}</td>
                        <td>
                          <button type="button" className="native-button" disabled={mutationLocked(overview?.plans)} onClick={() => { const gen = ++detailGen.current; void run("orch_foreman_plan_show", { plan: plan.id }).then((res) => { if (gen === detailGen.current) setPlanDetail(pretty(res?.output || res?.text)); }); }}>Show</button>
                          <button type="button" className="native-button" disabled={mutationLocked(overview?.plans) || !plan.sha256} onClick={() => void mutate("orch_foreman_plan_approve", { plan: plan.id, sha: plan.sha256 })}>Approve</button>
                          <button type="button" className="native-button" disabled={mutationLocked(overview?.plans)} onClick={() => void mutate("orch_foreman_plan_abandon", { plan: plan.id, reason: "abandoned from CHO Desktop", force: false })}>Abandon</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
              <section className="coordinator-studio-card">
                <h3>Goals</h3>
                <table>
                  <thead><tr><th>Id</th><th>Project</th><th>Status</th><th></th></tr></thead>
                  <tbody>
                    {partNote(overview?.goals, "Goals") ? (
                      <tr><td colSpan={4}>{partNote(overview?.goals, "Goals")}</td></tr>
                    ) : goals.map((goal) => (
                      <tr key={`${goal.project}/${goal.id}`}>
                        <td>{String(goal.id)}</td>
                        <td>{String(goal.project || "")}</td>
                        <td>{String(goal.status || "")}</td>
                        <td>
                          <button type="button" className="native-button" disabled={mutationLocked(overview?.goals)} onClick={() => void mutate("orch_foreman_goal_approve", { id: goal.id, project: goal.project })}>Approve</button>
                          <button type="button" className="native-button" disabled={mutationLocked(overview?.goals)} onClick={() => void mutate("orch_foreman_goal_retire", { id: goal.id, project: goal.project })}>Retire</button>
                          <button type="button" className="native-button" disabled={mutationLocked(overview?.goals)} onClick={() => void mutate("orch_foreman_goal_close", { id: goal.id, project: goal.project })}>Close</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {planDetail && <pre>{planDetail}</pre>}
              </section>
            </>
          )}

          {screen === "runs" && (
            <>
              <section className="coordinator-studio-card">
                <h3>Recorded runs</h3>
                <table>
                  <thead><tr><th>Id</th><th>CLI</th><th>Status</th><th>Model</th></tr></thead>
                  <tbody>
                    {partNote(overview?.runs, "Runs") ? (
                      <tr><td colSpan={4}>{partNote(overview?.runs, "Runs")}</td></tr>
                    ) : runs.map((runRow) => (
                      <tr key={String(runRow.id)}>
                        <td>{String(runRow.id)}</td>
                        <td>{String(runRow.cli || "")}</td>
                        <td>{String(runRow.status || runRow.derived_status || "")}</td>
                        <td>{String(runRow.model_canonical || runRow.model_requested || "")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
              <section className="coordinator-studio-card">
                <h3>Resume a completed run</h3>
                <p className="coordinator-studio-muted">Grok cannot resume because that adapter does not persist a vendor session.</p>
                <div className="coordinator-studio-form">
                  <label>Run id<input value={resumeRunId} onChange={(e) => setResumeRunId(e.target.value)} /></label>
                  <label>Claim holder<input value={resumeBy} onChange={(e) => setResumeBy(e.target.value)} placeholder="Defaults to the work-package claim holder" /></label>
                  <label>Follow-up handoff<textarea value={resumeHandoff} onChange={(e) => setResumeHandoff(e.target.value)} /></label>
                  <label>Quota purpose<select value={resumeQuota} onChange={(e) => setResumeQuota(e.target.value)}><option value="normal">normal</option><option value="retry">retry</option></select></label>
                  <label><input type="checkbox" checked={resumeApproved} onChange={(e) => setResumeApproved(e.target.checked)} /> Owner-approved model</label>
                  <button type="button" className="native-button" disabled={mutationLocked(overview?.runs) || !resumeRunId || !resumeHandoff} onClick={() => void mutate("orch_resume", { runId: resumeRunId, handoffText: resumeHandoff, quotaPurpose: resumeQuota, ownerApprovedModel: resumeApproved, ...(resumeBy.trim() ? { by: resumeBy.trim() } : {}) })}>Resume</button>
                </div>
              </section>
            </>
          )}

          {screen === "claims" && (
            <section className="coordinator-studio-card">
              <h3>Claims</h3>
              <p className="coordinator-studio-muted">Claim and release stay on the Agents panel so they remain bound to a conversation association.</p>
              <div className="coordinator-studio-form">
                <label>Work package<input value={wp} onChange={(e) => setWp(e.target.value)} /></label>
                <button type="button" className="native-button" disabled={busy || !wp} onClick={() => void run("orch_gate_mode", { wp }).then((res) => setGateMode(pretty(res?.output || res?.text)))}>Read gate mode</button>
              </div>
              {gateMode && <pre>{gateMode}</pre>}
              {partNote(overview?.claims, "Claims") ? <p className="coordinator-studio-muted">{partNote(overview?.claims, "Claims")}</p> : <pre>{pretty(claims)}</pre>}
            </section>
          )}

          {screen === "worktrees" && (
            <section className="coordinator-studio-card">
              <h3>Recorded worktrees</h3>
              {partNote(overview?.worktrees, "Worktrees") ? <p className="coordinator-studio-muted">{partNote(overview?.worktrees, "Worktrees")}</p> : <pre>{pretty(worktrees)}</pre>}
            </section>
          )}

          {screen === "projects" && (
            <>
              <section className="coordinator-studio-card">
                <h3>Register project</h3>
                <div className="coordinator-studio-form">
                  <label>Project id<input value={projectId} onChange={(e) => setProjectId(e.target.value)} /></label>
                  <button type="button" className="native-button" disabled={mutationLocked(overview?.projects) || !projectId} onClick={() => void mutate("orch_foreman_project_add", { id: projectId, repo: repoPath })}>Add this repository</button>
                </div>
              </section>
              <section className="coordinator-studio-card">
                <h3>Projects</h3>
                <table>
                  <thead><tr><th>Id</th><th>Repo</th><th>Paused</th><th></th></tr></thead>
                  <tbody>
                    {partNote(overview?.projects, "Projects") ? (
                      <tr><td colSpan={4}>{partNote(overview?.projects, "Projects")}</td></tr>
                    ) : projects.map((project) => (
                      <tr key={String(project.id)}>
                        <td>{String(project.id)}</td>
                        <td>{String(project.repo || "")}</td>
                        <td>{project.paused ? "yes" : "no"}</td>
                        <td>
                          <button type="button" className="native-button" disabled={mutationLocked(overview?.projects)} onClick={() => void mutate(project.paused ? "orch_foreman_project_resume" : "orch_foreman_project_pause", { id: project.id })}>
                            {project.paused ? "Resume" : "Pause"}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            </>
          )}

          {screen === "settings" && (
            <>
            <section className="coordinator-studio-card">
              <h3>Review and delivery policy</h3>
              <p className="coordinator-studio-muted">Read-only projection of Foreman settings. URLs and credentials stay out of the session brief.</p>
              {partNote(overview?.settings, "Review settings") ? <p className="coordinator-studio-muted">{partNote(overview?.settings, "Review settings")}</p> : <pre>{pretty(settings)}</pre>}
            </section>
            <section className="coordinator-studio-card">
              <h3>Checks and verdicts</h3>
              <div className="coordinator-studio-actions">
                <button type="button" className="native-button" disabled={busy} onClick={() => { const gen = ++detailGen.current; void run("orch_foreman_checks", { status: "pending" }).then((res) => { if (gen === detailGen.current) setDeliveryDetail(pretty(res?.output || res?.text)); }); }}>Load pending checks</button>
                <button type="button" className="native-button" disabled={busy} onClick={() => { const gen = ++detailGen.current; void run("orch_eval_report").then((res) => { if (gen === detailGen.current) setDeliveryDetail(pretty(res?.output || res?.text)); }); }}>Load eval report</button>
              </div>
              <div className="coordinator-studio-form">
                <label>Check id<input value={checkId} onChange={(e) => setCheckId(e.target.value)} /></label>
                <label>Verdict<select value={verdict} onChange={(e) => setVerdict(e.target.value)}>
                  {["progressing", "looping", "off-track", "blocked", "unsure"].map((value) => <option key={value} value={value}>{value}</option>)}
                </select></label>
                <label>Reason<input value={verdictReason} onChange={(e) => setVerdictReason(e.target.value)} /></label>
                <button type="button" className="native-button" disabled={mutationLocked(overview?.settings) || !checkId || !verdictReason} onClick={() => void mutate("orch_foreman_verdict", { check: checkId, verdict, reason: verdictReason })}>Record verdict</button>
              </div>
            </section>
            <section className="coordinator-studio-card">
              <h3>Item review</h3>
              <div className="coordinator-studio-form">
                <label>Item id<input value={reviewItem} onChange={(e) => setReviewItem(e.target.value)} /></label>
                <label>Request JSON<textarea value={reviewRequest} onChange={(e) => setReviewRequest(e.target.value)} /></label>
                <label>Reason<input value={reviewReason} onChange={(e) => setReviewReason(e.target.value)} /></label>
              </div>
              <div className="coordinator-studio-actions">
                <button type="button" className="native-button" disabled={busy || !reviewItem} onClick={() => { const gen = ++detailGen.current; void run("orch_foreman_review_show", { item: reviewItem }).then((res) => { if (gen === detailGen.current) setDeliveryDetail(pretty(res?.output || res?.text)); }); }}>Show review</button>
                <button type="button" className="native-button" disabled={busy || !reviewItem} onClick={() => { const gen = ++detailGen.current; void run("orch_foreman_review_diff", { item: reviewItem, request: reviewRequest }).then((res) => { if (gen === detailGen.current) setDeliveryDetail(pretty(res?.output || res?.text)); }); }}>Show diff</button>
                <button type="button" className="native-button" disabled={mutationLocked(overview?.items) || !reviewItem} onClick={() => void mutate("orch_foreman_review_start", { item: reviewItem, request: reviewRequest })}>Start review</button>
                <button type="button" className="native-button" disabled={mutationLocked(overview?.items) || !reviewItem} onClick={() => void mutate("orch_foreman_review_validate", { item: reviewItem, request: reviewRequest })}>Validate findings</button>
                <button type="button" className="native-button" disabled={mutationLocked(overview?.items) || !reviewItem} onClick={() => void mutate("orch_foreman_review_skip_advice", { item: reviewItem, request: reviewRequest })}>Skip advice</button>
                <button type="button" className="native-button" disabled={mutationLocked(overview?.items) || !reviewItem || !reviewReason} onClick={() => void overrideReview("orch_foreman_review_override_pass")}>Override pass</button>
                <button type="button" className="native-button" disabled={mutationLocked(overview?.items) || !reviewItem || !reviewReason} onClick={() => void overrideReview("orch_foreman_review_override_changes")}>Override changes</button>
              </div>
            </section>
            <section className="coordinator-studio-card">
              <h3>Plan review</h3>
              <div className="coordinator-studio-form">
                <label>Plan id<input value={planReviewId} onChange={(e) => setPlanReviewId(e.target.value)} /></label>
                <label>Head SHA<input value={planReviewHead} onChange={(e) => setPlanReviewHead(e.target.value)} /></label>
                <label>Receipt SHA-256<input value={planReviewReceipt} onChange={(e) => setPlanReviewReceipt(e.target.value)} /></label>
                <label>Reject reason<input value={planReviewReason} onChange={(e) => setPlanReviewReason(e.target.value)} /></label>
              </div>
              <div className="coordinator-studio-actions">
                <button type="button" className="native-button" disabled={mutationLocked(overview?.plans) || !planReviewId || !planReviewHead || !planReviewReceipt} onClick={() => void mutate("orch_foreman_plan_review", { plan: planReviewId, head: planReviewHead, approve: true, receipt: planReviewReceipt })}>Approve plan review</button>
                <button type="button" className="native-button" disabled={mutationLocked(overview?.plans) || !planReviewId || !planReviewHead || !planReviewReason} onClick={() => void mutate("orch_foreman_plan_review", { plan: planReviewId, head: planReviewHead, reject: true, reason: planReviewReason })}>Reject plan review</button>
              </div>
              {deliveryDetail && <pre>{deliveryDetail}</pre>}
            </section>
          </>
          )}

          {screen === "usage" && (
            <>
              <section className="coordinator-studio-card">
                <h3>Usage</h3>
                {partNote(overview?.usage, "Usage") ? <p className="coordinator-studio-muted">{partNote(overview?.usage, "Usage")}</p> : <pre>{pretty(usage)}</pre>}
              </section>
              <section className="coordinator-studio-card">
                <h3>Quota</h3>
                {partNote(overview?.quota, "Quota") ? <p className="coordinator-studio-muted">{partNote(overview?.quota, "Quota")}</p> : <pre>{pretty(quota)}</pre>}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
