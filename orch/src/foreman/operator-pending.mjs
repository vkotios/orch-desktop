// Owner actions that an agent may prepare over MCP. The call is recorded and refused
// until the desktop app, or the owner at the CLI, confirms the stored request.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { OrchError } from '../errors.mjs';
import { pidIsGone } from '../procs.mjs';
import { loadConfig } from '../config.mjs';
import { readRun } from '../store.mjs';
import { permissionRequired, modelIdentity } from '../models.mjs';
import { requireClaim } from '../claims.mjs';
import { reviewPlan, overrideOperatorReviewPass, overrideOperatorReviewChanges, abandonPlan, addPlanFixItem } from './api.mjs';
import { renderCorrectionContract } from './review-contract.mjs';
import { isLivePlanState, validateItem } from './schema.mjs';

const KEY = 'operator-pending';
const LIMIT = 32;
export const OWNER_CONFIRM_TOOLS = new Set([
  'foreman_plan_review',
  'foreman_review_override_pass',
  'foreman_review_override_changes',
  'foreman_plan_abandon',
  'foreman_plan_fix_item',
]);

const RESTRICTED_LAUNCH_TOOLS = new Set(['run', 'review', 'resume']);

/** MCP run, review, and resume wait for the owner when they carry --owner-approved-model. */
export function needsOwnerConfirm(name, input) {
  if (OWNER_CONFIRM_TOOLS.has(name)) return true;
  return RESTRICTED_LAUNCH_TOOLS.has(name) && input?.['owner-approved-model'] === true;
}

function readAll(store) {
  const raw = store.kvGet(KEY);
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OrchError('the pending owner-action record is unreadable; it was left unchanged', 'foreman-pending-corrupt');
  }
  if (!Array.isArray(parsed)) throw new OrchError('the pending owner-action record is unreadable; it was left unchanged', 'foreman-pending-corrupt');
  return parsed;
}

function recoverAbandonedClaims(rows) {
  let changed = false;
  for (const row of rows) {
    if (!row || row.status !== 'confirming') continue;
    const pid = Number(row.claimedPid);
    if (!Number.isInteger(pid) || pid <= 0 || pidIsGone(pid)) {
      row.status = 'pending';
      delete row.claimedPid;
      changed = true;
    }
  }
  return changed;
}

function loadRows(store) {
  const rows = readAll(store);
  if (recoverAbandonedClaims(rows)) writeAll(store, rows);
  return rows;
}

function writeAll(store, rows) {
  store.kvSet(KEY, JSON.stringify(rows));
}

function oneLine(value, label, required) {
  if (value == null || value === '') {
    if (required) throw new OrchError(`${label} is required`, 'foreman-bad-pending');
    return null;
  }
  if (typeof value !== 'string' || !value.trim() || value.length > 500 || /[\r\n]/.test(value)) {
    throw new OrchError(`${label} must be one line of at most 500 characters`, 'foreman-bad-pending');
  }
  return value.trim();
}

