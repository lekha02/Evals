import { Run } from "./schemas";

/**
 * Keeps the "running" states in the database honest.
 *
 * Runs, LLM-judge passes and form-fill passes execute inside this server process, but their status
 * lives in MongoDB. While this process works on a run it writes run.heartbeatAt every HEARTBEAT_MS.
 * reapStaleRuns() marks anything still "running" whose heartbeat has gone quiet as failed, so a run
 * whose server crashed, restarted or was redeployed stops showing as running. On SIGTERM/SIGINT the
 * runs this process holds are marked failed straight away.
 */
const HEARTBEAT_MS = 15_000;
const STALE_MS = 60_000; // four missed heartbeats
const REAP_EVERY_MS = 10_000;
export const INTERRUPTED =
  "Interrupted: the server running this stopped (crash, restart or redeploy) before it finished.";

type State = { held: Map<string, number>; timer?: ReturnType<typeof setInterval>; lastReap: number; hooked?: boolean };
const g = globalThis as unknown as { __liveness?: State };
const s: State = (g.__liveness ??= { held: new Map(), lastReap: 0 });

const beat = (ids: string[]) =>
  ids.length ? Run.updateMany({ _id: { $in: ids } }, { heartbeatAt: new Date() }).catch((e) => console.error("[liveness] heartbeat", e)) : undefined;

/** Call when this process starts working on a run (run, judge or form fill); pair with release(). */
export function hold(runId: string) {
  s.held.set(runId, (s.held.get(runId) ?? 0) + 1);
  beat([runId]);
  s.timer ??= setInterval(() => beat([...s.held.keys()]), HEARTBEAT_MS);
  hookShutdown();
}

export function release(runId: string) {
  const n = (s.held.get(runId) ?? 1) - 1;
  if (n > 0) s.held.set(runId, n);
  else s.held.delete(runId);
  if (!s.held.size && s.timer) {
    clearInterval(s.timer);
    s.timer = undefined;
  }
}

/** Mark runs / judge / form-fill passes failed when no live server is working on them. Throttled. */
export async function reapStaleRuns() {
  if (Date.now() - s.lastReap < REAP_EVERY_MS) return;
  s.lastReap = Date.now();
  const cutoff = new Date(Date.now() - STALE_MS);
  const mine = [...s.held.keys()];
  // No heartbeat at all (runs from before heartbeats existed): fall back to the last write.
  const stale = {
    _id: { $nin: mine },
    $or: [{ heartbeatAt: { $lt: cutoff } }, { heartbeatAt: null, updatedAt: { $lt: cutoff } }],
  };
  const now = new Date();
  await Promise.all([
    Run.updateMany(
      { ...stale, status: { $in: ["queued", "running"] } },
      { status: "failed", error: `${INTERRUPTED} Click Resume to continue where it stopped.`, finishedAt: now }
    ),
    Run.updateMany({ ...stale, judgeStatus: "running" }, { judgeStatus: "failed", judgeError: INTERRUPTED }),
    Run.updateMany({ ...stale, formFillStatus: "running" }, { formFillStatus: "failed", formFillError: INTERRUPTED }),
  ]);
}

/** Mark everything this process holds as failed; used on shutdown. */
async function failHeld() {
  const ids = [...s.held.keys()];
  if (!ids.length) return;
  const now = new Date();
  await Promise.all([
    Run.updateMany({ _id: { $in: ids }, status: { $in: ["queued", "running"] } }, { status: "failed", error: `${INTERRUPTED} Click Resume to continue where it stopped.`, finishedAt: now }),
    Run.updateMany({ _id: { $in: ids }, judgeStatus: "running" }, { judgeStatus: "failed", judgeError: INTERRUPTED }),
    Run.updateMany({ _id: { $in: ids }, formFillStatus: "running" }, { formFillStatus: "failed", formFillError: INTERRUPTED }),
  ]);
  s.held.clear();
}

function hookShutdown() {
  if (s.hooked) return;
  s.hooked = true;
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.once(sig, async () => {
      // Best effort with a time limit; anything missed is caught by reapStaleRuns() via the heartbeat.
      await Promise.race([failHeld().catch((e) => console.error("[liveness] shutdown", e)), new Promise((r) => setTimeout(r, 3000))]);
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  }
}
