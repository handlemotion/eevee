# Changelog

## [0.18.3](https://github.com/handlemotion/eevee/compare/desktop-v0.18.2...desktop-v0.18.3) (2027-01-01)


### Fixes

* **chat:** wrap iOS composer vertically and deepen light-mode Eevee bubble tint ([#171](https://github.com/handlemotion/eevee/issues/171)) ([0d416a5](https://github.com/handlemotion/eevee/commit/0d416a590602ae5517106016bfc20c1dcb3a59f6))
* **desktop:** enable chat replies on desktop ([#204](https://github.com/handlemotion/eevee/issues/204)) ([7c04a78](https://github.com/handlemotion/eevee/commit/7c04a7898c4a73b2cc2e75d32a8356e74a667144))


### Performance

* **llm,infra:** 12h OpenAI prompt cache TTL, luna effort none, expanded tool_search deferrals, minimal vision, and 5GB Fly volumes ([#183](https://github.com/handlemotion/eevee/issues/183)) ([a2c29c2](https://github.com/handlemotion/eevee/commit/a2c29c2c528f1860090d02806fa290111c19f00a))
* **llm,search:** Exa-first web_search, tool_search defer_loading, slim global-cached light prompt, and GPT-Live/CUA/Fly tuning ([#181](https://github.com/handlemotion/eevee/issues/181)) ([59ea6bb](https://github.com/handlemotion/eevee/commit/59ea6bb58b8ca3afa37e44557bc73c80d65bd87c))
* **routing:** expand Decision 2 authority, Haiku 5.5 advisor/tool_search, OpenAI decisions fallback, and faster Desktop CUA ([#199](https://github.com/handlemotion/eevee/issues/199)) ([65ba6bb](https://github.com/handlemotion/eevee/commit/65ba6bb25277e27c70c32bdcd6a66fada9fdb734))

## [0.18.2](https://github.com/handlemotion/eevee/compare/desktop-v0.18.1...desktop-v0.18.2) (2026-12-26)


### Fixes

* **chat,desktop:** keep reply thread bubble fills during transition and size window to 85% ([#167](https://github.com/handlemotion/eevee/issues/167)) ([f227101](https://github.com/handlemotion/eevee/commit/f2271014c092bc3f7ed4c465f3223f08b5d49977))

## [0.18.1](https://github.com/handlemotion/eevee/compare/desktop-v0.18.0...desktop-v0.18.1) (2026-12-26)


### Fixes

* **chat:** make messaging and voice durable with persistent outbox and delivery receipts ([c7810ee](https://github.com/handlemotion/eevee/commit/c7810eee2eac6a7a7eb7737d9eb94edd10a8efb2))

## [0.18.0](https://github.com/handlemotion/eevee/compare/desktop-v0.17.0...desktop-v0.18.0) (2026-12-25)


### Features

* **auth:** configure Google, GitHub, and Apple OAuth for web and desktop ([94352b2](https://github.com/handlemotion/eevee/commit/94352b2b16d9b344d7ca483b7f8582840c7e1eef))
* **chat:** hold a message on phones to reply, copy or see its time ([#68](https://github.com/handlemotion/eevee/issues/68)) ([e1b96d7](https://github.com/handlemotion/eevee/commit/e1b96d7a3c1fd960acfd3dbafdfa1ef7ab1e576b))
* **chat:** iMessage-style reply threads, swipe-to-reply, and reply tool ([#74](https://github.com/handlemotion/eevee/issues/74)) ([b60ff55](https://github.com/handlemotion/eevee/commit/b60ff55a1f46dde58c9b955f7952d89c0c2152ef))
* **chat:** proactive OG link attachment cards and scannable message readability ([#100](https://github.com/handlemotion/eevee/issues/100)) ([01ecd70](https://github.com/handlemotion/eevee/commit/01ecd70a144d76d9b7a27d888dc8e034b0d28173))
* **chat:** sent and read receipts, later typing bubble, bouncing dots ([#106](https://github.com/handlemotion/eevee/issues/106)) ([0ec2134](https://github.com/handlemotion/eevee/commit/0ec2134e0dd4b741be2d06cf33fc7b3cb09a9b15))
* **chat:** share the chat's look across web, desktop and iPhone ([#67](https://github.com/handlemotion/eevee/issues/67)) ([930ba54](https://github.com/handlemotion/eevee/commit/930ba547a30ac3e2a64bc76868ad03652824c572))
* Eevee SaaS hosted plan, Stripe metering, Fly machines & legacy migration ([#116](https://github.com/handlemotion/eevee/issues/116)) ([5238033](https://github.com/handlemotion/eevee/commit/523803367d0a997d97e001862fb0ae0145dd69b7))
* inline MCP connect cards, unified secure input cards, pill buttons, and dorks auth page ([0e2f08f](https://github.com/handlemotion/eevee/commit/0e2f08f6ab3e016cb1476997f35de7d09040a051))
* **mobile:** add the Eevee iPhone app ([#65](https://github.com/handlemotion/eevee/issues/65)) ([22b6f62](https://github.com/handlemotion/eevee/commit/22b6f62398f81b3c291e5f442bd74db27cdc3c00))
* **tv:** sync LG TV pairing across devices and wire web/chat/voice control ([b9b5405](https://github.com/handlemotion/eevee/commit/b9b54052e61cc9481b150f079fd975ac7fc4cea8))
* **ui:** iMessage blue bubbles, frosted white focus blur, reply glide motion, and polish ([#85](https://github.com/handlemotion/eevee/issues/85)) ([2ceb7d7](https://github.com/handlemotion/eevee/commit/2ceb7d780c3eb8bbc17a93177c9ea07f029d03ae))
* **ui:** message-style composer without Stop, drop images anywhere to attach ([#86](https://github.com/handlemotion/eevee/issues/86)) ([5d767b3](https://github.com/handlemotion/eevee/commit/5d767b32592c62bd03e124d420f0c989127b3b60))
* **voice:** add speaker recognition, side-conversation hangup, and voice authorization ([10f56ed](https://github.com/handlemotion/eevee/commit/10f56edbc5905533687aad6674e1a040ba2464ca))
* **voice:** remove wake word and background listening engine ([#97](https://github.com/handlemotion/eevee/issues/97)) ([ebe879c](https://github.com/handlemotion/eevee/commit/ebe879c56a77b4c4e2a2113b7117024e1f90f532))


### Fixes

* **chat:** check bills with the biller, not the inbox, and sync sent photos across devices ([#92](https://github.com/handlemotion/eevee/issues/92)) ([c024950](https://github.com/handlemotion/eevee/commit/c024950f34e2700e3ea24c509dc171fcea052c14))
* **chat:** recover empty Gemini replies, add stream telemetry, propagate SSE errors, and drop empty bubbles ([36980d4](https://github.com/handlemotion/eevee/commit/36980d483aa211389253edba2ff687086b470cbd))
* **chat:** store chat attachments in R2 bucket and sync across devices ([#113](https://github.com/handlemotion/eevee/issues/113)) ([b4cbdc9](https://github.com/handlemotion/eevee/commit/b4cbdc91f2909e699c68ae3ccb5904613f696de4))
* **desktop:** mute floating call button on first click without opening app ([#73](https://github.com/handlemotion/eevee/issues/73)) ([66477d9](https://github.com/handlemotion/eevee/commit/66477d9848b723894b35fd989f09a84413a99520))
* **desktop:** remove unintended WIP speaker hunks from main.ts ([3ffeb11](https://github.com/handlemotion/eevee/commit/3ffeb11ec0baec5248dc970e712670ebb73c056c))
* **tasks:** default tasks to cloud, fix legacy target constraint, sync across devices, and stream live task detail ([f08562c](https://github.com/handlemotion/eevee/commit/f08562c6f1240c2e4d4cd3052f695c06d57f4ce2))
* **tasks:** short task names, resume Mac tasks on the Mac, no empty screen previews ([#90](https://github.com/handlemotion/eevee/issues/90)) ([e16e878](https://github.com/handlemotion/eevee/commit/e16e87889e6a9bdc5f60f1041a32a15b0cc68e8e))
* **voice:** cut GPT-Live 1.2 spend with mini delegation, standby, and idle auto-close ([043f7b6](https://github.com/handlemotion/eevee/commit/043f7b61cb5ebcd4280efec4f3a5a3dece06041e))

## [0.17.0](https://github.com/handlemotion/eevee/compare/desktop-v0.16.2...desktop-v0.17.0) (2026-12-23)


### Features

* **desktop:** copy debug info with a shortcut on macOS and Windows ([#61](https://github.com/handlemotion/eevee/issues/61)) ([b4f0d6e](https://github.com/handlemotion/eevee/commit/b4f0d6e9c8613eca31eea46f303fa1a6f8b323de))

## [0.16.2](https://github.com/handlemotion/eevee/compare/desktop-v0.16.1...desktop-v0.16.2) (2026-12-23)


### Fixes

* **desktop:** open desktop window on Windows launch and use native titleBarOverlay with left-aligned controls ([236c600](https://github.com/handlemotion/eevee/commit/236c60083560417d5d55be053a9f8417a2462f6b))

## [0.16.1](https://github.com/handlemotion/eevee/compare/desktop-v0.16.0...desktop-v0.16.1) (2026-12-22)


### Fixes

* **voice:** keep oversized GPT-Live events off the data channel and show desktop call errors ([#57](https://github.com/handlemotion/eevee/issues/57)) ([d52e698](https://github.com/handlemotion/eevee/commit/d52e69881067ed641220f5593b85445674697200))

## [0.16.0](https://github.com/handlemotion/eevee/compare/desktop-v0.15.0...desktop-v0.16.0) (2026-12-22)


### Features

* **chat:** wire tv_control desktop client actions into text chat ([f0cd374](https://github.com/handlemotion/eevee/commit/f0cd374e961e1defbdecdebaae4ee5166643be7f))


### Fixes

* **desktop:** stop AirPods hijacking and improve bilingual wake-word recall ([f1f59ce](https://github.com/handlemotion/eevee/commit/f1f59cef911aef982ff162028b46a06205a222cc))
* **voice:** hide active call row in chat, animate chat call close, and prevent mac call clicks from opening app ([ff60e3d](https://github.com/handlemotion/eevee/commit/ff60e3d08422a8a351592f79c1abbff717cbb6b9))

## [0.15.0](https://github.com/handlemotion/eevee/compare/desktop-v0.14.0...desktop-v0.15.0) (2026-12-22)


### Features

* add fast everyday reflex tools for timers, places/traffic, and media/home ([ccb6b2b](https://github.com/handlemotion/eevee/commit/ccb6b2bd48d2a0edd0364efa9fdd10625b3b039f))
* add secure input requests and pausable/resumable tasks ([#41](https://github.com/handlemotion/eevee/issues/41)) ([62e1870](https://github.com/handlemotion/eevee/commit/62e1870233f87fea69039c0da94439b79fd144e5))
* **desktop:** live situational awareness (active app, clipboard, on-demand screen) ([#54](https://github.com/handlemotion/eevee/issues/54)) ([f6dc7af](https://github.com/handlemotion/eevee/commit/f6dc7af37b355014038ba79d8af52401c593fb45))
* make chat and voice feel instant and reserve tasks for heavy work ([#52](https://github.com/handlemotion/eevee/issues/52)) ([4eea1f7](https://github.com/handlemotion/eevee/commit/4eea1f7939e8e51565feeb65119affb4e7e1ef81))
* passive people learning, leave-now nudges, post-hangup queue, harness evals, and local Mac Claude runner ([f78382d](https://github.com/handlemotion/eevee/commit/f78382de63e6cc630d0c334f04026259cfaf1911))
* **voice:** add web WebRTC call mode, in-chat call orb with side controls, and desktop focus/hangup fixes ([e9c079f](https://github.com/handlemotion/eevee/commit/e9c079f5f06fde058403ba2e847f5bd454dd517a))


### Fixes

* **proactive:** ring timers and reminders even without a model key ([#55](https://github.com/handlemotion/eevee/issues/55)) ([d26fc19](https://github.com/handlemotion/eevee/commit/d26fc19335ce3f46ab95d1f9196ed71a7a84f4f5))
* **voice:** set strict=false and sanitize MCP tool schemas for GPT-Live 1.2 Responses delegation ([43f5081](https://github.com/handlemotion/eevee/commit/43f508196b1eb23a82d7bc6619ce77396984997a))


### Performance

* optimize startup, screen loading, pagination, scrolling, and add Cmd+, settings shortcut ([82ba24b](https://github.com/handlemotion/eevee/commit/82ba24bebb1ed6cd259085416709a7d81242066f))

## [0.14.0](https://github.com/handlemotion/eevee/compare/desktop-v0.13.3...desktop-v0.14.0) (2026-12-21)


### Features

* add OpenAI API key, GPT-Live voice, and OpenAI chat fallback ([#39](https://github.com/handlemotion/eevee/issues/39)) ([c93d95b](https://github.com/handlemotion/eevee/commit/c93d95bb8fca0b122368bfb98303326f4069278a))
* **proactive:** add provider- & MCP-agnostic proactive alerts and scheduled check-ins ([#38](https://github.com/handlemotion/eevee/issues/38)) ([a86d9f7](https://github.com/handlemotion/eevee/commit/a86d9f7b688d9d2497c333a2290c3573849d3fb8))


### Fixes

* **voice:** use OpenAI /v1/live/sessions SDP flow for GPT-Live 1.2 and guard Gemini voice fallback ([4bc58f4](https://github.com/handlemotion/eevee/commit/4bc58f48e65484ea184d6586b9ada7edf991ac67))

## [0.13.3](https://github.com/handlemotion/eevee/compare/desktop-v0.13.2...desktop-v0.13.3) (2026-12-21)


### Fixes

* **chat:** restore proactive assistant persona and strip markdown styling ([#33](https://github.com/handlemotion/eevee/issues/33)) ([8b79780](https://github.com/handlemotion/eevee/commit/8b7978081cc1a7faa758b4df50dc68b8b239b84b))
* **desktop:** prefer MacBook mic over AirPods HFP and improve casual/Spanish wake-word recall ([f09126a](https://github.com/handlemotion/eevee/commit/f09126abc30af8cb19b9504a982be9b13262a562))

## [0.13.2](https://github.com/handlemotion/eevee/compare/desktop-v0.13.1...desktop-v0.13.2) (2026-12-21)


### Fixes

* **desktop:** recover wake-word microphone after audio route changes or stalls ([c34b8de](https://github.com/handlemotion/eevee/commit/c34b8defce07a87adf1d14bb9794d2705fd5c79c))

## [0.13.1](https://github.com/handlemotion/eevee/compare/desktop-v0.13.0...desktop-v0.13.1) (2026-12-21)


### Fixes

* **desktop:** update macOS app in place instead of opening GitHub Releases ([#28](https://github.com/handlemotion/eevee/issues/28)) ([5aa45fe](https://github.com/handlemotion/eevee/commit/5aa45fe8d82b24d649baee675f33deee31391894))

## [0.13.0](https://github.com/handlemotion/eevee/compare/desktop-v0.12.0...desktop-v0.13.0) (2026-12-21)


### Features

* **tasks:** structured steps, artifacts, and redesigned task UI ([#23](https://github.com/handlemotion/eevee/issues/23)) ([6cea33f](https://github.com/handlemotion/eevee/commit/6cea33f32020800a21dcfe84d4f12d2ec80fd460))
* **ui:** progressive top chat blur/fade and center macOS traffic lights ([#27](https://github.com/handlemotion/eevee/issues/27)) ([118fa9d](https://github.com/handlemotion/eevee/commit/118fa9d9d07a301f0a2c1dc6cce4f7e18442411c))


### Fixes

* **mcp:** prevent OAuth sign-outs on token expiry and concurrent refresh ([#26](https://github.com/handlemotion/eevee/issues/26)) ([702c9be](https://github.com/handlemotion/eevee/commit/702c9be48e8495b1f1f7d3d02eecf521e73a5e9a))

## [0.12.0](https://github.com/handlemotion/eevee/compare/desktop-v0.11.0...desktop-v0.12.0) (2026-12-21)


### Features

* **voice:** add Cleo voice option ([c749485](https://github.com/handlemotion/eevee/commit/c749485c7dd08079bb44e9c4a2d63811e8ccb633))


### Fixes

* **desktop:** pause silence timeout during tool calls and speed up LG TV control ([4cf1ce0](https://github.com/handlemotion/eevee/commit/4cf1ce0d28e6c748575e9010eee510a316866d87))
* **desktop:** sync cloud tasks from /v1/tasks into desktop chat store ([e7da7df](https://github.com/handlemotion/eevee/commit/e7da7df94b4e5d1e4eb50e9258d3d7c0a192fa97))

## [0.11.0](https://github.com/handlemotion/eevee/compare/desktop-v0.10.2...desktop-v0.11.0) (2026-12-21)


### Features

* **chat:** unify web and desktop chat with live Durable Object WebSocket sync ([7ac2449](https://github.com/handlemotion/eevee/commit/7ac2449072980ce809fa90bc904eb87ba1c3f399))
* **desktop:** native macOS Liquid Glass call controls and dual-speech orb ([bc88227](https://github.com/handlemotion/eevee/commit/bc882279ed633d3b3adf185264bd5fae801eaf07))
* **desktop:** refine orb overlay, call mode shortcut, and end-call controls ([c1b5b77](https://github.com/handlemotion/eevee/commit/c1b5b77df495cbda0bad263f49a7a790474182f1))

## [0.10.2](https://github.com/handlemotion/eevee/compare/desktop-v0.10.1...desktop-v0.10.2) (2026-12-21)


### Fixes

* **desktop:** add macOS hardened runtime entitlements for microphone access ([1858fe2](https://github.com/handlemotion/eevee/commit/1858fe2d0dc4969e6d622183b6d4993b3e1575d8))
* **desktop:** sign macOS updates inside-out so nested dylibs match Team ID ([4fbaf53](https://github.com/handlemotion/eevee/commit/4fbaf53b74b203764c84fbbadc629b2a3a8fbfdc))

## [0.10.1](https://github.com/handlemotion/eevee/compare/desktop-v0.10.0...desktop-v0.10.1) (2026-12-21)


### Fixes

* **desktop:** remove duplicate granola:sign-in-cloud IPC handler blocking startup ([d7d7bb9](https://github.com/handlemotion/eevee/commit/d7d7bb9b00a407d81b79f39e0b57eea28cd12bed))

## [0.10.0](https://github.com/handlemotion/eevee/compare/desktop-v0.9.1...desktop-v0.10.0) (2026-12-21)


### Features

* **chat:** unify text agent on helium medium/high with MCP + agy delegation and WhatsApp-style voice call cards ([2c1e041](https://github.com/handlemotion/eevee/commit/2c1e041982d04243249e5c1043fba747029a9bcb))
* **desktop:** one-click background updater, sidebar update pill, macOS TCC signing preservation, and web UI polish ([8174520](https://github.com/handlemotion/eevee/commit/8174520d1b7643e7c022a9337ee89e6c6782325b))
* **ui:** unify web and desktop shell with in-app settings, D1 chat sync, and OTA web loading ([fc7a824](https://github.com/handlemotion/eevee/commit/fc7a824925402b409ae5e1703514517c1b12c0e2))

## [0.9.1](https://github.com/handlemotion/eevee/compare/desktop-v0.9.0...desktop-v0.9.1) (2026-12-20)


### Fixes

* **chat:** switch chat stream and desktop agent defaults from gemini-2.5-flash to gemini-helium ([975d3c4](https://github.com/handlemotion/eevee/commit/975d3c4a0274f323cd023f933f2a072ffaa0d2cc))
* **desktop:** dashed empty task card and full-bleed chat scroll ([6d564cc](https://github.com/handlemotion/eevee/commit/6d564ccd4af357b2ae7d10bc5eb541ec5f6cab7f))

## [0.9.0](https://github.com/handlemotion/eevee/compare/desktop-v0.8.0...desktop-v0.9.0) (2026-12-20)


### Features

* **cua:** integrate Cua Driver desktop & cloud MCP, overlay polish, and chat auth guard ([f34a1c0](https://github.com/handlemotion/eevee/commit/f34a1c0e2eed65edee8f1740b0fd414bc018db70))
* **desktop:** redesign desktop app shell with sidebar, Dorks chat styling, Dock icon, Electron 45, and Vite HMR ([0985084](https://github.com/handlemotion/eevee/commit/0985084fb3e9b4443b08684b76b393aaf441a28f))
* **desktop:** remove fresh context and topic switching from floating chat ([7785057](https://github.com/handlemotion/eevee/commit/7785057eb81af8c7ced7d840c98fcdf2e1c88b8a))


### Fixes

* **chat:** require auth on /v1/chat/stream and improve macOS composer focus ([cdb2a60](https://github.com/handlemotion/eevee/commit/cdb2a60959f6fb9c97fa9b4bcf9d809da047b8e9))

## [0.8.0](https://github.com/handlemotion/eevee/compare/desktop-v0.7.0...desktop-v0.8.0) (2026-12-20)


### Features

* **desktop:** add floating composer and chat UI with streaming endpoint ([3a74d33](https://github.com/handlemotion/eevee/commit/3a74d33a35d31671bb2ddc0daefdf2a5d3b55562))

## [0.7.0](https://github.com/handlemotion/eevee/compare/desktop-v0.6.0...desktop-v0.7.0) (2026-12-20)


### Features

* **tv:** add LG webOS auto-discovery and local scan/pair bridge ([d21b164](https://github.com/handlemotion/eevee/commit/d21b1643e4d93f171a18f1319ead048f708011cb))

## [0.6.0](https://github.com/handlemotion/eevee/compare/desktop-v0.5.0...desktop-v0.6.0) (2026-12-20)


### Features

* **devices:** add TV devices and per-device audio output selection ([60e2011](https://github.com/handlemotion/eevee/commit/60e2011c8ed2a2b00ef636de701adb84ec7ee8f3))


### Performance

* **desktop:** minimize idle CPU for wake-word and audio capture ([f637b31](https://github.com/handlemotion/eevee/commit/f637b31150de102bf6dd1cc8390764b7f1d51b20))

## [0.5.0](https://github.com/handlemotion/eevee/compare/desktop-v0.4.0...desktop-v0.5.0) (2026-12-20)


### Features

* **voice,imessage:** add ambient location/weather cache, iMessage tapback reactions, and silent tool calls ([f55274e](https://github.com/handlemotion/eevee/commit/f55274e5cd455fd7a072b07f7a337d0f9d70d9a6))


### Fixes

* **desktop:** stage @granola/shared in packaged app ([22b9021](https://github.com/handlemotion/eevee/commit/22b90213e9ab610d2f988be503c654ec01cea961))

## [0.4.0](https://github.com/handlemotion/eevee/compare/desktop-v0.3.0...desktop-v0.4.0) (2026-12-20)


### Features

* **server:** add 1Password connection, Eevee Vault, and floating pill tabs ([5c5d7c0](https://github.com/handlemotion/eevee/commit/5c5d7c032788490904080d89c2b41dca8c6de5f5))
* **voice,shared:** faster low-thinking voice, bilingual hang-up, proactive memory, and shared persona ([246ed44](https://github.com/handlemotion/eevee/commit/246ed4499c75cb9b31ce9fbdf9ece8ba0db8d786))

## [0.3.0](https://github.com/handlemotion/eevee/compare/desktop-v0.2.0...desktop-v0.3.0) (2026-12-19)


### Features

* **desktop:** add in-app macOS self-updater ([abf82ba](https://github.com/handlemotion/eevee/commit/abf82ba027bcaae2e29b822c5fa1bcfda7ebb6ab))

## [0.2.0](https://github.com/handlemotion/eevee/compare/desktop-v0.1.0...desktop-v0.2.0) (2026-12-19)


### Features

* **desktop:** rename app and releases to Eevee, add ball menu bar & Light/Dark icons, move settings to web ([68f2861](https://github.com/handlemotion/eevee/commit/68f286123b9e38c43821c57df17d501cc13e3520))
* move desktop settings to web and remove native macOS settings app ([53443b8](https://github.com/handlemotion/eevee/commit/53443b860566f7645332c3767b047ee952640fb6))

## [0.1.0](https://github.com/handlemotion/eevee/compare/desktop-v0.0.1...desktop-v0.1.0) (2026-12-19)


### Features

* **desktop:** switch wake word to bilingual Hey Eevee / Oye Eevee ([379c513](https://github.com/handlemotion/eevee/commit/379c5134fe1aeb8f07b7763a4eb2295ab61acf79))
* **server:** add Eevee backend, OAuth, and macOS-style web settings dashboard ([4f401e7](https://github.com/handlemotion/eevee/commit/4f401e7849f612924b9727c55f00bc8d7017f526))