/** Validate an MCP owner action and return the request that confirmation will replay. */
export function ownerRequestFromTool(name, input) {
  if (name === 'foreman_plan_review') {
    const approve = input?.approve === true;
    const reject = input?.reject === true;
    if (approve === reject) throw new OrchError('plan review needs approve or reject', 'foreman-bad-pending');
    const plan = oneLine(input?.plan, 'plan', true);
    const head = oneLine(input?.head, 'head', true).toLowerCase();
    if (approve) {
      const receipt = oneLine(input?.receipt, 'receipt', true).toLowerCase();
      return { kind: 'plan-review', plan, decision: 'approve', headSha: head, receiptHash: receipt, reason: null };
    }
    return { kind: 'plan-review', plan, decision: 'reject', headSha: head, receiptHash: null, reason: oneLine(input?.reason, 'reason', true) };
  }
  if (name === 'foreman_review_override_pass' || name === 'foreman_review_override_changes') {
    const item = oneLine(input?.item, 'item', true);
    let request;
    try { request = JSON.parse(input?.request); } catch { throw new OrchError('request must be JSON', 'foreman-bad-pending'); }
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new OrchError('request must be a JSON object', 'foreman-bad-pending');
    const reason = oneLine(request.reason, 'reason', true);
    if (!request.version || typeof request.version !== 'object' || Array.isArray(request.version)) throw new OrchError('request needs version', 'foreman-bad-pending');
    if (JSON.stringify(request.version).length > 500) throw new OrchError('request version is too large', 'foreman-bad-pending');
    if (name === 'foreman_review_override_changes' && (!Array.isArray(request.findings) || !request.findings.length)) {
      throw new OrchError('override changes needs findings', 'foreman-bad-pending');
    }
    if (Array.isArray(request.findings) && request.findings.length > 20) {
      throw new OrchError('override changes accepts at most 20 findings', 'foreman-bad-pending');
    }
    const findings = Array.isArray(request.findings) ? request.findings.map((finding, index) => boundFinding(finding, index)) : undefined;
    const stored = { version: request.version, reason, ...(findings ? { findings } : {}) };
    if (JSON.stringify(stored).length > 16000) throw new OrchError('owner request is too large', 'foreman-bad-pending');
    return {
      kind: name === 'foreman_review_override_pass' ? 'override-pass' : 'override-changes',
      item,
      request: stored,
    };
  }
  if (name === 'foreman_plan_abandon') {
    const plan = oneLine(input?.plan, 'plan', true);
    const reason = input?.reason == null || input?.reason === '' ? null : oneLine(input.reason, 'reason', false);
    return { kind: 'plan-abandon', plan, reason, force: input?.force === true };
  }
  if (name === 'foreman_plan_fix_item') {
    const plan = oneLine(input?.plan, 'plan', true);
    let item;
    try { item = typeof input?.item === 'string' ? JSON.parse(input.item) : input?.item; } catch { throw new OrchError('fix item must be JSON', 'foreman-bad-pending'); }
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new OrchError('fix item must be a JSON object', 'foreman-bad-pending');
    if (JSON.stringify(item).length > 16000) throw new OrchError('fix item is too large', 'foreman-bad-pending');
    return { kind: 'plan-fix-item', plan, item };
  }
  if (RESTRICTED_LAUNCH_TOOLS.has(name)) {
    if (input?.['owner-approved-model'] !== true) throw new OrchError('restricted launch needs owner-approved-model', 'foreman-bad-pending');
    const stored = { ...(input && typeof input === 'object' && !Array.isArray(input) ? input : {}) };
    if (JSON.stringify(stored).length > 16000) throw new OrchError('owner request is too large', 'foreman-bad-pending');
    const model = typeof stored.model === 'string' && stored.model.trim() ? stored.model.trim() : null;
    const run = typeof stored.id === 'string' && stored.id.trim() ? stored.id.trim() : typeof stored.run === 'string' ? stored.run.trim() : null;
    const files = captureLaunchFiles(name, stored);
    return { kind: 'restricted-launch', tool: name, model, run, input: stored, files };
  }
  throw new OrchError(`unknown owner action: ${name}`, 'foreman-bad-pending');
}

function boundFinding(finding, index) {
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
    throw new OrchError(`finding ${index + 1} must be an object`, 'foreman-bad-pending');
  }
  const kept = {};
  /** @type {Array<[string, number]>} */
  const textFields = [
    ['id', 80], ['kind', 40], ['severity', 20], ['path', 500], ['claim', 500], ['expected', 500],
    ['evidence', 1000], ['text', 2000], ['category', 40], ['better_way', 1000], ['reuse', 500],
    ['failure_scenario', 1000],
  ];
  for (const [key, max] of textFields) {
    if (finding[key] == null || finding[key] === '') continue;
    if (typeof finding[key] !== 'string' || finding[key].length > max) {
      throw new OrchError(`finding ${index + 1} ${key} is invalid`, 'foreman-bad-pending');
    }
    kept[key] = finding[key];
  }
  if (finding.in_scope === true || finding.in_scope === false) kept.in_scope = finding.in_scope;
  if (finding.line != null) {
    const line = finding.line;
    if (typeof line !== 'number' || !Number.isInteger(line) || line < 1 || line > 1_000_000) {
      throw new OrchError(`finding ${index + 1} line is invalid`, 'foreman-bad-pending');
    }
    kept.line = line;
  }
  return kept;
}

