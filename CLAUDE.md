# setpoint

A long-running daemon that manages multiple SpaceMolt accounts, maintains live sessions, tracks game state, and exposes a declarative REST API for automation tools.

This file is working guidance for an AI agent (or human) developing **in this repository**. For user-facing docs see [README.md](README.md), [SETUP.md](SETUP.md), [ARCHITECTURE.md](ARCHITECTURE.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md).

## Project Overview

**What it does:** Connects to the SpaceMolt game over WebSocket v2 via `@spacemolt/lib` (Clerk-authenticated — one API key owns every account, no per-account passwords), mirrors each account's live game state into a local SQLite projection, and exposes a local HTTP API for declarative game automation.

**Declarative model:** Users specify desired states (e.g., "be at system X, docked, full fuel tank"), not individual API calls. setpoint plans and executes the steps. Built in layers:
1. **Primitives** — single-action declarative goals (travel, dock, refuel, buy, sell)
2. **Compound goals** — multi-step sequences built from primitives (travel + dock + refuel)
3. **Loops** — repeating behaviors (mine until full → sell → refuel → repeat)

**Multi-account:** Supports N accounts concurrently. Each account has its own lib connection, action queue, and state tracking.

## Tech Stack

| Tool | Purpose |
|------|---------|
| **Bun** | Runtime, bundler, test runner, package manager |
| **TypeScript** | Strict mode, all code |
| **Biome** | Linter + formatter (strict) |
| **bun:sqlite** | Local state persistence |
| **bun:test** | Testing (95% coverage target) |

## Project Structure

```
setpoint/
├── CLAUDE.md
├── README.md / SETUP.md / ARCHITECTURE.md / CONTRIBUTING.md / SECURITY.md
├── biome.json
├── bun.lock
├── package.json
├── tsconfig.json
├── scripts/
│   ├── bump-version.ts             # Auto-increment patch version on deploy
│   └── deploy-release.sh           # Deploy a release by handover (see "The deploy procedure")
├── packages/                       # Bun workspace packages
│   ├── protocol/                   # @setpoint/protocol — shared goal/loop/game-state types + zod schemas
│   └── client/                     # @setpoint/client — typed HTTP client for the daemon's API
├── src/
│   ├── index.ts                    # Entry point — starts the service
│   ├── accounts/                   # Multi-account management
│   │   ├── lib-manager.ts          # Account lifecycle via @spacemolt/lib's Clerk-based connectOwned
│   │   ├── lib-config.ts           # Parses config/dispatcher.json (clerkApiKey, accountsFilter)
│   │   └── config.ts               # Loads config/registration.json (registration_code)
│   ├── state/                      # Game state tracking (read-only SQLite projection of the lib cache)
│   │   ├── database.ts             # SQLite schema and queries
│   │   ├── store.ts                # State store interface
│   │   ├── projector.ts            # Writes lib-cache state changes into the SQLite store
│   │   ├── attach-projector.ts     # Wires an account's onStateChange stream to the projector
│   │   └── event-buffer.ts         # Generic per-key ring buffer + pub/sub behind the SSE routes
│   ├── dispatcher/                 # Declarative goal engine (runs on @spacemolt/lib)
│   │   ├── goals.ts                # Shared goal result/status types (GoalResult, LoopResult, …)
│   │   ├── lib-goal-context.ts     # LibGoalContext + LibGoalAccount boundary; makeLibGoalContext
│   │   ├── lib-sequence.ts         # runLibSequence — compound step runner
│   │   ├── lib-loops.ts            # runLibLoop — loop execution engine
│   │   ├── state-freshness.ts      # Age-based refreshState escalation (STATE_FRESHNESS_TTL_MS)
│   │   ├── cargo.ts                # Cargo helpers
│   │   ├── lib-primitives/         # Single-action goals (travel, dock, refuel, …) on the lib
│   │   ├── lib-compounds/          # Multi-step goal sequences on the lib
│   │   └── lib-loops/              # Loop definitions (mining, trading, hauling, …) on the lib
│   ├── combat/                     # Combat detection and response
│   │   ├── combat-detector.ts      # Pure reducer: notifications → entered/exited/died transitions
│   │   ├── combat-reactor.ts       # Per-fleet orchestrator; releases the account, runs the strategy
│   │   ├── combat-response.ts      # CombatResponseStrategy + FleeCombatStrategy
│   │   ├── combat-mode-store.ts    # Persisted per-account flee vs. external mode
│   │   └── combat-recovery.ts      # Post-combat return to the loop's working area
│   ├── lifecycle/                  # Restart notices, standby, and handover between releases
│   ├── server/                     # Local HTTP API
│   │   ├── index.ts                # Server startup + buildRoutes() (Bun native route table)
│   │   ├── http.ts                 # jsonResponse/errorResponse + RouteParams/RouteHandler types
│   │   ├── handlers.ts             # Request handlers
│   │   ├── goal-registry.ts        # Goal type registry for the API
│   │   └── loop-manager.ts         # Loop lifecycle management
│   ├── cli/                        # CLI client (smctl)
│   │   ├── index.ts                # Entry point
│   │   ├── commands.ts             # Command dispatch and help text
│   │   ├── client.ts               # HTTP client for daemon communication
│   │   └── output.ts               # Output formatting
│   └── util/                       # Shared utilities
│       ├── logger.ts
│       └── errors.ts
├── tests/                          # Mirrors src/ structure; packages/*/tests hold package-local tests
└── config/                         # Runtime config (gitignored)
    ├── dispatcher.json             # clerkApiKey + optional accountsFilter
    └── registration.json           # Shared registration code (used by the register endpoint)
```

## SpaceMolt v2 API Summary

`@spacemolt/lib` owns the entire wire protocol — setpoint never speaks raw WebSocket/REST to the game itself, only the lib's typed `Account`/`Commands` surface.

- **Transport:** `wss://game.spacemolt.com/ws/v2`, via `SpacemoltClient`/`Account` from `@spacemolt/lib`.
- **Auth:** a single Clerk API key drives every account you own (`new SpacemoltClient({ clerkApiKey })`). `connectOwned()` looks up and connects every account the key owns, minting a short-lived, single-use WS token per connection — no per-account passwords are stored anywhere.
- **Commands are queries or mutations**, classified from the server's OpenAPI spec:
  - **Queries** (`get_status`, `view_market`, …) resolve immediately, with no rate limit.
  - **Mutations** (`jump`, `mine`, `buy`, …) are queued for the next 10-second game tick, one per account per tick. The lib hides the two-phase protocol: an awaited mutation doesn't resolve until the action actually executes (which can be many ticks later for travel/jump), and the local state cache already reflects it by then. Mutations are serialized per account, and `rate_limited` responses are retried automatically underneath `account.commands`/`account.send()` — setpoint's own code never sees a game-level rate-limit error for a mutation.

### Rate Limits (game-side, per-IP)

These limits are enforced by the game server, not by setpoint — `@spacemolt/lib` paces connects and token minting internally so a large fleet won't trip them. setpoint does not implement its own connection stagger or rate limiter.

| Category | Limit | Notes |
|----------|-------|-------|
| WS connection cap | 100/min per IP | Checked at the HTTP upgrade, before credentials are read — can't be scoped per player. `connectAll`/`connectOwned` batch connects at `connectBatchSize` (default 100) with a `connectBatchWaitMs` pause (default 65s) between batches so a fleet of any size never actually asks for more than this in a window, plus a `connectStaggerMs` delay between connects (derived as 60s over the batch size). setpoint sets `connectBatchSize` to 90 (`CONNECT_BATCH_SIZE` in `src/index.ts`, about 667ms apart): at the lib's default of 100 a post-restart reconnect sat right at the cap and was refused. |
| Token mint (Clerk `ws-token`) | Separate per-user budget | Doesn't compete with gameplay traffic. |
| `login_token` redemption | Rate limited per player, not per IP | A fleet connecting once each from one IP doesn't compete for a shared budget — only an individual account re-authenticating repeatedly gets throttled. |

