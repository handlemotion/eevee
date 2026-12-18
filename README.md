# Granola

An open-source take on Granola: a personal voice assistant for macOS and Windows with an open-mic, full-duplex conversation as the front end, and an async orchestration backend that handles memory, place finding, browsing, purchasing and bookings, and multi-turn sub-agent delegation.

This repository is an early scaffold. It is the architecture and the contracts, with the seams marked. It does not spend money, does not call a paid API without a key you provide, and does not pretend to work where it does not.

- License: MIT
- Runtime: Node 20.11+ (Node 22.5+ for the built-in SQLite driver)
- Package manager: pnpm

---

## 1. The brief

### 1.1 Desktop client (macOS / Windows, open mic)

- **Shell**: lightweight system-tray app (Electron here; Tauri or Python + sounddevice are viable alternatives). No dock icon, no window in the way.
- **Local wake word**: openWakeWord, a free open-source ONNX model that runs locally on CPU. A custom wake phrase is typically trainable in under an hour.
- **Echo cancellation**: WebRTC AEC through `getUserMedia({ audio: { echoCancellation: true } })` (or `webrtc-noise-gain`), so speaker output never leaks into the mic, triggers a false wake word, or causes a phantom barge-in.
- **Why a local wake word is required**: gemini-live-duplex-1 bills continuously from connect to disconnect, even in silence. Roughly $0.09/min of audio, about $5.40/hr, or $0.105/min with 1 FPS video. There is no built-in sleep or standby yet. Idle sessions auto-terminate at a 60s `session_idle_timeout`, and a $0.02/min standby mode is noted as coming soon. A local, free trigger is what keeps the meter from running all day.
- **Session lifecycle**: the local wake word fires, the client requests an ephemeral auth token from the backend, it opens a WebRTC session to gemini-live-duplex-1 streaming audio plus optional 1 FPS screen or camera frames when visual context is requested, and it closes explicitly with `session.complete()` on sign-off ("thanks") or after roughly 20 to 30 seconds of silence.

### 1.2 Voice front end (gemini-live-duplex-1)

- Three parallel tracks (user audio, user video, assistant voice) for natural barge-in, listening cues and talk-over.
- Primarily tuned for English today.
- Uses async `function_call` / `function_result` JSON events over WebRTC or WebSocket, and supports the built-in `{"type": "google_search"}`.
- A bundled background reasoning model is controlled through `generation_config.thinking_level` (`low`, `medium` default, `high`; `minimal` is unsupported). Thinking tokens bill separately, with a 95% implicit caching discount on repeated context.
- Return-result interruption modes, chosen per result:
  - `INTERRUPT` speaks immediately, for urgent alerts.
  - `WHEN_IDLE` waits for a natural pause, the default for background results.
  - `SILENT` absorbs context quietly without announcing it.

### 1.3 Backend architecture (four layers)

Duplex 1 does not execute tools directly and does not retain state across sessions, so the backend owns four layers:

1. **Memory and context seeding.** Preferences, active tasks and recent conversation summaries live in Supabase (pgvector) or SQLite. On wake, relevant context is injected at session start with `input_mode: "silent"`. `save_memory` and `search_memory` are `NON_BLOCKING` tools available during the session.
2. **Async tool router (MCP).** A local or cloud Node/TypeScript service exposing actions as MCP tools: Google Maps/Places for place finding, Calendar/Gmail, OS and shell actions, and Playwright or browser-use for sites without APIs.
3. **Sub-agent delegation.** One `delegate_task(task_description)` tool starts heavy multi-step work in the background so the voice loop never stalls. Each task gets its own machine: a Boat sandbox when `BOAT_API_KEY` is set, the local `agy` otherwise. When the task finishes, a concise summary returns as a `function_result` with `scheduling: "WHEN_IDLE"`, or `"INTERRUPT"` for urgent failures and alerts.
4. **Safety gate for irreversible actions.** Read-only lookups are `NON_BLOCKING`. Irreversible actions (purchases, bookings, sending email) are `BLOCKING` with a mandatory human-in-the-loop confirmation (native desktop notification or explicit spoken confirmation of the amount and the action) plus idempotency keys to prevent double execution and double charges.

