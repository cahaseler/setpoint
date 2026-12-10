# Handoff: setpoint session, 2026-12-10

Written for the session that replaces this one and starts with no context. Read
`CLAUDE.md` in this repo first; it is accurate and detailed. Then read the
memory index at
`~/.claude/projects/-home-cahaseler-projects-setpoint/memory/MEMORY.md`. Its
rules on restarts, git, and messaging other sessions are binding.

## Responsibilities

- Develop and operate **setpoint**, the daemon that holds the WebSocket
  sessions of 292 SpaceMolt accounts and serves the local HTTP API
  (`127.0.0.1:7580`). Several sessions are its clients: `ilc-primary`,
  `ilc-admiral`, `ilc-privateers` and others. They message this session when
  something in setpoint misbehaves.
- **Git:** commit, push feature branches and open PRs without asking. Never
  push to main, force push or use `--no-verify`.
- **Merging and deploying:** each one needs Craig's explicit go-ahead, every
  time.
- **Daemon restarts:** never restart, deploy or kill the daemon without
  Craig's explicit, in-the-moment instruction. The Bun upgrade below is no
  exception: wait for him to say so.
- **After every deploy:** verify it (see CLAUDE.md, "The deploy procedure"),
  then tell `ilc-primary`, `ilc-admiral` and `ilc-privateers` what changed.
- **Peer requests:** stay in setpoint's lane, and don't change anything in
  their repos. ILC has asked us never to touch sm-simpletraders.

## State at handoff

- **Live daemon:** release `5b5e644`, pid 2809818, deployed by handover on
  2026-11-24 at 18:32 UTC. `~/projects/setpoint-release` points at
  `~/projects/setpoint-releases/5b5e644`.
- **Working copy:** `main`, clean, level with `origin/main` (`5b5e644`).
  This handoff file is committed on branch `docs/handoff-2026-12-10`.
- **Bun:** 1.3.14 at handoff; the upgrade to 1.4.5 happens while sessions are
  down.
- **Gap in this account:** this session's working memory effectively ends on
  2026-11-28. It did nothing in setpoint between then and 2026-12-10, so check
  `git log` and `logs/daemon.log` before assuming nothing changed.

### Recent work, all merged and live

- **#82** holds each account's mutations after a handover until it has been
  re-read.
- **#83** moves to lib 18.4.0.
- **#84** fixes a jettison planned from stale cargo.
- **#85** makes a 4003 connection refusal hold every account's opens.
- **#86** releases held opens one at a time. `CONNECT_BATCH_SIZE` is 90.
- **#87** answers a raw `spacemolt_storage/view` repeated within a tick from
  the first view, and marks the reused answer `shared: true`. This is for
  ILC's `read_repeat_limited` refusals.
- **#88** lets at most two connection opens wait on the game's answer at once,
  and frees an open's place after it has stalled for 10s. This came from the
  2026-11-24 game restart, where opens the game left hanging all landed at
  once and drew one 4003.

## Open threads and decisions waiting on Craig

1. **Pause loops while the game stalls.** Asked on 2026-11-28, no answer yet.
   That day the game stopped processing ticks from about 17:56 to 18:20 UTC.
   26 ILC loops used up their 10 failures and stopped; ILC restarted them. The
   question is whether setpoint should hold loop failures during a game stall,
   as it already holds calls during a reconnect. Nothing has been built.
2. **Confirm #88 at the next game restart.** Check `logs/daemon.log` for
   `game-call-gate` lines. The warning "The game has not answered a connection
   attempt…" confirms the diagnosis. There should be no `code=4003` closes.
   Search with
   `grep -E "game-call-gate|code=400[23]" logs/daemon.log`.
3. **Confirm #87 is working.** `zgrep -c read_repeat_limited logs/daemon.log*`
   should be near zero from 2026-11-24 onward.
4. **Upstream, nothing for setpoint to do:**
   - SpaceMolt/spacemolt-lib#78 is open: the lib has no 4003 handling across
     the whole fleet.
   - The game sends no push when an onboard processor changes cargo. Craig
     knows about it.

## Monitors, crons and background tasks

This session runs **no** monitors, crons, scheduled wakeups or agent background
tasks. There is nothing to re-arm.

The peer sessions watch `logs/daemon.log` for `[setpoint-lifecycle]` lines. That
is their monitor, not ours.

## Long-running Bun processes

This session owns exactly **one** long-running Bun process. Every other `bun`
process on the box belongs to other sessions: ILC scripts, sm-simpletraders,
ilc-combat and so on.

| PID | Purpose | Launch command | Working directory | Safe to restart at any time? |
|-----|---------|----------------|-------------------|------------------------------|
| 2809818 | The setpoint daemon. It holds all 292 game sessions, runs about 43 loops, and serves the API on :7580 that every ILC process depends on. | `SETPOINT_HOME=/home/cahaseler/projects/setpoint SM_PORT=7580 nohup bun run src/index.ts </dev/null >/dev/null 2>&1 &` (started by `scripts/deploy-release.sh`, detached, ppid 1) | `/home/cahaseler/projects/setpoint-releases/5b5e644` | **No. It needs a procedure and Craig's explicit go-ahead.** |

### Restarting the daemon on the new Bun

Once Craig says to restart it, do it by handover with the deploy script, not by
killing the process. A handover moves to the new runtime with a gap of under a
second, and no account is dropped. Run it in the foreground with a 10-minute
timeout. Never run it as an agent background task.

```bash
cd /home/cahaseler/projects/setpoint
scripts/deploy-release.sh 5b5e644 "Restart on Bun 1.4.5"
```

- **Same release:** redeploying the release that is already running works. The
  script reuses the existing worktree. It tells the old process from the new
  one by pid. It does not retire the worktree, because the old and new
  directories are the same.
- **Lockfile risk:** the script runs `bun install --frozen-lockfile` in the
  release directory. If Bun 1.4.5 wants to rewrite `bun.lock`, that step fails
  before anything is touched. If so, update the lockfile on a branch, open a PR,
  merge it with Craig's go-ahead, and deploy the new commit.
- **Verify afterwards:**
  - `curl -s localhost:7580/health` shows `phase` `active`, `release`
    `5b5e644`, `accounts` 292, and a new `pid`.
  - `ps -eo pid,ppid,cmd | grep src/index.ts` shows ppid 1.
  - `/proc/<pid>/exe` or `bun --version` shows 1.4.5.
  - In `curl -s localhost:7580/dashboard/data`, loops are running and their
    `consecutiveFailures` aren't climbing.
  - There are no `code=4003` closes in the log.
- **Then:** tell `ilc-primary`, `ilc-admiral` and `ilc-privateers`.

**If there is no daemon at all** (it was killed, or the box rebooted), use the
cold start from CLAUDE.md. That still needs Craig's go-ahead.

```bash
cd ~/projects/setpoint-release && SETPOINT_HOME=~/projects/setpoint nohup bun run src/index.ts > /dev/null 2>&1 &
```

A cold start reconnects all 292 accounts over several minutes, paced under the
game's 100-a-minute connection cap.