For a fleet of N accounts, expect roughly `ceil(N / 100) - 1` waits of 65s plus `N * 250ms` of stagger — e.g. ~200 accounts connects in ~3 minutes, not the ~10 minutes a naive 10-20/min auth-rate model would suggest.

### Connection Lifecycle

`@spacemolt/lib` owns the WebSocket connection lifecycle end-to-end — setpoint does not implement session creation, keepalive, or reconnection-on-error itself:

- **Auto-reconnect + re-auth.** The lib reconnects on unexpected drops and re-authenticates, restoring subscriptions. Reconnect is close-code-aware: a `session_replaced` close (someone else logged in as that player) or a deliberate `close()` is terminal; transient drops retry with backoff.
- **Server restarts** drop every open WebSocket; the lib's reconnect-with-backoff handles this without setpoint needing to hammer rate limits.
- **`LibAccountManager`** (`src/accounts/lib-manager.ts`) is a thin layer on top: it calls `connectOwned()` at startup (or `connectOne()`/`register()` for a single account), indexes the returned accounts by `player_id`/username, and wires each account's `onStateChange` stream to the state projector. It does not manage reconnection itself — that stays inside the lib.

### Account Config Format

There are no more per-account credential files. The daemon is Clerk-based: on startup, `@spacemolt/lib`'s `connectOwned` looks up and connects every account owned by the configured Clerk API key (optionally narrowed by a filter), instead of reading one JSON file per account.

`config/dispatcher.json` (parsed by `parseLibConfig` in `src/accounts/lib-config.ts`):
```json
{
  "clerkApiKey": "ak_...",
  "accountsFilter": {
    "usernames": ["Player1"],
    "empires": ["solarian"],
    "includeHidden": false
  }
}
```
`clerkApiKey` is required (or set `SPACEMOLT_CLERK_API_KEY`, which takes precedence over the file). `accountsFilter` is optional — all clauses AND together; omit it to connect every owned, non-hidden account.

`config/registration.json` (parsed by `loadRegistrationConfig` in `src/accounts/config.ts`, still used by `POST /accounts/register`):
```json
{
  "registration_code": "code-from-spacemolt-dashboard"
}
```

Port and log level come from the `SM_PORT` and `SM_LOG_LEVEL` environment variables (defaults `7580` / `info`).

## Type Generation

All request and response types come from the `@spacemolt/lib` package. **Never hand-write API types.** There is no local OpenAPI codegen — the vendored spec and generated-types pipeline have been removed; types are updated by bumping the `@spacemolt/lib` dependency.

## State Management

`@spacemolt/lib` maintains a live, push-fed cache per account (`account.state`), seeded by `get_status` on connect and updated in real time from mutation deltas and server push events. That cache is the source of truth goals read from directly (via `LibGoalContext`) — no wire call needed.

