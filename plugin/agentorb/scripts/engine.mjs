/*
 * Starting and stopping the engine (Claude Code or Codex) the same way on every system.
 *
 * On Windows a tool installed with npm is a .cmd file, which Node can't start without a shell (and a shell would mangle
 * the prompt), so the program behind it is started instead. And a signal there ends one process only, never what it
 * started, so a run is ended with taskkill, which takes the whole tree.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

const PACKAGES = { claude: "@anthropic-ai/claude-code", codex: "@openai/codex" };
const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** [program, its first arguments] for `claude` or `codex`: the bare name everywhere but Windows. */
export function engineCommand(name, { platform = process.platform, path = process.env.PATH ?? "", sep = delimiter } = {}) {
  if (platform !== "win32") return [name, []];
  for (const d of path.split(sep).filter(Boolean)) {
    if (isFile(join(d, `${name}.exe`))) return [join(d, `${name}.exe`), []];
    if (!isFile(join(d, `${name}.cmd`))) continue;
    const root = join(d, "node_modules", ...PACKAGES[name].split("/"));
    try {
      const { bin } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      const file = join(root, typeof bin === "string" ? bin : bin[name]);
      if (existsSync(file)) return /\.exe$/i.test(file) ? [file, []] : [process.execPath, [file]];
    } catch {
      /* not an npm install we know: try the next folder */
    }
  }
  return [name, []];
}

/** End a process and everything it started. `group`: it leads its own process group (spawned detached, not on Windows). */
export function endTree(child, signal = "SIGTERM", { group = false } = {}) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(group ? -child.pid : child.pid, signal);
  } catch {
    /* already gone */
  }
}
