/*
 * Every runner on this machine spends the same person's plan (Nov 30 2026: five runners, each checking only its own
 * last reading, all saw room at once and together ran the Claude plan's 5-hour window to 100%). So:
 *
 *  - One plan reading per engine, shared: each run writes the plan windows it saw (and a limit's reset time) to
 *    ~/.claude/agentorb/plan-<engine>.json, and every run reads it before starting. Past 60% of the 5-hour window
 *    (the person's own sessions share it) or 85% of any other window that hasn't reset yet, or inside a limit's wait,
 *    no runner on this machine starts.
 *  - One run at a time per engine: a run holds ~/.claude/agentorb/run-<engine>.lock (its pid) while Claude or Codex
 *    is working, so several runners can't start together on the same last reading. A lock whose process is gone, or
 *    older than the longest run, is stale and taken over.
 *  - One look a day while stopped (0.43.2): Anthropic resets limits early now and then, and only a run brings a new
 *    reading, so stopped runners sat on the old one until its reset time (Dec 21 2026: 94% from Friday, really 0%).
 *    When the reading is a day old, one runner on the machine asks Claude for the current one (checkPlan).
 *
 * Best effort throughout: a file that can't be read or written never stops a run on its own.
 */
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { engineCommand } from "./engine.mjs";

export const PLAN_STOP = 0.85;
/**
 * The 5-hour window is the one the person feels: their own sessions share it. Runners stop at 60% of it (the owner's pick), so
 * whatever the runners do, 40% of the window is always the person's (Nov 30 2026: a runner's 20-minute routine and the person's
 * own sessions together hit 100% inside two hours).
 */
export const FIVE_HOUR_STOP = 0.6;
const stopAt = (w) => (/^5 hours?$/i.test(String(w?.name ?? "")) ? FIVE_HOUR_STOP : PLAN_STOP);
/** A reading older than this (with no reset time) says nothing about now. */
const FRESH_MS = 5 * 60 * 60_000;
/** Longer than any run (agentorb-run.mjs caps a run at 20 minutes). */
const LOCK_STALE_MS = 30 * 60_000;
/** How old the reading (or the last try at a new one) must be before a stopped runner looks again. */
export const CHECK_EVERY_MS = 24 * 60 * 60_000;

const dir = () => join(homedir(), ".claude", "agentorb");
const planFile = (engine) => join(dir(), `plan-${engine}.json`);
const lockFile = (engine) => join(dir(), `run-${engine}.lock`);

/** The last plan reading any run on this machine saw: { at, windows: [{ name, used, resetsAt }], limitUntil }. */
export function readPlan(engine) {
  try {
    return JSON.parse(readFileSync(planFile(engine), "utf8"));
  } catch {
    return null;
  }
}

/** Record what a run saw. Windows it didn't report keep their last reading. */
export function writePlan(engine, { windows, limitUntil } = {}, now = Date.now()) {
  if (!windows?.length && !limitUntil) return;
  try {
    mkdirSync(dir(), { recursive: true });
    const had = readPlan(engine);
    writeFileSync(planFile(engine), JSON.stringify({ at: now, windows: windows?.length ? windows : (had?.windows ?? []), limitUntil: limitUntil ?? null }));
  } catch {
    /* best effort */
  }
}

/**
 * Why no run may start now, or null. `{ reason, until, window, used }`: until is when to look again (a window's reset,
 * or the limit's), so the runner sleeps instead of asking every minute; window and used say which stop it was (the
 * board shows it on the agent's card). `overrideUntil` (0.43.0, the board's "Run anyway"): until then the safety stops
 * don't apply; a real limit still does.
 */
export function planBlock(plan, now = Date.now(), overrideUntil = 0) {
  if (!plan) return null;
  if (plan.limitUntil && plan.limitUntil > now) return { reason: "the plan's limit was hit; waiting for it to reset", until: plan.limitUntil, window: "limit", used: 1 };
  if (overrideUntil > now) return null;
  for (const w of plan.windows ?? []) {
    if (!(w?.used >= stopAt(w))) continue;
    const live = w.resetsAt ? w.resetsAt > now : now - (plan.at ?? 0) < FRESH_MS;
    if (live) return { reason: `plan usage: ${w.name} is at ${Math.round(w.used * 100)}% (one plan, shared by every runner on this machine)`, until: w.resetsAt ?? (plan.at ?? now) + FRESH_MS, window: String(w.name), used: w.used };
  }
  return null;
}

const NAMES = { five_hour: "5 hours", seven_day: "7 days", seven_day_opus: "7 days (Opus)", seven_day_sonnet: "7 days (Sonnet)" };
/** The plan windows in Claude Code's rate_limit_event, as the board and the plan file keep them; null when it has none. */
export function windowsOf(info) {
  const windows = Object.entries(info?.unifiedWindows || {})
    .filter(([, v]) => v && Number.isFinite(v.utilization))
    .map(([k, v]) => ({ name: NAMES[k] || k.replace(/_/g, " "), used: Math.max(0, Math.min(1, v.utilization)), resetsAt: Number.isFinite(v.resetsAt) ? v.resetsAt * 1000 : null }));
  return windows.length ? windows : null;
}

