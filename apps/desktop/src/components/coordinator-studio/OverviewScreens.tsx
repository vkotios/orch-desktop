import { useRef, useState } from "react";
import type { OrchDashboardData } from "../../lib/api";
import { asList, asRecord, mutationLocked, partNote, partOutput, pretty, type StudioScreenProps } from "./shared";

export function OverviewScreen(props: StudioScreenProps) {
  const foreman = asRecord(partOutput(props.overview?.foreman));
  const attention = asList(partOutput(props.overview?.attention), "attention");
  const brief = asRecord(partOutput(props.overview?.brief));
  const checklist = asRecord(brief.checklist);
  const foremanNote = partNote(props.loadState, props.loadError, props.overview?.foreman, "Foreman status");
  return (
    <>
      <section className="coordinator-studio-card">
        <h3>Foreman</h3>
        {foremanNote ? <p className="coordinator-studio-muted">{foremanNote}</p> : <p className="coordinator-studio-muted">
          {foreman.running ? "Running" : "Not running"}
          {foreman.paused ? " · paused" : ""}
          {typeof foreman.pending_checks === "number" ? ` · ${foreman.pending_checks} pending checks` : ""}
        </p>}
        <div className="coordinator-studio-actions">
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.foreman)} onClick={() => void props.mutate("orch_foreman_pause")}>Pause queue</button>
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.foreman)} onClick={() => void props.mutate("orch_foreman_unpause")}>Resume queue</button>
        </div>
        {!foremanNote && <pre>{pretty(foreman.counts || foreman)}</pre>}
      </section>
      <section className="coordinator-studio-card">
        <h3>Needs attention</h3>
        {partNote(props.loadState, props.loadError, props.overview?.attention, "Attention") ? <p className="coordinator-studio-muted">{partNote(props.loadState, props.loadError, props.overview?.attention, "Attention")}</p> : attention.length === 0 ? <p className="coordinator-studio-muted">No attention items.</p> : (
          <ul>{attention.map((entry, index) => <li key={index}>{pretty(entry)}</li>)}</ul>
        )}
      </section>
      <section className="coordinator-studio-card">
        <h3>Session checklist</h3>
        {partNote(props.loadState, props.loadError, props.overview?.brief, "Session brief") ? <p className="coordinator-studio-muted">{partNote(props.loadState, props.loadError, props.overview?.brief, "Session brief")}</p> : <pre>{pretty(checklist.needs_onboarding || checklist.needsOnboarding || brief.checklist || brief)}</pre>}
      </section>
    </>
  );
}

export function BriefScreen(props: StudioScreenProps) {
  return (
    <section className="coordinator-studio-card">
      <h3>Read-only session brief</h3>
      <p className="coordinator-studio-muted">Adoption, claims, worktrees, Foreman queue and review policy for this repository.</p>
      {partNote(props.loadState, props.loadError, props.overview?.brief, "Session brief") ? <p className="coordinator-studio-muted">{partNote(props.loadState, props.loadError, props.overview?.brief, "Session brief")}</p> : <pre>{pretty(partOutput(props.overview?.brief))}</pre>}
    </section>
  );
}

export function ActivityScreen(props: StudioScreenProps) {
  const attention = asList(partOutput(props.overview?.attention), "attention");
  const items = asList(partOutput(props.overview?.items), "items").filter((item) => !["done", "archived"].includes(String(item.state || "")));
  const runs = asList(partOutput(props.overview?.runs), "runs").length ? asList(partOutput(props.overview?.runs), "runs") : asList(partOutput(props.overview?.runs));
  const note = partNote(props.loadState, props.loadError, props.overview?.attention, "Attention") || partNote(props.loadState, props.loadError, props.overview?.items, "Queue") || partNote(props.loadState, props.loadError, props.overview?.runs, "Runs");
  return (
    <section className="coordinator-studio-card">
      <h3>Attention and recent queue</h3>
      {note ? <p className="coordinator-studio-muted">{note}</p> : <pre>{pretty({ attention, items: items.slice(0, 20), runs: runs.slice(0, 20) })}</pre>}
    </section>
  );
}

export function UsageScreen(props: StudioScreenProps) {
  return (
    <>
      <section className="coordinator-studio-card">
        <h3>Usage</h3>
        {partNote(props.loadState, props.loadError, props.overview?.usage, "Usage") ? <p className="coordinator-studio-muted">{partNote(props.loadState, props.loadError, props.overview?.usage, "Usage")}</p> : <pre>{pretty(partOutput(props.overview?.usage))}</pre>}
      </section>
      <section className="coordinator-studio-card">
        <h3>Quota</h3>
        {partNote(props.loadState, props.loadError, props.overview?.quota, "Quota") ? <p className="coordinator-studio-muted">{partNote(props.loadState, props.loadError, props.overview?.quota, "Quota")}</p> : <pre>{pretty(partOutput(props.overview?.quota))}</pre>}
      </section>
    </>
  );
}

export function SetupScreen(props: StudioScreenProps & { dashboard: OrchDashboardData | null; dashboardError: string }) {
  const [setupSession, setSetupSession] = useState("");
  const [setupConfig, setSetupConfig] = useState("");
  const [setupResult, setSetupResult] = useState("");
  const detailGen = useRef(0);
  const harnesses = props.dashboard?.harnesses ?? [];
  return (
    <>
      <section className="coordinator-studio-card">
        <h3>Installed harnesses</h3>
        <p className="coordinator-studio-muted">Setup never installs or logs in a CLI. Discovery is passive.</p>
        <table>
          <thead><tr><th>CLI</th><th>Installed</th><th>Auth</th></tr></thead>
          <tbody>
            {props.dashboardError || !props.dashboard ? (
              <tr><td colSpan={3}>{props.dashboardError || (props.loadState === "loading" ? "Harness discovery is not loaded." : "Harness discovery failed.")}</td></tr>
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
          <label>Session directory<input value={setupSession} onChange={(e) => { detailGen.current += 1; setSetupSession(e.target.value); setSetupResult(""); }} /></label>
          <label>Private config<input value={setupConfig} onChange={(e) => { detailGen.current += 1; setSetupConfig(e.target.value); setSetupResult(""); }} /></label>
          <button type="button" className="native-button" disabled={props.busy || !setupSession} onClick={() => { const gen = ++detailGen.current; void props.run("orch_setup_status", { session: setupSession }).then((res) => { if (gen === detailGen.current) setSetupResult(pretty(res?.output || res?.text)); }); }}>Read status</button>
          <button type="button" className="native-button" disabled={props.busy || !setupSession || !setupConfig} onClick={() => { const gen = ++detailGen.current; void props.run("orch_setup_health", { session: setupSession, config: setupConfig }).then((res) => { if (gen === detailGen.current) setSetupResult(pretty(res?.output || res?.text)); }); }}>Read health</button>
        </div>
        {setupResult && <pre>{setupResult}</pre>}
      </section>
    </>
  );
}
