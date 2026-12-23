#!/usr/bin/env node
/*
 * Set up the background runner (runner.mjs) for this folder, so its agent works while nobody is here: it picks up
 * work, messages and due routines. Run by /agentorb:init (after connecting) and /agentorb:runner.
 *
 *   node runner-setup.mjs status | install [--replace] | uninstall | keep-wsl on|off
 *
 * - Linux and WSL: one crontab line per folder, every minute, kept to one runner by flock, marked with a trailing
 *   `# agentorb-runner <folder>` comment. Every other line is left exactly as it is. On WSL, `keep-wsl on` adds a
 *   Windows logon task that keeps the distro running with no window open (only when asked).
 * - macOS: a LaunchAgent (~/Library/LaunchAgents/com.agentorb.runner.<hash>.plist), KeepAlive, loaded with launchctl.
 * - Windows (native, no WSL): a Task Scheduler task (schtasks): at logon and every minute, never two at once.
 *
 * The runner reads the folder's own key from .agentorb.local.json, so nothing secret goes into the job. Idempotent;
 * prints plain lines and never a key. For tests, point the system tools at fakes: AGENTORB_CRONTAB, AGENTORB_LAUNCHCTL,
 * AGENTORB_SCHTASKS, AGENTORB_FLOCK, and AGENTORB_RUNNER_PLATFORM (linux, wsl, darwin or win32).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runMode, session, systemName, writeCodeOnItsOwn } from "./config.mjs";

const say = (s = "") => process.stdout.write(s + "\n");
const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = dirname(here);
const me = session();
const folder = me.localDir ?? me.root;
const hash = createHash("sha256").update(folder).digest("hex").slice(0, 12);
const home = homedir();
const logDir = join(home, ".claude", "agentorb", "logs");
const logFile = join(logDir, `runner-${hash}.log`);
const cacheDir = join(home, ".claude", "plugins", "cache", "agentorb", "agentorb");
const sep = process.platform === "win32" ? "\\" : "/";
const inCache = resolve(pluginRoot).startsWith(resolve(cacheDir) + sep);
// 0083: installed without Claude Code (the `agentorb` command, for Codex): ~/.agentorb/runner/<version>/, newest wins too.
const homeRunnerDir = join(home, ".agentorb", "runner");
const inHome = resolve(pluginRoot).startsWith(resolve(homeRunnerDir) + sep);

// How to turn it off, in the words of the tool that runs here: Claude Code's command, or the CLI for a Codex folder.
const offLine = me.link?.engine === "codex" ? "Turn it off with npx -y github:x-enial/agentorb-plugin runner off, in this folder." : "Turn it off with /agentorb:runner off.";

const platform = systemName;

/** Run a tool; { ok, out, err, missing } (missing: the tool isn't installed). Never throws. */
function tool(cmd, args, input) {
  const r = spawnSync(cmd, args, { input, encoding: "utf8", timeout: 15_000, windowsHide: true });
  if (r.error) return { ok: false, out: "", err: r.error.message, missing: r.error.code === "ENOENT" };
  return { ok: r.status === 0, out: r.stdout ?? "", err: (r.stderr ?? "").trim(), status: r.status };
}

