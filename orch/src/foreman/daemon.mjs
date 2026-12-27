// The Foreman daemon: take the one-per-state-root lock, open the store, and tick. It is a plain
// Node process inside orch (D3); SQLite carries everything across restarts, so killing it at any
// moment loses nothing the next start cannot rebuild from the store and orch's own records.
import { loadConfig } from '../config.mjs';
import { acquireForemanLock } from './lock.mjs';
import { Store } from './store.mjs';
import { Dispatcher } from './dispatcher.mjs';
import { makeCall } from './engine.mjs';
import { readSettings } from './settings.mjs';
import { notifyTick, DEFAULT_NOTIFY_TICK_BUDGET_MS } from './notify.mjs';
import { Progress } from './progress.mjs';
import { IgmClient } from './igm.mjs';
import { makeFetchBase } from './fetch-base.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {{stateRoot?: string|null, once?: boolean, tickSeconds?: number|null, log?: (s: string) => void,
 *          stopSignal?: {stopped: boolean}, progressFactory?: (store: any, stateRoot: string) => any}} o
 */
export async function runForeman({ stateRoot = null, once = false, tickSeconds = null, log = () => {}, stopSignal = { stopped: false }, progressFactory = null } = {}) {
  const cfg = loadConfig(stateRoot);
  const lock = await acquireForemanLock(cfg.stateRoot);
  let store = null;
  try {
    store = Store.open(cfg.stateRoot);
    // A stop can only target the holder that acquired this lock. A flag left
    // behind while nobody was running must not abort the next start.
    const stopDuringStart = store.tx(() => {
      const stopPid = store.kvGet('stop_requested_pid');
      if (store.kvGet('stop_requested') === '1' && stopPid === String(process.pid)) return true;
      store.kvSet('stop_requested', '0');
      store.kvSet('stop_requested_pid', '');
      return false;
    });
    if (stopDuringStart) {
      store.event('foreman-stopped', { actor: 'foreman', data: { pid: process.pid, reason: 'stop-during-start' } });
      return;
    }
    const settings = readSettings(store);
    const call = makeCall(cfg.stateRoot);
    const progress = progressFactory
      ? progressFactory(store, cfg.stateRoot)
      : new Progress({ store, stateRoot: cfg.stateRoot, call, igm: settings.igmUrl ? new IgmClient({ baseUrl: settings.igmUrl, keyEnv: settings.igmKeyEnv }) : null, thresholds: settings.progress });
    const dispatcher = new Dispatcher({ store, stateRoot: cfg.stateRoot, call, progress, fetchBase: makeFetchBase() });
    store.event('foreman-started', { actor: 'foreman', data: { pid: process.pid } });
    log(`foreman started (pid ${process.pid})`);
    const stopForThisHolder = () => store.kvGet('stop_requested') === '1' && store.kvGet('stop_requested_pid') === String(process.pid);
    const recordTickError = (kind, error) => {
      const message = String(error && error.message ? error.message : error);
      try { store.event(kind, { actor: 'foreman', data: kind === 'notify-error' ? { channel: 'notify', error: message } : { error: message } }); }
      catch (writeError) { log(`${kind} could not be recorded: ${writeError && writeError.message ? writeError.message : writeError}`); }
    };
    for (;;) {
      if (stopSignal.stopped || stopForThisHolder()) break;
      try {
        const r = await dispatcher.tick();
        log(`tick: ${Object.entries(r.counts).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ') || 'empty queue'}`);
      } catch (error) {
        recordTickError('tick-error', error);
        log(`tick failed: ${error && error.message ? error.message : error}`);
      }
      try {
        // Owner attention notifications (P2B-S2): read settings fresh every tick, never fail the tick.
        await notifyTick(store, cfg, readSettings(store), {
          deadlineMs: DEFAULT_NOTIFY_TICK_BUDGET_MS,
          foremanRunning: true,
        });
      } catch (error) {
        recordTickError('notify-error', error);
        log(`notify failed: ${error && error.message ? error.message : error}`);
      }
      if (once) break;
      const configured = tickSeconds ?? readSettings(store).tickSeconds;
      const seconds = Number.isFinite(configured) && configured >= 1 ? Math.min(configured, 3600) : 60;
      const until = Date.now() + seconds * 1000;
      while (Date.now() < until && !stopSignal.stopped && !stopForThisHolder()) await sleep(Math.min(250, until - Date.now()));
    }
    if (store.kvGet('stop_requested_pid') === String(process.pid) || !store.kvGet('stop_requested_pid')) {
      store.kvSet('stop_requested', '0');
      store.kvSet('stop_requested_pid', '');
    }
    store.event('foreman-stopped', { actor: 'foreman', data: { pid: process.pid } });
    log('foreman stopped');
  } finally {
    try { store?.close(); } finally { await lock.release(); }
  }
}