function assertFindingsConfirmable(item, findings) {
  const selected = findings.filter((finding) => finding?.kind === 'defect').map((finding) => ({ ...finding, blocking: true, status: 'confirmed' }));
  const improvements = findings.filter((finding) => finding?.kind === 'improvement');
  if (selected.length + improvements.length !== findings.length) {
    throw new OrchError('override findings must be defect or improvement', 'foreman-bad-pending');
  }
  try {
    renderCorrectionContract({
      round: 1,
      maxRounds: 3,
      item: item.id,
      nonce: 'pending-check',
      originalTask: String(item.spec?.handoff || ''),
      findings: selected,
      improvements,
    });
  } catch {
    throw new OrchError('override findings cannot be confirmed', 'foreman-bad-pending');
  }
}

/** Refuse a request the owner could not confirm against current Foreman state. */
export function assertOwnerRequestCurrent(store, request, stateRoot = storeStateRoot(store)) {
  if (request.kind === 'plan-abandon') {
    const plan = store.getPlan(request.plan);
    if (!plan) throw new OrchError(`no such plan: ${request.plan}`, 'foreman-bad-pending');
    if (!isLivePlanState(plan.state)) throw new OrchError(`plan ${request.plan} is ${plan.state}; only a live plan can be abandoned`, 'foreman-bad-pending');
    return;
  }
  if (request.kind === 'plan-fix-item') {
    const plan = store.getPlan(request.plan);
    if (!plan) throw new OrchError(`no such plan: ${request.plan}`, 'foreman-bad-pending');
    if (!['integrating', 'plan-review', 'pr-open'].includes(plan.state)) {
      throw new OrchError(`plan ${request.plan} is ${plan.state}; only a delivering plan can accept a fix item`, 'foreman-bad-pending');
    }
    const checked = validateItem({ ...request.item, project: plan.project, goal_ref: plan.goal });
    const errors = [...checked.errors];
    if (checked.ok && !checked.item.task) errors.push('task: a structured routing task is required for new items');
    if (checked.ok && !checked.item.acceptance.some((entry) => entry.kind === 'command')) {
      errors.push('acceptance: fix item requires at least one command acceptance check');
    }
    if (!checked.ok || errors.length > 0) throw new OrchError(`fix item refused:\n  - ${errors.join('\n  - ')}`, 'foreman-bad-pending');
    return;
  }
  if (request.kind === 'restricted-launch') {
    assertRestrictedLaunch(request, stateRoot);
    return;
  }
  if (request.kind === 'plan-review') {
    const plan = store.getPlan(request.plan);
    if (!plan) throw new OrchError(`no such plan: ${request.plan}`, 'foreman-bad-pending');
    const receipt = store.getPlanReceipt(request.plan);
    const pendingPrReview = plan.state === 'pr-open' && receipt?.seniorReview?.required === true && receipt?.seniorReview?.verdict === 'pending';
    if (plan.state !== 'plan-review' && !pendingPrReview) {
      throw new OrchError(`plan ${request.plan} is ${plan.state}; only a plan awaiting review can be confirmed`, 'foreman-bad-pending');
    }
    if (plan.head_sha !== request.headSha) throw new OrchError(`plan ${request.plan} head does not match the request`, 'foreman-bad-pending');
    if (request.decision === 'approve' && (!receipt || receipt.receiptHash !== request.receiptHash || receipt.headSha !== request.headSha)) {
      throw new OrchError(`plan ${request.plan} receipt does not match the request`, 'foreman-bad-pending');
    }
    return;
  }
  const item = store.getItem(request.item);
  if (!item) throw new OrchError(`no such item: ${request.item}`, 'foreman-bad-pending');
  const row = store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(request.item);
  const version = request.request?.version;
  if (!row || !version || !Number.isInteger(version.round) || row.round !== version.round || row.snapshot !== version.snapshot || row.state !== 'finished' || row.containment !== 'clear') {
    throw new OrchError(`override for ${request.item} does not match the current review`, 'foreman-bad-pending');
  }
  if (request.kind === 'override-pass') {
    if (!(item.state === 'awaiting-validation' || (item.state === 'parked' && ['review-failed', 'review-unresolved', 'needs-input'].includes(item.park_tag)))) {
      throw new OrchError(`item ${request.item} is ${item.state}; an override pass cannot be confirmed`, 'foreman-bad-pending');
    }
    return;
  }
  if (!['needs-review', 'awaiting-validation', 'parked'].includes(item.state) || (item.state === 'parked' && !['review-failed', 'review-unresolved', 'needs-input'].includes(item.park_tag))) {
    throw new OrchError(`item ${request.item} is ${item.state}; override changes cannot be confirmed`, 'foreman-bad-pending');
  }
  const findings = Array.isArray(request.request?.findings) ? request.request.findings : [];
  const allow = Array.isArray(item.spec?.allowlist) ? item.spec.allowlist : [];
  for (const finding of findings) {
    if (finding?.kind !== 'defect' && finding?.kind !== 'improvement') {
      throw new OrchError('override findings must be defect or improvement', 'foreman-bad-pending');
    }
    if (!finding.path || !allow.includes(finding.path)) {
      throw new OrchError('override finding must name an allowlisted file', 'foreman-bad-pending');
    }
  }
  assertFindingsConfirmable(item, findings);
}

