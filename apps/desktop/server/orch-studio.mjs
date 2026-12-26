// Desktop coordinator studio: maps native host commands onto the bundled orch
// MCP/CLI. The Foreman LAN GUI is not started; these calls use the same
// command path as `orch` itself. Mutations always run as the desktop owner.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callTool } from '../../../orch/src/mcp.mjs';
import { parseArgs, runCommand } from '../../../orch/src/cli.mjs';
import { loadConfig } from '../../../orch/src/config.mjs';
import { readRun } from '../../../orch/src/store.mjs';
import { CLAIMANTS, readClaim } from '../../../orch/src/claims.mjs';
import { STUDIO_COMMANDS, STUDIO_READ_COMMANDS, STUDIO_WRITE_COMMANDS } from './studio-commands.mjs';

export { STUDIO_COMMANDS, STUDIO_READ_COMMANDS, STUDIO_WRITE_COMMANDS };
const STUDIO_COMMAND_SET = new Set(STUDIO_COMMANDS);
const STUDIO_WRITE_SET = new Set(STUDIO_WRITE_COMMANDS);

export function isStudioCommand(command) {
  return STUDIO_COMMAND_SET.has(command);
}

export function isStudioWriteCommand(command) {
  return STUDIO_WRITE_SET.has(command);
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HANDOFF_LIMIT = 64 * 1024;

function fail(message) {
  throw new Error(message);
}

function requireId(value, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!ID_RE.test(text)) fail(`${label} is required`);
  return text;
}

function requireGoalId(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 80) fail('goal id is required');
  return text;
}

function requireBoolean(value, label) {
  if (value !== true && value !== false && value != null) fail(`${label} must be a boolean`);
  return value === true;
}

const STUDIO_ARG_KEYS = {
  orch_session_brief: ['repo'],
  orch_gate_mode: ['wp'],
  orch_claims: [],
  orch_worktree_list: [],
  orch_run_list: [],
  orch_setup_status: ['session'],
  orch_setup_health: ['session', 'config'],
  orch_foreman_status: [],
  orch_foreman_attention: [],
  orch_foreman_items: ['project', 'state'],
  orch_foreman_item: ['item'],
  orch_foreman_plan_list: ['project', 'goal'],
  orch_foreman_plan_show: ['plan'],
  orch_foreman_checks: ['status', 'item', 'tier'],
  orch_foreman_projects: [],
  orch_foreman_goals: ['project'],
  orch_foreman_settings: [],
  orch_foreman_review_show: ['item'],
  orch_foreman_review_diff: ['item', 'request'],
  orch_eval_report: ['case'],
  orch_studio_overview: ['repo'],
  orch_enqueue: ['item', 'by'],
  orch_foreman_plan_submit: ['plan', 'by'],
  orch_foreman_plan_approve: ['plan', 'sha', 'by'],
  orch_foreman_plan_review: ['plan', 'head', 'approve', 'reject', 'receipt', 'reason', 'by'],
  orch_foreman_pending_list: [],
  orch_foreman_pending_confirm: ['id', 'by'],
  orch_foreman_pending_dismiss: ['id', 'by'],
  orch_foreman_plan_abandon: ['plan', 'reason', 'force', 'by'],
  orch_foreman_pause: ['by'],
  orch_foreman_unpause: ['by'],
  orch_foreman_park: ['item', 'reason', 'tag', 'by'],
  orch_foreman_requeue: ['item', 'by'],
  orch_foreman_archive: ['item', 'by'],
  orch_foreman_accept: ['item', 'note', 'by'],
  orch_foreman_verdict: ['check', 'verdict', 'reason', 'tag', 'by'],
  orch_foreman_project_add: ['id', 'repo', 'branch', 'setup', 'setupTimeout', 'by'],
  orch_foreman_project_pause: ['id', 'by'],
  orch_foreman_project_resume: ['id', 'by'],
  orch_foreman_goal_approve: ['id', 'project', 'text', 'by'],
  orch_foreman_goal_retire: ['id', 'project', 'text', 'by'],
  orch_foreman_goal_close: ['id', 'project', 'by'],
  orch_foreman_review_start: ['item', 'request', 'by'],
  orch_foreman_review_validate: ['item', 'request', 'by'],
  orch_foreman_review_skip_advice: ['item', 'request', 'by'],
  orch_foreman_review_override_pass: ['item', 'request', 'by'],
  orch_foreman_review_override_changes: ['item', 'request', 'by'],
  orch_resume: ['runId', 'handoffText', 'by', 'quotaPurpose', 'ownerApprovedModel'],
};

