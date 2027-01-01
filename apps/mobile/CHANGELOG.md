# Changelog

## [1.8.0](https://github.com/handlemotion/eevee/compare/mobile-v1.7.0...mobile-v1.8.0) (2027-01-01)


### Features

* **email:** attachments & .ics parsing, single-call auto-watches/stakes, send_email tool, and simplified handles ([#210](https://github.com/handlemotion/eevee/issues/210)) ([61ebf4d](https://github.com/handlemotion/eevee/commit/61ebf4d70bb8694d61df9fa4a9df211b9bb4b63f))
* **email:** per-user [@eevee](https://github.com/eevee).work handles, inbound Email Worker, and Settings UI ([#209](https://github.com/handlemotion/eevee/issues/209)) ([4d82d14](https://github.com/handlemotion/eevee/commit/4d82d143a34de52a630cd66a640734d3de4d0289))
* **ui:** add interruptible on-brand pull-to-refresh across iPhone, web, and desktop ([#189](https://github.com/handlemotion/eevee/issues/189)) ([016795e](https://github.com/handlemotion/eevee/commit/016795e6f4410c87fd6fa8270f5d5c9e667e6514))


### Performance

* **app:** revert pull-to-refresh and optimize cold-start load speed across iOS and web ([#191](https://github.com/handlemotion/eevee/issues/191)) ([fe3a4a0](https://github.com/handlemotion/eevee/commit/fe3a4a0f68982fc73fee2dbf4fabe7ccc80c164f))

## [1.7.0](https://github.com/handlemotion/eevee/compare/mobile-v1.6.0...mobile-v1.7.0) (2026-12-29)


### Features

* **chat:** style Eevee inline links with favicons and lighter text ([#188](https://github.com/handlemotion/eevee/issues/188)) ([5299bbd](https://github.com/handlemotion/eevee/commit/5299bbd066079c26b1fc795a6bcf9f559fa48eb3))
* **mobile:** clean edge-to-edge photos tray and expanding + menu ([#175](https://github.com/handlemotion/eevee/issues/175)) ([1b410e7](https://github.com/handlemotion/eevee/commit/1b410e7f9a461ee97ae807a1f3580b1c6d272246))
* **screen:** add WebRTC H.264 live screen streaming with VNC/JPEG fallback ([#170](https://github.com/handlemotion/eevee/issues/170)) ([06c4b9c](https://github.com/handlemotion/eevee/commit/06c4b9c44f04f8afcb84bec1f478e2e67e106731))
* **tasks:** add hosted Eevee machine-using task engine with metered LLM proxy ([#182](https://github.com/handlemotion/eevee/issues/182)) ([4e6295f](https://github.com/handlemotion/eevee/commit/4e6295fda2d9e28a09d00e93c61043349fc52ad7))


### Fixes

* **auth:** fix Fly fetch binding, entrypoint override, and auto-poll Codex sign-in ([#153](https://github.com/handlemotion/eevee/issues/153)) ([209e15e](https://github.com/handlemotion/eevee/commit/209e15ee318122ae4b9f5b1139ebc6a5534069c2))
* **chat:** align web & iOS reply FLIP motion, keep iOS messages above composer, soften light backdrop ([#155](https://github.com/handlemotion/eevee/issues/155)) ([f300a0b](https://github.com/handlemotion/eevee/commit/f300a0b33f3c039fc3b20694d03dfea3525ab5f3))
* **chat:** keep bottom fade behind composer on iOS and web ([#174](https://github.com/handlemotion/eevee/issues/174)) ([4e8b654](https://github.com/handlemotion/eevee/commit/4e8b6541bfd99bdd67f664eba385ff94e53f7232))
* **chat:** remove bottom blur white strip and match top progressive fade on web, desktop, and iOS ([#160](https://github.com/handlemotion/eevee/issues/160)) ([ed83ad0](https://github.com/handlemotion/eevee/commit/ed83ad0659210c592dba92a67f8a492c4c34f5b1))
* **chat:** taller composer, pinned bottom blur, reset iOS height, SettingsKit toasts, 44px header buttons, lighter dark composer ([#152](https://github.com/handlemotion/eevee/issues/152)) ([f0937e8](https://github.com/handlemotion/eevee/commit/f0937e852edd62db83372bdcb979a30ee1b1dbdb))
* **chat:** wrap iOS composer vertically and deepen light-mode Eevee bubble tint ([#171](https://github.com/handlemotion/eevee/issues/171)) ([0d416a5](https://github.com/handlemotion/eevee/commit/0d416a590602ae5517106016bfc20c1dcb3a59f6))
* **machines:** prevent duplicate Fly machines and hide provisioned row in Plan ([#158](https://github.com/handlemotion/eevee/issues/158)) ([4fc429d](https://github.com/handlemotion/eevee/commit/4fc429d609e08f6adddde480fb05845d08a4ecad))


### Performance

* **auth:** preinstall codex and agy in Fly image and show starting status ([#159](https://github.com/handlemotion/eevee/issues/159)) ([ecab71c](https://github.com/handlemotion/eevee/commit/ecab71ce853418afa505080677e2dd147a7b9e99))
* **tasks:** realtime VNC backpressure, fix right black strip, Codex resume, and crash recovery ([#164](https://github.com/handlemotion/eevee/issues/164)) ([e997da8](https://github.com/handlemotion/eevee/commit/e997da82db20d0d58a676f3414bc04d5766c9849))

## [1.6.0](https://github.com/handlemotion/eevee/compare/mobile-v1.5.0...mobile-v1.6.0) (2026-12-26)


### Features

* **chat:** give Eevee a coworker-friend voice and split replies into bubbles ([#135](https://github.com/handlemotion/eevee/issues/135)) ([98ba177](https://github.com/handlemotion/eevee/commit/98ba177c4f0987fb6d2165ce90062631af00c83b))
* **chat:** slide new messages in and grow typing dots into the reply ([#140](https://github.com/handlemotion/eevee/issues/140)) ([05e8fdb](https://github.com/handlemotion/eevee/commit/05e8fdb2043def69f2682c7d35777d095ea5f9cd))


### Fixes

* **chat:** short recaps, and lists no longer force one bubble ([#139](https://github.com/handlemotion/eevee/issues/139)) ([311c153](https://github.com/handlemotion/eevee/commit/311c153914afb57501697972ee4d7ad1f54913f0))
* **mobile:** composer follows the photo tray while swiping it down ([#145](https://github.com/handlemotion/eevee/issues/145)) ([8d84304](https://github.com/handlemotion/eevee/commit/8d843043a1de0fbbc10f66ca15829d810dc5dcca))

## [1.5.0](https://github.com/handlemotion/eevee/compare/mobile-v1.4.0...mobile-v1.5.0) (2026-12-26)


### Features

* **mobile:** move iOS settings to native sheet drawer and enable two-way swipe to reply ([#127](https://github.com/handlemotion/eevee/issues/127)) ([c8aa467](https://github.com/handlemotion/eevee/commit/c8aa467bad3cad79f3f61ac6f4c5054c20108909))
* **mobile:** port keyboard-linked composer dock and smooth chat lift ([#130](https://github.com/handlemotion/eevee/issues/130)) ([6835847](https://github.com/handlemotion/eevee/commit/6835847edf0355bf81eda325c36176d2854fb787))
* **voice:** floating call orb, full-screen drag stage, and composer end-call button ([#133](https://github.com/handlemotion/eevee/issues/133)) ([9433f23](https://github.com/handlemotion/eevee/commit/9433f23fe8464a07bab14135fac2c4d77504fdd6))


### Fixes

* **mobile:** smooth iOS blur, tap-and-hold, and reply thread slide animations ([#129](https://github.com/handlemotion/eevee/issues/129)) ([48b175c](https://github.com/handlemotion/eevee/commit/48b175c7302cf43eb83b0ecb70eeb310b7233b6e))

## [1.4.0](https://github.com/handlemotion/eevee/compare/mobile-v1.3.0...mobile-v1.4.0) (2026-12-26)


### Features

* Eevee SaaS hosted plan, Stripe metering, Fly machines & legacy migration ([#116](https://github.com/handlemotion/eevee/issues/116)) ([5238033](https://github.com/handlemotion/eevee/commit/523803367d0a997d97e001862fb0ae0145dd69b7))


### Fixes

* **chat:** let a started task speak for itself, and say what is missing instead of failing ([#123](https://github.com/handlemotion/eevee/issues/123)) ([b883ca7](https://github.com/handlemotion/eevee/commit/b883ca7af0522959f03fb5989fa65785c761b98f))
* **chat:** make messaging and voice durable with persistent outbox and delivery receipts ([c7810ee](https://github.com/handlemotion/eevee/commit/c7810eee2eac6a7a7eb7737d9eb94edd10a8efb2))
* **chat:** remove dead confirmation cards, enforce single-service inputs, focus latest message, and fix bubble overflow ([a46cd99](https://github.com/handlemotion/eevee/commit/a46cd99a58396ff7a5be9f3e1465142cf9fad0db))
* **tasks:** center the preview pill label and open the live screen sooner ([#124](https://github.com/handlemotion/eevee/issues/124)) ([0a81da0](https://github.com/handlemotion/eevee/commit/0a81da01df44f4695d02f86bb9f3d473493f89ba))

## [1.3.0](https://github.com/handlemotion/eevee/compare/mobile-v1.2.0...mobile-v1.3.0) (2026-12-25)


### Features

* **chat:** Eevee decides when her answer quotes a message ([#107](https://github.com/handlemotion/eevee/issues/107)) ([ee7263c](https://github.com/handlemotion/eevee/commit/ee7263cfaa1b674448deffe4de2b19e4ea442e82))
* **chat:** ghost download icon on zip rows ([#104](https://github.com/handlemotion/eevee/issues/104)) ([9dd0e61](https://github.com/handlemotion/eevee/commit/9dd0e61f6eea9e5ed80571d0650886b2601dc811))
* **chat:** group images and links, stop sending task write-ups ([#109](https://github.com/handlemotion/eevee/issues/109)) ([9d4abe1](https://github.com/handlemotion/eevee/commit/9d4abe1735133b24c8f9f7a7779c62794be51efb))
* **chat:** iMessage-style reply quotes and connector lines ([#110](https://github.com/handlemotion/eevee/issues/110)) ([039c8df](https://github.com/handlemotion/eevee/commit/039c8dfd5f1c7c5ff279c41dbd210fc79926ac53))
* **chat:** preview markdown files in a card and match image width to cards ([#99](https://github.com/handlemotion/eevee/issues/99)) ([4499cfe](https://github.com/handlemotion/eevee/commit/4499cfeb6bf108a3c7358fd80896f65fa4cb654a))
* **chat:** proactive OG link attachment cards and scannable message readability ([#100](https://github.com/handlemotion/eevee/issues/100)) ([01ecd70](https://github.com/handlemotion/eevee/commit/01ecd70a144d76d9b7a27d888dc8e034b0d28173))
* **chat:** sent and read receipts, later typing bubble, bouncing dots ([#106](https://github.com/handlemotion/eevee/issues/106)) ([0ec2134](https://github.com/handlemotion/eevee/commit/0ec2134e0dd4b741be2d06cf33fc7b3cb09a9b15))
* **chat:** show archives as a zipped folder ([#103](https://github.com/handlemotion/eevee/issues/103)) ([577c2ef](https://github.com/handlemotion/eevee/commit/577c2ef911f2183b0dd3f3fb2b4f87b7a69ea301))
* **mobile:** keyboard-style combined Camera and Gallery photo picker tray ([#115](https://github.com/handlemotion/eevee/issues/115)) ([fb84922](https://github.com/handlemotion/eevee/commit/fb849225ec974dc924d9e2e7d0e546e510f9c748))
* **mobile:** native Liquid Glass shader on composer, scroll-to-bottom, and call buttons ([#114](https://github.com/handlemotion/eevee/issues/114)) ([8a80104](https://github.com/handlemotion/eevee/commit/8a801049dc30f46c43f23d18a6aa3e3db3b3978d))
* **tasks:** tasks live in the chat, no tasks or task detail pages ([#91](https://github.com/handlemotion/eevee/issues/91)) ([a633268](https://github.com/handlemotion/eevee/commit/a63326881dd50f704cea3acdb024cbfee196ad64))
* **ui:** iMessage blue bubbles, frosted white focus blur, reply glide motion, and polish ([#85](https://github.com/handlemotion/eevee/issues/85)) ([2ceb7d7](https://github.com/handlemotion/eevee/commit/2ceb7d780c3eb8bbc17a93177c9ea07f029d03ae))
* **ui:** message-style composer without Stop, drop images anywhere to attach ([#86](https://github.com/handlemotion/eevee/issues/86)) ([5d767b3](https://github.com/handlemotion/eevee/commit/5d767b32592c62bd03e124d420f0c989127b3b60))
* **voice:** remove wake word and background listening engine ([#97](https://github.com/handlemotion/eevee/issues/97)) ([ebe879c](https://github.com/handlemotion/eevee/commit/ebe879c56a77b4c4e2a2113b7117024e1f90f532))


### Fixes

* balance session divider and call row spacing across web and mobile ([#88](https://github.com/handlemotion/eevee/issues/88)) ([eb74ef3](https://github.com/handlemotion/eevee/commit/eb74ef379fcf30baaff62ed9f7455b322ebd20b8))
* **chat:** check bills with the biller, not the inbox, and sync sent photos across devices ([#92](https://github.com/handlemotion/eevee/issues/92)) ([c024950](https://github.com/handlemotion/eevee/commit/c024950f34e2700e3ea24c509dc171fcea052c14))
* **chat:** keep paid cards full size, fix iPhone card layout, logos and document rows ([#98](https://github.com/handlemotion/eevee/issues/98)) ([2dda37b](https://github.com/handlemotion/eevee/commit/2dda37b6af5eecee7e9aaa4fdc620968b1796d45))
* **chat:** stop repeating cards, ask non-secrets in chat, and settle payment status ([#96](https://github.com/handlemotion/eevee/issues/96)) ([643f84d](https://github.com/handlemotion/eevee/commit/643f84d4de52249dcfec36082ca0d90cf416f632))
* **chat:** store chat attachments in R2 bucket and sync across devices ([#113](https://github.com/handlemotion/eevee/issues/113)) ([b4cbdc9](https://github.com/handlemotion/eevee/commit/b4cbdc91f2909e699c68ae3ccb5904613f696de4))
* **mobile:** fix hold-to-focus transformOrigin crash and reply thread keyboard/backdrop ([#83](https://github.com/handlemotion/eevee/issues/83)) ([2884cfe](https://github.com/handlemotion/eevee/commit/2884cfecaa22b29e02ac91f401856e34fa50fad9))
* **tasks:** live screen connects on desktop, streams fast and freezes on the last frame ([#95](https://github.com/handlemotion/eevee/issues/95)) ([0af3f2d](https://github.com/handlemotion/eevee/commit/0af3f2d6b451ad5267131fac2c0c384c647a336d))
* **tasks:** short task names, resume Mac tasks on the Mac, no empty screen previews ([#90](https://github.com/handlemotion/eevee/issues/90)) ([e16e878](https://github.com/handlemotion/eevee/commit/e16e87889e6a9bdc5f60f1041a32a15b0cc68e8e))

## [1.2.0](https://github.com/handlemotion/eevee/compare/mobile-v1.1.0...mobile-v1.2.0) (2026-12-23)


### Features

* **payments,tasks,chat:** harden payment grants, 3DS durability, and PDF/file attachments ([80922df](https://github.com/handlemotion/eevee/commit/80922df8b858ad6808802cd3fca8ee4a9c21cd56))
* **payments,tasks:** blind Vault payment approval card and task re-wake ([1a1cbb5](https://github.com/handlemotion/eevee/commit/1a1cbb571c928c927b4866f7368280f0f9bb8560))
* **ui:** center-pull, subtle upscale, and smooth enter/exit for hold-to-focus message menu ([#82](https://github.com/handlemotion/eevee/issues/82)) ([d15bd32](https://github.com/handlemotion/eevee/commit/d15bd328d2e1508c8d85f4363c483928351ac684))
* **ui:** Dorks image lightbox, peeking PDF preview, square composer thumbs, 24px card radius, and natural dev seed ([2d53524](https://github.com/handlemotion/eevee/commit/2d53524883529e43044173ba57047b2834a219cf))


### Fixes

* **mobile:** build @eevee/shared in eas-build-post-install for EAS builds ([#77](https://github.com/handlemotion/eevee/issues/77)) ([d7a4816](https://github.com/handlemotion/eevee/commit/d7a48164d4edfae8de653c248a7ff1f1b8c5a2a6))
* **mobile:** fix swipe-to-reply activeOffsetX hijacking vertical and diagonal chat scroll ([#81](https://github.com/handlemotion/eevee/issues/81)) ([d0ef4fc](https://github.com/handlemotion/eevee/commit/d0ef4fc66de301329a9ace1733c9a574fa4e1267))

## [1.1.0](https://github.com/handlemotion/eevee/compare/mobile-v1.0.0...mobile-v1.1.0) (2026-12-23)


### Features

* **chat:** hold a message on phones to reply, copy or see its time ([#68](https://github.com/handlemotion/eevee/issues/68)) ([e1b96d7](https://github.com/handlemotion/eevee/commit/e1b96d7a3c1fd960acfd3dbafdfa1ef7ab1e576b))
* **chat:** iMessage-style reply threads, swipe-to-reply, and reply tool ([#74](https://github.com/handlemotion/eevee/issues/74)) ([b60ff55](https://github.com/handlemotion/eevee/commit/b60ff55a1f46dde58c9b955f7952d89c0c2152ef))
* **chat:** share the chat's look across web, desktop and iPhone ([#67](https://github.com/handlemotion/eevee/issues/67)) ([930ba54](https://github.com/handlemotion/eevee/commit/930ba547a30ac3e2a64bc76868ad03652824c572))
* **mobile:** add the Eevee iPhone app ([#65](https://github.com/handlemotion/eevee/issues/65)) ([22b6f62](https://github.com/handlemotion/eevee/commit/22b6f62398f81b3c291e5f442bd74db27cdc3c00))


### Fixes

* **mobile:** set production update channel, foreground OTA check, and tap-to-update in Settings ([#75](https://github.com/handlemotion/eevee/issues/75)) ([80bcf09](https://github.com/handlemotion/eevee/commit/80bcf092c26617938518f7f89c4c2e4a9d167d55))
