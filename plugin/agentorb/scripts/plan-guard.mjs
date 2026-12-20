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
 *
 * Best effort throughout: a file that can't be read or written never stops a run on its own.
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
/** Longer than any run (agentorb-run.sh caps a run at 20 minutes). */
const LOCK_STALE_MS = 30 * 60_000;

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

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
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