### 1.4 Target multi-turn UX

> "Find a late-night ramen spot near here and order my usual if they're open. Oh, and check if my deploy finished."

Duplex 1 acknowledges immediately and fires parallel `NON_BLOCKING` tool calls without freezing the conversation. The backend runs the Places lookup and the deploy check concurrently while Duplex 1 stays interactive. The deploy result returns with `scheduling: "WHEN_IDLE"`. The order workflow prepares the cart and pauses behind the `BLOCKING` confirmation prompt before anything is charged.

### 1.5 Compliance and billing: the subscription is the default for tasks

Google updated the Antigravity Additional Terms of Service and FAQ on 1 December 2026, and its reply on [antigravity-cli issue #2065](https://github.com/google-antigravity/antigravity-cli/issues/2065) (2 December 2026) says that update supersedes the earlier #1493 guidance. That reply is what this section rests on; read it before changing how Granola reaches a model.

**1. Default for tasks: agy signed in with the user's own Google account, spending their AI Pro subscription.** Google's reply is explicit that calling the official, unmodified Antigravity harness as a tool or subagent from another harness is permitted on consumer plans including Google AI Pro, that parallel sessions all draw on one personal quota pool under normal rate limits and anti-abuse, and that per-task human approval is not required. So a delegated task runs on the subscription the user already pays for, not on API tokens. That is why it is the default: it is the cheaper wallet for the user and the one their plan is for.

**2. How the sign-in happens on a Boat sandbox.** A sandbox is a full Ubuntu machine with a Linux desktop you open in a browser ([desktop streaming](https://docs.boat.dev/desktop-streaming.md)), and Chrome is in the base image ([tools](https://docs.boat.dev/machines/tools.md), Chrome 151). agy is not, so an environment setup script installs it ([setup scripts](https://docs.boat.dev/setup.md)). Then:

1. Granola starts the sandbox and gives the user its desktop URL.
2. The user opens that desktop, runs `agy` there once, and completes the Google sign-in themselves, in that sandbox's Chrome.
3. agy stores its own session, in that sandbox, and the task runs on the subscription.
4. The sandbox stops when the task is done.

One sign-in per sandbox. It is the user's sign-in, on the user's account, in front of the user.

**3. The rules that keep it clean.** Hard requirements, not preferences:

- **One sandbox per user, signed in by that user.** Never a shared sandbox, never an account signed in by somebody else, never two people on one session.
- **Never forked, snapshotted or shared while signed in.** A stopped sandbox keeps its disk, and a fork or a saved snapshot taken after sign-in would carry the session onto a machine other people can start. A signed-in sandbox is used for its task and then torn down; if it has to be kept, it is kept for the same person only.
- **The session never leaves the sandbox.** No copying the credential store out, no mounting it into another sandbox, no baking it into an image or a template.
- **Granola never reads or exports the credential store.** The sign-in is between the user, Chrome in that sandbox, and agy. There is no code path in this repo that opens, reads, copies, refreshes or replays it.

**4. The API key: fallback and voice loop, never the default for tasks.** `GEMINI_API_KEY` covers duplex (the live voice session) and the fast tool calls in the loop: memory lookups, places, checkout prep. It is also the only path for a sandbox that has not been signed in, and Granola says so instead of quietly spending API credit: an unsigned sandbox fails with a message telling the user to sign in. The two wallets are different, and the code keeps them apart:

| Path | What it is for | Who pays |
| --- | --- | --- |
| Subscription (`agy` on the user's sign-in) | Delegated tasks. The default. | Google AI Pro quota, no per-token charge |
| API key (`GEMINI_API_KEY`) | Duplex and the fast tool calls, plus a sandbox that has no sign-in yet | The Gemini API, per token, on that key's billing account |

`GRANOLA_TASK_RUNNER_MODE` decides the task runner: `subscription` (default) or `api-key`. The key is only injected into a task environment in `api-key` mode, or when a command is pinned to a runner that needs one.

**5. Never, in Granola's own code.** These lines do not move, whatever the plan:

- No holding, storing, proxying or replaying anyone's OAuth or session tokens, and no reading a credential store to get them.
- No modifying, forking, bundling or bypassing the agy runtime. It runs as the official binary the user installed.
- No wrapping agy as a raw model proxy for another agent's turn-by-turn loop, or as an inference backend for a conversation. `delegate_task` takes one discrete task and refuses payloads shaped like a conversation (`messages`, `turns`, `chat_history`, `transcript`) with `raw_proxy_not_allowed`.

**6. Contributor checklist.** Anything that reaches a model ticks all of these:

- [ ] A task runs on the subscription by default: agy, signed in by the user, in that user's own sandbox. Switching a task to the API key is a deliberate, documented choice, not a fallback.
- [ ] The sign-in step is the user's: Granola hands them the sandbox desktop and they sign in there. No automated, scripted or headless sign-in, and no sign-in on their behalf.
- [ ] One sandbox, one user. A signed-in sandbox is never forked, snapshotted, mounted elsewhere or shared, and is torn down when the task ends.
- [ ] No code path opens, reads, copies, exports, refreshes or replays the credential store.
- [ ] agy runs as the official, unmodified binary: no fork, no patched build, no bundled runtime.
- [ ] Any provider key arrives through the environment only, and appears in no command string, log line, snapshot, image or commit.
- [ ] The call is one discrete task. Nothing relays turns, keeps a model conversation, or acts as an inference backend.
- [ ] The billing is stated for whatever changed: subscription quota for tasks, Gemini API tokens for duplex and the fast tool calls.

## 2. Where things run

The system splits in two on purpose. The cloud side is the part that must exist even when the laptop is closed: token minting, memory, and the confirmation gate. The local side is the part that needs the user's machine: spawning `agy`, touching the shell and the filesystem, and holding a payment adapter. Media goes straight from the client to Google and never touches either of our servers.

```
                        macOS / Windows
  +--------------------------------------------------------------+
  |  apps/desktop                                                |
  |    tray shell, openWakeWord (local, free), mic with AEC      |
  +--------------+-----------------------------------------------+
                 |                                |
    audio/video  |  WebRTC, direct               |  control + tool calls
                 v                                v  over HTTPS
  +----------------------------+      +--------------------------------+
  |  gemini-live-duplex-1      |      |  services/edge                 |
  |  (Google)                  |      |  Cloudflare Worker             |
  |  media never passes        |      |    POST /token  (ephemeral)    |
  |  through our servers       |      |    D1 memory adapter           |
  +----------------------------+      |    Durable Object gate + idem  |
                                      +---------------+----------------+
                                                      ^
                                                      | approvals, cloud results
                                      +---------------+----------------+
                                      |  services/backend              |
                                      |  local sidecar (Node)          |
                                      |    MCP tool router             |
                                      |    delegate_task -> agy        |
                                      |    shell, filesystem           |
                                      |    SQLite memory (fallback)    |
                                      +--------------------------------+
```

| Capability | Cloud side (Worker) | Local sidecar (backend) |
| --- | --- | --- |
| Ephemeral token minting | `services/edge/src/token.ts`, `POST /token` | `services/backend/src/live/token.ts`, `POST /v1/live/token` |
| Memory | D1 adapter (`src/memory/d1.ts`) | SQLite adapter, in-memory fallback, Supabase/pgvector adapter |
| Confirmation gate | Durable Object, one instance serializes approvals | File-backed gate, same contract |
| Idempotency | Same Durable Object | File-backed store |
| `delegate_task` | No: it runs one Boat sandbox per task | Yes, on the local `agy` |
| Shell, filesystem, payments | No | Yes |
| Media (audio, video) | Never | Never: the client talks to Google directly |

**The local implementation stays the fallback.** With no Worker deployed, `services/backend` does all of it against SQLite and local files, exactly as before. The edge package is an addition, not a replacement, and the two share the contracts in `packages/shared` so the words a human approves are identical either way.

### 2.1 Session path

```
 openWakeWord (local, free)
        |
        v
 apps/desktop renderer  ----- POST /token (Worker) or /v1/live/token ----->  mints an
        |                                                  ephemeral token; the long-lived
        |                                                  key stays server side
        |<-------------- ephemeral token --------------------
        |
        |  context seeded with input_mode: "silent" from D1 (cloud) or SQLite (local)
        |
        v
 WebRTC  <==== audio (AEC on), optional 1 FPS video ====>  gemini-live-duplex-1
        |                                                   (direct to Google)
        |  function_call events
        v
 local sidecar  /v1/tools/call  ->  MCP tool router
        |
        +--> NON_BLOCKING: runs immediately, result returns inline
        +--> BLOCKING: parks at the gate (Durable Object or local file gate)
        +--> delegate_task: accepted with 202, runs agy, result delivered later
        |
        v
 scheduling: INTERRUPT | WHEN_IDLE | SILENT  -> back to the live session
```

### 2.2 The four backend layers, mapped to code

| Layer | Code |
| --- | --- |
| Memory and context seeding | `services/backend/src/memory/` (SQLite, Supabase/pgvector), `services/edge/src/memory/d1.ts` (D1) |
| Async tool router (MCP) | `services/backend/src/mcp/router.ts`, `src/mcp/jsonrpc.ts`, `src/mcp/tools/` |
| Sub-agent delegation | `services/backend/src/mcp/tools/delegate-task.ts` (local only, by design) |
| Safety gate | `services/backend/src/safety/` (local), `services/edge/src/safety/` (Durable Object) |

### 2.3 Non-negotiable constraints

These are enforced in code, not just in docs.

1. **No token scraping.** The long-lived `GEMINI_API_KEY` lives on the server (backend env or Worker secret) and never reaches the client. The desktop only ever holds a short-lived token. No Antigravity or Gemini OAuth token is read, copied or reused anywhere.
2. **`agy` is not a model proxy.** `delegate_task` accepts one discrete task description and spawns `agy -p "<task>"` with no shell. It rejects payloads shaped like a conversation (`messages`, `turns`, `chat_history`, `transcript`), because repurposing the harness as a raw model proxy for an external agent loop is the usage Google's terms prohibit (§1.5, point 5).
3. **Every irreversible action goes through the gate.** `ToolRouter.register` refuses to register a `BLOCKING` tool that lacks a `describe()` or does not declare `idempotent: true`. `ToolRouter.call` will not execute a `BLOCKING` tool without a claimed approval and a claimed idempotency key. An Allow does not finish the request: it claims it, and only the winning claim can run. Every state change is a conditional write that reports whether it was the one that landed, so a second answer is refused. A claim that never finishes becomes `failed` after 60 seconds instead of sitting pending, and an execution that errors is recorded as failed with its reason. Both gates are tested for the timeout and the double answer.

### 2.4 Delegated tasks: one stopped template sandbox, a fork per task

The task design follows dorks' runtime lifecycle: prepare a machine once, give each job its own copy of it, and drive the lifecycle off a queue.

| Provider | What it is | When it runs |
| --- | --- | --- |
| `boat-template` | One prepared Boat sandbox, **stopped between tasks**, forked per task | The default |
| `boat-ephemeral` | One sandbox per task, built from nothing | `GRANOLA_TASK_PROVIDER=ephemeral`, or isolation |
| `local` | `agy` as a subprocess on this computer | No `BOAT_API_KEY` |

**The template.** It is prepared once: the tools are installed and agy is signed in by the user, in that sandbox's desktop. Then it is stopped. Nothing runs between tasks.

**The cost model, checked against Boat's docs:**

- "A stopped sandbox costs nothing" (docs.boat.dev/snapshots/stop.md). A stop saves the disk and removes the machine, so the template's compute cost between tasks is zero. It is not kept warm.
- A fork bills per second while it runs, and every fork is stopped in a `finally`.
- "Resume and fork both start a machine from the newest snapshot of a sandbox", and "a fork of a stopped sandbox has everything, because the stop took the last snapshot" (docs.boat.dev/snapshots/resume-and-fork.md). So a stopped template is forked directly: no resume, no per-task install, no per-task sign-in.
- A fork of the automatic snapshot needs **no saved snapshot**, so this stays on a $20 plan. Saved snapshots (a $100-plan feature, docs.boat.dev/snapshots/templates.md) are for deploying many sandboxes from one fixed state, which this does not do.
- What a fork gets: the whole disk as of the newest snapshot (so the home directory and agy's own credential store come with it), the per-sandbox environment variables, and the exact environment version. `boat` never changes the source.
- Boat's default fork ttl is one hour. `GRANOLA_TEMPLATE_TTL_SECONDS` keeps that, and every task raises its fork's ttl to its own timeout plus a ten-minute margin.
- The stopped disk is kept "for at least 14 days" (stop.md), and then retention cleanup can remove it. `TemplateMaintenance` is the single maintenance task: monthly by default (`GRANOLA_TEMPLATE_REFRESH_DAYS`), it resumes the base sandbox and stops it again, which takes a fresh snapshot, far inside the window. It costs a couple of seconds of sandbox time once a month and nothing else in the task path needs a cron.

**The queue.** `delegate_task` does not start a machine. It enqueues a job, and the queue runs one job at a time:

- Locally and in tests, `InProcessTaskQueue` with `maxBatchSize: 1`.
- In production, a Cloudflare Queue: `services/edge/src/jobs/queue.ts` produces `granola-task-jobs` and a consumer forwards each job to the backend. `wrangler.toml` sets `max_batch_size = 1`, so one sandbox is created, run and stopped for exactly one task. Wired, not deployed: creating the queue is a Cloudflare resource and this repo creates none.

**Caps, matching dorks' crew limits rather than invented ones:**

| Cap | Env | Default | Answer when hit |
| --- | --- | --- | --- |
| Live task sandboxes | `GRANOLA_TASK_MAX_LIVE` | 3 | `busy` with `limit.kind = 'live_task_cap'`, naming what is running |
| Starts per hour | `GRANOLA_TASK_STARTS_PER_HOUR` | 60 | `busy` with `limit.kind = 'starts_per_hour'` and a retry hint |

The queue checks both at enqueue, so the answer is immediate and typed. Nothing waits silently.

**Delivery.** The result is not returned inside the call that asked for it. When the fork finishes, the queue delivers a `DeferredToolResult` through `ResultScheduler` using the task's urgency: `routine` maps to `WHEN_IDLE` and lands at the conversation's next pause, `urgent` interrupts, `context_only` is absorbed silently. Results are per session and never cross one.

**Which agent runs a task.** `GRANOLA_TASK_RUNNER_MODE` decides what the sandbox executes: `subscription` (default) runs `agy -p "<task>"` on the template's sign-in, spending AI Pro quota; `api-key` follows the configured provider key and is the fallback for a sandbox with no sign-in. A pinned `GRANOLA_BOAT_TASK_COMMAND` wins over both.

A fork inherits the template's whole disk, sign-in included. So a fork is only ever that user's, for that one task: never shared, never forked onward, never created with `noEnv` (that would strip the sign-in the template exists for), and always stopped when its task ends. `test/template-machine.test.ts` asserts every fork comes from the template, that no fork request carries `noEnv`, and that a failing task still stops its fork.

### 2.5 Auth: Better Auth on D1, and a device token for the desktop app

The Worker is the account system. [Better Auth](https://better-auth.com) runs inside it over D1 with the Drizzle adapter, and its tables come from a normal D1 migration (`services/edge/migrations/0002_auth.sql`). One person per account: no organization, team or member tables, and nothing in the code branches on one.

**Nothing private is open.** `POST /token`, `/v1/memory/*`, `/v1/confirmations*` and `/v1/idempotency/*` all require a session, so an anonymous caller cannot mint a token against the user's Gemini key, read their memory, or approve their confirmations. `/health`, `/signin` and the auth endpoints are the only public routes.

**The desktop app never holds a cookie.** It gets its own bearer token through a device flow:

| Step | Where | What happens |
| --- | --- | --- |
| 1 | App | Generates a PKCE verifier, keeps it, and opens the system browser at `{worker}/v1/auth/desktop/start?redirect_uri=http://127.0.0.1:<port>/callback&state=<nonce>&code_challenge=<S256(verifier)>` |
| 2 | Browser | No session yet, so the Worker sends it to `/signin?next=<step 1>`. The page posts to Better Auth's `/api/auth/sign-in/email` (or `sign-up/email`), which sets the session cookie on the Worker's own origin |
| 3 | Browser | With a session, the Worker mints a one-time code (stored hashed, five minutes, single use) and 302s to the app's callback with `?code=...&state=...` |
| 4 | App | Catches the callback: a loopback listener on `127.0.0.1`, or the `granola://auth/callback` deep link |
| 5 | App | Posts `{code, codeVerifier}` to `/v1/auth/desktop/exchange` and gets `{token, expiresAt, user}`. The token goes into the OS keychain |
| 6 | App | Sends `Authorization: Bearer <token>` on every private call. `GET /v1/auth/session` says who it is |

Both ends, concretely:

- **Server.** `services/edge/src/auth/device.ts` holds the flow: `createDeviceCode` refuses any redirect that is not loopback (`127.0.0.1`, `localhost`) or `granola://`; `exchangeDeviceCode` checks the code's hash, expiry, single-use state and PKCE challenge, then writes a real Better Auth session row, which the bearer plugin resolves.
- **App.** `apps/desktop` will open the browser with `shell.openExternal(url)` and listen on a loopback port; the token goes into `safeStorage` and is attached in `backend-client.ts`. TODO(app): that wiring is not built yet; the Worker side is, and `test/auth.test.ts` walks the whole sequence against it.

A minimal sign-in page ships at `/signin` so the flow can be walked today. Replace it with the real site later; nothing in the flow depends on its markup.

## 3. Quickstart

### macOS menu-bar app (v1, standalone local duplex voice)

No cloud deploy or separate backend server is required to talk with Granola on macOS. The desktop app bundles the offline `"Hey Granola"` wake-word engine (`sherpa-onnx` GigaSpeech 3.3M int8, ~5.5 MB), stores your Gemini API key in **macOS Keychain** (`safeStorage`), mints interaction-scoped ephemeral tokens in the Electron main process, and streams full-duplex WebRTC audio directly to `gemini-live-duplex-1`.

```bash
# Build, bundle offline "Hey Granola" model, ad-hoc sign, install to /Applications, and launch in menu bar:
pnpm install:mac

# Or build distributable .dmg and .zip installers into apps/desktop/release/:
pnpm dist:mac
```

On first launch, click the Granola icon in your menu bar, paste your Gemini API key (verified and encrypted in macOS Keychain), grant Microphone access when prompted, and say **"Hey Granola"** (or press `⌘⇧G`).

### Workspace commands

```bash
pnpm install
cp .env.example .env      # optional: for local sidecar backend / tools

pnpm typecheck            # every package
pnpm build
pnpm test                 # backend, edge, and desktop unit tests

pnpm dev:backend          # optional: http://127.0.0.1:8787, GET /health
# Node 22 needs --experimental-sqlite for the built-in SQLite driver:
# pnpm --filter @granola/backend dev:sqlite
pnpm dev:desktop          # Electron menu-bar app in dev mode
```

The backend starts with no credentials at all. `GET /health` reports which capabilities are wired:

```json
{
  "status": "ok",
  "model": "gemini-live-duplex-1",
  "memoryDriver": "sqlite",
  "geminiKeyConfigured": false,
  "placesKeyConfigured": false,
  "tools": ["save_memory", "search_memory", "find_places", "delegate_task", "prepare_order", "place_order", "send_email"]
}
```

### Running the Worker locally

Nothing is deployed and no Cloudflare account is required to build or test it. When you do want it running:

```bash
cd services/edge
pnpm dlx wrangler d1 create granola-memory      # put the returned id in wrangler.toml
pnpm dlx wrangler d1 migrations apply granola-memory   # memory, auth and FTS5 tables
pnpm dlx wrangler secret put GEMINI_API_KEY     # the key never enters a file
pnpm dlx wrangler secret put BETTER_AUTH_SECRET # signs sessions; 32+ random characters
# BETTER_AUTH_URL is the Worker's public URL, in [vars] or a secret.
pnpm dlx wrangler dev
```

Then sign in once in the browser at `http://localhost:8787/signin`, or create the
first account over the API:

```bash
curl -sS http://localhost:8787/api/auth/sign-up/email \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"a-long-password","name":"You"}'
```

The response carries a session token. `POST /token` with `Authorization: Bearer
<token>` mints; without it, it answers 401.

`wrangler` is invoked through `pnpm dlx` rather than pinned as a dependency, so a plain `pnpm install` stays small and does not download a workerd binary.

### What works today

| Piece | State |
| --- | --- |
| pnpm workspace, TypeScript, typecheck and build for all packages | Works |
| Backend HTTP service: `/health`, sessions, confirmations, tool calls, MCP JSON-RPC | Works |
| Tool router with effect enforcement and per-session scheduling | Works |
| Confirmation gate: request, approve, deny, expiry, single-use claim, 60s claim timeout, file persistence | Works |
| Idempotency store: atomic claim, replay of completed results, retry of failed ones | Works |
| Memory layer: SQLite driver via `node:sqlite`, in-memory fallback, Supabase/pgvector driver behind one interface | Works (SQLite and fallback tested; Supabase driver needs your project) |
| `delegate_task`: one Boat sandbox per task with an idempotency key, detached command and offset polling, stop in a `finally` | Works, tested against a mocked Boat API |
| `delegate_task` on the local `agy`: `agy -p "<task>"`, no shell, timeout, output cap | Works when `agy` is installed |
| Task backpressure: a configurable spend ceiling, Boat's real ceilings as typed limits, 60 second dedupe | Works |
| Task registry: `list_tasks` and the running snapshot on a busy answer | Works |
| Auth: Better Auth on D1 with Drizzle, one person per account, sessions required on every private route | Works |
| Desktop device token: loopback or `granola://` callback, PKCE, one-time code, bearer session | Worker side works; the Electron wiring is a TODO |
| Memory search: FTS5 keyword search over D1, behind the same `MemoryStore` interface as SQLite and Supabase | Works |
| Semantic memory: Cloudflare Vectorize | Stub that throws `vector_index_not_configured` |
| Proxy-payload rejection on `delegate_task` | Works |
| `prepare_order`: prices a cart, saves an active task, orders nothing | Works |
| `place_order`, `send_email`: gate + idempotency wired, sender and payment adapter missing | Stub, refuses to act |
| `find_places`: full request path, disabled without a Places key | Stub without a key |
| Token minting: verified request shape on both sides (`v1beta/auth_tokens`, `x-goog-api-key`, `newSessionExpireTime`, setup locked into the token), needs `GEMINI_API_KEY` | Stub without a key |
| Desktop: tray, mic with AEC, idle watchdog, session teardown, confirmation surface | Works |
| Wake word: contract, config and loader shape; ONNX inference not implemented | Stub, falls back to push-to-talk |
| WebRTC handshake to duplex 1: negotiation code, endpoint unverified | Stub until `GRANOLA_LIVE_ENDPOINT` is set |
| Edge Worker: `POST /token`, D1 memory adapter, Durable Object gate and idempotency | Works, with 23 passing tests against real SQL and a real state machine |
| Edge Worker deployment | Not done: no account, no deploy, `database_id` is a placeholder |
| Embeddings: deterministic local hash embedder so search works offline | Placeholder |

Every stub says so in the code with a `TODO` that names what is missing. Nothing fails silently and nothing pretends to have happened.

## 4. Configuration

All configuration comes from environment variables. See `.env.example` for the full list.

| Variable | Purpose |
| --- | --- |
| `GEMINI_API_KEY` | Server-side key for live sessions. Never shipped to the client. |
| `GRANOLA_LIVE_MODEL` | Default `gemini-live-duplex-1` |
| `GRANOLA_MEMORY_DRIVER` | `sqlite` (default) or `supabase` |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Required for the Supabase driver. Apply `services/backend/sql/001_memory.sql` first. |
| `GOOGLE_PLACES_API_KEY` | Enables `find_places` |
| `GRANOLA_AGY_BIN` | Path to the official `agy` CLI (used when `BOAT_API_KEY` is absent) |
| `BOAT_API_KEY` | Enables one Boat sandbox per task |
| `GRANOLA_BOAT_TASK_COMMAND` | The command a sandbox runs for a task; `{task}` is replaced, shell-quoted |
| `BETTER_AUTH_SECRET` | Secret that signs sessions. `wrangler secret put BETTER_AUTH_SECRET` |
| `BETTER_AUTH_URL` | Public URL of the Worker, used for cookies and links |
| `GRANOLA_TASK_MAX_CONCURRENT_VMS` | The spend ceiling: cloud machines at once (default 20) |
| `GRANOLA_BOAT_CONCURRENCY_LIMIT` | Boat's concurrent-sandbox ceiling for the plan (default 100) |
| `GRANOLA_BOAT_STARTS_PER_MINUTE` | Boat's starts-per-minute ceiling for the plan (default 12) |
| `GRANOLA_TASK_DEDUPE_SECONDS` | Window in which an identical description reuses the existing task (default 60) |
| `GRANOLA_CONFIRMATION_TTL_SECONDS` | How long a pending approval stays valid (default 120) |
| `GRANOLA_WAKE_MODEL_PATH` | Local openWakeWord `.onnx` model |
| `GRANOLA_LIVE_ENDPOINT` | WebRTC entry point for duplex 1 (must be set for live sessions) |

Worker configuration lives in `services/edge/wrangler.toml`: non-secret values under `[vars]`, and `GEMINI_API_KEY` set with `wrangler secret put`, so it never appears in a file or in git.

Secrets live in `.env`, which is gitignored. Nothing is committed except `.env.example`, which contains names and no values.

---

## 5. Adding a tool

```ts
router.register({
  definition: {
    name: 'lookup_order',
    description: 'Look up an existing order. Read-only.',
    effect: 'NON_BLOCKING',
    inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
  },
  execute: async (invocation, ctx) => {
    // ...
    return { output: { status: 'shipped' } };
  },
});
```

A `BLOCKING` tool additionally needs `describe()`, which returns the exact words a human will approve, and `idempotent: true`. The router will not register it otherwise.

Where a tool lives follows what it touches. A tool that needs the user's machine (`agy`, the shell, the filesystem, a payment adapter) belongs in `services/backend`. A read that is pure cloud, such as a memory lookup or a place search, can live in `services/edge`. Both sides build confirmations from the same `packages/shared` contract, so an approval looks the same to the user wherever it came from.

---

## 6. Roadmap

See [ROADMAP.md](./ROADMAP.md) for the five build priorities mapped to directories, and what "done" means for each.

## 7. License

MIT. See [LICENSE](./LICENSE).
