#!/usr/bin/env node
/*
 * AgentOrb runner: keeps one connection OUT to the board (POST /api/agents/wait, a long poll) and starts the usual
 * scheduled run (agentorb-run.mjs: one short headless Claude Code session, its lock, time cap and tool allowlist) the
 * moment the board says there is work. Replaces the polling cron: no inbound ports, nothing exposed, work starts in
 * seconds. Uses your Claude subscription, like the cron did. Hold the agent in Settings → Agents to stop it taking work.
 *
 *   cd /path/to/repo && AGENTORB_KEY=ssk_... node runner.mjs
 *
 * One runner per agent and repo. `runner-setup.mjs install` (/agentorb:runner on) keeps it alive for you: a crontab
 * line on Linux and WSL, a LaunchAgent on macOS, a Task Scheduler task on Windows. By hand, a cron watchdog like
 *   * * * * * cd /path/to/repo && flock -n /tmp/agentorb-runner-<name>.lock node "$(ls -d ~/.claude/plugins/cache/agentorb/agentorb/* | sort -V | tail -1)/scripts/runner.mjs" >> ~/agentorb-runner.log 2>&1
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { leaveNote, LIVE_MS, liveAgoMinutes, liveHere, runMode, serverUrl, session, systemName, waitsForPerson } from "./config.mjs";
import { checkPlan, planBlock, readPlan, runSlotBusy } from "./plan-guard.mjs";

const me = session();
// A Builder's runs are board-only (config.mjs runMode): they can't change files, so they don't wait for you. Read
// again before each look, so `runner-setup.mjs code on|off` takes effect without a restart.
let mode = runMode(me);
const key = me.key;
const base = serverUrl(me.link).replace(/\/api\/mcp(?:\/plugin)?\/?$/, "").replace(/\/$/, "");
const here = dirname(fileURLToPath(import.meta.url));
const log = (s) => process.stdout.write(`${new Date().toISOString()} ${s}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** ±25% (0056): many runners retrying on the same schedule would hit the board in one burst. */
const jitter = (ms, f = 0.25) => Math.round(ms * (1 - f + Math.random() * 2 * f));

/*
 * A plugin update installs a new version next to this one; the scheduler (cron, launchd, Task Scheduler) starts the
 * newest, but only when no runner holds the lock. So a runner steps aside when it is out of date: before each run and
 * every minute of a wait, if a newer version is installed, Claude Code marked this one old (.orphaned_at), or its
 * files are gone, it exits 0 between runs and the scheduler starts the new one within a minute.
 */
const versionDir = dirname(here);
const cacheDir = dirname(versionDir);
const inCache = /[\\/]plugins[\\/]cache[\\/]agentorb[\\/]agentorb$/.test(cacheDir) || /[\\/]\.agentorb[\\/]runner$/.test(cacheDir);
const mine = basename(versionDir);
const parts = (v) => v.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
const cmp = (a, b) => {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};
function outdated() {
  if (!existsSync(join(here, "agentorb-run.mjs"))) return "this version's files were removed";
  if (!inCache) return null;
  if (existsSync(join(versionDir, ".orphaned_at"))) return `plugin ${mine} was replaced`;
  try {
    const latest = readdirSync(cacheDir).filter((d) => /^\d/.test(d) && existsSync(join(cacheDir, d, "scripts", "runner.mjs"))).sort(cmp).pop();
    if (latest && cmp(latest, mine) > 0) return `plugin ${mine} → ${latest}`;
  } catch {
    /* can't read the cache: carry on */
  }
  return null;
}
function stepAsideIfOutdated() {
  const why = outdated();
  if (!why) return;
  log(`${why}: restarting on the new version (the scheduler starts it within a minute)`);
  process.exit(0);
}
/**
 * A wait that ends early to step aside for a new version, or on SIGTERM. `beat`: a long wait (plan limit, crash
 * back-off, your session) still asks the board once a minute, which is how the board knows the runner is on: it calls
 * a runner off after 6 minutes of silence and tells the person to set one up. `untilOpen`: a plan stop's wait, which
 * ends early (and returns true) when the plan opens: "Run anyway" on the board, or a new reading with room in it.
 */