/** Is a stopped runner's daily look due? Only while the plan stops it, a day after the last reading or try. */
export function planCheckDue(plan, now = Date.now()) {
  return !!planBlock(plan, now) && now - Math.max(plan.at ?? 0, plan.checkedAt ?? 0) >= CHECK_EVERY_MS;
}

/**
 * The smallest request that brings the plan's windows back: one word from Haiku, no tools, no settings, plugins or MCP
 * servers, from the temp folder (so no repo's hooks or instructions load). Resolves to { windows, rejected } or null.
 */
function askClaude() {
  return new Promise((done) => {
    let out = "";
    const [cmd, first] = engineCommand("claude");
    const child = spawn(cmd, [...first, "-p", "Reply with OK.", "--model", "haiku", "--tools", "", "--max-turns", "1", "--system-prompt", "Reply with OK.", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--output-format", "stream-json", "--verbose"], { cwd: tmpdir(), stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env: { ...process.env, AGENTORB_HEADLESS: "1" } });
    const t = setTimeout(() => child.kill(), 60_000);
    child.stdout.on("data", (d) => (out += d));
    child.on("error", () => (clearTimeout(t), done(null)));
    child.on("close", () => {
      clearTimeout(t);
      let seen = null;
      for (const line of out.split("\n")) {
        try {
          const o = JSON.parse(line);
          const windows = o.type === "rate_limit_event" ? windowsOf(o.rate_limit_info) : null;
          if (windows) seen = { windows, rejected: /rejected/i.test(o.rate_limit_info.status || "") };
        } catch {
          /* not a JSON line */
        }
      }
      done(seen);
    });
  });
}

/**
 * The daily look, once per machine: the first stopped runner to find it due takes the run slot, marks the try (so a
 * failed one isn't repeated until tomorrow) and writes what it saw for all of them. Resolves to the new windows, or
 * null (not due, a run is going, or no answer). Claude only: Codex reports no plan windows.
 */
export async function checkPlan(engine, { now = Date.now(), ask = askClaude } = {}) {
  if (engine !== "claude" || !planCheckDue(readPlan(engine), now)) return null;
  const release = takeRunSlot(engine, now);
  if (!release) return null;
  try {
    const plan = readPlan(engine);
    if (!planCheckDue(plan, now)) return null; // another runner looked while this one got here
    writeFileSync(planFile(engine), JSON.stringify({ ...plan, checkedAt: now }));
    const seen = await ask();
    if (!seen?.windows?.length) return null;
    // Still refused: a limit's wait stays as it was.
    writePlan(engine, { windows: seen.windows, limitUntil: seen.rejected && plan.limitUntil > now ? plan.limitUntil : undefined }, now);
    return seen.windows;
  } catch {
    return null;
  } finally {
    release();
  }
}

/** The machine's reading when it is recent enough to correct the board's older one (0.43.2), else null. */
export function freshWindows(plan, now = Date.now()) {
  return plan?.windows?.length && now - (plan.at ?? 0) < FRESH_MS && !planBlock(plan, now) ? plan.windows : null;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** Is another run on this machine holding the slot? A look at one local file, so a waiting runner can ask often. */
export function runSlotBusy(engine, now = Date.now()) {
  try {
    const held = JSON.parse(readFileSync(lockFile(engine), "utf8"));
    return alive(held.pid) && now - (held.at ?? 0) < LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/** Take the machine's run slot for this engine. Returns a release function, or null while another run holds it. */
export function takeRunSlot(engine, now = Date.now()) {
  const file = lockFile(engine);
  try {
    mkdirSync(dir(), { recursive: true });
  } catch {
    return () => {};
  }
  for (let tries = 0; tries < 2; tries++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, at: now }));
      closeSync(fd);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          const held = JSON.parse(readFileSync(file, "utf8"));
          if (held.pid === process.pid) unlinkSync(file);
        } catch {
          /* already gone */
        }
      };
    } catch (e) {
      if (e?.code !== "EEXIST") return () => {}; // can't lock here at all: don't block runs over it
      let held = null;
      try {
        held = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        /* unreadable: treat as stale */
      }
      if (held && alive(held.pid) && now - (held.at ?? 0) < LOCK_STALE_MS) return null;
      try {
        unlinkSync(file);
      } catch {
        /* someone else took it over first */
      }
    }
  }
  return null;
}

/** A routine that only says "work the board" (the library's "work"): nothing waiting means nothing for a run to do. */
export function isBoardWorkRoutine(r) {
  return /^work the board$/i.test(String(r?.name ?? "").trim()) || /^pick up the next card that is yours/i.test(String(r?.brief ?? "").trim());
}