function cliOption(name, value) {
  const text = String(value);
  return text.startsWith('--') ? [`--${name}=${text}`] : [`--${name}`, text];
}

function optionalText(value, limit = 2000) {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string') fail('text arguments must be strings');
  if (value.length > limit) fail('text argument is too long');
  return value;
}

function jsonArg(value, label) {
  if (typeof value === 'string') {
    if (!value.trim()) fail(`${label} is required`);
    if (value.length > 256 * 1024) fail(`${label} is too long`);
    return value;
  }
  if (value && typeof value === 'object') {
    const text = JSON.stringify(value);
    if (text.length > 256 * 1024) fail(`${label} is too long`);
    return text;
  }
  fail(`${label} is required`);
}

function requestArg(value) {
  return jsonArg(value, 'request');
}

let viewerDepth = 0;
let viewerPrevious;

async function withViewerNone(task) {
  if (viewerDepth === 0) {
    viewerPrevious = process.env.ORCH_VIEWER;
    process.env.ORCH_VIEWER = 'none';
  }
  viewerDepth += 1;
  try {
    return await task();
  } finally {
    viewerDepth -= 1;
    if (viewerDepth === 0) {
      if (viewerPrevious === undefined) delete process.env.ORCH_VIEWER;
      else process.env.ORCH_VIEWER = viewerPrevious;
    }
  }
}

async function execOrchTool(toolName, args = {}) {
  return withViewerNone(async () => {
    const res = await callTool(toolName, args);
    return {
      ok: !res.isError && res.structuredContent?.exit_code === 0,
      exitCode: res.structuredContent?.exit_code ?? (res.isError ? 2 : 0),
      output: res.structuredContent?.output ?? null,
      text: res.content?.map((c) => c.text).join('\n') || '',
      error: res.structuredContent?.error || null,
    };
  });
}

async function execOrchCli(cmd, argvList) {
  return withViewerNone(async () => {
    const lines = [];
    const io = { log: (s) => lines.push(String(s)) };
    try {
      const end = argvList.indexOf('--');
      const parsed = parseArgs(end >= 0 ? [...argvList.slice(0, end), '--json', ...argvList.slice(end)] : [...argvList, '--json']);
      const res = await runCommand(cmd, parsed, io);
      const text = lines.join('\n');
      let output = null;
      try { output = JSON.parse(text); } catch { output = null; }
      return {
        ok: (res?.exitCode ?? 0) === 0,
        exitCode: res?.exitCode ?? 0,
        output,
        text,
      };
    } catch (e) {
      return {
        ok: false,
        exitCode: 2,
        output: null,
        text: e.message || String(e),
        error: e.code || 'orch-error',
      };
    }
  });
}

async function settle(label, task) {
  try {
    return { label, ...(await task) };
  } catch (err) {
    return { label, ok: false, exitCode: 2, output: null, text: err?.message ?? String(err) };
  }
}

function resumeHolder(runId, requested) {
  if (requested != null && requested !== '') {
    const by = String(requested);
    if (!CLAIMANTS.includes(by)) fail('by must be a claim identity');
    return by;
  }
  const cfg = loadConfig(null);
  const run = readRun(cfg, runId);
  if (!run?.wp) return null;
  const claim = readClaim(cfg, run.wp);
  const holder = claim?.state === 'ok' ? claim.value?.by : null;
  if (!holder || !CLAIMANTS.includes(holder)) fail(`resume needs the claim holder for ${run.wp}`);
  return holder;
}

