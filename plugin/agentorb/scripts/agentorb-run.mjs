#!/usr/bin/env node
/*
 * AgentOrb scheduled run: one short headless Claude Code session that picks up the next thing on the board
 * (/agentorb:work), from the repo the project tracks. Uses your Claude subscription; needs AGENTORB_KEY and the
 * agentorb plugin installed for your user. The runner starts it; on a timer of your own, start agentorb-run.sh, which
 * passes straight through to this file. (0.43.3: this was the shell script itself. On Windows with WSL installed,
 * `bash` is WSL's launcher, so a Windows runner's runs landed inside WSL.)
 *
 * The key is the repo's own (.agentorb.local.json) or AGENTORB_KEY; never put it in a crontab line.
 *
 * An unattended run gets the tools a person's session has: read, edit, the shell, web search and fetch, subagents,
 * notebooks and the AgentOrb board tools (0.38.0; the old narrow allowlist refused web search and the shell and left
 * real work stuck). The board's server is named (mcp__plugin_agentorb_agentorb): Claude Code reads a bare mcp__* as
 * nothing, which denied every board call in folders whose settings didn't allow it (0.38.7). It is added even when
 * AGENTORB_RUN_TOOLS replaces the list: a run without the board can't do anything. What still needs a person is denied
 * outright: pushing, publishing a package, a production deploy, sudo and deleting from the root. Sends need no rule
 * here: the outbound gate (pre-tool.mjs) stops any send or post that isn't word for word an approved part, in every
 * run. The repo's own deny rules apply on top. One run at a time per repo (a lock), one task per run, a 20-minute cap.
 * AGENTORB_RUN_TOOLS replaces the allowed list, AGENTORB_RUN_DENY the denied one. Extra arguments go to `claude`.
 */
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync, rmdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { endTree } from "./engine.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const win = process.platform === "win32";
const say = (s) => process.stdout.write(`${new Date().toISOString()} ${s}\n`);

const max = env.AGENTORB_RUN_MAX || "1";
const mode = env.AGENTORB_RUN_MODE || "work"; // work: a due routine, else the next task; think: follow up and propose ideas; routine: only a due routine
// The job's cadence in seconds, for the board's rings (LATE when missed). Set it to match your timer; think runs are uneven, so leave it unset for those.
const every = env.AGENTORB_RUN_EVERY || (mode === "work" ? "1800" : "");
const BOARD = "mcp__plugin_agentorb_agentorb";
let tools = env.AGENTORB_RUN_TOOLS || "Read,Grep,Glob,Edit,Write,NotebookEdit,Bash,WebSearch,WebFetch,Task,TodoWrite";
if (!tools.split(",").includes(BOARD)) tools += `,${BOARD}`;
// What a person decides: nothing leaves the machine as code, a release or a deploy without them.
const deny = env.AGENTORB_RUN_DENY || "Bash(git push*),Bash(npm publish*),Bash(pnpm publish*),Bash(yarn publish*),Bash(cargo publish*),Bash(vercel --prod*),Bash(vercel deploy --prod*),Bash(supabase db push*),Bash(sudo *),Bash(rm -rf /*),Bash(rm -rf ~*)";
const minutes = Number(env.AGENTORB_RUN_MINUTES) > 0 ? Number(env.AGENTORB_RUN_MINUTES) : 20;
const capMs = minutes * 60_000;

/** The folder as the shell names it (a symlinked path stays as typed), so the lock is the one earlier versions took. */
function pwd() {
  const cwd = process.cwd();
  try {
    if (!win && env.PWD && realpathSync(env.PWD) === realpathSync(cwd)) return env.PWD;
  } catch {
    /* PWD is stale */
  }
  return cwd;
}
const folder = pwd();
const lock = join(win ? tmpdir() : env.TMPDIR || "/tmp", `agentorb-run-${Buffer.from(`${folder}\n`).toString("latin1").replace(/[^a-zA-Z0-9]/g, "_")}.lock`);
/** A run ends by its cap; a lock well past that was left by a crash or a power cut, and would stop every later run. */
function takeLock() {
  for (let tries = 0; tries < 2; tries++) {
    try {
      mkdirSync(lock);
      return true;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs < capMs + 10 * 60_000) return false;
        rmdirSync(lock);
        say(`cleared a lock left by a run that never finished in ${folder}`);
      } catch {
        /* released, or taken over, meanwhile: try once more */
      }
    }
  }
  return false;
}
if (!takeLock()) {
  say(`another run is still going in ${folder}; skipping`);
  process.exit(0);
}
process.on("exit", () => {
  try {
    rmdirSync(lock);
  } catch {
    /* already gone */
  }
});

// run.mjs takes the edit tools and the bare shell out of these lists for a Builder's board-only run (config.mjs runMode).
if (env.AGENTORB_BOARD_ONLY === "1") say(`agentorb ${mode} run in ${folder} (max ${max} task, ${minutes}m, board-only: no file changes, the shell read-only)`);
else say(`agentorb ${mode} run in ${folder} (max ${max} task, ${minutes}m, tools: ${tools}; denied: ${deny})`);
const prompt = mode === "think" ? "/agentorb:think" : `/agentorb:work ${max}`; // a due routine replaces the prompt inside run.mjs

// run.mjs asks the board first (a hold or the plan past its stop means no run), then reports steps and usage live. Its
// status goes back to the runner, which decides what to do next from it (0056): 75 plan limit, 65 stuck, 70 crashed,
// 124 out of time.
// The cap: elsewhere, run.mjs and all it started get SIGTERM as one process group, and it tells the board. On Windows
// no signal reaches it, so it keeps the time itself (--minutes) and this is only the backstop, a minute later.
const child = spawn(process.execPath, [join(here, "run.mjs"), "--job", mode, "--prompt", prompt, ...(win ? ["--minutes", String(minutes)] : []), "--", "--permission-mode", "dontAsk", "--allowedTools", tools, "--disallowedTools", deny, ...process.argv.slice(2)], {
  stdio: "inherit",
  detached: !win,
  windowsHide: true,
  env: { ...env, AGENTORB_RUN_EVERY: every },
});
let timedOut = false;
const cap = setTimeout(() => {
  timedOut = true;
  endTree(child, "SIGTERM", { group: true });
  setTimeout(() => endTree(child, "SIGKILL", { group: true }), 60_000).unref();
}, capMs + (win ? 60_000 : 0));
// Stopped by hand: the run stops too. Ctrl-C on a runner in a terminal doesn't: the runner finishes the step it's on.
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => (sig === "SIGINT" && env.AGENTORB_FROM_RUNNER === "1" ? undefined : endTree(child, "SIGTERM", { group: true })));
const rc = await new Promise((done) => {
  child.on("exit", (code, sig) => done(timedOut ? 124 : (code ?? (sig ? 143 : 1))));
  child.on("error", (e) => (say(`run failed to start: ${e.message}`), done(127)));
});
clearTimeout(cap);
if (rc !== 0) say(`run ended with status ${rc}`);
process.exit(rc);
