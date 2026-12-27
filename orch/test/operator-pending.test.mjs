import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCase, orch } from './helpers.mjs';
import { makeRepo } from './wf-helpers.mjs';
import { fixtureTask } from './foreman-fixtures.mjs';
import { callTool } from '../src/mcp.mjs';
import { Store } from '../src/foreman/store.mjs';
import { listPending, confirmPending } from '../src/foreman/operator-pending.mjs';
import { loadConfig } from '../src/config.mjs';
import { paths, readRun } from '../src/store.mjs';
import { writeJsonAtomic } from '../src/util.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { addProject, submitPlan } from '../src/foreman/api.mjs';
import { enqueueLegacyFixture } from './foreman-fixtures.mjs';

const HEAD = 'a'.repeat(40);
const RECEIPT = 'b'.repeat(64);

function seedPlan(c) {
  makeRepo(c.work, { 'README.md': 'base\n' });
  const store = Store.open(c.stateRoot);
  try {
    addProject(store, { id: 'alpha', repo: c.work }, 'test');
    const submitted = submitPlan(store, {
      project: 'alpha',
      goal: { id: 'g-plan', text: 'Plan batch goal' },
      items: [{ id: 's1', title: 'plan batch item', handoff: 'TASK: plan step', allowlist: ['src/b.js'], task: fixtureTask(), acceptance: [{ kind: 'command', argv: ['node', '--version'] }] }],
    }, 'test');
    store.q("UPDATE plans SET state = 'plan-review', head_sha = ? WHERE id = ?").run(HEAD, submitted.plan.id);
    store.kvSet(`plan-receipt:${submitted.plan.id}`, JSON.stringify({ headSha: HEAD, receiptHash: RECEIPT }));
    return submitted.plan.id;
  } finally {
    store.close();
  }
}

