# Eevee Agent Notes

## Chat UI & Proactivity
- Eevee's chat is a **chat**, not a dashboard. Keep the conversation stream strictly to **message bubbles and attachments** (plus voice call rows).
- Do not add inline labels, captions, urgency badges, metadata headers, status text, or dismiss/action buttons above or around message bubbles—proactive alerts and check-ins render as plain assistant chat bubbles.
- The exceptions: a centered time divider ("Today 7:53 AM") where a new conversation starts after a long pause. With a mouse, hovering a message also reveals its date and time beside the bubble, on the sender's side. Assistant bubbles carry no per-message avatar; Eevee's orb floats once, top center of the chat.
- One more exception: while the user's message is the last thing in the chat, it shows Sending (clock) until accepted by the server, then Sent (one check), then Read (two blue checks) under it. Eevee's typing bubble appears only after Read, once she is on the answer, and the line goes away with it. Both follow real signals (`trackReceipt` in `packages/shared/src/chat-receipt.ts`): queued in the client outbox, saved on the server (`/v1/chat/send`), then the durable reply turn opening in `TextSession`.
- Proactivity is a **core built-in behavior**, not a configurable settings panel: do not add Settings toggles/knobs for it, and do not block valuable messages with quiet-hours gates or artificial daily caps.
- Scheduled check-ins and watches are **hidden internal plumbing** managed by Eevee through its tools—never expose them as a separate UI list or dashboard.
- Phones (the iPhone app and phone browsers) never show the time beside a bubble. Holding a message lifts it and opens a menu with its date and time, Reply and Copy.
- Inline chat cards (MCP connect, secure inputs, payment approvals, paused tasks, confirmations, files) fill the chat's width on phones (up to `CHAT_CARD_PHONE_MAX_WIDTH`) and are `380px` wide at most on larger screens.
- A payment card never shrinks once approved: its line items stay, and the outcome ("Paid $363 MXN", "Unconfirmed") takes the Pay button's place in the footer. What it says comes from `describePaymentCard` in `packages/shared/src/inputs.ts`.
- Text in a card never wraps: titles, descriptions and line items stay on one line and truncate (only a paused task's instructions may wrap), file names in the middle (`MiddleTruncate` on web, `ellipsizeMode="middle"` on iPhone); its icon keeps a 36px box even when the site has no logo. Logos come from `/v1/favicon/:host`, which retries without `www.` and on the parent site.
- Every document (PDF, Word, text, sheets, slides, and Markdown whose text cannot be read) shows as a white page peeking out of its row. Attachments carry no download button, except archives: clicking anywhere on one (Markdown previews too) downloads it. It fills `#f4f4f4` on hover, or while pressed on iPhone. `describeChatFile` in `packages/shared/src/tasks.ts` decides. Archives (zip, rar, 7z, tar) show a zipped folder instead (`ARCHIVE_ART`, same file), whole and centered, not peeking, plus a download icon on the right: a ghost button, no fill until hovered (pressed on iPhone). Every row's picture takes the same 48px slot, so file names line up.
- Images in the chat are exactly as wide as those cards (`CHAT_IMAGE_MAX_HEIGHT` cuts tall ones), and a markdown file is a card with its title over a fading preview (`MARKDOWN_CARD`).
- Several images in one message are one album (`IMAGE_ALBUM`, `albumLayout` in `packages/shared/src/ui.ts`): small squares, narrower than a single image, each with its own rounded corners, three in a row or two columns, "+N" on the fourth, one gallery when opened. Several links share one card with a row each (`LINK_GROUP`). One image or link alone keeps its full size.
- A card is the whole message: Eevee never posts a bubble that repeats what a secure input or payment card says (the phone gets a push instead).
- Secure cards are only for secrets (passwords, card numbers, keys, one-time codes). Emails, phone numbers, addresses and CAPTCHA letters are asked for in a normal chat message (`plainChatInputReason` in `packages/shared/src/inputs.ts` rejects them), and only real secrets offer Save to Vault.
- A started task is the whole answer: its pill says what Eevee is doing, so she never adds "on it, checking..." (`apps/server/src/chat/task-ack.ts`). When the account that runs tasks is not connected, no task is created: she says what to connect.
- A question Eevee asks mid-task is one plain message, answered in the chat: no paused-task card under it.
- Eevee tries a CAPTCHA herself first. If she cannot read it, its picture goes in the chat; never send the user to the task's screen for it.
- Eevee talks like a coworker who is also a friend: `EEVEE_CHARACTER` (every channel, voice included) and `EEVEE_TEXTING_RULES` (anything that lands in the chat) in `packages/shared/src/persona.ts`. Change her tone there, never in one prompt, then read `pnpm eval:persona`.
- A blank line in her reply starts a new bubble (`splitChatBubbles` in `packages/shared/src/chat-text.ts`): she aims for one to three short ones, and four is the most shown. A list gets its own bubble with the line that introduces it. It is still one message, stored, held, copied and replied to whole. Code and long answers stay in one bubble.
- New messages move the iMessage way (`CHAT_MOTION` in `packages/shared/src/ui.ts`): the chat slides up by the room they take, they come in from below with it, and the typing dots grow into the reply. One duration and one curve for all of it, or rows drift apart. Web: `ChatSlide` and `useDotsMorph`; iPhone: `utils/chat-slide.ts`, where a card that resizes itself calls `followResize` first.
- Eevee is a person you message, not a prompt box: the composer has no Stop button while a reply is on its way, only Send.
- Dropping images anywhere in the web or desktop window attaches them to the composer on screen (`ImageDropZone`).
- A reply is joined to the message it answers by one thin line (`REPLY_THREAD`): straight down on the same side, or curving into the side of the reply at its first line. When that message is not right above, it is quoted there as an outline with no fill (`replyJoin` decides). A straight line touches both messages; a curved one has round tips and stops 6px short of both (`endGap`). The quote is stored in `meta.replyTo` and reaches the model through `withReplyContext` (`packages/shared/src/chat-reply.ts`).
- Eevee decides whether her answer quotes a message (`reply_to_message`); clients never copy the user's quote onto it. One waiting message gets a plain answer: `replyNeedsQuote` drops a quote that says nothing.

## App Shell
- The main page is just the chat: no nav rail or bottom bar. The avatar (top right) opens Settings, whose pages (General, Connections, Vault) show as horizontal tabs along the top; the back arrow or the avatar returns to the chat.
- Memory has no page: Eevee manages it in the background.
- Tasks have no page either. A task lives in the chat as a pill that opens into its live screen; opening that shows the steps and Stop (full screen on web and desktop, in the same card on iPhone). Never stack the screen and the steps in one chat card. A task with no screen (on the user's own computer) opens straight into its steps. Do not add a task list or detail page. Eevee finds, pauses, resumes and cancels tasks through her tools.
- A task's screen shows Eevee's Machine and nothing else: the live stream while it works, then its last frame (the artifact with `screen: true`). Never put saved screenshots, results or summaries there; Eevee sends those in the chat.
- Every preview of a task shares one stream (`apps/server/src/client/lib/live-screen.ts`), so opening the full-screen view never reconnects. The iPhone app asks for frames instead (`use-live-screen.ts`).
- Eevee decides which of a task's files reach the chat (the `SEND:` line in `apps/server/src/tasks/completion-reply.ts`, or `send_task_attachment` later). Never her own write-ups: a report, summary or `.md` goes in the chat only when the user asks for a document. Research ends in a short message plus link cards.
- Web and desktop render the same `EeveeShell` and must look the same. Do not fork the layout on `isDesktop`; desktop may only add window chrome (the draggable title strip and the update pill). Change the shell once, for both.

## Every Surface: Web, Desktop And iPhone
- A change to how Eevee looks or behaves must land on **all surfaces in the same PR**. Before calling it done, check each one, and say in the PR if one is left out and why.
- Web and desktop share `apps/server/src/client`. The iPhone app (`apps/mobile`) is React Native with its own components, so a change to the web client never reaches it by itself: port it.
- Values and logic both need (colors, bubble and pill sizes, time formats, timeline rules) live in `packages/shared` (`ui.ts`, `chat-time.ts`). Change them there, never as a copy in one app. The web's colors are CSS variables, so also update `styles.css`; `apps/server/test/ui-tokens.test.ts` fails when they differ.
- Hover does not exist on iPhone: give anything behind hover a touch equivalent.
- iPhone changes reach installed apps over the air on merge, unless they change native code (a new native library, `app.json`, `apps/mobile/modules`). Then merge the mobile release PR (`release-please`) to ship a new TestFlight build.

## iPhone Simulator Verification (Linux Workers)
- On a Linux Dorks worker, always verify iPhone UI changes on a hosted iOS simulator (`simulator_build`, `simulator_lease`, `simulator_install`, `simulator_screenshot`, `simulator_use`, `simulator_release`). Never skip simulator screenshots because there is no EAS simulator profile, and never spend EAS cloud builds.
- Fast path (~1 min, uncommitted JS edits included): run `pnpm ios:simulator-app` to embed this checkout's JavaScript into the cached native `Eevee.app` built by `.github/workflows/ios-native.yml`, then `simulator_lease` and `simulator_install` with the printed path.
- If no cached CI artifact exists yet for this native fingerprint (or `pnpm ios:simulator-app` exits 75), either call `simulator_build` directly on Run Cloud (free remote Xcode build + fast JS rebundles — then pass its `assetId` to `simulator_lease`) or wait for the started `ios-native.yml` run with `run_wait`. Share screenshots with `screenshot_share` and call `simulator_release` as soon as you are done.

## Previews: Always Share A Signed-In Link
- The user opens previews in their own browser and cannot see this box's logs or inbox. Never share a bare preview URL that lands on the sign-in page.
- `pnpm dev` in `apps/server` (the `server` service, port 5173) builds `@eevee/shared`, applies D1 migrations to the local database, and enables dev-only auth. Production builds compile all of it out (`IS_LOCAL_DEV` in `src/dev/local-dev.ts` becomes `false`).
- Share and screenshot `<preview-url>/api/dev/sign-in?next=/` (or `?next=/settings`, etc.). It signs the browser in as rodrigo@handlemotion.com, seeds believable chat and task history once, then redirects. Add `&email=other@example.com` for a second account.
- On the dev server, the sign-in form also accepts code `000000` for any email.
- Seed data lives in `apps/server/src/dev/seed.ts`. When a change needs data the seed lacks (a new message kind, task state, connection), add it there so every preview shows it.
- The dev server uses a local D1, never production. Do not point it at the production database.

## Deployment
- `apps/server` (`eevee.work`) deploys automatically via **Cloudflare Workers Builds Git integration** on push to `main` (and surfaces as a GitHub check on commits/PRs). Do not assume manual `cf deploy` is required or be oblivious to Cloudflare deploying from Git just because `.github/workflows/` has no deploy job.
- `apps/desktop` and `apps/mobile` releases are managed via `release-please` (`.github/workflows/release.yml` -> `.github/workflows/desktop-release.yml` and `.github/workflows/mobile-release.yml`).