function writeHandoff(text) {
  const body = optionalText(text, HANDOFF_LIMIT);
  if (!body) fail('handoff text is required');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cho-resume-'));
  const file = path.join(dir, 'handoff.md');
  fs.writeFileSync(file, body, 'utf8');
  return { dir, file };
}

export async function handleStudioCommand(command, rawArgs = {}) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const allowed = STUDIO_ARG_KEYS[command];
  if (allowed) {
    const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
    if (unknown.length) fail(`unknown studio argument: ${unknown[0]}`);
  }
  switch (command) {
    case 'orch_session_brief':
      return execOrchTool('session_brief', args.repo ? { repo: String(args.repo) } : {});
    case 'orch_gate_mode':
      return execOrchTool('gate_mode', { wp: requireId(args.wp, 'wp') });
    case 'orch_claims':
      return execOrchTool('claims', {});
    case 'orch_worktree_list':
      return execOrchTool('worktree_list', {});
    case 'orch_run_list':
      return execOrchCli('list', []);
    case 'orch_setup_status':
      if (typeof args.session !== 'string' || !args.session.trim()) fail('setup session path is required');
      return execOrchCli('setup', ['status', '--session', args.session]);
    case 'orch_setup_health':
      if (typeof args.session !== 'string' || !args.session.trim()) fail('setup session path is required');
      if (typeof args.config !== 'string' || !args.config.trim()) fail('setup config path is required');
      return execOrchCli('setup', ['health', '--session', args.session, '--config', args.config]);
    case 'orch_foreman_status':
      return execOrchTool('foreman_status', {});
    case 'orch_foreman_attention':
      return execOrchCli('foreman', ['attention']);
    case 'orch_foreman_items':
      return execOrchTool('foreman_items', {
        ...(args.project ? { project: requireId(args.project, 'project') } : {}),
        ...(args.state ? { state: String(args.state) } : {}),
      });
    case 'orch_foreman_item':
      return execOrchCli('foreman', ['item', requireId(args.item, 'item')]);
    case 'orch_foreman_plan_list':
      return execOrchTool('foreman_plan_list', {
        ...(args.project ? { project: requireId(args.project, 'project') } : {}),
        ...(args.goal ? { goal: requireGoalId(args.goal) } : {}),
      });
    case 'orch_foreman_plan_show':
      return execOrchTool('foreman_plan_show', { plan: requireId(args.plan, 'plan') });
    case 'orch_foreman_checks':
      return execOrchCli('foreman', [
        'checks',
        ...(args.status ? ['--status', String(args.status)] : []),
        ...(args.item ? ['--item', requireId(args.item, 'item')] : []),
        ...(args.tier ? ['--tier', String(args.tier)] : []),
      ]);
    case 'orch_foreman_projects':
      return execOrchCli('foreman', ['project', 'list']);
    case 'orch_foreman_goals':
      return execOrchCli('foreman', ['goal', 'list', ...(args.project ? ['--project', requireId(args.project, 'project')] : [])]);
    case 'orch_foreman_settings':
      return execOrchTool('foreman_settings', {});
    case 'orch_foreman_review_show':
      return execOrchTool('foreman_review_show', { item: requireId(args.item, 'item') });
    case 'orch_foreman_review_diff':
      return execOrchTool('foreman_review_diff', { item: requireId(args.item, 'item'), request: requestArg(args.request) });
    case 'orch_eval_report':
      return execOrchCli('eval', ['report', ...(args.case ? ['--case', requireId(args.case, 'case')] : [])]);
    case 'orch_studio_overview': {
      const repo = typeof args.repo === 'string' && args.repo.trim() ? args.repo : undefined;
      const parts = await Promise.all([
        settle('brief', execOrchTool('session_brief', repo ? { repo } : {})),
        settle('foreman', execOrchTool('foreman_status', {})),
        settle('attention', execOrchCli('foreman', ['attention'])),
        settle('items', execOrchTool('foreman_items', {})),
        settle('plans', execOrchTool('foreman_plan_list', {})),
        settle('claims', execOrchTool('claims', {})),
        settle('worktrees', execOrchTool('worktree_list', {})),
        settle('runs', execOrchCli('list', [])),
        settle('projects', execOrchCli('foreman', ['project', 'list'])),
        settle('goals', execOrchCli('foreman', ['goal', 'list'])),
        settle('settings', execOrchTool('foreman_settings', {})),
        settle('usage', execOrchTool('usage', {})),
        settle('quota', execOrchTool('quota', {})),
      ]);
      const snapshot = Object.fromEntries(parts.map((part) => [part.label, part]));
      const failed = parts.filter((part) => part.ok === false);
      return {
        ok: failed.length === 0,
        exitCode: failed.length === 0 ? 0 : 2,
        output: snapshot,
        text: failed.length === 0 ? 'studio overview' : `studio overview failed: ${failed.map((part) => part.label).join(', ')}`,
      };
    }
    case 'orch_enqueue':
      return execOrchTool('enqueue', { item: jsonArg(args.item, 'item'), by: 'owner' });
    case 'orch_foreman_plan_submit':
      return execOrchTool('foreman_plan_submit', { plan: jsonArg(args.plan, 'plan'), by: 'owner' });
    case 'orch_foreman_plan_approve':
      return execOrchCli('foreman', ['plan', 'approve', requireId(args.plan, 'plan'), '--sha', requireId(args.sha, 'sha'), '--by', 'owner']);
    case 'orch_foreman_plan_review': {
      const approve = requireBoolean(args.approve, 'approve');
      const reject = requireBoolean(args.reject, 'reject');
      if (approve === reject) fail('plan review needs approve or reject');
      return execOrchCli('foreman', [
        'plan', 'review', requireId(args.plan, 'plan'),
        '--head', requireId(args.head, 'head'),
        ...(approve ? ['--approve', '--receipt', requireId(args.receipt, 'receipt')] : ['--reject', ...cliOption('reason', optionalText(args.reason) || 'rejected from CHO Desktop')]),
        '--by', 'owner',
      ]);
    }
    case 'orch_foreman_pending_list':
      return execOrchCli('foreman', ['pending', 'list']);
    case 'orch_foreman_pending_confirm':
      return execOrchCli('foreman', ['pending', 'confirm', requireId(args.id, 'id'), '--by', 'owner']);
    case 'orch_foreman_pending_dismiss':
      return execOrchCli('foreman', ['pending', 'dismiss', requireId(args.id, 'id'), '--by', 'owner']);
    case 'orch_foreman_plan_abandon':
      return execOrchCli('foreman', [
        'plan', 'abandon', requireId(args.plan, 'plan'),
        ...(optionalText(args.reason) ? cliOption('reason', optionalText(args.reason)) : []),
        ...(requireBoolean(args.force, 'force') ? ['--force'] : []),
        '--by', 'owner',
      ]);
    case 'orch_foreman_pause':
      return execOrchCli('foreman', ['pause', '--by', 'owner']);
    case 'orch_foreman_unpause':
      return execOrchCli('foreman', ['resume', '--by', 'owner']);
    case 'orch_foreman_park':
      return execOrchCli('foreman', ['park', requireId(args.item, 'item'), ...cliOption('reason', optionalText(args.reason) || 'parked from CHO Desktop'), ...(args.tag ? cliOption('tag', args.tag) : []), '--by', 'owner']);
    case 'orch_foreman_requeue':
      return execOrchCli('foreman', ['requeue', requireId(args.item, 'item'), '--by', 'owner']);
    case 'orch_foreman_archive':
      return execOrchCli('foreman', ['archive', requireId(args.item, 'item'), '--by', 'owner']);
    case 'orch_foreman_accept':
      return execOrchTool('foreman_accept', {
        item: requireId(args.item, 'item'),
        ...(optionalText(args.note) ? { note: optionalText(args.note) } : {}),
        by: 'owner',
      });
    case 'orch_foreman_verdict':
      return execOrchTool('foreman_verdict', {
        check: String(args.check),
        verdict: String(args.verdict || ''),
        reason: optionalText(args.reason) || 'answered from CHO Desktop',
        ...(args.tag ? { tag: String(args.tag) } : {}),
        by: 'owner',
      });
    case 'orch_foreman_project_add':
      if (typeof args.repo !== 'string' || !args.repo.trim()) fail('project repo path is required');
      return execOrchCli('foreman', [
        'project', 'add',
        '--id', requireId(args.id, 'id'),
        '--repo', args.repo,
        ...(args.branch ? ['--branch', String(args.branch)] : []),
        ...(args.setup ? ['--setup', String(args.setup)] : []),
        ...(args.setupTimeout ? ['--setup-timeout', String(args.setupTimeout)] : []),
        '--by', 'owner',
      ]);
    case 'orch_foreman_project_pause':
      return execOrchCli('foreman', ['project', 'pause', requireId(args.id, 'id'), '--by', 'owner']);
    case 'orch_foreman_project_resume':
      return execOrchCli('foreman', ['project', 'resume', requireId(args.id, 'id'), '--by', 'owner']);
    case 'orch_foreman_goal_approve':
      return execOrchCli('foreman', ['goal', 'approve', '--project', requireId(args.project, 'project'), ...(optionalText(args.text) ? cliOption('text', optionalText(args.text)) : []), '--by', 'owner', '--', requireGoalId(args.id)]);
    case 'orch_foreman_goal_retire':
      return execOrchCli('foreman', ['goal', 'retire', '--project', requireId(args.project, 'project'), ...(optionalText(args.text) ? cliOption('text', optionalText(args.text)) : []), '--by', 'owner', '--', requireGoalId(args.id)]);
    case 'orch_foreman_goal_close':
      return execOrchCli('foreman', ['goal', 'close', '--project', requireId(args.project, 'project'), '--by', 'owner', '--', requireGoalId(args.id)]);
    case 'orch_foreman_review_start':
      return execOrchTool('foreman_review_start', { item: requireId(args.item, 'item'), request: requestArg(args.request), by: 'owner' });
    case 'orch_foreman_review_validate':
      return execOrchTool('foreman_review_validate', { item: requireId(args.item, 'item'), request: requestArg(args.request), by: 'owner' });
    case 'orch_foreman_review_skip_advice':
      return execOrchTool('foreman_review_skip_advice', { item: requireId(args.item, 'item'), request: requestArg(args.request), by: 'owner' });
    case 'orch_foreman_review_override_pass':
      return execOrchCli('foreman', ['review', 'override-pass', requireId(args.item, 'item'), '--request', requestArg(args.request), '--by', 'owner']);
    case 'orch_foreman_review_override_changes':
      return execOrchCli('foreman', ['review', 'override-changes', requireId(args.item, 'item'), '--request', requestArg(args.request), '--by', 'owner']);
    case 'orch_resume': {
      const runId = requireId(args.runId, 'runId');
      const by = resumeHolder(runId, args.by);
      const written = writeHandoff(args.handoffText);
      try {
        return await execOrchCli('resume', [
          runId,
          '--handoff', written.file,
          ...(by ? ['--by', by] : []),
          ...(args.quotaPurpose ? ['--quota-purpose', String(args.quotaPurpose)] : []),
          ...(args.ownerApprovedModel === true ? ['--owner-approved-model'] : []),
        ]);
      } finally {
        fs.rmSync(written.dir, { recursive: true, force: true });
      }
    }
    default:
      throw new Error(`Unknown studio command: ${command}`);
  }
}
