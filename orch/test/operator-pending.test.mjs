import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCase, orch } from './helpers.mjs';
import { makeRepo } from './wf-helpers.mjs';
import { fixtureTask } from './foreman-fixtures.mjs';
import { callTool } from '../src/mcp.mjs';
import { Store } from '../src/foreman/store.mjs';
import { listPending } from '../src/foreman/operator-pending.mjs';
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
  assert.equal(prepared.structuredContent.error, 'foreman-operator-confirm-required');
  const id = prepared.structuredContent.output.pending.id;
  const confirmed = await orch(['foreman', 'pending', 'confirm', id, '--by', 'owner', '--json'], c.env);
  assert.notEqual(confirmed.code, 0);
  const after = Store.open(c.stateRoot);
  try {
    const pending = listPending(after);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].request.kind, 'override-pass');
    assert.equal(pending[0].status, 'pending');
  } finally {
    after.close();
  }
});
