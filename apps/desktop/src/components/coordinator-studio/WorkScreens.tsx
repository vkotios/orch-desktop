import { useRef, useState } from "react";
import { confirmAction } from "../../lib/confirm";
import { asList, mutationLocked, partNote, partOutput, pretty, type StudioScreenProps } from "./shared";

export function QueueScreen(props: StudioScreenProps) {
  const [itemJson, setItemJson] = useState('{\n  "project": "",\n  "title": "",\n  "handoff": "Describe the change and how to verify it.",\n  "allowlist": ["path/to/file"],\n  "acceptance": [{ "kind": "command", "argv": ["npm", "test"] }],\n  "task": { "version": 1, "type": "helper", "class": "C2", "size": "S", "risk": "standard", "tools": [], "modalities": ["text"], "contextTokens": 32000, "capability": "code" }\n}');
  const [planJson, setPlanJson] = useState('{\n  "project": "",\n  "goal": { "id": "", "text": "" },\n  "items": []\n}');
  const [selectedItem, setSelectedItem] = useState("");
  const [itemDetail, setItemDetail] = useState("");
  const detailGen = useRef(0);
  const items = asList(partOutput(props.overview?.items), "items");
  return (
    <>
      <section className="coordinator-studio-card">
        <h3>Enqueue work</h3>
        <div className="coordinator-studio-form">
          <label>Item JSON<textarea value={itemJson} onChange={(e) => setItemJson(e.target.value)} /></label>
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.items)} onClick={() => void props.mutate("orch_enqueue", { item: itemJson })}>Enqueue item</button>
        </div>
        <div className="coordinator-studio-form">
          <label>Plan JSON<textarea value={planJson} onChange={(e) => setPlanJson(e.target.value)} /></label>
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.plans)} onClick={() => void props.mutate("orch_foreman_plan_submit", { plan: planJson })}>Submit plan</button>
        </div>
      </section>
      <section className="coordinator-studio-card">
        <h3>Work items</h3>
        <table>
          <thead><tr><th>Id</th><th>State</th><th>Title</th><th></th></tr></thead>
          <tbody>
            {partNote(props.loadState, props.loadError, props.overview?.items, "Queue") ? (
              <tr><td colSpan={4}>{partNote(props.loadState, props.loadError, props.overview?.items, "Queue")}</td></tr>
            ) : items.map((item) => (
              <tr key={String(item.id)}>
                <td>{String(item.id)}</td>
                <td>{String(item.state || "")}</td>
                <td>{String(item.title || "")}</td>
                <td>
                  <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.items)} onClick={() => { const gen = ++detailGen.current; setSelectedItem(String(item.id)); setItemDetail(""); void props.run("orch_foreman_item", { item: item.id }).then((res) => { if (gen === detailGen.current) setItemDetail(pretty(res?.output || res?.text)); }); }}>Open</button>
                  <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.items)} onClick={() => { detailGen.current += 1; setItemDetail(""); void props.mutate("orch_foreman_park", { item: item.id, reason: "parked from CHO Desktop" }); }}>Park</button>
                  <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.items)} onClick={() => { detailGen.current += 1; setItemDetail(""); void props.mutate("orch_foreman_requeue", { item: item.id }); }}>Requeue</button>
                  <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.items)} onClick={() => { detailGen.current += 1; setItemDetail(""); void props.mutate("orch_foreman_accept", { item: item.id }); }}>Accept</button>
                  <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.items)} onClick={() => { detailGen.current += 1; setItemDetail(""); void props.mutate("orch_foreman_archive", { item: item.id }); }}>Archive</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {selectedItem && <pre>{`Item ${selectedItem}\n${itemDetail}`}</pre>}
      </section>
    </>
  );
}

