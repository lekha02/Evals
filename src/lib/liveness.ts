import { Run } from "./schemas";

/**
 * Keeps the "running" states in the database honest.
 *
 * Runs, LLM-judge passes and form-fill passes execute inside a server process, but their status lives
 * in MongoDB. Each process writes run.heartbeatAt every HEARTBEAT_MS for every job it is executing.
 * reapStaleRuns() marks anything still "running" whose heartbeat has gone quiet as failed, so a run
 * whose server crashed, restarted or was redeployed stops showing as running. On SIGTERM/SIGINT the
 * jobs this process holds are marked failed straight away.
 *
 * "Jobs this process is executing" is read from the in-process registries that runner.ts, judge.ts and
 * formfill.ts keep on globalThis. Those survive dev hot reloads, so a run started by an older copy of
 * the code still counts as live here.
 */
const HEARTBEAT_MS = 15_000;
const STALE_MS = 60_000; // four missed heartbeats
// Runs that have never had a heartbeat (started by code from before heartbeats, e.g. another machine
// that has not pulled this change): only call them dead after a long silence, since a slow provider can
// go minutes between progress updates.
const LEGACY_STALE_MS = 15 * 60_000;
const REAP_EVERY_MS = 10_000;
export const INTERRUPTED =
  "Interrupted: the server running this stopped (crash, restart or redeploy) before it finished.";
const RUN_INTERRUPTED = `${INTERRUPTED} Click Resume to continue where it stopped.`;

type State = { timer?: ReturnType<typeof setInterval>; lastReap: number; hooked?: boolean };
const g = globalThis as unknown as {
  __liveness?: State & { held?: Map<string, number> };
  __liveness2?: State;
  __activeRuns?: Set<string>;
  __activeJudges?: Set<string>;
  __activeFormFills?: Set<string>;
};
// v2 key: clear the interval the first version left behind on hot reload.
if (g.__liveness?.timer) clearInterval(g.__liveness.timer);
delete g.__liveness;
const s: State = (g.__liveness2 ??= { lastReap: 0 });

const mine = () => {
  const runs = [...(g.__activeRuns ?? [])];
  const judges = [...(g.__activeJudges ?? [])];
  const fills = [...(g.__activeFormFills ?? [])];
  return { runs, judges, fills, all: [...new Set([...runs, ...judges, ...fills])] };
};

/** Write a heartbeat for every job in this process, and undo a wrong "interrupted" verdict on any of them. */
async function beat() {
  const { runs, judges, fills, all } = mine();
  if (!all.length) return;
  await Promise.all([
    Run.updateMany({ _id: { $in: all } }, { heartbeatAt: new Date() }),
    runs.length &&
      Run.updateMany({ _id: { $in: runs }, status: "failed", error: RUN_INTERRUPTED }, { status: "running", error: "", finishedAt: null }),
    judges.length && Run.updateMany({ _id: { $in: judges }, judgeStatus: "failed", judgeError: INTERRUPTED }, { judgeStatus: "running", judgeError: "" }),
    fills.length && Run.updateMany({ _id: { $in: fills }, formFillStatus: "failed", formFillError: INTERRUPTED }, { formFillStatus: "running", formFillError: "" }),
  ]).catch((e) => console.error("[liveness] heartbeat", e));
}

function ensureHeartbeat() {
  s.timer ??= setInterval(beat, HEARTBEAT_MS);
  hookShutdown();
}

/** Call when this process starts a job on a run (after adding it to its registry): beats at once. */
export function hold() {
  ensureHeartbeat();
  void beat();
}

/** Mark runs / judge / form-fill passes failed when no live server is working on them. Throttled. */
export async function reapStaleRuns() {
  ensureHeartbeat(); // jobs left running by an older copy of the code (dev hot reload) get heartbeats too
  if (Date.now() - s.lastReap < REAP_EVERY_MS) return;
  s.lastReap = Date.now();
  const now = Date.now();
  const stale = {
    _id: { $nin: mine().all },
    $or: [
      { heartbeatAt: { $lt: new Date(now - STALE_MS) } },
      { heartbeatAt: null, updatedAt: { $lt: new Date(now - LEGACY_STALE_MS) } },
    ],
  };
  await Promise.all([
    Run.updateMany({ ...stale, status: { $in: ["queued", "running"] } }, { status: "failed", error: RUN_INTERRUPTED, finishedAt: new Date() }),
    Run.updateMany({ ...stale, judgeStatus: "running" }, { judgeStatus: "failed", judgeError: INTERRUPTED }),
    Run.updateMany({ ...stale, formFillStatus: "running" }, { formFillStatus: "failed", formFillError: INTERRUPTED }),
  ]);
}

/** Mark everything this process holds as failed; used on shutdown. */
async function failHeld() {
  const { runs, judges, fills } = mine();
  await Promise.all([
    runs.length && Run.updateMany({ _id: { $in: runs }, status: { $in: ["queued", "running"] } }, { status: "failed", error: RUN_INTERRUPTED, finishedAt: new Date() }),
    judges.length && Run.updateMany({ _id: { $in: judges }, judgeStatus: "running" }, { judgeStatus: "failed", judgeError: INTERRUPTED }),
    fills.length && Run.updateMany({ _id: { $in: fills }, formFillStatus: "running" }, { formFillStatus: "failed", formFillError: INTERRUPTED }),
  ]);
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