async function nap(ms, { beat = false, untilOpen = false } = {}) {
  const end = Date.now() + ms;
  while (!stopping && Date.now() < end) {
    await sleep(Math.min(60_000, end - Date.now()));
    stepAsideIfOutdated();
    if (untilOpen && !stopping && Date.now() < end) {
      // 0.43.2: limits get reset early. Once a day, one runner on this machine asks for the current reading.
      const saw = await checkPlan(engine);
      if (saw) log(`daily plan check: ${saw.map((w) => `${w.name} at ${Math.round(w.used * 100)}%`).join(", ")}`);
      if (!planBlock(readPlan(engine))) {
        log("the plan has room again: going on");
        return true;
      }
    }
    if (beat && Date.now() < end) {
      const b = await wait();
      if (b.fatal) {
        log(`stopping: ${b.fatal}`);
        process.exit(1);
      }
      // 0.43.0: someone pressed "Run anyway" on the board while this waited out the plan stop.
      if (untilOpen && override > Date.now() && !planBlock(readPlan(engine), Date.now(), override)) {
        log("Run anyway from the board: going on past the plan's safety stop until the reset");
        return true;
      }
    }
  }
}

if (!key) {
  log("no key: put this repo's agent key in .agentorb.local.json or export AGENTORB_KEY");
  process.exit(1);
}

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => ((stopping = true), log(`${sig}: stopping after this step`)));

// One look a minute, not a connection held open: a held long poll is a serverless function running the whole time
// (four minutes each, all day: it was most of the board's compute bill). `once: true` makes the board answer at once
// with what it sees; the runner sleeps here, where sleeping is free, and asks again in about a minute.
// 0.40.0: a "nothing new" answer carries a pulse token; sent back, the board answers from one query while nothing has
// moved, instead of looking through everything every minute. After half an hour of nothing, it asks every 3 minutes
// (the board calls a runner off after 6 minutes of silence); anything for it brings back the minute.
const POLL_MS = 60_000;
const IDLE_POLL_MS = 3 * 60_000;
const IDLE_AFTER_MS = 30 * 60_000;
let pulse = null;
let quietSince = Date.now();
// 0.43.0: the board's "Run anyway" (planOverrideUntil, ms), and the plan stop last told to the board.
const engine = String(process.env.AGENTORB_ENGINE || me.link?.engine || "claude").toLowerCase() === "codex" ? "codex" : "claude";
let override = 0;
/** What the last note to your session was about (0.43.1): a new note only when it changes. */
let noted = null;
let toldPaused = undefined;
/** Where this runner lives, told to the board once: a quiet runner on WSL usually means WSL itself shut down (0.43.3). */
const runsOn = systemName();
let toldOn = false;
/** What this machine's plan guard says now, as the board shows it on the agent's card (null: runs may start). */
function pausedNow() {
  const b = planBlock(readPlan(engine), Date.now(), override);
  return b ? { window: b.window, used: Math.round(b.used * 1000) / 1000, until: b.until ?? null } : null;
}
async function wait() {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 30_000);
  try {
    // The plan stop goes along only when it changed (and null once, when runs may start again).
    const paused = pausedNow();
    const tell = JSON.stringify(paused) !== JSON.stringify(toldPaused);
    const res = await fetch(`${base}/api/agents/wait`, { method: "POST", signal: ctl.signal, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ ...(me.link ? { project: me.link.project } : {}), once: true, ...(mode === "board-only" ? { boardOnly: true } : {}), ...(pulse ? { pulse } : {}), ...(tell ? { paused } : {}), ...(toldOn ? {} : { on: runsOn }) }) });
    if (res.status === 401) return { fatal: "the key is invalid or revoked" };
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const a = await res.json();
    if (tell) toldPaused = paused;
    toldOn = true;
    override = Number(a?.planOverrideUntil) > Date.now() ? Number(a.planOverrideUntil) : 0;
    // The token goes with the kind of poll it came from (board-only or not); a new one, or none, replaces it.
    pulse = typeof a?.pulse === "string" ? a.pulse : null;
    if (a?.wake || a?.held) quietSince = Date.now();
    return a;
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(t);
  }
}
/** How long to sleep before the next look while nothing is due. */
const idlePoll = () => (Date.now() - quietSince >= IDLE_AFTER_MS ? IDLE_POLL_MS : POLL_MS);

