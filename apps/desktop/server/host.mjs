// CHO-desktop persistent native host: v1 NDJSON frames in, exactly one
// result/error frame per request out, diagnostics on `error`. Sender rule for
// this connection only: requestIds are r<N> with N a strictly increasing u64;
// only the high-water mark is kept. Undecodable input ends the host
// fail-closed instead of fabricating a correlation.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PROTOCOL_VERSION, MAX_FRAME_BYTES, encodeFrame, decodeFrame } from './protocol.mjs';
import { integrateAssociationWorktree } from './delegation-integrate.mjs';
import {
  deriveGateInspection,
  deriveReviewInspection,
  deriveRunInspection,
} from './delegation-integrate-evidence.mjs';
import {
  admitOrchRunArgs,
  admitOrchWorktreeCreateArgs,
  stripPrivilegedOrchFlags,
} from './delegation-admit.mjs';

const execFileAsync = promisify(execFile);

/**
 * Resolve a repository-relative file reference under an owned project root.
 * Read-only — never opens an editor or mutates Git.
 */
function resolveProjectPath(args) {
  const repoPath = typeof args?.repoPath === 'string' ? args.repoPath : null;
  const relPath = typeof args?.path === 'string' ? args.path : null;
  if (!repoPath || !relPath) throw new Error('project_resolve_path requires repoPath and path');
  if (relPath.includes('\0') || relPath.length > 1024) throw new Error('path is invalid');
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').includes('..')) {
    throw new Error('path must be repository-relative without .. segments');
  }
  const repoRoot = path.resolve(repoPath);
  const resolved = path.resolve(repoRoot, normalized);
  const rel = path.relative(repoRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('resolved path is outside the repository');
  }
  return {
    repoPath: repoRoot,
    path: rel.replace(/\\/g, '/'),
    absolutePath: resolved,
    exists: fs.existsSync(resolved),
    readOnly: true,
  };
}

/**
 * Read-only changed-file / unified-diff surface for an owned association.
 * Display only — never mutates Git, accepts, integrates or cleans up.
 */
async function readAssociationWorktreeDiff(store, args) {
  const associationId = typeof args?.id === 'string' ? args.id : null;
  if (!associationId) throw new Error('delegation_worktree_diff requires id');
  const association = store.get(associationId);
  if (!association) throw new Error('association not found');
  const worktreePath = association.worktreePath;
  if (typeof worktreePath !== 'string' || worktreePath.length === 0) {
    throw new Error('association has no worktree path yet');
  }
  const resolved = path.resolve(worktreePath);
  if (!fs.existsSync(resolved)) throw new Error('worktree path does not exist');
  const repoRoot = path.resolve(association.repoPath);
  const rel = path.relative(repoRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('worktree path is outside the associated repository');
  }
  async function git(cwd, gitArgs) {
    try {
      const { stdout } = await execFileAsync('git', gitArgs, {
        cwd,
        encoding: 'utf8',
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
      return stdout;
    } catch (err) {
      const stderr = err && typeof err === 'object' ? err.stderr : '';
      throw new Error(`git ${gitArgs[0]} failed: ${String(stderr || err?.message || err).slice(0, 400)}`);
    }
  }
  // Prefer committed worker changes vs the integration baseline (merge-base with
  // the current repo HEAD). Fall back to worktree dirty status when needed.
  const branch = await git(resolved, ['rev-parse', '--abbrev-ref', 'HEAD']);
  let baseline = null;
  try {
    baseline = (await git(repoRoot, ['merge-base', 'HEAD', branch])).trim();
  } catch {
    baseline = null;
  }
  let files = [];
  let patch = null;
  const focus = typeof args.path === 'string' && args.path.length > 0 && args.path.length <= 1024
    ? args.path.replace(/\\/g, '/')
    : null;
  if (focus && (focus.includes('..') || path.isAbsolute(focus))) {
    throw new Error('diff path must be repository-relative');
  }
  function parsePorcelain(statusOut) {
    return statusOut
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0)
      .map((line) => {
        const status = line.slice(0, 2);
        const filePath = line.slice(3).replace(/\\/g, '/');
        return { status, path: filePath, dirty: true };
      })
      .filter((entry) => entry.path);
  }

  let dirtyFiles = [];
  let dirtyPatch = null;
  const statusOut = await git(resolved, ['status', '--porcelain', '--untracked-files=all']);
  dirtyFiles = parsePorcelain(statusOut).slice(0, 200);
  if (focus) {
    try {
      const raw = await git(resolved, ['diff', '--no-ext-diff', '--', focus]);
      const untracked = dirtyFiles.some((f) => f.path === focus && f.status.includes('?'));
      dirtyPatch = raw.length > 0
        ? (raw.length > 200_000 ? `${raw.slice(0, 200_000)}\n... truncated` : raw)
        : (untracked ? `(untracked) ${focus}\n` : null);
    } catch {
      dirtyPatch = null;
    }
  } else if (dirtyFiles.length > 0) {
    try {
      const raw = await git(resolved, ['diff', '--no-ext-diff']);
      dirtyPatch = raw.length > 200_000 ? `${raw.slice(0, 200_000)}\n... truncated` : raw;
    } catch {
      dirtyPatch = null;
    }
  }

  if (baseline) {
    const nameStatus = await git(repoRoot, [
      'diff', '--name-status', '--no-ext-diff', `${baseline}...${branch}`,
    ]);
    files = nameStatus
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0)
      .map((line) => {
        const parts = line.split(/\t/);
        return { status: parts[0] || 'M', path: (parts[parts.length - 1] || '').replace(/\\/g, '/'), dirty: false };
      })
      .filter((entry) => entry.path)
      .slice(0, 200);
    // Overlay in-progress dirty/untracked worktree paths not already listed.
    const seen = new Set(files.map((f) => f.path));
    for (const dirty of dirtyFiles) {
      if (!seen.has(dirty.path)) {
        files.push(dirty);
        seen.add(dirty.path);
      } else {
        const idx = files.findIndex((f) => f.path === dirty.path);
        if (idx >= 0) files[idx] = { ...files[idx], dirty: true, worktreeStatus: dirty.status };
      }
    }
    files = files.slice(0, 200);
    if (focus) {
      const raw = await git(repoRoot, [
        'diff', '--no-ext-diff', `${baseline}...${branch}`, '--', focus,
      ]);
      const committed = raw.length > 200_000 ? `${raw.slice(0, 200_000)}\n... truncated` : raw;
      patch = [committed, dirtyPatch].filter((p) => typeof p === 'string' && p.length > 0).join('\n') || null;
    } else if (files.length > 0) {
      const raw = await git(repoRoot, [
        'diff', '--no-ext-diff', `${baseline}...${branch}`,
      ]);
      const committed = raw.length > 200_000 ? `${raw.slice(0, 200_000)}\n... truncated` : raw;
      patch = [committed, dirtyPatch].filter((p) => typeof p === 'string' && p.length > 0).join('\n') || null;
    }
  } else {
    files = dirtyFiles;
    patch = dirtyPatch;
  }
  return {
    associationId,
    worktreePath: resolved,
    repoPath: repoRoot,
    branch,
    baseline,
    files,
    dirtyCount: dirtyFiles.length,
    path: focus,
    patch,
    readOnly: true,
  };
}

