import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCase, orch } from './helpers.mjs';
import { callTool } from '../src/mcp.mjs';
import { Store } from '../src/foreman/store.mjs';
import { listPending } from '../src/foreman/operator-pending.mjs';

test('MCP plan review waits for owner confirmation and does not change the plan', async (t) => {
  const c = makeCase('operator-pending-plan');
  t.after(() => c.cleanup());
  const prepared = await callTool('foreman_plan_review', {
    plan: 'alpha-plan-0001',
    approve: true,
    head: 'a'.repeat(40),
    receipt: 'b'.repeat(64),
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(prepared.isError, true);
  assert.equal(prepared.structuredContent.error, 'foreman-operator-confirm-required');
  const id = prepared.structuredContent.output.pending.id;
  assert.match(id, /^op-[0-9a-f]+$/);

  const again = await callTool('foreman_plan_review', {
    plan: 'alpha-plan-0001',
    approve: true,
    head: 'a'.repeat(40),
    receipt: 'b'.repeat(64),
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(again.structuredContent.output.pending.id, id);

  const listed = await orch(['foreman', 'pending', 'list', '--json'], c.env);
  assert.equal(listed.code, 0, listed.stderr);
  const body = JSON.parse(listed.stdout);
  assert.equal(body.pending.length, 1);
  assert.equal(body.pending[0].id, id);
  assert.equal(body.pending[0].requestedBy, 'agent');

  const failed = await orch(['foreman', 'pending', 'confirm', id, '--by', 'owner', '--json'], c.env);
  assert.notEqual(failed.code, 0);
  const store = Store.open(c.stateRoot);
  try {
    assert.equal(listPending(store).length, 1);
  } finally {
    store.close();
  }

  const dismissed = await orch(['foreman', 'pending', 'dismiss', id, '--by', 'owner', '--json'], c.env);
  assert.equal(dismissed.code, 0, dismissed.stderr + dismissed.stdout);
  const after = await orch(['foreman', 'pending', 'list', '--json'], c.env);
  assert.equal(JSON.parse(after.stdout).pending.length, 0);
});

test('MCP review override is recorded and not applied', async (t) => {
  const c = makeCase('operator-pending-override');
  t.after(() => c.cleanup());
  const prepared = await callTool('foreman_review_override_pass', {
    item: 'alpha-0001',
    request: JSON.stringify({ version: { round: 1, snapshot: 'a'.repeat(40) }, reason: 'owner asked' }),
    by: 'agent',
  }, { stateRoot: c.stateRoot });
  assert.equal(prepared.structuredContent.error, 'foreman-operator-confirm-required');
  const store = Store.open(c.stateRoot);
  try {
    const pending = listPending(store);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].request.kind, 'override-pass');
    assert.equal(pending[0].request.item, 'alpha-0001');
  } finally {
    store.close();
  }
});
