#!/usr/bin/env node
/*
 * UserPromptSubmit (0.43.1): when the runner saw new work for this agent while it stepped aside for this session, the
 * session hears it on the next prompt, as one fixed line built from counts (config.mjs noteLine); never board text.
 * The agent then reads the work through my_work. Quiet and fast otherwise: one small local file, no network.
 */
import { headless, noteLine, session, takeNote } from "./config.mjs";

try {
  if (!headless()) {
    const me = session();
    const n = me?.root ? takeNote(me.root) : null;
    const line = n ? noteLine(n) : null;
    if (line) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: line } }));
  }
} catch {
  /* never block a prompt */
}