test('MCP plan review waits for owner confirmation and applies only after confirm', async (t) => {
  const c = makeCase('operator-pending-plan');
  t.after(() => c.cleanup());
  const planId = seedPlan(c);
  const prepared = await callTool('foreman_plan_review', {
    plan: planId,
    approve: true,
    head: HEAD,
    receipt: RECEIPT,
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(prepared.isError, true);
  assert.equal(prepared.structuredContent.error, 'foreman-operator-confirm-required');
  assert.match(prepared.content[0].text, /Do not confirm it yourself/);
  const id = prepared.structuredContent.output.pending.id;
  assert.match(id, /^op-[0-9a-f]+$/);

  const again = await callTool('foreman_plan_review', {
    plan: planId,
    approve: true,
    head: HEAD,
    receipt: RECEIPT,
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(again.structuredContent.output.pending.id, id);

  const listed = await orch(['foreman', 'pending', 'list', '--json'], c.env);
  assert.equal(listed.code, 0, listed.stderr);
  const body = JSON.parse(listed.stdout);
  assert.equal(body.pending.length, 1);
  assert.equal(body.pending[0].id, id);
  assert.equal(body.pending[0].requestedBy, 'agent');

  const confirmed = await orch(['foreman', 'pending', 'confirm', id, '--by', 'owner', '--json'], c.env);
  assert.equal(confirmed.code, 0, confirmed.stderr + confirmed.stdout);
  const store = Store.open(c.stateRoot);
  try {
    assert.equal(listPending(store).length, 0);
    assert.equal(JSON.parse(store.kvGet(`plan-review-approval:${planId}`)).receiptHash, RECEIPT);
  } finally {
    store.close();
  }

  const twice = await orch(['foreman', 'pending', 'confirm', id, '--by', 'owner', '--json'], c.env);
  assert.notEqual(twice.code, 0);
  const replay = await callTool('foreman_plan_review', {
    plan: planId,
    approve: true,
    head: HEAD,
    receipt: RECEIPT,
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(replay.isError, false);
  assert.match(replay.content[0].text, /already confirmed/);

  const dismissedSeed = await callTool('foreman_plan_review', {
    plan: planId,
    reject: true,
    head: HEAD,
    reason: 'needs another pass',
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  const dismissId = dismissedSeed.structuredContent.output.pending.id;
  const dismissed = await orch(['foreman', 'pending', 'dismiss', dismissId, '--by', 'owner', '--json'], c.env);
  assert.equal(dismissed.code, 0, dismissed.stderr + dismissed.stdout);
  const retry = await callTool('foreman_plan_review', {
    plan: planId,
    reject: true,
    head: HEAD,
    reason: 'needs another pass',
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(retry.structuredContent.output.pending.id, dismissId);
  assert.equal(retry.structuredContent.output.pending.status, 'dismissed');
  assert.match(retry.content[0].text, /dismissed by the owner/);
});

test('MCP review override is recorded and a stale confirm stays pending', async (t) => {
  const c = makeCase('operator-pending-override');
  t.after(() => c.cleanup());
  makeRepo(c.work, { 'src/a.mjs': 'export const a = 1;\n' });
  const store = Store.open(c.stateRoot);
  let itemId;
  try {
    addProject(store, { id: 'alpha', repo: c.work }, 'test');
    itemId = enqueueLegacyFixture(store, {
      project: 'alpha',
      title: 'override item',
      handoff: 'TASK: x',
      allowlist: ['src/a.mjs'],
      acceptance: [{ kind: 'command', argv: ['node', '--version'] }],
    }, 'test').id;
  } finally {
    store.close();
  }
  const prepared = await callTool('foreman_review_override_pass', {
    item: itemId,
    request: JSON.stringify({ version: { round: 1, snapshot: 'a'.repeat(40) }, reason: 'owner asked' }),
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(prepared.isError, true);
  assert.match(prepared.content[0].text, /does not match the current review|cannot be confirmed/);
  const after = Store.open(c.stateRoot);
  try {
    assert.equal(listPending(after).length, 0);
  } finally {
    after.close();
  }
});

test('owner confirm applies an override pass and a dead confirming claim can be confirmed again', async (t) => {
  const c = makeCase('operator-pending-override-ok');
  t.after(() => c.cleanup());
  makeRepo(c.work, { 'src/a.mjs': 'export const a = 1;\n' });
  const store = Store.open(c.stateRoot);
  let itemId;
  const snapshot = 'a'.repeat(40);
  try {
    addProject(store, { id: 'alpha', repo: c.work }, 'test');
    itemId = enqueueLegacyFixture(store, {
      project: 'alpha',
      title: 'override item',
      handoff: 'TASK: x',
      allowlist: ['src/a.mjs'],
      acceptance: [{ kind: 'command', argv: ['node', '--version'] }],
    }, 'test').id;
    const item = store.getItem(itemId);
    store.q("INSERT INTO runs(item,attempt,wp,slice,run_id,state,started_at) VALUES (?,?,?,?,?,'finished','2026-01-01')").run(itemId, item.attempt, itemId, 's1', 'run-1');
    const runRow = store.currentRun(itemId);
    store.q("UPDATE items SET state = 'awaiting-validation', run_id = 'run-1' WHERE id = ?").run(itemId);
    store.q("INSERT INTO reviews(item,round,attempt,run_id,run_row_id,phase,state,snapshot,snapshot_tree,claim_token,baseline,nonce,containment,started_at) VALUES (?,1,?, 'run-1', ?, 'local', 'finished', ?, ?, 'claim', ?, 'nonce', 'clear', '2026-01-01')").run(itemId, item.attempt, runRow.id, snapshot, 'b'.repeat(40), 'c'.repeat(40));
  } finally {
    store.close();
  }
  const prepared = await callTool('foreman_review_override_pass', {
    item: itemId,
    request: JSON.stringify({ version: { round: 1, snapshot }, reason: 'owner asked' }),
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(prepared.structuredContent.error, 'foreman-operator-confirm-required');
  const id = prepared.structuredContent.output.pending.id;
  const held = Store.open(c.stateRoot);
  try {
    const rows = JSON.parse(held.kvGet('operator-pending'));
    rows[0].status = 'confirming';
    rows[0].claimedPid = 999999;
    held.kvSet('operator-pending', JSON.stringify(rows));
  } finally {
    held.close();
  }
  const confirmed = await orch(['foreman', 'pending', 'confirm', id, '--by', 'owner', '--json'], c.env);
  assert.equal(confirmed.code, 0, confirmed.stderr + confirmed.stdout);
  const after = Store.open(c.stateRoot);
  try {
    assert.equal(listPending(after).length, 0);
    assert.equal(after.getItem(itemId).state, 'needs-review');
    const again = await callTool('foreman_review_override_pass', {
      item: itemId,
      request: JSON.stringify({ version: { round: 1, snapshot }, reason: 'owner asked' }),
      by: 'agent',
    }, { stateRoot: c.stateRoot });
    assert.equal(again.isError, false);
    assert.match(again.content[0].text, /already confirmed/);
    assert.equal(listPending(after).length, 0);
  } finally {
    after.close();
  }
});

test('two confirms of one pending request apply it once', async (t) => {
  const c = makeCase('operator-pending-concurrent');
  t.after(() => c.cleanup());
  const planId = seedPlan(c);
  const prepared = await callTool('foreman_plan_review', {
    plan: planId,
    approve: true,
    head: HEAD,
    receipt: RECEIPT,
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  const id = prepared.structuredContent.output.pending.id;
  const [first, second] = await Promise.all([
    orch(['foreman', 'pending', 'confirm', id, '--by', 'owner', '--json'], c.env),
    orch(['foreman', 'pending', 'confirm', id, '--by', 'owner', '--json'], c.env),
  ]);
  const codes = [first.code, second.code].sort((a, b) => a - b);
  assert.deepEqual(codes, [0, 2], `${first.stderr}${first.stdout}\n${second.stderr}${second.stdout}`);
  const store = Store.open(c.stateRoot);
  try {
    assert.equal(listPending(store).length, 0);
    assert.equal(JSON.parse(store.kvGet(`plan-review-approval:${planId}`)).receiptHash, RECEIPT);
    const rows = JSON.parse(store.kvGet('operator-pending'));
    assert.equal(rows.filter((row) => row.id === id && row.status === 'confirmed').length, 1);
  } finally {
    store.close();
  }
});

test('MCP plan abandon waits for owner confirmation', async (t) => {
  const c = makeCase('operator-pending-abandon');
  t.after(() => c.cleanup());
  const planId = seedPlan(c);
  const prepared = await callTool('foreman_plan_abandon', {
    plan: planId,
    reason: 'owner asked',
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(prepared.isError, true);
  assert.equal(prepared.structuredContent.error, 'foreman-operator-confirm-required');
  const store = Store.open(c.stateRoot);
  try {
    assert.equal(store.getPlan(planId).state, 'plan-review');
  } finally {
    store.close();
  }
  const id = prepared.structuredContent.output.pending.id;
  const confirmed = await orch(['foreman', 'pending', 'confirm', id, '--by', 'owner', '--json'], c.env);
  assert.equal(confirmed.code, 0, confirmed.stderr + confirmed.stdout);
  const after = Store.open(c.stateRoot);
  try {
    assert.equal(after.getPlan(planId).state, 'failed');
    assert.equal(listPending(after).length, 0);
  } finally {
    after.close();
  }
  const replay = await callTool('foreman_plan_abandon', {
    plan: planId,
    reason: 'owner asked',
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(replay.isError, false, replay.content[0].text);
  assert.match(replay.content[0].text, /already confirmed/);
});

test('MCP restricted-model approval waits for owner confirmation', async (t) => {
  const c = makeCase('operator-pending-model');
  t.after(() => c.cleanup());
  const prepared = await callTool('run', {
    cli: 'codex',
    model: 'gpt-6-astra',
    dir: c.work,
    handoff: c.handoffPath,
    'owner-approved-model': true,
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(prepared.isError, true);
  assert.equal(prepared.structuredContent.error, 'foreman-operator-confirm-required');
  assert.match(prepared.structuredContent.output.pending.summary, /gpt-6-astra/);
  const store = Store.open(c.stateRoot);
  try {
    assert.equal(listPending(store).length, 1);
    const row = listPending(store)[0];
    assert.equal(row.request.files.handoff.sha256, crypto.createHash('sha256').update(fs.readFileSync(c.handoffPath)).digest('hex'));
    assert.match(row.request.files.handoff.text, /SPIKE HANDOFF/);
    assert.equal(row.request.files.handoff.bytes, fs.statSync(c.handoffPath).size);
  } finally {
    store.close();
  }
});

test('restricted run, review, and resume wait for confirmation and a confirmed run applies', async (t) => {
  const c = makeCase('operator-pending-launch');
  t.after(() => c.cleanup());
  const head = makeRepo(c.work, { 'README.md': 'base\n' });
  const prompt = `${c.base}/review-prompt.txt`;
  fs.writeFileSync(prompt, 'Review the recorded launch.\n');

  const refused = await callTool('run', {
    cli: 'fake', model: 'localai/qwen3-coder-30b', dir: c.work, handoff: c.handoffPath,
    'owner-approved-model': true, by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /does not need the owner's permission/);

  const missing = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: `${c.base}/missing.txt`,
    'owner-approved-model': true, by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /handoff file does not exist/);

  const runReq = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: c.handoffPath,
    'owner-approved-model': true, by: 'agent', 'no-window': true,
  }, { stateRoot: c.stateRoot });
  assert.equal(runReq.structuredContent.error, 'foreman-operator-confirm-required');
  const runIdPending = runReq.structuredContent.output.pending.id;
  const reordered = await callTool('run', {
    by: 'someone-else', 'no-window': true, 'owner-approved-model': true,
    handoff: c.handoffPath, dir: c.work, model: 'gpt-6-astra', cli: 'fake',
  }, { stateRoot: c.stateRoot });
  assert.notEqual(reordered.structuredContent.output.pending.id, runIdPending);
  const sameCaller = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: c.handoffPath,
    'owner-approved-model': true, by: 'agent', 'no-window': true,
  }, { stateRoot: c.stateRoot });
  assert.equal(sameCaller.structuredContent.output.pending.id, runIdPending);

  const claimed = await orch(['claim', 'WP-R', '--by', 'claude-code'], c.env);
  assert.equal(claimed.code, 0, claimed.stderr + claimed.stdout);
  const reviewReq = await callTool('review', {
    dir: c.work, ref: head, reviewer: 'fake', model: 'gpt-6-astra', prompt, wp: 'WP-R', size: 'XS',
    'review-root': `${c.base}/reviews`,
    'author-model': ['localai/qwen3-coder-30b'], by: 'claude-code', 'owner-approved-model': true, 'no-window': true,
  }, { stateRoot: c.stateRoot });
  assert.equal(reviewReq.structuredContent.error, 'foreman-operator-confirm-required', reviewReq.content[0].text);
  assert.equal(reviewReq.structuredContent.output.pending.request?.tool || 'review', 'review');

  const resumeId = '20260101-000000-cc33dd';
  const cfg = loadConfig(c.stateRoot);
  fs.mkdirSync(paths(cfg, resumeId).dir, { recursive: true });
  writeJsonAtomic(paths(cfg, resumeId).record, {
    id: resumeId, status: 'completed', cli: 'codex', role: 'implement',
    model_requested: 'gpt-6-astra', model_actual: 'gpt-6-astra', dir: c.work,
  });
  const resumeReq = await callTool('resume', {
    id: resumeId, handoff: c.handoffPath, by: 'agent', 'owner-approved-model': true,
  }, { stateRoot: c.stateRoot });
  assert.equal(resumeReq.isError, true);
  assert.match(resumeReq.content[0].text, /cannot be resumed|session|unavailable/i);

  const confirmed = await orch(['foreman', 'pending', 'confirm', runIdPending, '--by', 'owner', '--json'], c.env);
  assert.equal(confirmed.code, 0, confirmed.stderr + confirmed.stdout);
  const confirmedBody = JSON.parse(confirmed.stdout);
  assert.equal(confirmedBody.status, 'confirmed');
  const stored = Store.open(c.stateRoot);
  let launchedRun;
  try {
    launchedRun = JSON.parse(stored.kvGet('operator-pending')).find((row) => row.id === runIdPending)?.result?.run;
  } finally {
    stored.close();
  }
  assert.equal(typeof launchedRun, 'string');

  const replay = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: c.handoffPath,
    'owner-approved-model': true, by: 'agent', 'no-window': true,
  }, { stateRoot: c.stateRoot });
  assert.equal(replay.isError, false);
  assert.equal(replay.structuredContent.exit_code, 0);
  assert.match(replay.content[0].text, /already confirmed/);
  assert.match(replay.content[0].text, new RegExp(launchedRun));
  const launched = readRun(loadConfig(c.stateRoot), launchedRun);
  assert.match(String(launched.handoff_source), /pending-files/);

  const reviewId = reviewReq.structuredContent.output.pending.id;
  const reviewed = await orch(['foreman', 'pending', 'confirm', reviewId, '--by', 'owner', '--json'], c.env);
  assert.equal(reviewed.code, 0, reviewed.stderr + reviewed.stdout);
  const reviewedStore = Store.open(c.stateRoot);
  try {
    const reviewResult = JSON.parse(reviewedStore.kvGet('operator-pending')).find((row) => row.id === reviewId)?.result;
    assert.equal(typeof reviewResult?.run, 'string');
    assert.equal(typeof reviewResult?.review, 'string');
    const reviewRun = readRun(loadConfig(c.stateRoot), reviewResult.run);
    assert.equal(reviewRun.review_id, reviewResult.review);
  } finally {
    reviewedStore.close();
  }

});

test('confirm refuses a restricted launch whose handoff changed, and a slow launch stays confirming', async (t) => {
  const c = makeCase('operator-pending-stale');
  t.after(() => c.cleanup());
  const prepared = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: c.handoffPath,
    'owner-approved-model': true, by: 'agent',
  }, { stateRoot: c.stateRoot });
  const id = prepared.structuredContent.output.pending.id;
  fs.writeFileSync(c.handoffPath, 'changed after the owner request\n');
  const stale = await orch(['foreman', 'pending', 'confirm', id, '--by', 'owner', '--json'], c.env);
  assert.notEqual(stale.code, 0);
  assert.match(stale.stderr + stale.stdout, /changed after the owner request/);

  fs.writeFileSync(c.handoffPath, 'TASK: restored handoff\n');
  const again = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: c.handoffPath,
    'owner-approved-model': true, by: 'agent', 'no-window': true,
  }, { stateRoot: c.stateRoot });
  const hungId = again.structuredContent.output.pending.id;
  const store = Store.open(c.stateRoot);
  try {
    let release = /** @type {(value: { exitCode: number, output: string }) => void} */ (() => {
      throw new Error('restricted launch did not start');
    });
    const launched = confirmPending(store, hungId, 'owner', c.stateRoot, {
      boundMs: 40,
      applyRestrictedLaunch: () => new Promise((resolve) => { release = resolve; }),
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(listPending(store).some((row) => row.id === hungId && row.status === 'confirming'), true);
    await assert.rejects(confirmPending(store, hungId, 'owner', c.stateRoot), /no pending owner action/);
    release({ exitCode: 0, output: JSON.stringify({ id: 'run-slow' }) });
    const settled = await launched;
    assert.equal(settled.status, 'confirmed');
    const stored = JSON.parse(store.kvGet('operator-pending')).find((row) => row.id === hungId);
    assert.equal(stored.status, 'confirmed');
    assert.equal(stored.result.run, 'run-slow');
  } finally {
    store.close();
  }
});

test('MCP fix item waits for confirmation and applies only after confirm', async (t) => {
  const c = makeCase('operator-pending-fix');
  t.after(() => c.cleanup());
  const planId = seedPlan(c);
  const item = {
    title: 'fix the plan item',
    handoff: 'TASK: fix',
    allowlist: ['src/b.js'],
    task: fixtureTask(),
    acceptance: [{ kind: 'command', argv: ['node', '--version'] }],
  };
  const prepared = await callTool('foreman_plan_fix_item', {
    plan: planId,
    item: JSON.stringify(item),
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(prepared.structuredContent.error, 'foreman-operator-confirm-required', prepared.content[0].text);
  const id = prepared.structuredContent.output.pending.id;
  const store = Store.open(c.stateRoot);
  try {
    assert.equal(store.listItems({ project: 'alpha' }).some((row) => row.title === item.title), false);
  } finally {
    store.close();
  }
  const confirmed = await orch(['foreman', 'pending', 'confirm', id, '--by', 'owner', '--json'], c.env);
  assert.equal(confirmed.code, 0, confirmed.stderr + confirmed.stdout);
  const after = Store.open(c.stateRoot);
  try {
    const added = after.listItems({ project: 'alpha' }).find((row) => row.title === item.title);
    assert.ok(added);
    const replay = await callTool('foreman_plan_fix_item', { plan: planId, item: JSON.stringify(item), by: 'agent' }, { stateRoot: c.stateRoot });
    assert.equal(replay.isError, false);
    assert.match(replay.content[0].text, /already confirmed/);
    assert.match(replay.content[0].text, new RegExp(added.id));
  } finally {
    after.close();
  }
});

test('a corrupt pending blob is not overwritten', async (t) => {
  const c = makeCase('operator-pending-corrupt');
  t.after(() => c.cleanup());
  const planId = seedPlan(c);
  const store = Store.open(c.stateRoot);
  try {
    store.kvSet('operator-pending', '{');
  } finally {
    store.close();
  }
  const prepared = await callTool('foreman_plan_review', {
    plan: planId,
    approve: true,
    head: HEAD,
    receipt: RECEIPT,
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(prepared.isError, true);
  const after = Store.open(c.stateRoot);
  try {
    assert.equal(after.kvGet('operator-pending'), '{');
  } finally {
    after.close();
  }
});

test('restricted launch capture keeps the full handoff and refuses an oversized file', async (t) => {
  const c = makeCase('operator-pending-handoff');
  t.after(() => c.cleanup());
  const tail = 'TAIL-INSTRUCTION-AFTER-PREVIEW';
  fs.writeFileSync(c.handoffPath, `${'benign line\n'.repeat(200)}${tail}\n`);
  const prepared = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: c.handoffPath,
    'owner-approved-model': true, by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(prepared.structuredContent.error, 'foreman-operator-confirm-required', prepared.content[0].text);
  const store = Store.open(c.stateRoot);
  try {
    const row = listPending(store)[0];
    assert.match(row.request.files.handoff.text, new RegExp(tail));
    assert.equal(row.request.files.handoff.bytes, fs.statSync(c.handoffPath).size);
  } finally {
    store.close();
  }
  fs.writeFileSync(c.handoffPath, 'x'.repeat(64 * 1024 + 1));
  const oversized = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: c.handoffPath,
    'owner-approved-model': true, by: 'agent', 'no-window': true,
  }, { stateRoot: c.stateRoot });
  assert.equal(oversized.isError, true);
  assert.match(oversized.content[0].text, /larger than/);
});

test('confirm refuses a restricted review whose prompt changed', async (t) => {
  const c = makeCase('operator-pending-prompt');
  t.after(() => c.cleanup());
  const head = makeRepo(c.work, { 'README.md': 'base\n' });
  const prompt = `${c.base}/review-prompt.txt`;
  fs.writeFileSync(prompt, 'Review the recorded launch.\n');
  const claimed = await orch(['claim', 'WP-R', '--by', 'claude-code'], c.env);
  assert.equal(claimed.code, 0, claimed.stderr + claimed.stdout);
  const reviewReq = await callTool('review', {
    dir: c.work, ref: head, reviewer: 'fake', model: 'gpt-6-astra', prompt, wp: 'WP-R', size: 'XS',
    'review-root': `${c.base}/reviews`,
    'author-model': ['localai/qwen3-coder-30b'], by: 'claude-code', 'owner-approved-model': true, 'no-window': true,
  }, { stateRoot: c.stateRoot });
  assert.equal(reviewReq.structuredContent.error, 'foreman-operator-confirm-required', reviewReq.content[0].text);
  fs.writeFileSync(prompt, 'changed prompt\n');
  const stale = await orch(['foreman', 'pending', 'confirm', reviewReq.structuredContent.output.pending.id, '--by', 'owner', '--json'], c.env);
  assert.notEqual(stale.code, 0);
  assert.match(stale.stderr + stale.stdout, /changed after the owner request/);
});

test('restricted launch fingerprint follows the resolved handoff and a moved claim still replays', async (t) => {
  const c = makeCase('operator-pending-fingerprint');
  t.after(() => c.cleanup());
  makeRepo(c.work, { 'README.md': 'base\n' });
  const claimed = await orch(['claim', 'WP-L', '--by', 'claude-code'], c.env);
  assert.equal(claimed.code, 0, claimed.stderr + claimed.stdout);
  const absolute = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: c.handoffPath, wp: 'WP-L',
    'owner-approved-model': true, by: 'claude-code', 'no-window': true,
  }, { stateRoot: c.stateRoot });
  assert.equal(absolute.structuredContent.error, 'foreman-operator-confirm-required', absolute.content[0].text);
  const relative = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: path.relative(process.cwd(), c.handoffPath), wp: 'WP-L',
    'owner-approved-model': true, by: 'claude-code', 'no-window': true,
  }, { stateRoot: c.stateRoot });
  assert.equal(relative.structuredContent.output.pending.id, absolute.structuredContent.output.pending.id);
  const directory = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: c.work,
    'owner-approved-model': true, by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(directory.isError, true);
  assert.match(directory.content[0].text, /not a regular file/);

  const id = absolute.structuredContent.output.pending.id;
  const confirmed = await orch(['foreman', 'pending', 'confirm', id, '--by', 'owner', '--json'], c.env);
  assert.equal(confirmed.code, 0, confirmed.stderr + confirmed.stdout);
  const released = await orch(['release', 'WP-L', '--by', 'claude-code'], c.env);
  assert.equal(released.code, 0, released.stderr + released.stdout);
  const launch = () => callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: c.handoffPath, wp: 'WP-L',
    'owner-approved-model': true, by: 'claude-code', 'no-window': true,
  }, { stateRoot: c.stateRoot });
  const replay = await launch();
  assert.equal(replay.isError, false, replay.content[0].text);
  assert.match(replay.content[0].text, /already confirmed/);

  // A corrected handoff is a new request, after a confirmation and after a dismissal.
  const reclaimed = await orch(['claim', 'WP-L', '--by', 'claude-code'], c.env);
  assert.equal(reclaimed.code, 0, reclaimed.stderr + reclaimed.stdout);
  fs.writeFileSync(c.handoffPath, 'corrected after the first attempt\n');
  const corrected = await launch();
  assert.equal(corrected.structuredContent.error, 'foreman-operator-confirm-required', corrected.content[0].text);
  const correctedPending = corrected.structuredContent.output.pending;
  assert.equal(correctedPending.status, 'pending');
  assert.notEqual(correctedPending.id, id);
  const dismissed = await orch(['foreman', 'pending', 'dismiss', correctedPending.id, '--by', 'owner', '--json'], c.env);
  assert.equal(dismissed.code, 0, dismissed.stderr + dismissed.stdout);
  assert.equal((await launch()).structuredContent.output.pending.status, 'dismissed');
  fs.writeFileSync(c.handoffPath, 'corrected again after the dismissal\n');
  const third = (await launch()).structuredContent.output.pending;
  assert.equal(third.status, 'pending');
  assert.notEqual(third.id, correctedPending.id);
});

test('confirm refuses a restricted launch whose policy, directory, or review ref moved', async (t) => {
  const c = makeCase('operator-pending-bound-inputs');
  t.after(() => c.cleanup());
  const head = makeRepo(c.work, { 'README.md': 'base\n' });
  const policy = path.join(c.base, 'routing-policy.json');
  fs.writeFileSync(policy, '{"version":1}\n');
  const prepared = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: c.handoffPath,
    'routing-policy': policy, 'owner-approved-model': true, by: 'agent', 'no-window': true,
  }, { stateRoot: c.stateRoot });
  assert.equal(prepared.structuredContent.error, 'foreman-operator-confirm-required', prepared.content[0].text);
  fs.writeFileSync(policy, '{"version":2}\n');
  const stalePolicy = await orch(['foreman', 'pending', 'confirm', prepared.structuredContent.output.pending.id, '--by', 'owner', '--json'], c.env);
  assert.notEqual(stalePolicy.code, 0);
  assert.match(stalePolicy.stderr + stalePolicy.stdout, /changed after the owner request/);

  fs.writeFileSync(policy, '{"version":1}\n');
  const again = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: c.handoffPath,
    'routing-policy': policy, 'owner-approved-model': true, by: 'agent', 'no-window': true,
  }, { stateRoot: c.stateRoot });
  fs.writeFileSync(path.join(c.work, 'dirty.txt'), 'changed\n');
  const staleDir = await orch(['foreman', 'pending', 'confirm', again.structuredContent.output.pending.id, '--by', 'owner', '--json'], c.env);
  assert.notEqual(staleDir.code, 0);
  assert.match(staleDir.stderr + staleDir.stdout, /launch directory changed/);

  const prompt = path.join(c.base, 'review-prompt.txt');
  fs.writeFileSync(prompt, 'Review the recorded launch.\n');
  const claimed = await orch(['claim', 'WP-R', '--by', 'claude-code'], c.env);
  assert.equal(claimed.code, 0, claimed.stderr + claimed.stdout);
  const reviewReq = await callTool('review', {
    dir: c.work, ref: 'HEAD', reviewer: 'fake', model: 'gpt-6-astra', prompt, wp: 'WP-R', size: 'XS',
    'review-root': path.join(c.base, 'reviews'),
    'author-model': ['localai/qwen3-coder-30b'], by: 'claude-code', 'owner-approved-model': true, 'no-window': true,
  }, { stateRoot: c.stateRoot });
  assert.equal(reviewReq.structuredContent.error, 'foreman-operator-confirm-required', reviewReq.content[0].text);
  fs.writeFileSync(path.join(c.work, 'README.md'), 'moved\n');
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'add', 'README.md'], { cwd: c.work });
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'move head'], { cwd: c.work });
  const staleRef = await orch(['foreman', 'pending', 'confirm', reviewReq.structuredContent.output.pending.id, '--by', 'owner', '--json'], c.env);
  assert.notEqual(staleRef.code, 0);
  assert.match(staleRef.stderr + staleRef.stdout, /review ref changed|launch directory changed/);
  assert.equal(typeof head, 'string');
});

test('a restricted review of a run with no work package can be recorded', async (t) => {
  const c = makeCase('operator-pending-review-run');
  t.after(() => c.cleanup());
  makeRepo(c.work, { 'README.md': 'base\n' });
  const prompt = path.join(c.base, 'review-prompt.txt');
  fs.writeFileSync(prompt, 'Review the recorded launch.\n');
  const runId = '20260101-000000-dd44ee';
  const cfg = loadConfig(c.stateRoot);
  fs.mkdirSync(paths(cfg, runId).dir, { recursive: true });
  writeJsonAtomic(paths(cfg, runId).record, {
    id: runId, status: 'completed', cli: 'fake', role: 'implement',
    model_requested: 'localai/qwen3-coder-30b', model_actual: 'localai/qwen3-coder-30b',
    dir: c.work, dir_real: fs.realpathSync.native(c.work),
  });
  const reviewReq = await callTool('review', {
    run: runId, ref: 'HEAD', reviewer: 'fake', model: 'gpt-6-astra', prompt,
    'review-root': path.join(c.base, 'reviews'),
    by: 'claude-code', 'owner-approved-model': true, 'no-window': true,
  }, { stateRoot: c.stateRoot });
  assert.equal(reviewReq.structuredContent.error, 'foreman-operator-confirm-required', reviewReq.content[0].text);
});

test('a resumable restricted resume is recorded and a changed handoff is refused', async (t) => {
  const c = makeCase('operator-pending-resume');
  t.after(() => c.cleanup());
  makeRepo(c.work, { 'README.md': 'base\n' });
  const real = fs.realpathSync.native(c.work);
  const resumeId = '20260101-000000-ee55ff';
  const cfg = loadConfig(c.stateRoot);
  fs.mkdirSync(paths(cfg, resumeId).dir, { recursive: true });
  writeJsonAtomic(paths(cfg, resumeId).record, {
    id: resumeId, status: 'completed', cli: 'claude', role: 'implement',
    model_requested: 'gpt-6-astra', model_actual: 'gpt-6-astra', model_mismatch: false,
    dir: real, dir_real: real, session_verified: true, model_verified: true,
    session_observed: { provider: 'claude', id: 'sess-resume', cwd: real, evidence: null },
  });
  const prepared = await callTool('resume', {
    id: resumeId, handoff: c.handoffPath, by: 'agent', 'owner-approved-model': true,
  }, { stateRoot: c.stateRoot });
  assert.equal(prepared.structuredContent.error, 'foreman-operator-confirm-required', prepared.content[0].text);
  fs.writeFileSync(c.handoffPath, 'changed resume handoff\n');
  const stale = await orch(['foreman', 'pending', 'confirm', prepared.structuredContent.output.pending.id, '--by', 'owner', '--json'], c.env);
  assert.notEqual(stale.code, 0);
  assert.match(stale.stderr + stale.stdout, /changed after the owner request/);
});

test('a dead confirming launch that already created a run is recovered as confirmed', async (t) => {
  const c = makeCase('operator-pending-recover');
  t.after(() => c.cleanup());
  makeRepo(c.work, { 'README.md': 'base\n' });
  const prepared = await callTool('run', {
    cli: 'fake', model: 'gpt-6-astra', dir: c.work, handoff: c.handoffPath,
    'owner-approved-model': true, by: 'agent', 'no-window': true,
  }, { stateRoot: c.stateRoot });
  const id = prepared.structuredContent.output.pending.id;
  const started = new Date(Date.now() - 1000).toISOString();
  const store = Store.open(c.stateRoot);
  try {
    const rows = JSON.parse(store.kvGet('operator-pending'));
    rows[0].status = 'confirming';
    rows[0].claimedPid = 999999;
    rows[0].launchStartedAt = started;
    store.kvSet('operator-pending', JSON.stringify(rows));
  } finally {
    store.close();
  }
  const runId = '20260101-000000-ff66aa';
  const cfg = loadConfig(c.stateRoot);
  fs.mkdirSync(paths(cfg, runId).dir, { recursive: true });
  writeJsonAtomic(paths(cfg, runId).record, {
    id: runId, status: 'running', cli: 'fake', role: 'implement',
    model_requested: 'gpt-6-astra', model: 'gpt-6-astra',
    dir: c.work, created_at: new Date().toISOString(),
  });
  const again = await orch(['foreman', 'pending', 'confirm', id, '--by', 'owner', '--json'], c.env);
  assert.notEqual(again.code, 0);
  const after = Store.open(c.stateRoot);
  try {
    const row = JSON.parse(after.kvGet('operator-pending')).find((entry) => entry.id === id);
    assert.equal(row.status, 'confirmed');
    assert.equal(row.result.run, runId);
    assert.equal(listPending(after).length, 0);
  } finally {
    after.close();
  }
});
