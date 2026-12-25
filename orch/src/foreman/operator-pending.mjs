// Owner actions that an agent may prepare over MCP. The call is recorded and refused
// until the desktop app, or the owner at the CLI, confirms the stored request.
import crypto from 'node:crypto';
import { OrchError } from '../errors.mjs';
import { reviewPlan, overrideOperatorReviewPass, overrideOperatorReviewChanges } from './api.mjs';

const KEY = 'operator-pending';
const LIMIT = 32;
export const OWNER_CONFIRM_TOOLS = new Set([
  'foreman_plan_review',
  'foreman_review_override_pass',
  'foreman_review_override_changes',
]);

function readAll(store) {
  const raw = store.kvGet(KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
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
  throw new OrchError(`unknown owner action: ${name}`, 'foreman-bad-pending');
}

function boundFinding(finding, index) {
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
    throw new OrchError(`finding ${index + 1} must be an object`, 'foreman-bad-pending');
  }
  const text = typeof finding.text === 'string' ? finding.text : '';
  const pathName = typeof finding.path === 'string' ? finding.path : '';
  if (text.length > 2000 || pathName.length > 500) throw new OrchError(`finding ${index + 1} is too long`, 'foreman-bad-pending');
  return {
    ...(typeof finding.id === 'string' ? { id: finding.id.slice(0, 80) } : {}),
    ...(typeof finding.kind === 'string' ? { kind: finding.kind.slice(0, 40) } : {}),
    ...(pathName ? { path: pathName } : {}),
    ...(text ? { text } : {}),
    ...(finding.in_scope === true ? { in_scope: true } : {}),
  };
}

/** Refuse a request the owner could not confirm against current Foreman state. */
export function assertOwnerRequestCurrent(store, request) {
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
  if (!store.getItem(request.item)) throw new OrchError(`no such item: ${request.item}`, 'foreman-bad-pending');
}

function summaryOf(request) {
  if (request.kind === 'plan-review') {
    return request.decision === 'approve'
      ? `Approve plan review ${request.plan} at ${request.headSha}`
      : `Reject plan review ${request.plan} at ${request.headSha}: ${request.reason}`;
  }
  if (request.kind === 'override-pass') return `Override review pass for ${request.item}: ${request.request.reason}`;
  return `Override review changes for ${request.item}: ${request.request.reason}`;
}

function fingerprint(request) {
  return JSON.stringify(request);
}

export function listPending(store) {
  return readAll(store).filter((row) => row && (row.status === 'pending' || row.status === 'confirming'));
}

export function recordPending(store, request, requestedBy) {
  return store.tx(() => {
    assertOwnerRequestCurrent(store, request);
    const rows = readAll(store);
    const key = fingerprint(request);
    const existing = rows.find((row) => row.fingerprint === key && (row.status === 'pending' || row.status === 'dismissed'));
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
    const rows = readAll(store);
    const row = rows.find((entry) => entry.id === id && entry.status === 'pending');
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
    const rows = readAll(store);
    const row = rows.find((entry) => entry.id === id && entry.status === 'pending');
    if (!row) throw new OrchError(`no pending owner action: ${id}`, 'foreman-no-pending');
    row.status = 'confirming';
    writeAll(store, rows);
    return row;
  });
}

function finishPending(store, id, status, actor) {
  return store.tx(() => {
    const rows = readAll(store);
    const row = rows.find((entry) => entry.id === id && entry.status === 'confirming');
    if (!row) return null;
    row.status = status;
    if (status === 'confirmed') {
      row.confirmedBy = actor;
      row.confirmedAt = new Date().toISOString();
    }
    writeAll(store, rows);
    return row;
  });
}

export async function confirmPending(store, id, actor, stateRoot) {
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
    } else {
      throw new OrchError(`unknown pending action: ${request.kind}`, 'foreman-bad-pending');
    }
  } catch (error) {
    finishPending(store, id, 'pending', actor);
    throw error;
  }
  finishPending(store, id, 'confirmed', actor);
  store.event('operator-pending-confirmed', { actor, data: { id, kind: request.kind } });
  return { id, status: 'confirmed', result, exitCode: 0 };
}