function summaryOf(request) {
  if (request.kind === 'plan-review') {
    return request.decision === 'approve'
      ? `Approve plan review ${request.plan} at ${request.headSha}`
      : `Reject plan review ${request.plan} at ${request.headSha}: ${request.reason}`;
  }
  if (request.kind === 'override-pass') return `Override review pass for ${request.item}: ${request.request.reason}`;
  if (request.kind === 'override-changes') return `Override review changes for ${request.item}: ${request.request.reason}`;
  if (request.kind === 'plan-abandon') return `Abandon plan ${request.plan}${request.force ? ' and its preparing delivery' : ''}${request.reason ? `: ${request.reason}` : ''}`;
  if (request.kind === 'plan-fix-item') return `Add a fix item to plan ${request.plan}`;
  if (request.kind === 'restricted-launch') {
    const target = request.model || request.run || request.tool;
    return `Approve restricted model launch via ${request.tool} (${target})`;
  }
  return `Owner action ${request.kind}`;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (key === 'by') continue;
      out[key] = canonical(value[key]);
    }
    return out;
  }
  return value;
}

function fingerprint(request) {
  return JSON.stringify(canonical(request));
}

function storeStateRoot(store) {
  return path.dirname(path.dirname(store.file));
}

function captureLaunchFiles(tool, input) {
  const files = {};
  if (tool === 'review') files.prompt = captureLaunchFile(input?.prompt, 'prompt');
  else files.handoff = captureLaunchFile(input?.handoff, 'handoff');
  return files;
}

function captureLaunchFile(file, label) {
  if (typeof file !== 'string' || !file.trim()) throw new OrchError(`${label} is required`, 'foreman-bad-pending');
  const resolved = path.resolve(file);
  let body;
  try {
    body = fs.readFileSync(resolved);
  } catch {
    throw new OrchError(`${label} file does not exist: ${resolved}`, 'foreman-bad-pending');
  }
  return {
    path: resolved,
    sha256: crypto.createHash('sha256').update(body).digest('hex'),
    preview: body.toString('utf8').slice(0, 1500),
  };
}