function run() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(here, "agentorb-run.mjs")], { stdio: "inherit", windowsHide: true, env: { ...process.env, AGENTORB_FROM_RUNNER: "1", AGENTORB_RUN_EVERY: "0", AGENTORB_BOARD_ONLY: mode === "board-only" ? "1" : "0", AGENTORB_PLAN_OVERRIDE_UNTIL: String(override || "") } });
    child.on("exit", (code) => resolve(code ?? 0));
    child.on("error", (e) => (log(`run failed to start: ${e.message}`), resolve(1)));
  });
}

log(`runner connected to ${base} from ${process.cwd()}${mode === "board-only" ? " (board-only runs: no file changes, so they don't wait for you; code cards are left labelled Code for your session)" : ""}`);
let backoff = 5_000;
// The same thing waking it again right after a run means the run couldn't move it: back off (15 min, 30, … 2 h)
// instead of spending plan usage on it every few seconds.
let last = "";
let repeats = 0;
// The last try never ran (another run had this machine's slot): it is no repeat (0.43.3).
let waited = false;
let crashes = 0;
/** The last run's outcome, as run.mjs wrote it (kind and, for a plan limit, when it resets). */
function outcome() {
  try {
    return JSON.parse(readFileSync(join(homedir(), ".claude", "agentorb", "runs", `${createHash("sha256").update(me.key).digest("hex").slice(0, 16)}.json`), "utf8"));
  } catch {
    return null;
  }
}
while (!stopping) {
  stepAsideIfOutdated();
  const now = runMode(session());
  if (now !== mode) pulse = null;
  if (now !== mode) log(`background runs are ${now === "board-only" ? "board-only now (no file changes)" : "allowed to change code now (they wait while you're active here)"}`);
  mode = now;
  const a = await wait();
  if (a.fatal) {
    log(`stopping: ${a.fatal}`);
    process.exit(1);
  }
  if (a.error) {
    const wait_ = jitter(backoff);
    log(`board unreachable (${a.error}); retrying in ${Math.round(wait_ / 1000)}s`);
    await nap(wait_);
    backoff = Math.min(backoff * 2, 300_000);
    continue;
  }
  backoff = 5_000;
  if (a.held) {
    log("on hold; checking again in a minute");
    await nap(jitter(60_000));
    continue;
  }
  if (!a.wake) {
    // Nothing due: whatever woke it last was moved, so the next wake for it (a routine's next day) is new, not a repeat.
    last = "";
    repeats = 0;
    await nap(jitter(idlePoll(), 0.2));
    continue;
  }
  const what = `${a.why}:${a.what}`;
  const skipped = waited && what === last;
  waited = false;
  repeats = what !== last ? 0 : skipped ? repeats : repeats + 1;
  last = what;
  if (repeats && !skipped) {
    const ms = Math.min(15 * 60_000 * repeats, 2 * 60 * 60_000);
    log(`"${a.what}" is still waiting after the last run; trying again in ${Math.round(ms / 60_000)} min`);
    // Backing off isn't going quiet: it still asks the board once a minute, so the board keeps showing it as on (it
    // calls a runner off after 6 minutes of silence) and other work, or this one moving, ends the wait.
    const until = Date.now() + jitter(ms);
    let moved = false;
    while (!stopping && Date.now() < until) {
      await nap(Math.min(jitter(POLL_MS, 0.2), Math.max(0, until - Date.now())));
      const b = await wait();
      if (b.fatal) {
        log(`stopping: ${b.fatal}`);
        process.exit(1);
      }
      if (b.error) continue;
      if (b.held || !b.wake || `${b.why}:${b.what}` !== what) {
        moved = true;
        break;
      }
    }
    if (moved || stopping) continue;
  }
  if (waitsForPerson(mode, liveHere(me.root))) {
    // Same agent, same files: while you're active in this repo your session is the agent (its briefing lists this
    // work); the runner takes over LIVE_MS after your last turn or tool call, or as soon as the session closes.
    // Board-only runs never get here: they can't touch your files.
    const ago = liveAgoMinutes(me.root) ?? 0;
    log(`work: ${a.why} "${a.what}", but you were active in this repo ${ago} min ago; the runner resumes ${Math.round(LIVE_MS / 60_000)} min after your last turn or tool call, or when the session closes. Checking again in 5 min`);
    // 0.43.1: tell your session there's something new (counts only), once per new thing, so it doesn't wait for you.
    const sig = JSON.stringify([a.why, a.what, a.reasons]);
    if (sig !== noted) {
      leaveNote(me.root, a.reasons);
      noted = sig;
    }
    await nap(jitter(5 * 60_000), { beat: true });
    continue;
  }
  stepAsideIfOutdated();
  if (runSlotBusy(engine)) {
    // One run at a time on this machine. Wait for it here (a look at a local file), telling the board every third
    // minute that this runner is on, then ask the board again: what was waiting may have moved.
    log(`work: ${a.why} "${a.what}", but another run on this machine is going; starting when it ends`);
    for (let i = 1; !stopping && runSlotBusy(engine); i++) await nap(jitter(30_000), { beat: i % 6 === 0 });
    waited = true;
    continue;
  }
  log(`work: ${a.why} "${a.what}"; starting a run`);
  const code = await run();
  // 0056: what to do next depends on why it ended.
  if (code === 0) {
    crashes = 0;
    await nap(jitter(5_000));
  } else if (code === 76) {
    // Another runner took the slot first: wait for it above, without counting this as a run that got nowhere.
    waited = true;
    await nap(jitter(5_000));
  } else if (code === 75) {
    // The plan's window is spent (or the API is overloaded): wait for the reset instead of retrying into it.
    const until = outcome()?.retryAt ?? Date.now() + 30 * 60_000;
    const ms = Math.max(60_000, Math.min(until - Date.now(), 6 * 60 * 60_000));
    log(`run hit the plan limit; waiting ${Math.round(ms / 60_000)} min, until it resets (or "Run anyway" on the board)`);
    // The plan opened early: the work it stopped is no repeat, so it starts now instead of backing off 15 minutes.
    if (await nap(jitter(ms, 0.05) + 30_000, { beat: true, untilOpen: true })) {
      last = "";
      repeats = 0;
    }
  } else if (code === 70) {
    // Died without a result: retry once soon; again, and it is something real, so back off and let the board show it.
    crashes += 1;
    const ms = crashes === 1 ? 60_000 : Math.min(30 * 60_000 * (crashes - 1), 2 * 60 * 60_000);
    log(`run crashed (${crashes} in a row); trying again in ${Math.round(ms / 60_000)} min`);
    await nap(jitter(ms), { beat: true });
  } else {
    // 65 stuck (it ran and ended in an error) or 124 out of time: the same run again won't fix it right away.
    crashes = 0;
    log(`run ended ${code === 124 ? "out of time" : "with an error"} (${code}); next try in 10 min`);
    await nap(jitter(10 * 60_000), { beat: true });
  }
}