function resolveSessionDatabasePath(explicit) {
  if (typeof explicit === 'string' && explicit.length > 0) return explicit;
  if (typeof process.env.CHO_SESSION_DB === 'string' && process.env.CHO_SESSION_DB.length > 0) {
    return process.env.CHO_SESSION_DB;
  }
  const dir = path.join(os.homedir(), '.cho-desktop');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* openSessionStore will surface path errors */ }
  return path.join(dir, 'sessions.sqlite3');
}

// Fixed native-chat slice. These never reach the browser bridge dispatcher;
// they are handled by the lazily created native-chat service below.
const NATIVE_COMMANDS = new Set([
  'native_chat_validate_project',
  'native_chat_prepare_project',
  'direct_chat_send',
  'native_chat_poll',
  'native_chat_respond',
  'native_chat_answer',
  'direct_chat_cancel',
  'native_chat_close',
    'native_chat_forget_session',
  'native_chat_list_conversations',
  'native_chat_hydrate_conversation',
  'native_chat_save_draft',
  'native_chat_get_draft',
  'native_chat_list_draft_conflicts',
  'native_chat_resolve_draft_conflict',
  'native_chat_rename_conversation',
  'native_chat_archive_conversation',
  'native_chat_export_conversation',
  'native_chat_import_transcript',
  'native_chat_acknowledge_stranded',
]);
const ORCH_COMMANDS = [
  'orch_dashboard',
  'orch_claim',
  'orch_release',
  'orch_worktree_create',
  'orch_pick',
  'orch_run',
  'orch_run_detail',
  'orch_cancel',
  'orch_scope',
  'orch_review',
  'orch_review_evidence',
  'orch_review_finish',
  'orch_gate_status',
  'orch_gate_record',
  'orch_record',
  'orch_cleanup',
  'orch_finish',
  'orch_adopt',
  'orch_usage',
  'orch_quota',
  'orch_session_brief',
  'orch_gate_mode',
  'orch_claims',
  'orch_worktree_list',
  'orch_run_list',
  'orch_setup_status',
  'orch_setup_health',
  'orch_foreman_status',
  'orch_foreman_attention',
  'orch_foreman_items',
  'orch_foreman_item',
  'orch_foreman_plan_list',
  'orch_foreman_plan_show',
  'orch_foreman_checks',
  'orch_foreman_projects',
  'orch_foreman_goals',
  'orch_foreman_settings',
  'orch_foreman_review_show',
  'orch_foreman_review_diff',
  'orch_studio_overview',
  'orch_eval_report',
  'orch_enqueue',
  'orch_foreman_plan_submit',
  'orch_foreman_plan_approve',
  'orch_foreman_plan_review',
  'orch_foreman_plan_abandon',
  'orch_foreman_pause',
  'orch_foreman_unpause',
  'orch_foreman_park',
  'orch_foreman_requeue',
  'orch_foreman_archive',
  'orch_foreman_accept',
  'orch_foreman_verdict',
  'orch_foreman_project_add',
  'orch_foreman_project_pause',
  'orch_foreman_project_resume',
  'orch_foreman_goal_approve',
  'orch_foreman_goal_retire',
  'orch_foreman_goal_close',
  'orch_foreman_review_start',
  'orch_foreman_review_validate',
  'orch_foreman_review_skip_advice',
  'orch_foreman_review_override_pass',
  'orch_foreman_review_override_changes',
  'orch_resume',
];
const STUDIO_WRITE_COMMANDS = new Set([
  'orch_enqueue',
  'orch_foreman_plan_submit',
  'orch_foreman_plan_approve',
  'orch_foreman_plan_review',
  'orch_foreman_plan_abandon',
  'orch_foreman_pause',
  'orch_foreman_unpause',
  'orch_foreman_park',
  'orch_foreman_requeue',
  'orch_foreman_archive',
  'orch_foreman_accept',
  'orch_foreman_verdict',
  'orch_foreman_project_add',
  'orch_foreman_project_pause',
  'orch_foreman_project_resume',
  'orch_foreman_goal_approve',
  'orch_foreman_goal_retire',
  'orch_foreman_goal_close',
  'orch_foreman_review_start',
  'orch_foreman_review_validate',
  'orch_foreman_review_skip_advice',
  'orch_foreman_review_override_pass',
  'orch_foreman_review_override_changes',
  'orch_resume',
]);
const DELEGATION_COMMANDS = new Set([
  'delegation_list',
  'delegation_upsert',
  'delegation_set_disposition',
  'delegation_worktree_diff',
  'delegation_integrate',
  'delegation_adopt',
  'delegation_abandon',
  'project_resolve_path',
]);
const ALLOWED_COMMANDS = new Set([
  'ping',
  'shutdown',
  'discover_harnesses',
  ...ORCH_COMMANDS,
  ...NATIVE_COMMANDS,
  ...DELEGATION_COMMANDS,
]);
// Bound for closing the lazily created native-chat service on shutdown, EOF,
// output faults and owner-fatal paths. Keeps the serial shutdown exchange
// inside the Rust per-phase deadline; a close that exceeds it is reported
// explicitly and the Rust job owner remains the termination fallback.
const NATIVE_CLOSE_TIMEOUT_MS = 1000;
const SENDER_ID_RE = /^r(0|[1-9][0-9]*)$/;
const U64_MAX = (1n << 64n) - 1n;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const EMPTY = Buffer.alloc(0);