function assertLaunchFilesUnchanged(files) {
  if (!files || typeof files !== 'object') throw new OrchError('restricted launch files were not recorded', 'foreman-bad-pending');
  for (const [label, recorded] of Object.entries(files)) {
    const current = captureLaunchFile(recorded?.path, label);
    if (current.sha256 !== recorded.sha256) {
      throw new OrchError(`${label} file changed after the owner request was recorded`, 'foreman-stale-pending');
    }
  }
}

function requireRestrictedModel(model) {
  if (typeof model !== 'string' || !model.trim()) throw new OrchError('restricted launch needs a model', 'foreman-bad-pending');
  if (!permissionRequired(model).required) {
    throw new OrchError(`${model} does not need the owner's permission, so this launch is not waiting for confirmation`, 'foreman-bad-pending');
  }
}

function assertRestrictedLaunch(request, stateRoot) {
  if (!RESTRICTED_LAUNCH_TOOLS.has(request.tool) || !request.input || typeof request.input !== 'object') {
    throw new OrchError('restricted launch request is incomplete', 'foreman-bad-pending');
  }
  assertLaunchFilesUnchanged(request.files);
  const input = request.input;
  const cfg = loadConfig(stateRoot);
  if (request.tool === 'run') {
    if (!input.cli) throw new OrchError('--cli is required', 'foreman-bad-pending');
    const dir = path.resolve(String(input.dir || ''));
    if (!input.dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new OrchError(`--dir does not exist or is not a directory: ${dir}`, 'foreman-bad-pending');
    }
    requireRestrictedModel(input.model);
    if (input.wp) requireClaim(cfg, String(input.wp), String(input.by || ''));
    return;
  }
  if (request.tool === 'review') {
    for (const key of ['ref', 'reviewer', 'by', 'wp']) {
      if (typeof input[key] !== 'string' || !input[key].trim()) throw new OrchError(`--${key} is required`, 'foreman-bad-pending');
    }
    if (!input.run && !input.dir) throw new OrchError('review needs --run or --dir', 'foreman-bad-pending');
    if (input.dir && !['XS', 'S', 'M'].includes(input.size)) throw new OrchError('--size must be XS, S or M', 'foreman-bad-pending');
    requireRestrictedModel(input.model);
    const authors = input['author-model'] == null ? [] : [input['author-model']].flat();
    if (authors.some((author) => modelIdentity(author) && modelIdentity(author) === modelIdentity(input.model))) {
      throw new OrchError('reviewer model must differ from the author model', 'foreman-bad-pending');
    }
    if (input.run) {
      const original = readRun(cfg, String(input.run));
      if (!original) throw new OrchError(`no such run: ${input.run}`, 'foreman-bad-pending');
      if (modelIdentity(original.model_actual || original.model_requested) === modelIdentity(input.model)) {
        throw new OrchError('reviewer model must differ from the implementer model', 'foreman-bad-pending');
      }
    } else {
      const dir = path.resolve(String(input.dir));
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        throw new OrchError(`--dir does not exist or is not a directory: ${dir}`, 'foreman-bad-pending');
      }
    }
    requireClaim(cfg, String(input.wp), String(input.by));
    return;
  }
  const runId = typeof input.id === 'string' ? input.id : request.run;
  const original = runId ? readRun(cfg, String(runId)) : null;
  if (!original) throw new OrchError(`no such run: ${runId || ''}`, 'foreman-bad-pending');
  requireRestrictedModel(original.model_actual || original.model_requested || original.model);
  if (original.wp) requireClaim(cfg, String(original.wp), String(input.by || ''));
}

export function listPending(store) {
  // Listing is a read: session-brief opens the database read-only and already holds a
  // transaction, so recovery of an abandoned confirming claim is shown here and written
  // only by a later confirm, dismiss, or record.
  const rows = readAll(store);
  recoverAbandonedClaims(rows);
  return rows.filter((row) => row && (row.status === 'pending' || row.status === 'confirming'));
}