export function PlansGoalsScreen(props: StudioScreenProps) {
  const [planDetail, setPlanDetail] = useState("");
  const [selectedPlan, setSelectedPlan] = useState("");
  const detailGen = useRef(0);
  const plans = asList(partOutput(props.overview?.plans), "plans");
  const goals = asList(partOutput(props.overview?.goals), "goals");
  return (
    <>
      <section className="coordinator-studio-card">
        <h3>Plans</h3>
        <table>
          <thead><tr><th>Id</th><th>State</th><th>Goal</th><th></th></tr></thead>
          <tbody>
            {partNote(props.loadState, props.loadError, props.overview?.plans, "Plans") ? (
              <tr><td colSpan={4}>{partNote(props.loadState, props.loadError, props.overview?.plans, "Plans")}</td></tr>
            ) : plans.map((plan) => (
              <tr key={String(plan.id)}>
                <td>{String(plan.id)}</td>
                <td>{String(plan.state || "")}</td>
                <td>{String(plan.goal || plan.goal_id || "")}</td>
                <td>
                  <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.plans)} onClick={() => { const gen = ++detailGen.current; setSelectedPlan(String(plan.id)); setPlanDetail(""); void props.run("orch_foreman_plan_show", { plan: plan.id }).then((res) => { if (gen === detailGen.current) setPlanDetail(pretty(res?.output || res?.text)); }); }}>Show</button>
                  <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.plans) || !plan.sha256} onClick={() => { detailGen.current += 1; setPlanDetail(""); void props.mutate("orch_foreman_plan_approve", { plan: plan.id, sha: plan.sha256 }); }}>Approve</button>
                  <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.plans)} onClick={async () => { if (!await confirmAction(`Abandon plan ${String(plan.id)}?`)) return; detailGen.current += 1; setPlanDetail(""); void props.mutate("orch_foreman_plan_abandon", { plan: plan.id, reason: "abandoned from CHO Desktop", force: false }); }}>Abandon</button>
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
            {partNote(props.loadState, props.loadError, props.overview?.goals, "Goals") ? (
              <tr><td colSpan={4}>{partNote(props.loadState, props.loadError, props.overview?.goals, "Goals")}</td></tr>
            ) : goals.map((goal) => (
              <tr key={`${goal.project}/${goal.id}`}>
                <td>{String(goal.id)}</td>
                <td>{String(goal.project || "")}</td>
                <td>{String(goal.status || "")}</td>
                <td>
                  <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.goals)} onClick={() => void props.mutate("orch_foreman_goal_approve", { id: goal.id, project: goal.project })}>Approve</button>
                  <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.goals)} onClick={() => void props.mutate("orch_foreman_goal_retire", { id: goal.id, project: goal.project })}>Retire</button>
                  <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.goals)} onClick={() => void props.mutate("orch_foreman_goal_close", { id: goal.id, project: goal.project })}>Close</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {selectedPlan && planDetail && <pre>{`Plan ${selectedPlan}\n${planDetail}`}</pre>}
      </section>
    </>
  );
}

export function RunsScreen(props: StudioScreenProps) {
  const [resumeRunId, setResumeRunId] = useState("");
  const [resumeHandoff, setResumeHandoff] = useState("");
  const [resumeBy, setResumeBy] = useState("");
  const [resumeQuota, setResumeQuota] = useState("normal");
  const [resumeApproved, setResumeApproved] = useState(false);
  const runs = asList(partOutput(props.overview?.runs), "runs").length ? asList(partOutput(props.overview?.runs), "runs") : asList(partOutput(props.overview?.runs));
  return (
    <>
      <section className="coordinator-studio-card">
        <h3>Recorded runs</h3>
        <table>
          <thead><tr><th>Id</th><th>CLI</th><th>Status</th><th>Model</th></tr></thead>
          <tbody>
            {partNote(props.loadState, props.loadError, props.overview?.runs, "Runs") ? (
              <tr><td colSpan={4}>{partNote(props.loadState, props.loadError, props.overview?.runs, "Runs")}</td></tr>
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
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.runs) || !resumeRunId || !resumeHandoff} onClick={() => void props.mutate("orch_resume", { runId: resumeRunId, handoffText: resumeHandoff, quotaPurpose: resumeQuota, ownerApprovedModel: resumeApproved, ...(resumeBy.trim() ? { by: resumeBy.trim() } : {}) })}>Resume</button>
        </div>
      </section>
    </>
  );
}

export function ClaimsScreen(props: StudioScreenProps) {
  const [wp, setWp] = useState("");
  const [gateMode, setGateMode] = useState("");
  const detailGen = useRef(0);
  const claims = asList(partOutput(props.overview?.claims), "claims").length ? asList(partOutput(props.overview?.claims), "claims") : asList(partOutput(props.overview?.claims));
  return (
    <section className="coordinator-studio-card">
      <h3>Claims</h3>
      <p className="coordinator-studio-muted">Claim and release stay on the Agents panel so they remain bound to a conversation association.</p>
      <div className="coordinator-studio-form">
        <label>Work package<input value={wp} onChange={(e) => { detailGen.current += 1; setWp(e.target.value); setGateMode(""); }} /></label>
        <button type="button" className="native-button" disabled={props.busy || !wp} onClick={() => { const gen = ++detailGen.current; void props.run("orch_gate_mode", { wp }).then((res) => { if (gen === detailGen.current) setGateMode(pretty(res?.output || res?.text)); }); }}>Read gate mode</button>
      </div>
      {gateMode && <pre>{gateMode}</pre>}
      {partNote(props.loadState, props.loadError, props.overview?.claims, "Claims") ? <p className="coordinator-studio-muted">{partNote(props.loadState, props.loadError, props.overview?.claims, "Claims")}</p> : <pre>{pretty(claims)}</pre>}
    </section>
  );
}

