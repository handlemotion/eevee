# Roadmap

The five build priorities from the brief, mapped to the directories that own them, with what "done" means and what is stubbed today.

Status legend: **done** means it runs. **partial** means the structure exists and part of the path works. **stub** means the contract exists and the work is marked with a `TODO` in code.

## Compliance posture (Dec 1, 2026 terms)

Settled in README 1.5, and it shapes the code:

- **Default for tasks: the subscription.** `agy -p` on the sign-in the user made in their own sandbox, spending AI Pro quota. Permitted on consumer plans, including as a subagent from another harness, per Google's reply on antigravity-cli #2065.
- **How it signs in:** the sandbox has a desktop and Chrome, the user opens it and signs in to agy there, once per sandbox, and agy keeps its own session. Granola never reads that store. One sandbox per user; never forked, snapshotted or shared while signed in.
- **The API key** covers duplex and the fast tool calls, and is the fallback for a sandbox that has not been signed in. It is not the default for tasks.
- **Never:** holding, storing, proxying or replaying OAuth or session tokens; modifying, bundling or bypassing the agy runtime; wrapping agy as a raw model proxy for another agent's loop. `delegate_task` enforces the last one with `raw_proxy_not_allowed`.
- **Who pays:** AI Pro quota for tasks on the subscription; the Gemini API, per token, for duplex and the fast tool calls.
- The contributor checklist at the end of README 1.5 is the gate for anything that reaches a model.

## The split: cloud side and local sidecar

Two deployments, one set of contracts in `packages/shared`.

| Concern | Cloud: `services/edge` (Cloudflare Worker) | Local: `services/backend` (Node sidecar) |
| --- | --- | --- |
| Ephemeral token | `POST /token`, key as a Worker secret | `POST /v1/live/token`, key in env |
| Memory | D1 adapter, `migrations/0001_memory.sql` | SQLite, in-memory, Supabase/pgvector |
| Confirmation gate | Durable Object, one instance, serialized | File-backed gate |
| Idempotency | Same Durable Object | File-backed store |
| `delegate_task`, `agy` | Not present: needs the user's machine | `src/mcp/tools/delegate-task.ts` |
| Shell, filesystem, payments | Not present, by design | Present |
| Media | Never: client talks to Google directly over WebRTC | Never |

The local path is the fallback and stays complete on its own. Nothing in the scaffold requires a Cloudflare account: the Worker builds, typechecks and passes its tests without one, and `wrangler.toml` carries a placeholder `database_id`.

---

## 1. Repo setup: monorepo for `handlemotion/granola`

**Directories:** `/`, `apps/desktop`, `services/backend`, `services/edge`, `packages/shared`, `tsconfig.base.json`, `pnpm-workspace.yaml`

**Status: done**

- pnpm workspace, TypeScript in strict mode, no native build step.
- `packages/shared` holds the contracts: tool definitions and effects, the three scheduling modes, the confirmation and idempotency contract, memory types, live session events.
- Every package has `build`, `typecheck` and `clean` scripts; the root fans out with `pnpm -r`.
- `services/edge` is a fifth package: a Worker with its own `wrangler.toml`, `tsconfig.json`, D1 migrations and tests. `wrangler` itself is invoked through `pnpm dlx`, so `pnpm install` stays small.
- Optional Python helper for wake-word audio capture: not added. The renderer already has Web Audio and `getUserMedia`, so a Python sidecar would be a second audio path to keep in sync. Add `apps/desktop-py` only if CPU-bound ONNX work turns out to need it.

**Next:** CI that runs `pnpm typecheck && pnpm build` on push; a real tray icon in `apps/desktop/assets`.

---

## 2. Ephemeral token endpoint plus WebRTC bridge with AEC and idle/sign-off teardown

**Directories:** `services/edge/src/token.ts`, `services/backend/src/live/`, `apps/desktop/src/session/`, `apps/desktop/src/audio/mic.ts`

**Status: partial**