export function recordPending(store, request, requestedBy) {
  return store.tx(() => {
    assertOwnerRequestCurrent(store, request, storeStateRoot(store));
    const rows = loadRows(store);
    const key = fingerprint(request);
    const existing = rows.find((row) => row.fingerprint === key && (row.status === 'pending' || row.status === 'dismissed' || row.status === 'confirming' || row.status === 'confirmed'));
    if (existing) return existing;
    const pending = rows.filter((row) => row.status === 'pending' || row.status === 'confirming');
    if (pending.length >= LIMIT) throw new OrchError('too many owner actions are waiting for confirmation', 'foreman-pending-full');
    const record = {
      id: `op-${crypto.randomBytes(6).toString('hex')}`,
      status: 'pending',
      fingerprint: key,
      summary: summaryOf(request),
      request,
      requestedBy: typeof requestedBy === 'string' && requestedBy.trim() ? requestedBy.trim().slice(0, 60) : 'mcp',
      createdAt: new Date().toISOString(),
    };
    rows.push(record);
    writeAll(store, rows);
    store.event('operator-pending', { actor: record.requestedBy, data: { id: record.id, kind: request.kind, summary: record.summary } });
    return record;
  });
}

export function dismissPending(store, id, actor) {
  return store.tx(() => {
    const rows = loadRows(store);
    const row = rows.find((entry) => entry && entry.id === id && entry.status === 'pending');
    if (!row) throw new OrchError(`no pending owner action: ${id}`, 'foreman-no-pending');
    row.status = 'dismissed';
    row.dismissedBy = actor;
    row.dismissedAt = new Date().toISOString();
    writeAll(store, rows);
    store.event('operator-pending-dismissed', { actor, data: { id } });
    return { id, status: 'dismissed' };
  });
}

function claimPending(store, id) {
  return store.tx(() => {
    const rows = loadRows(store);
    const row = rows.find((entry) => entry && entry.id === id && entry.status === 'pending');
    if (!row) throw new OrchError(`no pending owner action: ${id}`, 'foreman-no-pending');
    row.status = 'confirming';
    row.claimedPid = process.pid;
    writeAll(store, rows);
    return row;
  });
}

function boundResult(result) {
  if (!result || typeof result !== 'object') return null;
  const out = {};
  if (typeof result.exitCode === 'number') out.exitCode = result.exitCode;
  if (typeof result.id === 'string') out.id = result.id;
  if (typeof result.state === 'string') out.state = result.state;
  if (result.item && typeof result.item.id === 'string') out.item = result.item.id;
  if (result.plan && typeof result.plan.id === 'string') out.plan = result.plan.id;
  if (typeof result.output === 'string') {
    try {
      const parsed = JSON.parse(result.output);
      if (parsed && typeof parsed.id === 'string') out.run = parsed.id;
      else if (parsed && typeof parsed.run_id === 'string') out.run = parsed.run_id;
      if (parsed && typeof parsed.review_id === 'string') out.review = parsed.review_id;
    } catch {
      /* launch output is not JSON; the ids above are enough */
    }
  }
  return Object.keys(out).length ? out : null;
}

function finishPending(store, id, status, actor, result = null) {
  return store.tx(() => {
    const rows = readAll(store);
    const row = rows.find((entry) => entry && entry.id === id && entry.status === 'confirming');
    if (!row) return null;
    row.status = status;
    if (status === 'confirmed') {
      row.confirmedBy = actor;
      row.confirmedAt = new Date().toISOString();
      const bounded = boundResult(result);
      if (bounded) row.result = bounded;
    }
    if (status === 'pending' && typeof result === 'string') row.reason = result.slice(0, 300);
    writeAll(store, rows);
    return row;
  });
}