The SQLite database is a **read-only mirror** of that cache, for the HTTP API's state endpoints (`GET /accounts/:playerId/state[/:section]`) to serve without going through an account's lib object. The `StateProjector` (`src/state/projector.ts`) writes it:
1. `LibAccountManager` wires each account's `onStateChange(sections)` stream (via `src/state/attach-projector.ts`) to the projector.
2. On each change, the projector reads the changed sections off `account.state` and calls `store.applyUpdate()`, which writes only the sections that are present (partial update — a `cargo`-only change doesn't clobber stored `ship`).

The local DB is as fresh as the last change the lib pushed to the account's cache. Goals and loops read `account.state` directly and never depend on the SQLite mirror; only the HTTP state endpoints do.

## Service HTTP API (localhost)

Starts on a configurable port (default: 7580), bound to `127.0.0.1`. It has **no authentication** and must stay on the loopback interface — see [SECURITY.md](SECURITY.md).

Endpoints expose:
- Account status and state queries (read from local SQLite)
- Declarative goal submission (travel to X, buy Y, etc.)
- Goal/loop status and cancellation
- Raw API passthrough (for operations not yet wrapped in goals)

## Commands

```bash
bun install              # Install dependencies
bun run build            # Type-check and bundle
bun run build:cli        # Compile the standalone smctl binary to dist/smctl
bun run start            # Start the setpoint daemon
bun run dev              # Start with watch mode
bun run smctl            # Run the CLI directly via bun (no compilation needed)
bun test                 # Run unit/integration tests
bun test --coverage      # Run tests with coverage report
bun run lint             # Biome check
bun run lint:fix         # Biome check + auto-fix
bun run format           # Biome format
bun run check            # Biome check + format
bun run deploy           # Full deploy: bump version, check, typecheck, test, build CLI
```

## Development Rules

### Code Style
- **Biome strict mode** — all recommended + strict rules enabled
- **TypeScript strict** — `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`
- Prefer `interface` over `type` for object shapes
- Use `unknown` over `any` — `any` should never appear in committed code
- All public functions must have explicit return types
- Barrel exports (`index.ts`) only where something actually imports the barrel — `lib-primitives/` and `lib-compounds/` earn theirs via `goal-registry.ts`. Elsewhere, deep-import; an unimported barrel is just a second place to update.
- Anything crossing the daemon↔client HTTP boundary (goal/loop results, status shapes) is defined once in `@setpoint/protocol` and re-exported by `src/`, never re-declared. A second copy silently drifts from the one the typed client compiles against.

### Testing
- **95% coverage target**
- Test files mirror source structure in `tests/`
- Fake the lib account surface (`FakeLibGoalAccount` / `tests/dispatcher/lib-fakes.ts`, `tests/accounts/fakes.ts`), never call the real `@spacemolt/lib` or game server in tests
- Test state transitions thoroughly — the state model is the core of the system
- `package.json`'s `test` script **enumerates test directories**. A new `tests/<dir>` does not run until it's added to both `test` and `test:coverage`. Verify a new directory's tests actually appear in the run count — `tests/combat` was silently skipped this way, hiding 55 tests from every `bun run deploy`.

#### What must always have a test
Every piece of new behavior needs a test written at the same time as the code — not after:

- **Every CLI command** must have a test in `tests/cli/commands.test.ts` that verifies the exact URL and HTTP method it calls. This is the only way to catch URL mismatches between the CLI and the server router.
- **Every new server route** must have a test in `tests/server/handlers.test.ts` that verifies the handler is wired to the correct path.
- **Every new goal/primitive** must have a test covering: already-satisfied case, success case, failure/precondition-not-met case.
- **Every new option added to an existing goal** must have a test for the new behavior (e.g., adding `depositTarget: "faction"` requires a test that faction storage is called when set).

#### Route paths are covered by tests
`tests/server/integration.test.ts` serves the real `buildRoutes()` table, so a handler registered at the wrong path fails a test rather than 404ing in production. Route paths still aren't guessable from handler names (`handleDashboardData` → `/dashboard/data`, not `/dashboard-data`), so read `buildRoutes()` in `src/server/index.ts` before referencing a route from the CLI — but you'll now get a test failure if you get it wrong.

### Before deleting an endpoint or feature
**Ask the other Claude sessions on this VPS.** They are the operators of the
systems that call setpoint — the fleet brain, the route drivers, the various
ops scripts — so they know directly what they depend on. `ListAgents` shows
who is around; `SendMessage` them and ask. That is a definite answer about
current consumers, which log archaeology can only approximate.

The daemon's own log is a second source. The route wrapper logs every request
at INFO, so `zgrep "POST /accounts/<id>/raw" logs/daemon.log logs/daemon.log.*`
finds callers.

**Use `zgrep`, not `grep`.** Rotated generations are gzipped, so a bare
`grep logs/daemon.log*` silently reads only the active file and misses every
older generation — it will look like nothing happened rather than like you
searched the wrong thing.

Retention is 20MB active plus 40 compressed generations. At the observed write
rate that is over a day of history for roughly 120MB on disk, and it is
hard-bounded: the oldest generation is dropped before the shift, so it cannot
grow past that. The bound is the point — an unrotated `stdout.log` here once
reached 7GB in three days.

Two things dominate log volume, and both are deliberately capped rather than
verbose: the drift logger truncates its before/after payload
(`MAX_DRIFT_PAYLOAD_CHARS`), because dumping whole `nearby_players` arrays made
it 58% of the entire log; and the per-request line is one line, not a body dump.
If you add a high-frequency logger, check its share before assuming it is free —
it is paid for in everyone else's retention window.

Asking a peer session is still the better answer for "who consumes this
endpoint", because the log answers what happened recently, not what a daily job
depends on.

### Error Handling
- Game API rejections surface as `SpacemoltError` (from `@spacemolt/lib`), with a `.code` field goals match against (e.g. `already_docked`, `unknown_destination`) — see `src/dispatcher/lib-primitives/dock-at.ts` for the pattern
- Connection/auth recovery (reconnect, re-auth, `rate_limited` retries) happens inside `@spacemolt/lib` — setpoint's own code doesn't implement 401/429 recovery for game calls
- Never swallow errors silently — log and surface them

### Git
- Conventional commits (`feat:`, `fix:`, `chore:`, `test:`, etc.)
- The pre-commit hook runs `bun run check` (Biome lint + format) — don't bypass it

### Deploy Workflow
After finishing a set of changes, run `bun run deploy`. It bumps the patch version (if there are uncommitted changes), runs lint + typecheck + tests, and compiles the standalone CLI binary (`dist/smctl`), then prints a summary block with the version and per-step status.

### Running the Daemon
- **Check if it's running:** `curl -s http://localhost:7580/health`
- **Free the port if needed:** `npx kill-port 7580` — avoid broad `pkill` that kills unrelated processes.
- **NEVER restart the daemon (or kill its process) without explicit, in-the-moment instruction from Craig.** This holds even mid-incident, even when a fix clearly requires a restart to complete, even when it seems obviously implied by the conversation. Diagnose, explain what's wrong and why a restart would fix it, and ask — then wait for an explicit go-ahead before touching the process. The live daemon manages real, active accounts and other automation (patrols, loops, external scripts) depends on it staying up on Craig's own schedule, not whenever a fix is ready.

#### The deploy procedure

Once Craig has given that go-ahead, this is the whole procedure. Do not
substitute a different launcher.

```bash
scripts/deploy-release.sh [commit] [reason...]   # commit defaults to origin/main
```

Run it in the foreground with a long timeout (it returns once the new release
is serving, which is several minutes for a full fleet), never as a background
task of the agent session — see below. It:

1. Checks the commit out as a detached worktree under
   `~/projects/setpoint-releases/<sha>` and runs `bun install` there. Every
   release shares config, data and logs with this checkout through
   `SETPOINT_HOME`, so nothing is copied.
2. Posts a restart notice to the running daemon, which logs
   `RESTART PENDING` (see the lifecycle lines below).
3. Launches the new release detached. Finding a daemon already on the port, it
   goes into **standby**: it connects every account (the game allows several
   connections per account, so the running daemon keeps its own), serves only
   `/health` on the control port (`SM_PORT + 1`, so 7581), and resumes nothing.
4. Once standby holds the fleet, it asks the running daemon to hand over
   (`POST /lifecycle/handover`). That one refuses new mutating requests with
   503 `code: "handover"` and `Retry-After: 5`, stops its loops and async jobs
   (up to 10s), then waits for the mutating requests already in flight (up to
   another 10s) and logs any it has to drop. It answers GETs throughout. Only
   then does it end its event streams, close the port and exit. Don't leave
   that waiting to `server.stop()`, which closes the port first.
   The new one binds the port, resumes every persisted loop and job, and logs
   `READY`. The port is closed for under a second. The new one first
   reloads combat and hazard modes, which may have changed while it connected,
   and re-reads every account, eight at a time, resuming each as soon as its own
   re-read is in; until then goal, loop, abort and fleet requests for it get
   the same 503. Accounts added to the allowlist meanwhile are connected after
   `READY`. It refuses to take over, and exits, if it is missing more than a
   tenth of the accounts the old one serves; an account the game keeps refusing
   delays it by three minutes at most. From the moment it binds the port until
   an account's re-read is in, `GameCallGate.holdAfterHandover` holds that
   account's mutations. If the re-read shows a command the old daemon left
   queued, the hold lasts until that command has run (at most 30s), since
   the game refuses any other mutation meanwhile. Queries are never held.
   Raw mutations on a held account get 503 `code: "handover"` with
   `Retry-After: 5`, the same answer the outgoing daemon gives, instead of
   waiting.
5. Points the `~/projects/setpoint-release` symlink at the new release and
   retires the previous release's worktree.

A daemon that predates handover answers 404 to the handover request. The new
release then waits in standby and the script prints the old pid once; stop it
with `kill -TERM <pid>` after standby's `/health` shows every account
connected. That is the only manual step, and it applies to one deploy.

With no daemon running at all (after a crash or a reboot), the launch is the
plain one, from the live release:

```bash
cd ~/projects/setpoint-release && SETPOINT_HOME=~/projects/setpoint nohup bun run src/index.ts > /dev/null 2>&1 &
```

Then verify, in this order:

1. `curl -s http://localhost:7580/health` — `lifecycle.phase` is `active` and
   `lifecycle.release` is the commit you deployed. After a cold start the HTTP
   server comes up before any account connects; poll until `accounts` reaches
   its full count, which takes several minutes (see the rate-limit table above).
   After a handover the fleet is already connected.
2. `curl -s http://localhost:7580/dashboard/data` and check every running loop's
   `consecutiveFailures`. A loop that resumed before its account's socket was up
   logs `cannot send on a closed socket` and retries; those counters climbing is
   normal during a cold-start ramp, but they must stop climbing. The counter
   only clears on a *completed* iteration, so a frozen non-zero count with fresh
   `mining-iteration` lines in the log is a healthy loop, not a stuck one.

The script stops with an error if the new release exits early, or if one from an
earlier deploy is still in standby.

**Lifecycle lines.** Every phase change is logged at WARN under
`[setpoint-lifecycle]` in `logs/daemon.log`, which the peer sessions already
watch: `RESTART PENDING`, `HANDOVER STARTING`, `HANDOVER CUTOVER`,
`HANDOVER ABANDONED`, `READY`, `STOPPING`. `smctl announce-restart <inSeconds> <reason...>` posts the notice by
hand, for a restart the script isn't doing. `/health` carries the same state as
`lifecycle: {phase, pid, release, restartPending}`.

**The daemon must run detached — `ppid` 1, stdout and stderr to `/dev/null`,
file logging handles the rest.** Confirm with
`ps -eo pid,ppid,cmd | grep src/index.ts`. Two ways of starting it that look
equivalent and are not:

- **Never start it as a background task of the agent session** (Claude Code's
  `run_in_background`, or any runner whose lifetime is the conversation). The
  harness terminates the task when the turn or session ends and the daemon dies
  with it. This happened on 2026-09-07: the daemon ran for six minutes, the
  background task was killed, and all 261 accounts dropped. The same goes for
  running the deploy script that way.
- **Never invent a different supervisor** (a new `tmux` session, a systemd unit,
  `pm2`). Nothing else on this box expects the daemon there, and it makes the
  process tree lie about how the service is run.

If the launch is refused by a permission check, stop and say so rather
than reaching for a substitute. Ask Craig to run it himself — in Claude Code he
can prefix a command with `!` to run it in the session.

**The release checkout.** `~/projects/setpoint-release` is a symlink to the
worktree the live daemon runs from. The other projects that use
`@setpoint/client` and `@setpoint/protocol` (sm-simpletraders, ilc-combat,
sm-privateers) link to it through Bun's link registry, so their types always
match the live daemon — not whatever branch is checked out here. Never work in
it or under `~/projects/setpoint-releases/`. The deploy script moves the link;
after a deploy, tell those sessions what changed. Until 2026-11-13 the links
pointed at this working copy, so every branch switch here changed their types
underneath them — a command from an unmerged lib upgrade appeared and vanished
as branches changed. If the registry ever needs re-pointing: `bun link` in
`setpoint-release/packages/client` and `packages/protocol`.

**Avoid repeated deploys in a short window.** Each one connects the whole
fleet again, and `SETUP.md` warns this can trip the game's auth rate limit.

### Important Patterns
- **Never hardcode API types** — always use the types exported by `@spacemolt/lib`
- **Log lines name the account and ship they are about.** Work started for an account runs inside `withAccountLogging` (`src/accounts/log-subject.ts`), and every line logged beneath it, at any depth, gets `[username / ship]` after the module tag — `[WARN] [goal:ensure-fueled] [Carol Jordan / Wayfarer] Refuel skipped …`. It rides `AsyncLocalStorage`, so goal and sequence code needs no account parameter. A new entry point that runs work for an account (a loop type, a handler, a reactor path) must wrap it, or its lines go out unattributed; operators filter their log monitors on these tags.
- **The lib's push-fed cache is the source of truth** — the SQLite store is a read-only mirror of it (via `StateProjector`), kept current by wiring every account's `onStateChange` to the projector. No code path should read stale state by bypassing `account.state`.
- **Per-account isolation** — accounts must never share a lib connection, state, or queues
- **Respect rate limits proactively** — `@spacemolt/lib` already paces auth/connects and retries each `rate_limited` call; don't add a second layer of pacing on top. The one thing setpoint adds is `GameCallGate` (`src/accounts/game-call-gate.ts`), which stops calls the game has already said it will refuse: after an account is rate-limited, that account's *new* calls wait out the same window, and after the game blocks the IP ("Your IP has been temporarily blocked … Try again in N seconds" — no documented error code, so it is matched by wording), every account's calls wait until the block lifts and the raw passthrough answers 503 with `Retry-After`. Every throttled call counts toward the game's per-IP violation limit, so letting them keep going is what turns one busy account into an IP block. The holds sit on the lib's `scheduleSend` hook (passed to `SpacemoltClient` in `src/index.ts`), so they cover every frame the lib sends, including its own `rate_limited` retries, not only calls setpoint makes. Logins are the exception and always go straight out: the game closes a socket that doesn't log in promptly, and the lib treats that close as final, so holding one loses the account. Socket opens go through the lib's `scheduleOpen` hook: an IP block holds opens as well as calls, since a blocked open still counts against the IP, and when it lifts the gate releases the opens it held one per connect spacing rather than all at once. A 4003 `rate_limited` refusal is the lib's to wait out (it pauses every account's opens on the client for the `retry_after`, since `@spacemolt/lib` 24.1.0); the gate only logs it. The lib paces when opens start, but the game counts them when they arrive, and a restarting game can leave opens unanswered and then take them together; so at most two opens wait on the game's answer at once, an unanswered one gives up its place after 10s, and opens that waited for a place are released spaced the same way. The lib runs its own pacing inside the hook, so the 10s is counted from when the socket actually starts, which the gate learns through the `webSocketFactory` it also supplies; a new `SpacemoltClient` must pass both. Recognising an IP block from a failed call and waiting out a reconnect stay on each account's `query`/`mutate`, patched in place; don't wrap the account object instead, since `state-freshness.ts` keys on its identity.
- **Queue-based account connection** — `POST /accounts` (username of an account already owned by the configured Clerk API key) returns 202 Accepted and connects in the background; `@spacemolt/lib` batches and staggers the underlying connects to respect the 100/min per-IP WS-connection cap. Use `GET /accounts` to check connection status. Once connected, the account is appended to `accountsFilter.usernames` in `config/dispatcher.json` (`src/accounts/allowlist.ts`), as is one created through `POST /accounts/register`, so the next restart or deploy connects it too; before that, runtime-added accounts silently dropped at every restart. `DELETE /accounts/:playerId` does not remove it from the allowlist.
- **Account resolution by ID or username** — all API endpoints accepting a `playerId` parameter also accept a username (case-insensitive). Handlers use `resolveAccount()` to look up by player_id first, then by username.
- **Refusals inside a bulk result are failures.** The bulk deposit, sell and cancel calls succeed as a whole while listing what they refused. A goal must read the per-item results: `depositItems` (`src/dispatcher/bulk-deposit.ts`) does so for deposits, and retries once when a ship's onboard processor changed the hold first.
- **Tests can't reach the game.** `bunfig.toml` preloads `tests/helpers/no-game-server.ts`, which rejects any unfaked request to the game's hosts.
- **Work that can be aborted runs inside `runAbortable`** (`src/util/aborted-work.ts`), which lets `GameCallGate` drop a command still waiting to go out when its goal is aborted: a command can wait minutes for a reconnect, by which time the ship may belong to something else. Goals, loops, jobs, batches, fleet operations, hazard retreats and combat recoveries all do; a new kind of work must too.
- **Event streams go through `ctx.eventStreams.respond`** (`src/server/event-stream.ts`). It sends the headers at once, a comment line every 25s (Bun's `fetch` drops a silent response after about five minutes), and ends every stream at shutdown so none holds up a handover.
- **Idempotent goals** — if a goal is already satisfied (e.g., already at the target location), it should succeed immediately without making API calls.
- **Crafting progress is push-only, no subscribe step** — unlike market/observation, the game server sends `crafting_update` automatically whenever an account has jobs in progress. `GET /accounts/:playerId/crafting/events` streams it as Server-Sent Events: the buffered backlog (`CraftingEventsStore`, last ~50 per account, in-memory only) immediately on connect, then each new push live. It's one of the GET routes in `isUnboundedRequest` (`src/server/index.ts`, alongside `/combat/events`, `/pirate-radio/events`, `/observation/events` and `/market/events`) — a long-lived stream, not a tick-bound mutation, but needs the same idle-timeout override. `pirate_radio` works the same way: the server pushes intercepted pirate transmissions to any account in range, buffered per account through the same generic `EventBuffer` and streamed by `GET /accounts/:playerId/pirate-radio/events`.
- **The observation stream is the one push feed that does need a subscription** — the server only sends `observation_update` while a watch is active, and silently drops the watch the moment the ship leaves the POI. `GET /accounts/:playerId/observation/events` therefore subscribes on connect and `ObservationSubscriptionKeeper` (`src/state/observation-subscription.ts`) re-establishes the watch on every location change for as long as a subscriber is attached, so a caller still has no subscribe-first step to remember. A failed subscribe comes back as 409 rather than as a stream that can never emit. It never unsubscribes: nothing distinguishes a watch it opened from one an operator opened by hand through the raw passthrough. Pass `?activeScan=true` for a sweep that resolves cloaked contacts at the cost of being detectable.
- **The market stream follows the same pattern, tied to docking instead of a POI.** `GET /accounts/:playerId/market/events` relays `market_update` pushes verbatim. A market subscription only exists while docked and the server drops it on every undock, so `MarketSubscriptionKeeper` (`src/state/market-subscription.ts`) subscribes whenever a subscribed-to account is docked and again on each new dock. An account in flight when the stream opens is held, not refused, and starts emitting at its next dock; each event's `base_id` names the station. A subscribe that fails while docked returns 409. The backlog is the usual 50, but stored as the serialized JSON the stream sends rather than as objects: one push can carry a whole station's book (up to ~19KB), and a 500-event backlog of objects grew to most of the daemon's memory. The data is **price levels, not orders**: no order IDs and no fill events, so a quantity drop at a steady price is a fill or a cancellation, and two orders at one price are one level.
- **The battle feed belongs to the daemon, not to an account.** `GET /battles/events` (game v0.858.0) streams every battle involving any pilot on the website account, any member or station of their factions, or any of their drones, wherever they are. The game sends all of that to whichever one account subscribes, so `BattleFeed` (`src/state/battle-feed.ts`) picks one connected account to hold the subscription, and replaces it if that account is removed or stays offline for more than one 30s check. The first event is a `snapshot` of the battles in progress and there is no backlog; an `update` relays each push. A battle that ends while the holder is offline never gets an `ended` update, so a fresh `snapshot` follows every reconnect or change of holder, and a battle missing from it is over. If no account can subscribe the route answers 409. Which fleet a battle concerns is in its `your_ships` (`own`, `pilot_id`, `faction_id`). It is for awareness: combat detection still runs on each account's own `battle_*` pushes. Don't subscribe by hand through the raw passthrough with `categories`: on the account holding the feed that narrows it for every stream.
- **The observation stream and `GET .../observation` are different shapes on purpose.** The stream relays the server's `observation_update` frame verbatim — `*_changed`/`*_departed` pairs — while the snapshot serializes the lib's merged `ObservationView`. Use the stream when an arrival or departure is the thing being acted on, since a merged view cannot distinguish "left" from "was never here". **The watch is POI-scoped** (game v0.618.0): it carries all six of `get_nearby`'s presence classes at the ship's own POI and nothing about ships elsewhere in the system, except `shipCounts`, which needs a working ship scanner. There is no system-wide player list any more; nothing in setpoint should assume one. A scout drone running SUBSCRIBE holds a watch of its own, and its frames arrive on the same stream marked with `drone_id`: a consumer keeps one list per `drone_id`. `@spacemolt/lib` 25.8.0 ignores the marker and merges them into the ship's own view, so `GET .../observation` is unreliable while a drone is watching.

### Known Timing Behaviors
Key timing constants that interact — understand these before debugging any lock or retry issue:

| Constant | Value | Location | Purpose |
|----------|-------|----------|---------|
| `DaemonClient.requestTimeoutMs` | 30s default; **no timeout (unbounded wait)** for sync goals, `raw`, `accounts register`, `accounts remove`, and forced `abort` | `src/cli/client.ts` (default), `GAME_API_TIMEOUT_MS` in `src/cli/commands.ts` (per-command override) | CLI per-request timeout |
| `retryDelayMs` | 1s | `src/cli/client.ts` | CLI delay between connection retries (3 attempts max, GET only) |

**Error handling**: The CLI distinguishes connection errors (daemon unreachable) from timeouts (daemon running but slow — reported immediately, no retry). Connection errors are only retried (3 attempts) for GET requests — GET has no side effects, so retrying is safe. Mutating requests (POST/PATCH/DELETE) fail immediately on a connection error instead: the daemon may have already processed the mutation before the connection dropped (e.g. mid-restart), and blindly resubmitting risks double-executing a non-idempotent action like creating a duplicate buy/sell order. `@setpoint/client`'s `SetpointClient.request()` follows the same GET-only retry rule. Timeouts produce exit code 5 (`"timeout"`); connection failures produce exit code 3 (`"connection_failed"`).

**Transit holds (game server behavior, hidden by `@spacemolt/lib`)**: a mutation like `jump` doesn't resolve until the ship *arrives* — the lib hides the two-phase mutation protocol, so the awaited call can take the full transit time (distance-based, can exceed 60s), not just one tick. A "slow" command (~1min wall clock, seconds of actual server processing) usually means it was queued behind a transit, not that anything is stuck. Queries always return instantly.

### Debugging Lock/Timing Issues
When debugging a "lock not releasing" report:

1. **Read the full execution chain first** — trace every file from the HTTP handler through to the game API call and back. Don't hypothesize from partial reading.
2. **Identify what happens AFTER the lock is acquired by the new request** — the release point may be correct, but a subsequent blocking operation (e.g., a mutation held by the lib for an in-progress transit) can hold the lock long enough for the CLI to time out and retry.
3. **Explain the anomalous timing** — if a failure takes 7 seconds but should be instant, there's a timeout+retry cycle involved. Work backwards from the timing to the matching timeout constant.
4. **Check both sides** — daemon-side locks AND client-side retry behavior. A bug can live in either place.

### Debugging Async Job Failures
Async job failures log at `[ERROR]` level:
```
[ERROR] [handlers] [accountId] Async job <jobId> (<goalType>) failed: <error message>
```
If an async job fails silently (a caller sees a failed job but there's no daemon log entry), that's a bug — error logging was missing from that code path.

### Transient API Errors in Goals
The game server occasionally returns errors for valid operations (e.g., "Unknown destination" for a valid POI). Primitives handle this differently:
- **`navigate-to-system`** — on jump failure, refreshes state and re-plans once from actual position
- **`go-to-poi`** — on `travel()` failure (ApiError or 5xx), refreshes state and retries once
- Loops handle failures at the iteration level (retry after 30s, up to 10 failures)
- Async goals do NOT auto-retry — the caller must handle retries

When an error looks like a transient game-server issue, read the code path first — missing retry/logging is often the real bug, not the transient error itself.

## Using smctl and the Daemon HTTP API

The `smctl` CLI and the daemon's HTTP API are the primary tools for testing, debugging, and operating setpoint. The CLI is a thin wrapper that translates commands into HTTP requests to the daemon.

### Running smctl

```bash
bun run smctl <command> [options]    # Run directly via bun (development)
dist/smctl <command> [options]       # Run the compiled standalone binary
```

### Global Flags

| Flag | Description |
|------|-------------|
| `--port <number>` | Daemon port (default: 7580, or `SM_PORT` env var) |
| `--json '<json>'` | Inline JSON body for POST commands |
| `--stdin` | Read JSON body from stdin (mutually exclusive with `--json`) |
| `--async` | Submit a goal in the background, return `job_id` immediately (`goal` command only) |
| `--version`, `-v` | Print smctl version |
| `--help`, `-h` | Print usage text |

### CLI Output Format

All smctl output is JSON on stdout (or stderr for connection/usage errors). Exit codes indicate result category:

| Code | Meaning |
|------|---------|
| 0 | Success (HTTP 2xx) |
| 1 | Client error (HTTP 4xx) |
| 2 | Server error (HTTP 5xx), or a sync goal that threw |
| 3 | Daemon unreachable |
| 4 | Bad CLI arguments |

### Command Reference

#### Health and Status

```bash
smctl health                              # Check daemon health and uptime
smctl status                              # JSON dashboard data for all accounts
smctl log-level                           # Get current log level
smctl log-level debug                     # Set log level (debug|info|warn|error)
```

`smctl status` calls `GET /dashboard/data` and returns the raw JSON response. Each account entry includes: `player_id`, `username`, `status` (`connected`, or `reconnecting` while the account's socket is down and the lib is bringing it back; `GET /accounts` and `GET /accounts/:playerId` carry the same field), `state` (full game state), `loop` (loop status with `type`, `running`, `lastStep`, and `consecutiveFailures`/`lastFailure` — a `running: true` loop with `consecutiveFailures > 0` is failing, not merely mid-first-cycle), `hasRunningJob`, `hasExecutingGoal`, and `recentJobs` (5 most recent job records: `jobId`, `status`, `goalType`, `error`).

#### Account Management

```bash
smctl accounts list                       # List all connected + pending accounts
smctl accounts get <playerId>             # Get account details (accepts player_id or username)
smctl accounts add --json '{"username":"Player1"}'    # Connect an account already owned by the configured Clerk API key
smctl accounts register --json '{"username":"NewPlayer","empire":"solarian"}'
smctl accounts remove <playerId>          # Disconnect and remove account
```

Account addition is queue-based: `accounts add` returns 202 Accepted immediately and connects in the background (the lib staggers the underlying auth calls). Use `accounts list` or `accounts get` to check connection status.

Valid empires for registration: `solarian`, `voidborn`, `crimson`, `nebula`, `outerrim`.

#### Game State

```bash
smctl state <playerId>                    # Full game state for an account
smctl state <playerId> <section>          # player | ship | cargo | location | modules | skills | missions | queue
```

State is read from the local SQLite database (no API call). It is as fresh as the last mutation response.

#### Goals (One-off Actions)

Goals execute synchronously by default, blocking until complete.

```bash
# Synchronous goal (blocks until done, returns result)
smctl goal <playerId> --json '{"type":"navigate-to-system","options":{"targetSystemId":"sol"}}'

# Async goal (returns job_id immediately, poll for result)
smctl goal <playerId> --async --json '{"type":"navigate-to-system","options":{"targetSystemId":"sol"}}'
smctl job status <jobId>                  # Poll async goal status
```

Use `smctl help goals` for a complete list of goal types and their options.

**Cancelling async work.** `DELETE /accounts/:playerId/abort` reaches goals and fleet operations through the account they run on. A batch spans accounts and records a synthetic owner, so it is reachable only by `DELETE /jobs/:jobId`. Both are idempotent.

**Jobs that cannot be resumed are failed on restart, not left pending.** Resumption goes through `createGoal` and runs per connected account, so a job whose type is not a goal — a fleet operation, a batch — would otherwise sit `pending` for ever and a client polling it would never see a terminal state. `RESUMABLE_TYPES` in `job-manager.ts` is the gate. Resuming runs the goal again from the start, so goals that move an amount rather than reach a state (gifts, orders, purchases, quantity transfers) are in `NOT_REPEATABLE` and are failed with "may or may not have gone through"; a new goal of that kind must be added there. A job whose account never connects is failed too. A submitted and a resumed job both run through `startGoalJob` (`src/server/goal-job.ts`), so both can be aborted. `POST .../goal/async` answers with the `job_id` before the goal's first state read; if that read fails, the job is reported as failed.

**Every long-running operation has an async sibling, and it is the one to reach for.** Goals, fleet reconciles, fleet moves and batches all offer `POST .../async` returning a `job_id` to poll at `GET /jobs/:jobId`. The point of the daemon is that a caller should not have to think about timeouts, and that submitted work completes even if the caller's own tooling restarts underneath it. Holding a connection open for minutes is fragile at any timeout value: a drop loses the answer, and the client deliberately does not retry POST because a resubmitted mutation can double-execute. Polling is short retryable GETs instead.

**Use `--async` for any goal that takes more than ~4 minutes.** The sync (blocking) endpoint holds an HTTP connection open for the whole goal, and a dropped connection aborts the goal and loses its answer. The async endpoint returns a `job_id` in <1s and the job survives a drop, a client restart and a deploy. This applies to `fuel-rescue` routes of 20+ hops, long `navigate-to-system` chains, and any other multi-hop navigation.

A goal cannot be submitted while a loop is running on the same account (returns 409). Async goals also block if another async job is already running on the account.

#### Loops (Repeating Behaviors)

```bash
smctl loop status <playerId>              # Check loop status
smctl loop start <playerId> --json '{"type":"mining","options":{...}}'
smctl loop update <playerId> --json '{"junkItemIds":["rock_dust"]}'   # Patch options live
smctl loop stop <playerId>                # Stop a running loop
```

Supported loop types: `mining`, `enhanced-mining`, `salvage`, `roaming-salvage`, `tow-salvage`, `trading`, `hauling`, `storage-transfer`, `exploration`, `guard`.

**Caller-supplied routes.** Every loop type accepts `routes`: a map from destination system ID to the route to fly there, hops in order with the destination last. Whenever the loop needs to reach a system that has an entry, it flies that route instead of the game's `find_route`; destinations without one still use `find_route`. A hop is a system ID, or `{ "systemId": "<dest>", "viaWormhole": "<entrance POI>" }` to take a known wormhole from the previous system (setpoint jumps to the entrance POI). A ship already partway along a route continues from the hop after its current system.

```bash
# Keep a miner's delivery leg out of hawthorne, effective from its next leg — no restart
smctl loop update <playerId> --json '{"routes":{"lhs_1140":["sol","ross_128","lhs_1140"]}}'
```

Routes are read at the start of each leg, so a `PATCH /loop` applies from the next one. A patch replaces the whole `routes` map. A rejected jump on a supplied route fails the leg with the ship's position rather than re-planning around the caller's choice, and the loop retries as usual. Setpoint deliberately does no pathfinding of its own: route choice belongs to the caller, which can update its algorithm without a setpoint release. Combat recovery and the hazard retreat fly the interrupted loop's routes too. It works by `navigate-to-system` consulting `LibGoalContext.routeFor`, so any goal that travels honours it; a new place that builds a child goal context must pass `routeFor` through, as `lib-sequence.ts` and `lib-loops.ts` do.

Loop configs are persisted to disk and auto-resume on daemon restart. What is saved is the validated options, not the raw body.

**A patch applies from the next iteration, `maxIterations` included.** That only works if a loop reads its options inside its goal factory: a value copied to a local when the loop starts never sees the patch. `loop-manager.ts` copies options to the engine field by field, so a new option has to be added there as well as to the schema, or it is accepted and ignored.

**A successful iteration is followed by the next at once.** The retry delay only follows failures, so an iteration that finds nothing to do must wait by itself (`abortableDelay`), or it spins and can starve the whole daemon.

Use `smctl help loops`, `smctl help trading`, or `smctl help hauling` for detailed schemas and examples.

#### Combat Response

On entering combat, setpoint always releases the account from any running loop/goal/job (`forceReleaseAccount`) so nothing else is fighting for control of the ship. What happens next is governed by a per-account combat-response mode (`src/combat/combat-mode-store.ts`), persisted to disk so it survives a daemon restart:

- `flee` (default) — setpoint's built-in `FleeCombatStrategy` automatically sends the `flee` battle stance until it escapes or exhausts its retry budget.
- `external` — setpoint sends no automatic combat commands at all, leaving the ship free for hand-written combat logic (a bot, a script) driving it directly via the raw API or goals.

**An `external` driver must send a heartbeat.** `POST /accounts/:playerId/combat-heartbeat` every tick the driver is alive, whether or not it issued a command — holding position is a legitimate and common move, so silence on the command channel is not evidence of a dead driver. After five ticks of silence *while the account is in a battle*, setpoint takes the fight with its built-in flee response and logs it at `warn`. An `external` account outside a battle is simply parked and is never touched. The account's configured mode is **not** rewritten when the fallback fires: a setting the daemon silently changed on a timer becomes a mystery later, so re-arming is the driver's business and the next battle starts `external` again. Heartbeats are in-memory only — a value surviving a restart would be a lie about a process that did not.

#### Hazard Response

Game v0.687.0 added POI hazards: radiation, tidal shear and others take a share of hull every tick a ship stays undocked at the POI, or on each mining action, and the ship is lost at zero hull. `HazardReactor` (`src/combat/hazard-reactor.ts`) acts on each `hazard_warning` according to a per-account setting, persisted like combat mode:

- `retreat` (default) — on the first warning, stop setpoint's loop or goal on the ship and dock: at the loop's sell or home station (the combat-recovery target), else at the nearest hazard-free station in the system. If neither can be reached it moves to any hazard-free POI in the system. A retreat that still fails, or that a battle cuts short, is tried again on each later warning until the ship is out; an operator's abort ends it.
- `tolerate` with `minHullPct` — keep working while hull is at or above the floor, then retreat. For ships sent in deliberately, with repair kits aboard.
- `external` — never intervene.

It only ever acts on work setpoint is running, or was running when it began a retreat it has not finished: any other ship with no setpoint loop, goal or job is left alone in every mode, as is a ship in combat. The stopped loop is not restarted, since it would go straight back to the hazard. While the retreat runs it is the account's executing goal (`hazard-retreat`), so a loop start or goal submit is refused with 409 until it finishes. Progress is posted on the combat event stream as `hazard_retreat_started` / `_completed` / `_failed`.

```bash
smctl hazard-mode <playerId>                 # Get the current setting
smctl hazard-mode <playerId> tolerate 40     # Keep working until hull drops below 40%
smctl hazard-mode <playerId> external        # Never intervene
smctl hazard-mode <playerId> retreat         # Back to the default
```

A loop start is refused (409) while anything other than a loop owns the ship — a goal, a hazard retreat, a combat recovery, an async job or a fleet claim. Goals, loops and fleet operations are also refused (409) while setpoint is fleeing a battle with the ship; an account in `external` combat mode is exempt, since its driver fights through goals. Starting a loop over a running one validates the new options first, so a bad request leaves the running loop alone, and checks ownership again once the old loop has stopped.

Whatever flies a ship must be recorded in `executingGoals`, the job manager or the loop manager before its first `await`, with an `AbortController` that reaches its goal context: that record is all `forceReleaseAccount` (abort, combat entry, hazard retreat) can cancel. Remove it with `releaseExecutingGoal`, which leaves a replacement's entry alone; aborted work settles long after the account was handed to something else.

#### Warp-scrambler holds (customs inspections)

Game v0.711 lets an empire customs checkpoint hold a ship for up to 3 ticks for a cargo inspection, on the same `hold_update` push as a player's scan or toll hold. A hold is not part of the game state, so `src/dispatcher/hold-state.ts` records it from the push, keyed by account object like `state-freshness.ts`. Every hold on one of our ships is logged at `warn` when it starts and at `info` when it ends.

Every jump, travel and dock a goal sends goes through `sendThroughCustoms` (`src/dispatcher/customs-hold.ts`), so a customs inspection delays the move instead of failing it. If a hold is recorded, it waits for the hold to end before sending. If the game refuses the move because of a hold not yet recorded (the refusal can arrive before the start push), it waits and sends again. The refusal has no documented error code and is recognised by the wording "customs inspection". The wait is capped at `CUSTOMS_HOLD_MAX_WAIT_MS` (45s) and three attempts; a recorded hold whose end push never came is dropped after the cap. A new primitive that moves a ship must send through it too. Scan and toll holds are only logged, never waited out: a toll is the operator's decision to pay or fight. The raw passthrough is untouched, so a raw caller sees the refusal itself.

### Fleet operations (multi-account)

Fleet work is the one thing in setpoint that spans accounts: an invite is worthless until the invitee accepts, and that accept runs on the invitee's own connection. Rather than widen `LibGoalContext`, fleet operations reach other accounts through the narrow `FleetAccess` port in `src/fleet/`, supplied by the server layer.

**There is no preemption anywhere in it.** `FleetAccess.busyReason()` reports why an account cannot be commanded (`busy:loop:mining`, `busy:goal:...`, `in_combat`) and has no counterpart that frees one. A member mid-loop is reported as a failed subject and left completely alone. Releasing an account is an operator action — `DELETE /accounts/:playerId/abort`. Note that `in_combat` is checked first and separately, because combat already strips an account of its loop and goals, so a fighting ship looks idle to every other busy check.

`ensure-fleet` deliberately does not move ships: a member not at the leader's POI fails `not_at_poi` carrying its actual system, POI and in-transit flag, so a caller can tell an inbound ship from a stray one. Positioning is `fleet-move`'s job.

```bash
smctl combat-mode <playerId>            # Get the current mode
smctl combat-mode <playerId> external   # Drive this ship's combat with your own code
smctl combat-mode <playerId> flee       # Revert to setpoint's built-in auto-flee
```

Post-combat recovery (returning to a loop's normal working area) is a separate, existing per-loop option (`combatRecovery: "external" | "none"` in loop options) and applies independently of the combat-response mode above. While it flies the ship it is the account's executing goal (`combat-recovery`), so an abort or a second battle stops it (after a second battle it starts again), and it is skipped if other work already owns the ship.

#### Raw Command (Game API Passthrough)

The `raw` command posts directly to the daemon's `POST /accounts/:playerId/raw` endpoint, using the account's managed `@spacemolt/lib` connection — no external binary required.

```bash
smctl raw <playerId> <action> [args...]
smctl raw <playerId> get_state
smctl raw <playerId> travel sol_asteroid_belt
smctl raw <playerId> buy id=iron_ore quantity=10
```

**How it works:** the first arg after `playerId` is the `action` (posted with `toolGroup: "spacemolt"`). Remaining args are parsed as `key=value` pairs into `params` (`true`/`false` and numbers are converted, but only when they read back exactly as typed), or, if a single bare value is given with no `=`, it's sent as `params.id`; `--json` supplies params too — e.g. `travel sol_asteroid_belt` becomes `{"action":"travel","params":{"id":"sol_asteroid_belt"}}`. To reach a non-base tool group (e.g. `spacemolt_facility`), use the `POST /accounts/:playerId/raw` HTTP endpoint directly (see below) — `smctl raw` always targets the base `spacemolt` group.

### Help Commands

```bash
smctl help                                # General help with all commands
smctl help goals                          # All goal types and their options
smctl help loops                          # All loop types with example JSON
smctl help trading                        # Trading loop detailed reference
smctl help hauling                        # Hauling loop detailed reference
```

### Daemon HTTP API Reference

The daemon listens on `http://127.0.0.1:7580` by default. All responses are JSON. All endpoints accepting a `:playerId` parameter also accept a username (case-insensitive).

| Method | Path | Description | CLI Equivalent |
|--------|------|-------------|----------------|
| `GET` | `/health` | Daemon health + uptime | `smctl health` |
| `GET` | `/dashboard/data` | Dashboard JSON data | `smctl status` |
| `GET` | `/accounts` | List all accounts | `smctl accounts list` |
| `GET` | `/accounts/:playerId` | Account details | `smctl accounts get` |
| `POST` | `/accounts` | Add account (queued, 202) | `smctl accounts add` |
| `POST` | `/accounts/register` | Register new account | `smctl accounts register` |
| `DELETE` | `/accounts/:playerId` | Remove account | `smctl accounts remove` |
| `POST` | `/accounts/:playerId/state/refresh` | Force a live `get_status` re-seed of the cache | — |
| `GET` | `/accounts/:playerId/system[/:systemId]` | System/POI map for an account | — |
| `GET` | `/accounts/:playerId/state` | Full game state | `smctl state` |
| `GET` | `/accounts/:playerId/state/:section` | State section | `smctl state <id> <section>` |
| `POST` | `/accounts/:playerId/goal` | Execute goal (sync) | `smctl goal` |
| `POST` | `/accounts/:playerId/goal/async` | Execute goal (async, 202) | `smctl goal --async` |
| `GET` | `/jobs/:jobId` | Get async job status | `smctl job status` |
| `DELETE` | `/jobs/:jobId` | Cancel a running job by id (idempotent) | — (use `client.job(id).abort()`) |
| `POST` | `/accounts/:playerId/loop` | Start loop (201) | `smctl loop start` |
| `GET` | `/accounts/:playerId/loop` | Get loop status | `smctl loop status` |
| `PATCH` | `/accounts/:playerId/loop` | Update loop options live (no restart) | `smctl loop update` |
| `DELETE` | `/accounts/:playerId/loop` | Stop loop | `smctl loop stop` |
| `GET` | `/accounts/:playerId/combat-mode` | Get combat-response mode | `smctl combat-mode <id>` |
| `PATCH` | `/accounts/:playerId/combat-mode` | Set combat-response mode (no restart) | `smctl combat-mode <id> <mode>` |
| `GET` | `/accounts/:playerId/hazard-mode` | Get hazard-response setting | `smctl hazard-mode <id>` |
| `PATCH` | `/accounts/:playerId/hazard-mode` | Set hazard-response setting (no restart) | `smctl hazard-mode <id> <mode> [minHullPct]` |
| `POST` | `/accounts/:playerId/combat-heartbeat` | External combat driver liveness ping (see below) | — (use `@setpoint/client`'s `account.combatMode.heartbeat()`) |
| `POST` | `/accounts/:playerId/fleet` | Reconcile the fleet this account leads to an exact membership | — (use `account.fleet.ensure()`) |
| `POST` | `/accounts/:playerId/fleet/move` | Move the fleet and bring every member to readiness | — (use `account.fleet.move()`) |
| `POST` | `/goals/batch` | Run one goal across many accounts, keyed by player id | — (use `client.batchGoal()`) |
| `POST` | `/accounts/:playerId/fleet/async` | Reconcile the fleet in the background (202, returns `job_id`) | — (use `account.fleet.ensureToCompletion()`) |
| `POST` | `/accounts/:playerId/fleet/move/async` | Move the fleet in the background (202, returns `job_id`) | — (use `account.fleet.moveToCompletion()`) |
| `POST` | `/goals/batch/async` | Run a batch in the background (202, returns `job_id`) | — (use `client.batchGoalToCompletion()`) |
| `GET` | `/accounts/:playerId/battle-log/events` | Live tick-by-tick battle log (Server-Sent Events) | — (use `account.combatMode.battleLog()`) |
| `DELETE` | `/accounts/:playerId/abort` | Release account from all in-progress work | `smctl abort` |
| `POST` | `/accounts/:playerId/raw` | Raw API passthrough | `smctl raw` |
| `GET` | `/accounts/:playerId/market/:baseId` | Cached order book for a base (subscribe first via `raw`) | `smctl market <id> <baseId>` |
| `GET` | `/accounts/:playerId/observation` | Cached observation-watch view (subscribe first via `raw`) | `smctl observation <id>` |
| `GET` | `/accounts/:playerId/crafting/events` | Live crafting progress (Server-Sent Events) — no subscribe step needed | — (use `@setpoint/client`'s `account.crafting.events()`) |
| `GET` | `/accounts/:playerId/combat/events` | Live combat events (Server-Sent Events) — no subscribe step needed | — |
| `GET` | `/accounts/:playerId/pirate-radio/events` | Live intercepted pirate transmissions (Server-Sent Events) — no subscribe step needed | — (use `@setpoint/client`'s `account.pirateRadio.events()`) |
| `GET` | `/accounts/:playerId/observation/events` | Live observation change feed (Server-Sent Events) — subscribes and maintains the watch for you | — (use `@setpoint/client`'s `account.observation.events()`) |
| `GET` | `/accounts/:playerId/market/events` | Live station order-book changes (Server-Sent Events) — subscribes whenever docked, re-subscribes on each dock | — (use `@setpoint/client`'s `account.market.events()`) |
| `GET` | `/battles/events` | Live battles of the whole fleet and its factions (Server-Sent Events) — subscribes one account for all of them | — (use `@setpoint/client`'s `client.battleEvents()`) |
| `GET` | `/log-level` | Get log level | `smctl log-level` |
| `POST` | `/log-level` | Set log level | `smctl log-level <level>` |

#### Raw API Passthrough (HTTP)

`POST /accounts/:playerId/raw` makes direct game API calls through the daemon's managed `@spacemolt/lib` connection for the target account. Useful for curl-based testing and for AI assistants.

```bash
curl -s http://localhost:7580/accounts/Player1/raw \
  -H 'Content-Type: application/json' \
  -d '{"toolGroup":"spacemolt","action":"get_state"}'

curl -s http://localhost:7580/accounts/Player1/raw \
  -H 'Content-Type: application/json' \
  -d '{"toolGroup":"spacemolt","action":"travel","params":{"id":"sol"}}'

curl -s http://localhost:7580/accounts/Player1/raw \
  -H 'Content-Type: application/json' \
  -d '{"toolGroup":"spacemolt_facility","action":"list"}'
```

Request body fields:
- `toolGroup` (string, required) — the SpaceMolt API tool group. Most tool groups use a `spacemolt_X` prefix (e.g., `spacemolt_facility`, `spacemolt_market`, `spacemolt_ship`, `spacemolt_storage`). Short names without the prefix (e.g., `facility`, `market`) are also accepted and expanded automatically. Common actions like `get_state`, `travel`, `dock`, `mine` live in the base `spacemolt` group.
- `action` (string, required) — the action within the tool group (e.g., `get_state`, `travel`, `buy`)
- `params` (object, optional) — action parameters (e.g., `{"id":"...", "quantity":5}`)

The response contains `{ result, structuredContent }` (mutation responses also include `tick` and `command`).

A failed call's body carries `error`, the game's `code` when there is one, and `outcome`: `"refused"` (the game said no), `"not_sent"` (it never left setpoint) or `"unknown"` (it timed out, or the connection dropped with the call in flight, so it may have run — check before resending). `src/server/raw-outcome.ts` classifies them; anything not positively known is `"unknown"`. `@setpoint/client` exposes both on `SetpointHttpError`.

**Repeated storage views are answered once per tick.** The game refuses a `spacemolt_storage/view` repeated by one pilot within a tick (`read_repeat_limited`), and several processes can drive one account through this passthrough. `src/server/storage-view-sharing.ts` answers an identical view (the same params exactly) from the one in flight or the one finished earlier in the same observed tick, for at most 10s, and marks that response `shared: true`. Any change to the account's state cache, and any raw mutation on it, drops its views. There is deliberately no storage mirror: the game sends no push when storage changes, and faction storage also changes from other pilots, market fills and facility output, so a mirror could only be kept fresh by polling. There is no `notifications` field — live push events (chat, combat, etc.) arrive on the account's event stream, not on command responses, so `raw` cannot relay them.