/** Where a command lives on PATH, or null. */
function which(name) {
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const d of (process.env.PATH ?? "").split(delimiter)) {
    for (const e of exts) {
      const p = join(d, name + e);
      try {
        if (d && statSync(p).isFile()) return p;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

const ago = (ms) => (ms < 90_000 ? `${Math.round(ms / 1000)}s ago` : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min ago` : ms < 48 * 3600_000 ? `${Math.round(ms / 3600_000)} h ago` : `${Math.round(ms / 86400_000)} days ago`);

/** The last lines of the folder's runner log, with how long ago it was written. */
function logTail(n = 3) {
  try {
    const st = statSync(logFile);
    const lines = readFileSync(logFile, "utf8").split(/\r?\n/).filter((l) => l.trim());
    return { lines: lines.slice(-n).map((l) => l.slice(0, 300)), age: Date.now() - st.mtimeMs };
  } catch {
    return null;
  }
}

/** The key must come from the folder's own file: the scheduled job has none of your shell's environment. */
function keyCheck() {
  if (me.keySource === "repo") return true;
  say(`AgentOrb: ${folder} has no agent key of its own (.agentorb.local.json)${me.keySource === "env" ? "; the AGENTORB_KEY in your shell isn't seen by a scheduled job" : ""}.`);
  say("Connect it first with /agentorb:init, then set up the runner.");
  return false;
}

/** PATH for the job: node's and claude's folders first (nvm, ~/.local/bin aren't on a scheduler's PATH). */
function jobPath(sep) {
  const dirs = [dirname(process.execPath)];
  const claude = which("claude");
  if (claude) dirs.push(dirname(claude));
  return [...new Set(dirs)].join(sep);
}

/* ---------------------------------------------------------------- Linux and WSL: crontab */

const CRONTAB = process.env.AGENTORB_CRONTAB || "crontab";
const FLOCK = process.env.AGENTORB_FLOCK || "flock";
const marker = `# agentorb-runner ${folder}`.replace(/%/g, "\\%");
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const cronEsc = (s) => s.replace(/%/g, "\\%");
const lockFile = `/tmp/agentorb-runner-${hash}.lock`;

function cronLine() {
  const runner = inCache
    ? `"$(ls -d "$HOME"/.claude/plugins/cache/agentorb/agentorb/*/ | sort -V | tail -1)scripts/runner.mjs"`
    : inHome
      ? `"$(ls -d "$HOME"/.agentorb/runner/*/ | sort -V | tail -1)scripts/runner.mjs"`
      : sq(join(here, "runner.mjs"));
  const path = `PATH=${sq(jobPath(":"))}:"$PATH"`;
  return cronEsc(`* * * * * cd ${sq(folder)} && ${path} flock -n ${lockFile} node ${runner} >> "$HOME/.claude/agentorb/logs/runner-${hash}.log" 2>&1 `) + marker;
}

function readCrontab() {
  const r = tool(CRONTAB, ["-l"]);
  if (r.missing) return { missing: true };
  // "no crontab for <user>" is an empty crontab, not an error.
  if (!r.ok && /no crontab/i.test(r.err + r.out)) return { lines: [] };
  if (!r.ok) return { error: r.err || `crontab -l failed (${r.status})` };
  const lines = r.out.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return { lines };
}

function writeCrontab(lines) {
  const r = tool(CRONTAB, ["-"], lines.length ? lines.join("\n") + "\n" : "");
  return r.ok ? null : r.err || `crontab - failed (${r.status})`;
}

const ours = (l) => l.endsWith(marker);
/** A runner line someone wrote by hand for this folder (a `cd <folder>` and runner.mjs, without our marker). */
function handMade(l) {
  if (ours(l) || /^\s*#/.test(l) || !l.includes("runner.mjs")) return false;
  const m = l.match(/\bcd\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
  if (!m) return false;
  const p = (m[1] ?? m[2] ?? m[3]).replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home);
  return resolve(p) === resolve(folder);
}

function cronMissing() {
  const p = platform();
  say("AgentOrb: `crontab` isn't installed, so there's nothing to schedule the runner with.");
  say(p === "wsl" ? "Install cron in this WSL distro (Ubuntu or Debian: `sudo apt install cron`), start it (`sudo service cron start`), then run this again." : "Install cron (Debian or Ubuntu: `sudo apt install cron`; Fedora: `sudo dnf install cronie && sudo systemctl enable --now crond`), then run this again.");
}

/** Is a cron daemon running? Read from /proc (no pgrep needed). null when it can't tell. */
function cronRunning() {
  if (process.env.AGENTORB_CRON_RUNNING) return process.env.AGENTORB_CRON_RUNNING === "1";
  try {
    for (const pid of readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        if (/^(cron|crond|cronie)$/.test(readFileSync(`/proc/${pid}/comm`, "utf8").trim())) return true;
      } catch {
        /* gone */
      }
    }
    return false;
  } catch {
    return null;
  }
}

/** Does systemd run this distro? Then an enabled cron starts with it. */
function systemdHere() {
  try {
    return readFileSync("/proc/1/comm", "utf8").trim() === "systemd";
  } catch {
    return false;
  }
}

function wslCronNote() {
  if (platform() !== "wsl") return;
  const up = cronRunning();
  const systemd = systemdHere();
  if (up === true) say(`cron is running in this WSL distro.${systemd ? "" : " WSL doesn't start it again after a restart: run `sudo service cron start` each time, or turn on systemd in /etc/wsl.conf ([boot] systemd=true) and `sudo systemctl enable cron`."}`);
  else if (up === false) say(`cron is NOT running in this WSL distro, so the runner won't start. Start it: ${systemd ? "`sudo systemctl enable --now cron`" : "`sudo service cron start` (and again after each WSL restart; or turn on systemd in /etc/wsl.conf, [boot] systemd=true, then `sudo systemctl enable cron`)"}.`);
  const kept = keeperState();
  if (kept.installed) say(`It works while you're signed in to Windows, with no WSL window open: Windows keeps WSL running (Task Scheduler task "${keeperName}"${kept.running ? "" : "; not running right now, it starts when you next sign in"}).`);
  else say(`It works while WSL is running, and WSL shuts down soon after its last window closes. To keep WSL running in the background: ${keepLine("on")}`);
}

/** When the runner works, in one line, for the systems where nothing else needs saying (0.43.3). */
const WORKS_WHEN = {
  linux: "It works whenever this computer is on, with no window open.",
  darwin: "It works while you're logged in and the Mac is awake, with no window open.",
  win32: "It works while you're signed in to Windows and the PC is awake, with no window open.",
};

/* ---------------------------------------------------------------- WSL: keep it running (0.43.3, opt-in) */

/**
 * WSL shuts a distro down soon after its last window closes, and the runner with it. Only when the person asks, a
 * Windows logon task holds one idle command open in the distro, which keeps it (and cron) up. One task per distro,
 * shared by every folder's runner here; it needs no admin rights, and nothing in WSL's own settings changes.
 */
const distro = process.env.WSL_DISTRO_NAME || "";
const keeperName = `AgentOrb keep WSL running (${distro})`;
const keepLine = (on) => (me.link?.engine === "codex" ? `npx -y github:x-enial/agentorb-plugin runner keep-wsl ${on}` : `/agentorb:runner keep-wsl ${on}`);
/** A Windows program: by its full path, since a WSL shell may not have Windows' folders on its PATH. */
const winTool = (name) => (existsSync(`/mnt/c/Windows/System32/${name}`) ? `/mnt/c/Windows/System32/${name}` : name);
const winSchtasks = () => process.env.AGENTORB_SCHTASKS || winTool("schtasks.exe");

function keeperState() {
  if (platform() !== "wsl" || !distro) return { installed: false };
  const r = tool(winSchtasks(), ["/Query", "/TN", keeperName, "/FO", "LIST"]);
  if (r.missing) return { missing: true, installed: false };
  return r.ok ? { installed: true, running: /^Status:\s*Running/im.test(r.out) } : { installed: false };
}

function keeperXml(user) {
  const cmd = `& "$env:SystemRoot\\System32\\wsl.exe" -d '${distro.replace(/'/g, "''")}' --exec sleep infinity`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Keeps WSL (${xml(distro)}) running in the background, so AgentOrb's runners there keep working with no WSL window open. Turn it off with ${xml(keepLine("off"))}</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xml(user)}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>${xml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>powershell.exe</Command>
      <Arguments>${xml(`-NoProfile -NonInteractive -WindowStyle Hidden -Command ${cmd}`)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function keepWsl(on) {
  if (platform() !== "wsl") return say("AgentOrb: this is only for WSL. " + (WORKS_WHEN[platform()] ?? "")), 1;
  if (!distro) return say("AgentOrb: this WSL distro's name isn't known here (WSL_DISTRO_NAME). Run this from a WSL terminal."), 1;
  const s = keeperState();
  if (s.missing) return say("AgentOrb: Windows' Task Scheduler can't be reached from this WSL distro (Windows programs are turned off in it), so nothing changed."), 1;
  if (on === null) return wslCronNote(), 0;
  if (!on) {
    if (!s.installed) return say("Windows isn't keeping WSL running for AgentOrb; nothing to remove."), 0;
    tool(winSchtasks(), ["/End", "/TN", keeperName]);
    const r = tool(winSchtasks(), ["/Delete", "/TN", keeperName, "/F"]);
    if (!r.ok) return say(`AgentOrb: couldn't remove the Windows task "${keeperName}" (${r.err || r.status}). Remove it in Task Scheduler.`), 1;
    return say(`Removed the Windows task "${keeperName}". WSL shuts down soon after its last window closes again, and the runner with it.`), 0;
  }
  const user = (process.env.AGENTORB_WINDOWS_USER || tool(winTool("whoami.exe"), []).out).trim();
  if (!user) return say("AgentOrb: couldn't read your Windows user name, so nothing changed."), 1;
  const file = join(home, ".claude", "agentorb", "bin", "keep-wsl.xml");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(keeperXml(user), "utf16le")]));
  const path = tool("wslpath", ["-w", file]).out.trim() || file;
  const r = tool(winSchtasks(), ["/Create", "/TN", keeperName, "/XML", path, "/F"]);
  rmSync(file, { force: true });
  if (!r.ok) return say(`AgentOrb: Windows' Task Scheduler didn't take the task (${r.err || r.status}). Nothing changed.`), 1;
  if (!s.running) tool(winSchtasks(), ["/Run", "/TN", keeperName]);
  say(`WSL (${distro}) stays running from now on: a Windows task, "${keeperName}", starts it when you sign in to Windows and holds it open. It uses some memory all the time. Turn it off with ${keepLine("off")}`);
  if (!systemdHere()) {
    say("One more step, or the runner won't come back after a restart: this distro doesn't start cron by itself. Add these two lines to /etc/wsl.conf (it needs sudo):");
    say("  [boot]");
    say("  systemd=true");
    say("Then run `sudo systemctl enable cron` after restarting WSL (`wsl --shutdown` in a Windows terminal, which closes every WSL window).");
  } else if (cronRunning() === false) say("cron isn't running here, so the runner won't start: `sudo systemctl enable --now cron`.");
  return 0;
}

/** The runner process for this folder on Linux: its pid (a node runner.mjs whose working folder is this one). */
function linuxRunnerPid() {
  try {
    for (const pid of readdirSync("/proc")) {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
      try {
        const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
        if (!cmd.some((a) => a.endsWith("runner.mjs")) || !/node/.test(basename(cmd[0] ?? ""))) continue;
        if (resolve(readlinkSync(`/proc/${pid}/cwd`)) === resolve(folder)) return Number(pid);
      } catch {
        /* gone, or not ours to read */
      }
    }
  } catch {
    /* no /proc */
  }
  return null;
}

/** Is the folder's lock held (a runner holds it while it runs)? null when flock can't say. */
function lockHeld() {
  if (!existsSync(lockFile)) return false;
  const r = tool(FLOCK, ["-n", lockFile, "true"]);
  if (r.missing) return null;
  return !r.ok;
}

function cronStatus() {
  const tab = readCrontab();
  if (tab.missing) return cronMissing();
  if (tab.error) return say(`AgentOrb: couldn't read your crontab (${tab.error}).`), 1;
  const mine = tab.lines.filter(ours);
  const hand = tab.lines.filter(handMade);
  if (mine.length) say(`Background runner for ${folder}: installed (a crontab line, every minute; marked "agentorb-runner").`);
  else if (hand.length) say(`Background runner for ${folder}: a crontab line you added by hand starts it (not managed here; \`install --replace\` swaps it for a managed one).`);
  else say(`Background runner for ${folder}: not installed.`);
  const pid = linuxRunnerPid();
  const held = lockHeld();
  say(pid ? `The runner is running (pid ${pid}).` : held ? "The runner is running (its lock is held)." : "The runner isn't running right now.");
  if (mine.length || hand.length) wslCronNote();
  tailReport();
}

function cronInstall(replace) {
  if (!keyCheck()) return 1;
  const tab = readCrontab();
  if (tab.missing) return cronMissing(), 1;
  if (tab.error) return say(`AgentOrb: couldn't read your crontab (${tab.error}). Nothing changed.`), 1;
  if (!which("flock") && !process.env.AGENTORB_FLOCK) say("Note: `flock` isn't on your PATH (it's in util-linux); without it the line won't start. Install util-linux.");
  const line = cronLine();
  const hand = tab.lines.filter(handMade);
  if (hand.length && !replace) {
    say(`AgentOrb: your crontab already starts a runner for ${folder} with a line you added by hand. Left it as it is.`);
    say("A second line would mean two runners for one agent. To swap yours for a managed one, run install with --replace.");
    return 0;
  }
  const kept = tab.lines.filter((l) => !ours(l) && !(replace && handMade(l)));
  const had = tab.lines.filter(ours);
  if (had.length === 1 && had[0] === line && !(replace && hand.length)) {
    say(`Background runner for ${folder}: already installed; nothing changed.`);
  } else {
    mkdirSync(logDir, { recursive: true });
    const err = writeCrontab([...kept, line]);
    if (err) return say(`AgentOrb: couldn't write your crontab (${err}). Nothing changed.`), 1;
    say(`Background runner for ${folder}: installed${had.length ? " (updated the line)" : ""}${replace && hand.length ? ", replacing the line you added by hand" : ""}. Your other crontab lines are unchanged.`);
    say("cron starts it within a minute and keeps it going (one at a time); it takes work, messages and due routines, and holds off while you're active in this folder (it resumes 10 minutes after your last turn or tool call, or as soon as the session closes).");
  }
  if (!inCache && !inHome) say(`Note: this plugin isn't in Claude Code's plugin cache, so the line points at ${here} directly; updates elsewhere won't be picked up.`);
  if (!which("claude")) say("Note: `claude` isn't on your PATH here, so runs can't start. Install Claude Code or add it to PATH, then run install again.");
  say(`Log: ${logFile}`);
  if (WORKS_WHEN[platform()]) say(WORKS_WHEN[platform()]);
  wslCronNote();
  say(offLine);
  return 0;
}

function cronUninstall() {
  const tab = readCrontab();
  if (tab.missing) return cronMissing(), 1;
  if (tab.error) return say(`AgentOrb: couldn't read your crontab (${tab.error}). Nothing changed.`), 1;
  const had = tab.lines.filter(ours);
  if (had.length) {
    const err = writeCrontab(tab.lines.filter((l) => !ours(l)));
    if (err) return say(`AgentOrb: couldn't write your crontab (${err}). Nothing changed.`), 1;
    say(`Background runner for ${folder}: removed its crontab line. Your other lines are unchanged.`);
  } else say(`Background runner for ${folder}: no managed crontab line; nothing to remove.`);
  // Windows keeps WSL up for the runners: the last one out takes that with it.
  if (keeperState().installed) {
    if (tab.lines.some((l) => !ours(l) && !/^\s*#/.test(l) && l.includes("runner.mjs"))) say(`Windows still keeps WSL running for your other runners here (${keepLine("off")} stops that).`);
    else keepWsl(false);
  }
  const hand = tab.lines.filter(handMade);
  if (hand.length) say("A runner line you added by hand for this folder is still in your crontab (left as it is); remove it with `crontab -e` to stop it for good.");
  const pid = linuxRunnerPid();
  if (pid && !hand.length) {
    try {
      process.kill(pid, "SIGTERM");
      say(`Asked the running runner (pid ${pid}) to stop; it finishes the step it's on first (up to a few minutes).`);
    } catch (e) {
      say(`The runner (pid ${pid}) is still running and couldn't be stopped (${e.code ?? e.message}).`);
    }
  }
  return 0;
}

/* ---------------------------------------------------------------- macOS and Windows: a small launcher */

/**
 * launchd and Task Scheduler start a program, not a shell line, so a launcher picks the newest installed plugin (an
 * update takes effect without touching the job) and starts its runner.mjs; with --log it writes the output there.
 */
const launcherFile = join(home, ".claude", "agentorb", "bin", "agentorb-runner.mjs");
function writeLauncher() {
  const src = `// Written by the AgentOrb plugin (runner-setup.mjs): starts the newest installed plugin's runner. Safe to delete with the job.
import { spawn } from "node:child_process";
import { existsSync, openSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const cache = ${inHome ? 'join(homedir(), ".agentorb", "runner")' : 'join(homedir(), ".claude", "plugins", "cache", "agentorb", "agentorb")'};
const num = (v) => v.split(/[.-]/).map((x) => (/^\\d+$/.test(x) ? Number(x) : -1));
const newer = (a, b) => { const x = num(a), y = num(b); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0); return 0; };
let dirs = [];
try { dirs = readdirSync(cache).filter((d) => existsSync(join(cache, d, "scripts", "runner.mjs"))).sort(newer); } catch { /* no cache */ }
const runner = dirs.length ? join(cache, dirs[dirs.length - 1], "scripts", "runner.mjs") : ${JSON.stringify(join(here, "runner.mjs"))};
const i = process.argv.indexOf("--log");
const out = i > 0 ? openSync(process.argv[i + 1], "a") : "inherit";
const child = spawn(process.execPath, [runner], { stdio: ["ignore", out, out], windowsHide: true });
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => child.kill(s));
child.on("exit", (code) => process.exit(code ?? 0));
`;
  mkdirSync(dirname(launcherFile), { recursive: true });
  if (!existsSync(launcherFile) || readFileSync(launcherFile, "utf8") !== src) writeFileSync(launcherFile, src);
}
/** Remove the launcher when no other folder's job uses it. */
function maybeRemoveLauncher(stillUsed) {
  if (!stillUsed) rmSync(launcherFile, { force: true });
}

/* ---------------------------------------------------------------- macOS: launchd */

const LAUNCHCTL = process.env.AGENTORB_LAUNCHCTL || "launchctl";
const label = `com.agentorb.runner.${hash}`;
const agentsDir = join(home, "Library", "LaunchAgents");
const plistFile = join(agentsDir, `${label}.plist`);
const uid = () => (typeof process.getuid === "function" ? process.getuid() : userInfo().uid);
const domain = () => `gui/${uid()}`;
const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function plist() {
  const path = `${jobPath(":")}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <!-- agentorb-runner ${xml(folder)} -->
  <key>ProgramArguments</key>
  <array>
    <string>${xml(process.execPath)}</string>
    <string>${xml(launcherFile)}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(folder)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(path)}</string>
    <key>PWD</key><string>${xml(folder)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict>
</plist>
`;
}

function launchdState() {
  const r = tool(LAUNCHCTL, ["print", `${domain()}/${label}`]);
  if (r.missing) return { missing: true };
  if (!r.ok) return { loaded: false };
  const pid = r.out.match(/\bpid = (\d+)/)?.[1];
  return { loaded: true, running: /\bstate = running\b/.test(r.out) || Boolean(pid), pid: pid ? Number(pid) : null };
}

function launchdStatus() {
  const s = launchdState();
  const file = existsSync(plistFile);
  say(`Background runner for ${folder}: ${file ? `installed (LaunchAgent ${label})` : "not installed"}${file && s.loaded === false ? ", but not loaded (run install again to load it)" : ""}.`);
  if (s.missing) say("launchctl isn't available, so its state can't be read.");
  else say(s.running ? `The runner is running${s.pid ? ` (pid ${s.pid})` : ""}.` : "The runner isn't running right now.");
  tailReport();
}

function launchdInstall() {
  if (!keyCheck()) return 1;
  writeLauncher();
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  const want = plist();
  const same = existsSync(plistFile) && readFileSync(plistFile, "utf8") === want;
  const s = launchdState();
  if (s.missing) return say("AgentOrb: launchctl isn't available, so the runner can't be scheduled."), 1;
  if (same && s.loaded) {
    say(`Background runner for ${folder}: already installed; nothing changed.`);
  } else {
    if (s.loaded) tool(LAUNCHCTL, ["bootout", `${domain()}/${label}`]);
    writeFileSync(plistFile, want);
    const r = tool(LAUNCHCTL, ["bootstrap", domain(), plistFile]);
    if (!r.ok) return say(`AgentOrb: wrote ${plistFile} but launchctl couldn't load it (${r.err || r.status}). Try: launchctl bootstrap ${domain()} "${plistFile}"`), 1;
    say(`Background runner for ${folder}: installed (LaunchAgent ${label}). It starts now and at every login, and restarts if it stops.`);
    say("It takes work, messages and due routines, and holds off while you're active in this folder (it resumes 10 minutes after your last turn or tool call, or as soon as the session closes).");
  }
  if (!which("claude")) say("Note: `claude` isn't on your PATH here, so runs can't start. Install Claude Code, then run install again.");
  say(`Log: ${logFile}`);
  say(WORKS_WHEN.darwin);
  say(offLine);
  return 0;
}

function launchdUninstall() {
  const s = launchdState();
  const file = existsSync(plistFile);
  if (s.loaded) tool(LAUNCHCTL, ["bootout", `${domain()}/${label}`]);
  rmSync(plistFile, { force: true });
  let others = false;
  try {
    others = readdirSync(agentsDir).some((f) => f.startsWith("com.agentorb.runner.") && f.endsWith(".plist"));
  } catch {
    /* none */
  }
  maybeRemoveLauncher(others);
  say(file || s.loaded ? `Background runner for ${folder}: stopped and removed (LaunchAgent ${label}).` : `Background runner for ${folder}: not installed; nothing to remove.`);
  return 0;
}

/* ---------------------------------------------------------------- Windows: Task Scheduler */

const SCHTASKS = process.env.AGENTORB_SCHTASKS || "schtasks";
const taskName = `AgentOrb runner ${hash}`;
const taskXmlFile = join(home, ".claude", "agentorb", "bin", `task-${hash}.xml`);

function taskXml() {
  // PowerShell, hidden, waits for node: one window flash at logon, and the task counts as running while the runner
  // does, so the every-minute trigger never starts a second one (IgnoreNew).
  const ps = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const cmd = `$env:PATH = ${ps(jobPath(";"))} + ';' + $env:PATH; & ${ps(process.execPath)} ${ps(launcherFile)} --log ${ps(logFile)}`;
  const user = process.env.USERDOMAIN && process.env.USERNAME ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : userInfo().username;
  // With its Z: without one Task Scheduler reads the time as local, and west of UTC the every-minute check began hours late (0.43.4).
  const start = `${new Date(Date.now() + 60_000).toISOString().slice(0, 19)}Z`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>AgentOrb background runner for ${xml(folder)} (agentorb-runner)</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled><UserId>${xml(user)}</UserId></LogonTrigger>
    <TimeTrigger><StartBoundary>${start}</StartBoundary><Enabled>true</Enabled><Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition></TimeTrigger>
  </Triggers>
  <Principals><Principal id="Author"><UserId>${xml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <StartWhenAvailable>true</StartWhenAvailable>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>powershell.exe</Command>
      <Arguments>${xml(`-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "${cmd.replace(/"/g, '\\"')}"`)}</Arguments>
      <WorkingDirectory>${xml(folder)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

function taskState() {
  const r = tool(SCHTASKS, ["/Query", "/TN", taskName, "/FO", "LIST"]);
  if (r.missing) return { missing: true };
  if (!r.ok) return { installed: false };
  const status = r.out.match(/^Status:\s*(.+)$/m)?.[1]?.trim() ?? "";
  return { installed: true, running: /running/i.test(status), status };
}

function manualSchtasks() {
  say("Set it up by hand from a Windows terminal (cmd or PowerShell) instead:");
  say(`  schtasks /Create /TN "${taskName}" /XML "${taskXmlFile}" /F`);
}

function taskStatus() {
  const s = taskState();
  if (s.missing) return say("AgentOrb: schtasks isn't available, so the runner's task can't be read."), tailReport();
  say(`Background runner for ${folder}: ${s.installed ? `installed (Task Scheduler task "${taskName}")` : "not installed"}.`);
  if (s.installed) say(s.running ? "The runner is running." : `The runner isn't running right now${s.status ? ` (task: ${s.status})` : ""}.`);
  tailReport();
}

function taskInstall() {
  if (!keyCheck()) return 1;
  writeLauncher();
  mkdirSync(logDir, { recursive: true });
  const want = taskXml();
  // Task Scheduler reads task XML as UTF-16 (little-endian, with a byte-order mark).
  writeFileSync(taskXmlFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(want, "utf16le")]));
  const s = taskState();
  if (s.missing) return say("AgentOrb: schtasks isn't available."), manualSchtasks(), 1;
  const r = tool(SCHTASKS, ["/Create", "/TN", taskName, "/XML", taskXmlFile, "/F"]);
  if (!r.ok) return say(`AgentOrb: Task Scheduler didn't take the task (${r.err || r.status}).`), manualSchtasks(), 1;
  if (!s.installed) tool(SCHTASKS, ["/Run", "/TN", taskName]);
  say(`Background runner for ${folder}: ${s.installed ? "already installed (task refreshed)" : `installed (Task Scheduler task "${taskName}")`}. It runs at logon and is checked every minute, one at a time.`);
  say("It takes work, messages and due routines, and holds off while you're active in this folder (it resumes 10 minutes after your last turn or tool call, or as soon as the session closes).");
  if (!which("claude")) say("Note: `claude` isn't on your PATH here, so runs can't start. Install Claude Code, then run install again.");
  // 0.43.3: runs start with node, not bash. Claude Code itself uses Git's shell for its commands.
  if (!which("git")) say("Note: Git for Windows isn't on your PATH. Runs start without it, but Claude Code needs it to run shell commands here.");
  say(`Log: ${logFile}`);
  say(WORKS_WHEN.win32);
  say(offLine);
  return 0;
}

function taskUninstall() {
  const s = taskState();
  if (s.missing) return say("AgentOrb: schtasks isn't available. Remove it by hand:"), say(`  schtasks /End /TN "${taskName}" & schtasks /Delete /TN "${taskName}" /F`), 1;
  if (s.installed) {
    tool(SCHTASKS, ["/End", "/TN", taskName]);
    const r = tool(SCHTASKS, ["/Delete", "/TN", taskName, "/F"]);
    if (!r.ok) return say(`AgentOrb: couldn't remove the task (${r.err || r.status}). Try: schtasks /Delete /TN "${taskName}" /F`), 1;
  }
  rmSync(taskXmlFile, { force: true });
  let others = false;
  try {
    others = readdirSync(dirname(launcherFile)).some((f) => /^task-.*\.xml$/.test(f));
  } catch {
    /* none */
  }
  maybeRemoveLauncher(others);
  say(s.installed ? `Background runner for ${folder}: stopped and removed (task "${taskName}").` : `Background runner for ${folder}: not installed; nothing to remove.`);
  return 0;
}

/* ---------------------------------------------------------------- shared */

function tailReport() {
  const t = logTail(3);
  if (!t) return say("No log yet.");
  say(`Log (${logFile}), last written ${ago(t.age)}:`);
  for (const l of t.lines) say(`  ${l}`);
}

/** `installed`: no output; exit 0 when this folder has a runner (managed or added by hand), 2 when it has none. */
function installedQuiet() {
  const p = platform();
  if (p === "darwin") return existsSync(plistFile) ? 0 : 2;
  if (p === "win32") return taskState().installed ? 0 : 2;
  const tab = readCrontab();
  if (tab.error) return 0; // can't tell: say nothing rather than warn wrongly
  return tab.lines.some((l) => ours(l) || handMade(l)) ? 0 : 2;
}

const [cmd = "status", ...flags] = process.argv.slice(2);
if (cmd === "installed") process.exit(installedQuiet());
// `code on|off`: may this agent's background runs change code (config.mjs runMode)? Only a code-editing role asks.
if (cmd === "code") {
  if (!me.localDir) {
    say(`AgentOrb: ${folder} has no agent key of its own (.agentorb.local.json); /agentorb:init connects it first.`);
    process.exit(1);
  }
  const on = flags[0] === "on" ? true : flags[0] === "off" ? false : null;
  if (on === null) {
    say(`Background runs here: ${runMode(me) === "board-only" ? "board-only (no file changes; code cards are left labelled Code for your session)" : me.codeOnItsOwn ? "may change code (they wait while you're active here)" : "full tools (this role isn't a code-editing one)"}. Usage: runner-setup.mjs code on | off`);
    process.exit(0);
  }
  writeCodeOnItsOwn(me.localDir, on);
  say(on ? "This agent's background runs may change code here now. They wait while you're active in this folder (10 minutes after your last turn), as before." : "This agent's background runs are board-only again: no file changes, they don't wait for you, and code cards are left labelled Code for your session.");
  say("The runner picks this up within a minute; no restart needed.");
  process.exit(0);
}
// `keep-wsl on|off`: should Windows keep this WSL distro running, so the runner works with no window open? Opt-in.
if (cmd === "keep-wsl") process.exit(keepWsl(flags[0] === "on" ? true : flags[0] === "off" ? false : null));
const p = platform();
const impl = p === "darwin" ? { status: launchdStatus, install: launchdInstall, uninstall: launchdUninstall } : p === "win32" ? { status: taskStatus, install: taskInstall, uninstall: taskUninstall } : { status: cronStatus, install: () => cronInstall(flags.includes("--replace")), uninstall: cronUninstall };
const alias = { on: "install", off: "uninstall", remove: "uninstall" };
const run = impl[alias[cmd] ?? cmd];
if (!run) {
  say("Usage: runner-setup.mjs status | install [--replace] | uninstall | code [on|off] | keep-wsl [on|off]");
  process.exit(1);
}
if (!me.link) say(`Note: ${folder} isn't linked to a board yet (.agentorb.json); /agentorb:init connects it.`);
// A branch may end in `return say(...)` (true): only a number is an exit code; anything else is a plain stop.
const code = await run();
process.exit(typeof code === "number" ? code : 0);