export function WorktreesScreen(props: StudioScreenProps) {
  const worktrees = asList(partOutput(props.overview?.worktrees), "worktrees").length ? asList(partOutput(props.overview?.worktrees), "worktrees") : asList(partOutput(props.overview?.worktrees));
  return (
    <section className="coordinator-studio-card">
      <h3>Recorded worktrees</h3>
      {partNote(props.loadState, props.loadError, props.overview?.worktrees, "Worktrees") ? <p className="coordinator-studio-muted">{partNote(props.loadState, props.loadError, props.overview?.worktrees, "Worktrees")}</p> : <pre>{pretty(worktrees)}</pre>}
    </section>
  );
}

export function ProjectsScreen(props: StudioScreenProps & { repoPath: string }) {
  const [projectId, setProjectId] = useState("");
  const projects = asList(partOutput(props.overview?.projects), "projects");
  return (
    <>
      <section className="coordinator-studio-card">
        <h3>Register project</h3>
        <div className="coordinator-studio-form">
          <label>Project id<input value={projectId} onChange={(e) => setProjectId(e.target.value)} /></label>
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.projects) || !projectId} onClick={() => void props.mutate("orch_foreman_project_add", { id: projectId, repo: props.repoPath })}>Add this repository</button>
        </div>
      </section>
      <section className="coordinator-studio-card">
        <h3>Projects</h3>
        <table>
          <thead><tr><th>Id</th><th>Repo</th><th>Paused</th><th></th></tr></thead>
          <tbody>
            {partNote(props.loadState, props.loadError, props.overview?.projects, "Projects") ? (
              <tr><td colSpan={4}>{partNote(props.loadState, props.loadError, props.overview?.projects, "Projects")}</td></tr>
            ) : projects.map((project) => (
              <tr key={String(project.id)}>
                <td>{String(project.id)}</td>
                <td>{String(project.repo || "")}</td>
                <td>{project.paused ? "yes" : "no"}</td>
                <td>
                  <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.projects)} onClick={() => void props.mutate(project.paused ? "orch_foreman_project_resume" : "orch_foreman_project_pause", { id: project.id })}>
                    {project.paused ? "Resume" : "Pause"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}

export function ReviewDeliveryScreen(props: StudioScreenProps) {
  const [checkId, setCheckId] = useState("");
  const [verdict, setVerdict] = useState("progressing");
  const [verdictReason, setVerdictReason] = useState("");
  const [reviewItem, setReviewItem] = useState("");
  const [reviewRequest, setReviewRequest] = useState('{\n  "version": { "round": 1, "snapshot": "" }\n}');
  const [reviewReason, setReviewReason] = useState("");
  const [planReviewId, setPlanReviewId] = useState("");
  const [planReviewHead, setPlanReviewHead] = useState("");
  const [planReviewReceipt, setPlanReviewReceipt] = useState("");
  const [planReviewReason, setPlanReviewReason] = useState("");
  const [deliveryDetail, setDeliveryDetail] = useState("");
  const detailGen = useRef(0);
  const settings = partOutput(props.overview?.settings);
  async function overrideReview(command: string) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(reviewRequest || "{}") as Record<string, unknown>;
    } catch {
      props.setError("Request JSON is not valid");
      return;
    }
    detailGen.current += 1;
    setDeliveryDetail("");
    await props.mutate(command, { item: reviewItem, request: JSON.stringify({ ...parsed, reason: reviewReason }) });
  }
  return (
    <>
      <section className="coordinator-studio-card">
        <h3>Review and delivery policy</h3>
        <p className="coordinator-studio-muted">Read-only projection of Foreman settings. URLs and credentials stay out of the session brief.</p>
        {partNote(props.loadState, props.loadError, props.overview?.settings, "Review settings") ? <p className="coordinator-studio-muted">{partNote(props.loadState, props.loadError, props.overview?.settings, "Review settings")}</p> : <pre>{pretty(settings)}</pre>}
      </section>
      <section className="coordinator-studio-card">
        <h3>Checks and verdicts</h3>
        <div className="coordinator-studio-actions">
          <button type="button" className="native-button" disabled={props.busy} onClick={() => { const gen = ++detailGen.current; void props.run("orch_foreman_checks", { status: "pending" }).then((res) => { if (gen === detailGen.current) setDeliveryDetail(pretty(res?.output || res?.text)); }); }}>Load pending checks</button>
          <button type="button" className="native-button" disabled={props.busy} onClick={() => { const gen = ++detailGen.current; void props.run("orch_eval_report").then((res) => { if (gen === detailGen.current) setDeliveryDetail(pretty(res?.output || res?.text)); }); }}>Load eval report</button>
        </div>
        <div className="coordinator-studio-form">
          <label>Check id<input value={checkId} onChange={(e) => { detailGen.current += 1; setDeliveryDetail(""); setCheckId(e.target.value); }} /></label>
          <label>Verdict<select value={verdict} onChange={(e) => setVerdict(e.target.value)}>
            {["progressing", "looping", "off-track", "blocked", "unsure"].map((value) => <option key={value} value={value}>{value}</option>)}
          </select></label>
          <label>Reason<input value={verdictReason} onChange={(e) => setVerdictReason(e.target.value)} /></label>
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.settings) || !checkId || !verdictReason} onClick={() => { detailGen.current += 1; setDeliveryDetail(""); void props.mutate("orch_foreman_verdict", { check: checkId, verdict, reason: verdictReason }); }}>Record verdict</button>
        </div>
      </section>
      <section className="coordinator-studio-card">
        <h3>Item review</h3>
        <div className="coordinator-studio-form">
          <label>Item id<input value={reviewItem} onChange={(e) => { detailGen.current += 1; setDeliveryDetail(""); setReviewItem(e.target.value); }} /></label>
          <label>Request JSON<textarea value={reviewRequest} onChange={(e) => { detailGen.current += 1; setDeliveryDetail(""); setReviewRequest(e.target.value); }} /></label>
          <label>Reason<input value={reviewReason} onChange={(e) => setReviewReason(e.target.value)} /></label>
        </div>
        <div className="coordinator-studio-actions">
          <button type="button" className="native-button" disabled={props.busy || !reviewItem} onClick={() => { const gen = ++detailGen.current; void props.run("orch_foreman_review_show", { item: reviewItem }).then((res) => { if (gen === detailGen.current) setDeliveryDetail(pretty(res?.output || res?.text)); }); }}>Show review</button>
          <button type="button" className="native-button" disabled={props.busy || !reviewItem} onClick={() => { const gen = ++detailGen.current; void props.run("orch_foreman_review_diff", { item: reviewItem, request: reviewRequest }).then((res) => { if (gen === detailGen.current) setDeliveryDetail(pretty(res?.output || res?.text)); }); }}>Show diff</button>
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.items) || !reviewItem} onClick={() => { detailGen.current += 1; setDeliveryDetail(""); void props.mutate("orch_foreman_review_start", { item: reviewItem, request: reviewRequest }); }}>Start review</button>
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.items) || !reviewItem} onClick={() => { detailGen.current += 1; setDeliveryDetail(""); void props.mutate("orch_foreman_review_validate", { item: reviewItem, request: reviewRequest }); }}>Validate findings</button>
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.items) || !reviewItem} onClick={() => { detailGen.current += 1; setDeliveryDetail(""); void props.mutate("orch_foreman_review_skip_advice", { item: reviewItem, request: reviewRequest }); }}>Skip advice</button>
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.items) || !reviewItem || !reviewReason} onClick={() => void overrideReview("orch_foreman_review_override_pass")}>Override pass</button>
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.items) || !reviewItem || !reviewReason} onClick={() => void overrideReview("orch_foreman_review_override_changes")}>Override changes</button>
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
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.plans) || !planReviewId || !planReviewHead || !planReviewReceipt} onClick={() => { detailGen.current += 1; setDeliveryDetail(""); void props.mutate("orch_foreman_plan_review", { plan: planReviewId, head: planReviewHead, approve: true, receipt: planReviewReceipt }); }}>Approve plan review</button>
          <button type="button" className="native-button" disabled={mutationLocked(props.busy, props.loadState, props.overview?.plans) || !planReviewId || !planReviewHead || !planReviewReason} onClick={() => { detailGen.current += 1; setDeliveryDetail(""); void props.mutate("orch_foreman_plan_review", { plan: planReviewId, head: planReviewHead, reject: true, reason: planReviewReason }); }}>Reject plan review</button>
        </div>
        {deliveryDetail && <pre>{deliveryDetail}</pre>}
      </section>
    </>
  );
}