function parseSenderId(requestId) {
  const match = typeof requestId === 'string' ? SENDER_ID_RE.exec(requestId) : null;
  if (!match) return null;
  let num;
  try { num = BigInt(match[1]); } catch { return null; }
  return num <= U64_MAX ? num : null;
}

export async function runHost(options = {}) {
  const { input = process.stdin, output = process.stdout, error = process.stderr,
    generation = crypto.randomUUID(), dispatch, serviceFactory, openClient, onFatal,
    databasePath, delegationFilePath } = options ?? {};
  const sessionDatabasePath = resolveSessionDatabasePath(databasePath);
  const dispatchFn = dispatch
    ?? ((command, args) => import('./bridge.mjs').then((mod) => mod.handleBridgeCommand(command, args)));
  let delegationStore = null;
  async function getDelegationStore() {
    if (delegationStore) return delegationStore;
    const mod = await import('./delegation-associations.mjs');
    delegationStore = mod.createDelegationAssociations({ filePath: delegationFilePath });
    return delegationStore;
  }

  return new Promise((resolve) => {
    let done = false;
    let eof = false;
    let highWater = 0n;
    let carry = Buffer.alloc(0); // bytes of the frame in progress, never a full frame
    let pending = Buffer.alloc(0); // held chunk; unconsumed bytes start at `cursor`
    let cursor = 0;
    let pumping = false;
    const drainWaiters = new Set();
    const has = (stream, name) => typeof stream?.[name] === 'function';

    const diagnose = (message) => { try { error.write(`host: ${message}\n`); } catch { /* stderr gone; still terminate */ } };
    // Lazily created native-chat service singleton. Nothing starts at ready,
    // discovery or ping: the module is imported and the service is created
    // only when the first native command arrives. `serviceFactory` injects
    // fake services for lifecycle tests; production lazily imports
    // ./native-chat.mjs, which the host never synthesizes when absent.
    let nativeService = null;
    let nativeServicePromise = null;
    let nativeClosePromise = null;
    function closeNative(reason) {
      if (!nativeClosePromise) {
        nativeClosePromise = (async () => {
          if (!nativeServicePromise && !nativeService) return;
          let service = nativeService;
          if (!service) {
            try { service = await nativeServicePromise; }
            catch { return; } // never became available; nothing to close
          }
          if (!service || typeof service.close !== 'function') return;
          let timer;
          const gate = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out after ${NATIVE_CLOSE_TIMEOUT_MS}ms`)), NATIVE_CLOSE_TIMEOUT_MS);
          });
          try { await Promise.race([service.close(), gate]); }
          catch (err) { diagnose(`native chat service close failed (${reason}): ${err?.message ?? err}`); }
          finally { clearTimeout(timer); }
        })();
      }
      return nativeClosePromise;
    }
    async function getNativeService() {
      if (nativeService) return nativeService;
      if (!nativeServicePromise) {
        const factory = serviceFactory ?? (async (ctx) => {
          const mod = await import('./native-chat.mjs');
          return mod.createNativeChatService(ctx);
        });
        nativeServicePromise = Promise.resolve()
          .then(() => factory({
            generation,
            onFatal: ownerFatal,
            openClient,
            // Enable CHO-03 dual-write for Codex native chat. Injected
            // serviceFactory tests that omit databasePath stay mailbox-only.
            ...(serviceFactory ? {} : { databasePath: sessionDatabasePath }),
          }))
          .then(
            (service) => { nativeService = service; return service; },
            (err) => { nativeServicePromise = null; throw err; },
          );
      }
      return nativeServicePromise;
    }
    // Owner-fatal path: the service lost its producer or reached unknown
    // state, so this host can no longer serve anything. Notify the injected
    // owner callback when present — the real entry point exits nonzero and
    // closes stdout there so Rust sees EOF and its poisoned Job terminates
    // the whole tree — then settle the host (which closes the service).
    async function ownerFatal(reason) {
      if (done) return;
      diagnose(`native chat fatal: ${reason ?? 'unknown failure'}`);
      if (typeof onFatal === 'function') {
        try { await onFatal(reason); }
        catch (err) { diagnose(`fatal callback failed: ${err?.message ?? err}`); }
      }
      finish();
    }
    const detach = () => {
      for (const cancel of [...drainWaiters]) { drainWaiters.delete(cancel); try { cancel(); } catch { /* settling */ } }
      if (has(input, 'removeListener')) {
        input.removeListener('data', onData);
        input.removeListener('end', onEof);
        input.removeListener('close', onEof);
        input.removeListener('error', onInputError);
      }
      if (has(output, 'removeListener')) {
        output.removeListener('error', onOutputError);
        output.removeListener('close', onOutputClose);
      }
      if (has(input, 'pause')) { try { input.pause(); } catch { /* best effort */ } }
    };
    // Every settle path funnels through here, so normal shutdown, EOF and
    // output faults also close an active native service (bounded). A cleanup
    // failure is diagnosed explicitly; the Rust job owner stays the fallback.
    const finish = () => {
      if (done) return;
      done = true;
      detach();
      void closeNative('stop').then(() => resolve(), () => resolve());
    };
    const fail = (message) => { if (!done) diagnose(message); finish(); };
    const onOutputError = (err) => fail(`output error: ${err?.message ?? err}`);
    const onOutputClose = () => fail('output closed');
    if (has(output, 'on')) { output.on('error', onOutputError); output.on('close', onOutputClose); }

    function writeFrame(frame) {
      return new Promise((settled) => {
        if (done) { settled(false); return; }
        let ok;
        try { ok = output.write(frame); } catch (err) { diagnose(`output write threw: ${err?.message ?? err}`); settled(false); return; }
        if (ok !== false) { settled(true); return; }
        const cleanup = () => {
          drainWaiters.delete(cancel);
          output.removeListener('drain', onDrain);
          output.removeListener('error', onErr);
          output.removeListener('close', onClose);
        };
        const cancel = () => { cleanup(); settled(false); };
        const onDrain = () => { cleanup(); settled(true); };
        const onErr = () => { cleanup(); settled(false); };
        const onClose = () => { cleanup(); settled(false); };
        drainWaiters.add(cancel);
        output.once('drain', onDrain);
        output.once('error', onErr);
        output.once('close', onClose);
      });
    }

    async function sendResult(requestId, result) {
      if (done) return;
      let frame;
      try { frame = encodeFrame({ v: 1, type: 'result', requestId, generation, result }); }
      catch (err) { await sendError(requestId, 'COMMAND_FAILED', `unencodable result: ${err?.message ?? err}`); return; }
      if (!(await writeFrame(frame))) finish();
    }

    async function sendError(requestId, code, message) {
      if (done) return;
      let frame;
      try { frame = encodeFrame({ v: 1, type: 'error', requestId, generation, error: { code, message } }); }
      catch { fail(`cannot encode error envelope for ${requestId}`); return; }
      if (!(await writeFrame(frame))) finish();
    }

    async function runCommand(env) {
      if (env.command === 'ping') { await sendResult(env.requestId, { ok: true, pid: process.pid }); return; }
      if (env.command === 'shutdown') { await closeNative('shutdown'); await sendResult(env.requestId, { ok: true }); finish(); return; }
      if (NATIVE_COMMANDS.has(env.command)) {
        // Native slice: invalid UI requests are ordinary COMMAND_FAILED, not
        // owner-fatal. Only the service's own onFatal (lost producer/unknown
        // state) settles the host. The browser bridge never sees these.
        let data;
        try {
          const service = await getNativeService();
          if (!service || typeof service.handle !== 'function') throw new Error('native chat service is unavailable');
          data = await service.handle(env.command, env.args);
        }
        catch (err) { await sendError(env.requestId, 'COMMAND_FAILED', err?.message ?? String(err)); return; }
        await sendResult(env.requestId, data);
        return;
      }
      if (DELEGATION_COMMANDS.has(env.command)) {
        let data;
        try {
          const store = await getDelegationStore();
          const args = env.args && typeof env.args === 'object' ? env.args : {};
          if (env.command === 'delegation_list') {
            data = { associations: store.list(args) };
          } else if (env.command === 'delegation_upsert') {
            // Renderer may not invent terminal dispositions or relocate resources.
            const admitted = { ...args };
            if (admitted.disposition && admitted.disposition !== 'none') {
              delete admitted.disposition;
            }
            const prior = typeof admitted.id === 'string' ? store.get(admitted.id) : null;
            if (prior) {
              if (prior.stage === 'uncertain' && admitted.stage && admitted.stage !== 'uncertain') throw new Error('Use Adopt or Abandon to resolve uncertain work');
              for (const key of ['conversationId', 'repoPath', 'wp', 'slice', 'cli', 'model', 'reviewId']) {
                if (key in admitted && admitted[key] !== prior[key]) throw new Error(`association ${key} is host-owned and immutable`);
              }
              const service = await getNativeService();
              await service.authorizeDelegationAssociation(prior);
              // Existing associations: repo/worktree/run identity are host-owned.
              delete admitted.repoPath;
              delete admitted.worktreePath;
              delete admitted.runId;
              if (admitted.stage === 'running' || admitted.stage === 'launching') {
                delete admitted.stage;
              }
            } else if (admitted.worktreePath || admitted.runId) {
              throw new Error('new associations cannot invent worktreePath or runId');
            } else {
              const service = await getNativeService();
              Object.assign(admitted, await service.authorizeDelegationAssociation(admitted));
              delete admitted.reviewId;
              admitted.stage = 'intent_claim';
            }
            data = { association: store.upsert(admitted) };
          } else if (env.command === 'delegation_adopt' || env.command === 'delegation_abandon') {
            const association = store.get(args.id);
            if (!association || association.stage !== 'uncertain' || association.disposition !== 'none') throw new Error('Recovery requires an open uncertain association');
            const service = await getNativeService();
            await service.authorizeDelegationAssociation(association);
            if (env.command === 'delegation_abandon') {
              data = { association: store.setDisposition(args.id, 'discarded', 'Explicitly abandoned; recorded resources remain retained.') };
            } else {
              if (!association.runId || !association.worktreePath) throw new Error('No recorded run/worktree to adopt');
              const detail = await dispatchFn('orch_run_detail', { runId: association.runId, by: 'owner' });
              const body = detail?.output ?? detail;
              const status = typeof body?.status === 'object' ? body.status : body;
              const observedId = body?.runId ?? status?.id;
              if (detail?.ok === false || observedId !== association.runId || typeof status?.dir !== 'string'
                || fs.realpathSync(status.dir) !== fs.realpathSync(association.worktreePath)) throw new Error('Recorded run does not match the association worktree');
              if (status.wp && status.wp !== association.wp) throw new Error('Recorded run work package does not match');
              const inspection = deriveRunInspection(detail);
              if (!inspection.status || inspection.status === 'unknown') throw new Error('Run identity/state remains uncertain');
              data = { association: store.upsert({ id: association.id, stage: inspection.terminal ? 'recorded' : 'running', note: 'Adopted recorded identity; execution was not relaunched.' }) };
            }
          } else if (env.command === 'delegation_set_disposition') {
            const association = store.get(args.id);
            if (!association) throw new Error('association not found');
            const service = await getNativeService();
            await service.authorizeDelegationAssociation(association);
            if (['integrated', 'finished'].includes(args.disposition) && association.disposition !== args.disposition) throw new Error('Completion dispositions require a host operation receipt');
            data = {
              association: store.setDisposition(args.id, args.disposition, args.note ?? null),
            };
          } else if (env.command === 'delegation_worktree_diff') {
            data = await readAssociationWorktreeDiff(store, args);
          } else if (env.command === 'delegation_integrate') {
            const association = store.get(args.id);
            if (!association) throw new Error('association not found');
            const service = await getNativeService();
            await service.authorizeDelegationAssociation(association);
            data = await integrateAssociationWorktree(store, args, {
              inspectRun: async (runId) => {
                const detail = await dispatchFn('orch_run_detail', { runId, by: 'owner' });
                return deriveRunInspection(detail);
              },
              inspectGate: async (association) => {
                const gate = await dispatchFn('orch_gate_status', {
                  wp: association.wp,
                  slice: association.slice,
                  by: 'owner',
                });
                return deriveGateInspection(gate);
              },
                            inspectReview: async (association, ctx = {}) => {
                // Read-only finished evidence — never orch_review (launch).
                // sourceSha must be the Git-resolved candidate from integrate.
                const sourceSha = typeof ctx.sourceSha === 'string' ? ctx.sourceSha : null;
                if (!sourceSha) {
                  return {
                    ok: false,
                    clean: false,
                    text: 'Integrate review requires the Git-resolved source SHA',
                  };
                }
                const evidence = await dispatchFn('orch_review_evidence', {
                  wp: association.wp,
                  reviewId: association.reviewId,
                  runId: association.runId,
                  by: 'owner',
                });
                return deriveReviewInspection(evidence, {
                  wp: association.wp,
                  runId: association.runId,
                  reviewId: association.reviewId,
                  slice: association.slice,
                  sourceSha,
                });
              },

            });
          } else if (env.command === 'project_resolve_path') {
            data = resolveProjectPath(args);
          } else {
            throw new Error(`unknown delegation command ${env.command}`);
          }
        } catch (err) {
          await sendError(env.requestId, 'COMMAND_FAILED', err?.message ?? String(err));
          return;
        }
        await sendResult(env.requestId, data);
        return;
      }
      let data;
      let admitted;
      try {
        admitted = await admitOrchArgs(env.command, env.args);
        data = await dispatchFn(env.command, admitted);
        // Host-owned association resource updates after successful orch prep/launch.
        if (data && data.ok !== false) {
          const associationId = typeof admitted.associationId === 'string' ? admitted.associationId : null;
          if (associationId && env.command === 'orch_finish') {
            const store = await getDelegationStore();
            const prior = store.get(associationId);
            store.setDisposition(associationId, 'finished', `${prior?.note ?? ''}\nCoordinator finish succeeded; Git integration remains separate.`);
          }
          if (associationId && env.command === 'orch_review') {
            const reviewId = data.output?.review_id ?? data.output?.id;
            if (typeof reviewId === 'string') {
              const store = await getDelegationStore();
              store.upsert({ id: associationId, reviewId });
            }
          }
          if (associationId && (env.command === 'orch_worktree_create' || env.command === 'orch_run')) {
            const store = await getDelegationStore();
            if (env.command === 'orch_worktree_create') {
              const worktreePath = data.output?.path ?? data.path ?? null;
              if (typeof worktreePath === 'string' && worktreePath.length > 0) {
                store.upsert({
                  id: associationId,
                  stage: 'worktree',
                  worktreePath: path.resolve(worktreePath),
                });
              }
            } else if (env.command === 'orch_run') {
              const runId = typeof data.output?.id === 'string'
                ? data.output.id
                : typeof data.output?.run_id === 'string'
                  ? data.output.run_id
                  : null;
              if (runId) {
                store.upsert({
                  id: associationId,
                  stage: 'running',
                  runId,
                });
              }
            }
          }
        }
        if (admitted.associationId && ['orch_run', 'orch_worktree_create'].includes(env.command)) {
          const store = await getDelegationStore();
          const association = store.get(admitted.associationId);
          if (!data || data.ok === false || (env.command === 'orch_run' ? !association?.runId : !association?.worktreePath)) {
            store.upsert({ id: admitted.associationId, stage: 'uncertain', note: 'Preparation/launch result was unsuccessful or lacked resource identity; inspect retained resources.' });
          }
        }
      }
      catch (err) {
        let message = err?.message ?? String(err);
        if (admitted?.associationId && ['orch_run', 'orch_worktree_create'].includes(env.command)) {
          try {
            const store = await getDelegationStore();
            store.upsert({ id: admitted.associationId, stage: 'uncertain', note: 'Dispatch threw after preparation intent; inspect retained resources before retrying.' });
          } catch (receiptError) { message += `; could not persist uncertainty: ${receiptError?.message ?? receiptError}`; }
        }
        await sendError(env.requestId, 'COMMAND_FAILED', message); return;
      }
      await sendResult(env.requestId, data);
    }

    /**
     * Host-owned admission for orch mutations (ORCH-09). Renderer flags never
     * self-authorize models, force release, or choose execution directories.
     */
    async function admitOrchArgs(command, rawArgs) {
      const args = stripPrivilegedOrchFlags(rawArgs);
      // Claimant is always the host-backed owner principal for desktop mutations.
      if (command === 'orch_run') {
        const associationId = typeof args.associationId === 'string' ? args.associationId : null;
        if (!associationId) {
          throw new Error('orch_run requires a host associationId so dir/claimant can be derived');
        }
        const store = await getDelegationStore();
        const association = store.get(associationId);
          if (association?.runId || association?.stage === 'uncertain' || association?.stage === 'launching') throw new Error('Recorded or uncertain launch cannot be relaunched');
          const service = await getNativeService();
          await service.authorizeDelegationAssociation(association);
          const admitted = admitOrchRunArgs(association, args);
          store.upsert({ id: associationId, stage: 'launching' });
          return admitted;
      }
      if (command === 'orch_worktree_create') {
        const associationId = typeof args.associationId === 'string' ? args.associationId : null;
        if (!associationId) {
          throw new Error('orch_worktree_create requires a host associationId');
        }
        const store = await getDelegationStore();
          const association = store.get(associationId);
          const service = await getNativeService();
          await service.authorizeDelegationAssociation(association);
          return admitOrchWorktreeCreateArgs(association, args);
      }
        if (['orch_release', 'orch_cleanup', 'orch_finish', 'orch_claim', 'orch_cancel', 'orch_record', 'orch_review', 'orch_review_finish', 'orch_gate_record', 'orch_adopt'].includes(command)) {
          if (args.force === true) throw new Error('Renderer cannot force coordinator ownership changes');
        delete args.force;
        args.by = 'owner';
        const associationId = typeof args.associationId === 'string' ? args.associationId : null;
          if (!associationId) throw new Error(`${command} requires associationId`);
          const store = await getDelegationStore();
          const association = store.get(associationId);
          if (!association) throw new Error(`${command} association not found`);
          const service = await getNativeService();
          await service.authorizeDelegationAssociation(association);
          args.wp = association.wp;
          args.repo = association.repoPath;
          if ('dir' in args) args.dir = association.worktreePath ?? association.repoPath;
          if (args.runId && args.runId !== association.runId) throw new Error('runId does not match association');
          if (association.runId) args.runId = association.runId;
          if (command === 'orch_review_finish') {
            if (!association.reviewId) throw new Error('No recorded review to finish');
            if (args.reviewId && args.reviewId !== association.reviewId) throw new Error('reviewId does not match association');
            args.reviewId = association.reviewId;
          }
        return args;
      }
      delete args.force;
      if (STUDIO_WRITE_COMMANDS.has(command) && command !== 'orch_resume') {
        args.by = 'owner';
      }
      return args;
    }

    // Handles exactly one complete frame (including its LF) from parse to
    // response. Awaiting this serially is what bounds queued work: one active
    // dispatch/response at a time, no per-line promise backlog.
    async function handleLine(line) {
      let text;
      try { text = utf8.decode(line); } catch { fail('malformed frame (INVALID_UTF8): input is not valid UTF-8'); return; }
      let env;
      try { env = decodeFrame(text); }
      catch (err) { fail(`malformed frame (${err?.code ?? 'INVALID'}): ${err?.message ?? err}`); return; }
      if (env === null || typeof env !== 'object' || env.type !== 'request') { fail('expected a v1 request frame'); return; }
      if (env.generation !== generation) {
        await sendError(env.requestId, 'STALE_GENERATION', `stale generation ${env.generation}`); return;
      }
      const num = parseSenderId(env.requestId);
      if (num === null) {
        await sendError(env.requestId, 'INVALID_ENVELOPE', 'sender requestId must match r<N> with N a u64 (this connection only)'); return;
      }
      if (num <= highWater) {
        await sendError(env.requestId, 'DUPLICATE_REQUEST_ID', `requestId ${env.requestId} is a duplicate or out of order`); return;
      }
      highWater = num;
      if (!ALLOWED_COMMANDS.has(env.command)) {
        await sendError(env.requestId, 'COMMAND_NOT_ALLOWED', `command not allowed in this slice: ${env.command}`); return;
      }
      await runCommand(env);
    }

    // Returns the next complete frame including its LF, or null when only a
    // partial frame remains (then held in `carry`, bounded by MAX_FRAME_BYTES).
    // Oversize input fails the host and returns null.
    function takeLine() {
      const nl = pending.indexOf(0x0a, cursor);
      if (nl === -1) {
        if (carry.length + pending.length - cursor > MAX_FRAME_BYTES) {
          fail(`input exceeds ${MAX_FRAME_BYTES} bytes without a complete frame`);
          return null;
        }
        if (pending.length > cursor) {
          carry = carry.length === 0 && cursor === 0
            ? pending
            : Buffer.concat([carry, pending.subarray(cursor)]);
        }
        pending = EMPTY;
        cursor = 0;
        return null;
      }
      if (carry.length + nl + 1 - cursor > MAX_FRAME_BYTES) {
        fail(`malformed frame (MESSAGE_TOO_LARGE): frame exceeds ${MAX_FRAME_BYTES} bytes`);
        return null;
      }
      const line = carry.length === 0
        ? pending.subarray(cursor, nl + 1)
        : Buffer.concat([carry, pending.subarray(cursor, nl + 1)]);
      carry = EMPTY;
      cursor = nl + 1;
      return line;
    }

    // Consumes held input one frame at a time, so a large coalesced chunk of
    // individually valid frames never queues closures or envelopes
    // proportional to its size. Input is paused while any request or
    // backpressured response is active and resumed only after the held input
    // is consumed.
    async function pump() {
      if (pumping || done) return;
      pumping = true;
      let paused = false;
      try {
        while (!done) {
          const line = takeLine();
          if (line === null) break;
          if (!paused) {
            paused = true;
            if (has(input, 'pause')) { try { input.pause(); } catch { /* best effort */ } }
          }
          try { await handleLine(line); }
          catch (err) { diagnose(`request handler threw: ${err?.message ?? err}`); }
        }
      } finally {
        pumping = false;
        if (!done) {
          if (eof) {
            if (carry.length > 0 || cursor < pending.length) fail('unterminated frame at end of input');
            else finish();
          } else if (paused && has(input, 'resume')) {
            try { input.resume(); } catch { /* best effort */ }
          }
        }
      }
    }

    function onData(chunk) {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (cursor < pending.length) {
        // A chunk landed while one is still being consumed (a paused stream
        // holds delivery back); merge so the active pump sees every byte.
        pending = Buffer.concat([pending.subarray(cursor), buf]);
      } else {
        pending = buf; // hold the chunk itself and consume it through `cursor`
      }
      cursor = 0;
      if (pumping) return; // the active pump consumes the appended bytes next
      pump().catch((err) => fail(`input pump failed: ${err?.message ?? err}`));
    }

    function onEof() {
      if (eof || done) return;
      eof = true;
      if (pumping) return; // the active pump settles once it drains
      if (carry.length > 0 || cursor < pending.length) fail('unterminated frame at end of input');
      else finish();
    }

    function onInputError(err) { fail(`input error: ${err?.message ?? err}`); }

    async function start() {
      let ready;
      try {
        ready = encodeFrame({ v: 1, type: 'event', requestId: null, generation,
          event: 'ready', payload: { pid: process.pid, protocolVersion: PROTOCOL_VERSION } });
      } catch (err) { fail(`cannot encode ready event: ${err?.message ?? err}`); return; }
      if (!(await writeFrame(ready))) { finish(); return; }
      if (has(input, 'on')) {
        input.on('data', onData);
        input.on('end', onEof);
        input.on('close', onEof);
        input.on('error', onInputError);
      } else fail('input stream is not readable');
    }

    start().catch((err) => fail(`startup failed: ${err?.message ?? err}`));
  });
}

const invokedAsEntryPoint = (() => {
  try {
    return typeof process.argv?.[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch { return false; }
})();

if (invokedAsEntryPoint) {
  runHost({
    // Real owner-fatal: exit nonzero and close stdout so the Rust owner sees
    // EOF, poisons the connection and terminates the owned job tree.
    // process.exit stays on this executable-entry path only; unit tests
    // inject their own callback through runHost options.
    onFatal: (reason) => {
      try { process.stderr.write(`host: fatal ${reason ?? 'unknown failure'}\n`); } catch { /* best effort */ }
      try { process.stdout.destroy(); } catch { /* best effort */ }
      process.exit(1);
    },
  }).then(() => {
    try { process.stdin.destroy(); } catch { /* best effort */ }
  }).catch((err) => {
    try { process.stderr.write(`host: fatal ${err?.message ?? err}\n`); } catch { /* best effort */ }
    process.exitCode = 1;
    try { process.stdin.destroy(); } catch { /* best effort */ }
  });
}
