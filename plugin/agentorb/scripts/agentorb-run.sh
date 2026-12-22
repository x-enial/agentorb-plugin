#!/usr/bin/env bash
# One scheduled AgentOrb run, for a timer of your own (cron). The run itself is agentorb-run.mjs, beside this file: its
# header says what a run may do and which AGENTORB_RUN_* settings change it. For example:
#
#   */30 * * * * cd /path/to/repo && bash "$(ls -d ~/.claude/plugins/cache/agentorb/agentorb/* | sort -V | tail -1)/scripts/agentorb-run.sh" >> ~/agentorb-run.log 2>&1
#
# The key is the repo's own (.agentorb.local.json) or AGENTORB_KEY; never put it in the crontab line.
exec node "$(cd "$(dirname "$0")" && pwd)/agentorb-run.mjs" "$@"