- Token minting exists on both sides: `POST /token` in the Worker and `POST /v1/live/token` in the local sidecar. Both return 503 with a clear code when the key is absent, and a test asserts the key never appears in a client response.
- The request shape is verified against a working implementation of the same endpoint (dorks' dictation grant): `POST https://generativelanguage.googleapis.com/v1beta/auth_tokens`, header `x-goog-api-key`, body `{uses, expireTime, newSessionExpireTime, bidiGenerateContentSetup}`, response `{name}`. Tests assert the exact URL, method, header and body, and that a slow start cannot burn the token.
- `apps/desktop/src/audio/mic.ts` opens the mic with `echoCancellation`, `noiseSuppression` and `autoGainControl` on, and exposes a level meter.
- `apps/desktop/src/session/idle-watchdog.ts` tears down after the silence timeout (default 25s).
- `apps/desktop/src/session/live-session.ts` covers the full lifecycle: token, session registration, offer/answer, data-channel `function_call` handling, `session.complete()` on sign-off or silence.
- **Gap:** the WebRTC entry point and SDP exchange for duplex 1 are unverified. `GRANOLA_LIVE_ENDPOINT` must be set, and the handshake is marked `TODO(verify)` in `live-session.ts`. The token's audio-out setup block (`responseModalities: ["AUDIO"]`) still needs confirming against a real duplex session; the transcription-shaped request it was modelled on is known to work.

**Next:** confirm both API shapes against the current reference, add an integration test that mints a token against a real key, then measure connect-to-first-audio latency.

---

## 3. Local openWakeWord trigger plus `input_mode: "silent"` memory seeding

**Directories:** `apps/desktop/src/audio/wakeword.ts`, `services/backend/src/memory/`, `services/edge/src/memory/`, `services/edge/migrations/`

**Status: partial**

- `MemoryStore` is one interface with three drivers: SQLite through the built-in `node:sqlite` module (no native build), Supabase/pgvector over the REST API, and D1 in the Worker. `services/backend/sql/001_memory.sql` carries the Postgres schema and `match_memories`; `services/edge/migrations/0001_memory.sql` carries the D1 schema. The D1 adapter is tested by running the real migration against real SQL.
- `POST /v1/sessions` builds context from memory and returns it, and the client injects it with `input_mode: "silent"`.
- The wake-word module defines the real contract: model path from config, threshold, 80 ms frames (1280 samples at 16 kHz), and a loader that fails loudly instead of silently never firing.
- **Gap:** ONNX inference is a stub. There is no melspectrogram, embedding or classifier pass yet. The app falls back to push-to-talk (Space bar).

**Next:** wire `onnxruntime-node` with the three openWakeWord stages, ship a default model, and add a false-accept test against room noise and against the assistant's own output (which is exactly what AEC is for).

---

## 4. Async MCP tool router, `delegate_task`, and scheduling return handling

**Directories:** `services/backend/src/mcp/`, `services/backend/src/delegation/`, `services/backend/src/scheduling/`

**Status: partial**. This layer is local on purpose: `agy`, the shell and the filesystem need the user's machine, so it is the part that cannot move to the Worker.

- `ToolRouter` registers tools, enforces the `BLOCKING` contract at registration, dispatches calls, and attaches a scheduling mode to every result.
- MCP JSON-RPC over HTTP: `initialize`, `tools/list`, `tools/call`, `ping`.
- `delegate_task` enqueues a job; the queue starts the machine. Three providers behind one interface: `TemplateMachine` (default: a prepared, stopped sandbox forked per task), `EphemeralMachine` (a sandbox per task, for isolation), and `LocalMachine` (`agy -p "<task>"`, no key needed).
- `TaskSupervisor` enforces two caps that match dorks' crew limits, `GRANOLA_TASK_MAX_LIVE` (default 3 live task sandboxes) and `GRANOLA_TASK_STARTS_PER_HOUR` (default 60), both returning a typed, informative busy answer, plus a 60 second dedupe window.
- `TemplateMaintenance` is the single maintenance task: monthly, it resumes the base sandbox and stops it again to take a fresh snapshot, because a stopped disk is kept for only 14 days.
- `InProcessTaskQueue` (and the Cloudflare Queue binding in `services/edge/src/jobs/queue.ts`, `max_batch_size = 1`) drives the lifecycle; results are delivered through `ResultScheduler`, `routine` mapping to `WHEN_IDLE`.
- `TaskSupervisor` also keeps a task registry, read by `list_tasks` and returned with every busy answer, so the voice layer can say what is running instead of refusing.
- **Not built, by design:** packing several small tasks onto one VM. `MachineProvider.capacity` carries `{packing, tasksPerMachine}` and both providers say `packing: false`; the README records the trade-off and what would need to be true first.
- A Boat run creates its sandbox with an `Idempotency-Key` derived from the task id, so a retry resolves to the same sandbox; runs the command detached and polls it by byte offset; sets a ttl longer than the command timeout; and stops the sandbox in a `finally`. The sandbox id and exit code come back in the result.
- `ResultScheduler` holds `WHEN_IDLE` results per session, flushes on idle, and absorbs `SILENT` ones.
- **Gap:** no stdio or SSE transport; no Calendar, Gmail or browser-use tools yet; `find_places` needs a Places key. `agy` is not in Boat's base image, so a sandbox that runs it needs a setup script or a saved snapshot that installs it. Its auth is solved without one: `agy -p` with `GEMINI_API_KEY` goes straight to the Gemini API with no account session, and the key is injected as a per-sandbox environment variable, never into the command. That bills the Gemini API rather than AI Pro quota. `claude -p` and `codex exec` stay available behind the same chooser for a machine that has their key instead.

**Next:** add the browser-use and calendar tool families, then load-test parallel `NON_BLOCKING` calls against a live session to confirm the loop never stalls, and measure a real Boat create-to-first-output time so the busy thresholds are set from data.

## 5. Auth: Better Auth over D1, and the desktop device token

**Status: done on the Worker side; the Electron wiring is next.**

- Better Auth in `services/edge` over D1 with the Drizzle adapter. Tables in `migrations/0002_auth.sql`; one person per account, no organization layer.
- The bearer plugin, so a desktop app authenticates with a token instead of a cookie.
- The device flow: the system browser signs in, the Worker hands back a one-time code (hashed, five minutes, single use, PKCE-checked), and the app trades it for a session token at `/v1/auth/desktop/exchange`. Loopback callback or `granola://` deep link, and nothing else.
- Sessions required on `POST /token`, `/v1/memory/*`, `/v1/confirmations*` and `/v1/idempotency/*`.
- Memory search is FTS5 over D1, behind the same `MemoryStore` interface as the SQLite and Supabase drivers, with the triggers from `migrations/0003_memory_fts.sql` keeping the index in step. The vector path is a `VectorIndex` stub for Cloudflare Vectorize and throws `vector_index_not_configured` until it is real.
- **Next:** the app half. `shell.openExternal` for the browser, a loopback listener (or a `granola://` handler) for the callback, `safeStorage` for the token, and the bearer header in `backend-client.ts`.
- **Next:** a real sign-in page, and email verification once there is a mail path.

## 6. BLOCKING confirmation gate plus idempotency layer

**Directories:** `services/backend/src/safety/`, `services/edge/src/safety/`, `packages/shared/src/confirmation.ts`

**Status: done for the gate on both sides, stub for the actions behind it**

- `ConfirmationGate` mints a request with an idempotency key and an expiry, persists it, and allows exactly one approval. An Allow claims the request (`claimedAt`, `claimId`) and it stays pending while the action runs; `consume()` flips it to `consumed` and refuses a second caller. A claim older than 60 seconds becomes `failed`, and an execution that errors is recorded as failed with its reason, so nothing sits pending after a crash.
- The cloud side reimplements both as one Durable Object (`ConfirmationStoreObject`), named `global`, so a single instance serializes every approval. `ConfirmationState` adds a promise chain inside it, so two approvals arriving at the same moment are applied in order and the second is refused. A test fires two simultaneous approvals and asserts exactly one wins, and another asserts the second sequential approval raises `already_decided`. The local file gate remains the fallback.
- `FileIdempotencyStore.claim()` is the only way into a `BLOCKING` execution. Completed keys replay the original result instead of running again; in-flight keys are refused; failed keys can be retried deliberately.
- The server parks the invocation at the gate and resumes it on approval, so the model cannot talk its way past it.
- `place_order` and `send_email` are wired to the gate but have no payment or mail adapter, so they refuse to act rather than acting unsafely.
- **Gap:** no spoken-confirmation path yet. The tray notification is implemented; the voice "yes, confirm" loop is not.

**Next:** implement spoken confirmation with the amount read back, add an audit log of approvals and their outcomes, and only then wire a real payment adapter. On the cloud side, add a `blockConcurrencyWhile` load test against a real Durable Object once a Worker exists, and alarm-based pruning so stale confirmations expire without a request arriving.