export async function confirmPending(store, id, actor, stateRoot, hooks = {}) {
  const row = claimPending(store, id);
  const request = row.request;
  let result;
  try {
    if (request.kind === 'plan-review') {
      result = reviewPlan(store, request.plan, {
        decision: request.decision,
        headSha: request.headSha,
        receiptHash: request.receiptHash,
        reason: request.reason,
      }, actor);
    } else if (request.kind === 'override-pass') {
      result = overrideOperatorReviewPass(store, request.item, request.request.version, request.request.reason, actor);
      if (result?.status && result.status !== 'overridden') {
        finishPending(store, id, 'pending', actor);
        return { id, status: 'pending', result, exitCode: 2 };
      }
    } else if (request.kind === 'override-changes') {
      result = await overrideOperatorReviewChanges(store, request.item, request.request.version, request.request.reason, request.request.findings, actor, stateRoot);
      if (result?.status && result.status !== 'overridden') {
        finishPending(store, id, 'pending', actor);
        return { id, status: 'pending', result, exitCode: 2 };
      }
    } else if (request.kind === 'plan-abandon') {
      result = abandonPlan(store, request.plan, actor, request.reason, { force: request.force === true });
    } else if (request.kind === 'plan-fix-item') {
      result = addPlanFixItem(store, request.plan, request.item, actor);
    } else if (request.kind === 'restricted-launch') {
      assertRestrictedLaunch(request, stateRoot || storeStateRoot(store));
      const launchRoot = stateRoot || storeStateRoot(store);
      const launch = Promise.resolve().then(() => (hooks.applyRestrictedLaunch || applyRestrictedLaunch)(request, launchRoot));
      const boundMs = Number.isFinite(hooks.boundMs) && hooks.boundMs > 0 ? hooks.boundMs : null;
      if (!boundMs) result = await launch;
      else {
        let timer = null;
        const bound = new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), boundMs); });
        try {
          const raced = await Promise.race([launch.then((value) => ({ value }), (error) => ({ error })), bound]);
          if (raced.timedOut) throw new OrchError(`${request.tool} did not finish within ${boundMs} ms`, 'foreman-launch-timeout');
          if (raced.error) throw raced.error;
          result = raced.value;
        } finally {
          clearTimeout(timer);
        }
      }
    } else {
      throw new OrchError(`unknown pending action: ${request.kind}`, 'foreman-bad-pending');
    }
  } catch (error) {
    finishPending(store, id, 'pending', actor, error instanceof Error ? error.message : String(error));
    throw error;
  }
  finishPending(store, id, 'confirmed', actor, result);
  store.event('operator-pending-confirmed', { actor, data: { id, kind: request.kind } });
  return { id, status: 'confirmed', result, exitCode: 0 };
}

async function applyRestrictedLaunch(request, stateRoot) {
  const { toArgv, TOOLS } = await import('../mcp.mjs');
  const { parseArgs, runCommand } = await import('../cli.mjs');
  const tool = TOOLS[request.tool];
  if (!tool) throw new OrchError(`unknown launch tool: ${request.tool}`, 'foreman-bad-pending');
  const argv = toArgv(request.tool, { ...request.input, 'owner-approved-model': true });
  const args = parseArgs(argv);
  args.json = true;
  Object.assign(args, tool.force || {});
  if (stateRoot && !args['state-root']) args['state-root'] = stateRoot;
  const lines = [];
  const boundMs = tool.boundMs || 120000;
  let timer = null;
  const bound = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), boundMs);
  });
  const work = Promise.resolve()
    .then(() => runCommand(tool.cmd, args, { log: (line) => lines.push(String(line)) }))
    .then((value) => ({ value }), (error) => ({ error }));
  let raced;
  try {
    raced = await Promise.race([work, bound]);
  } finally {
    clearTimeout(timer);
  }
  if (raced.timedOut) {
    throw new OrchError(`${request.tool} did not finish within ${boundMs} ms`, 'foreman-launch-timeout');
  }
  if (raced.error) throw raced.error;
  const value = raced.value;
  const exitCode = value && typeof value.exitCode === 'number' ? value.exitCode : 0;
  if (exitCode !== 0) {
    throw new OrchError(lines.join('\n') || `${request.tool} failed`, 'foreman-launch-failed');
  }
  return { exitCode, output: lines.join('\n') };
}
