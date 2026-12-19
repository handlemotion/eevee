---
description: SettingsKit UI and icon rules for the settings web interface (apps/server/src/client).
---

# SettingsKit Rules

Settings UI components live in `apps/server/src/client/components/SettingsKit.tsx` and icons in `apps/server/src/client/icons.tsx`.

1. **Filled icons on grey islands and tabs.** Icons inside `IconBadge` (grey row islands) and inside top sticky tabs must use filled Central Icons from `@central-icons-react/round-filled-radius-2-stroke-2`. Utility, directional, and inline action icons (chevrons, arrows, plus, check, copy, pencil, trash, refresh, external link, ellipsis) stay line/outlined.
2. **Off-black tab icons.** Sticky tab icons use `--tab-icon` (inactive) and `--tab-icon-active` (selected/hover), not pure black or faded muted gray.
3. **Favicons inside grey islands for web services.** External services (e.g., Boat.dev, MCP servers) load their favicon via `ServiceFavicon` (`18×18` inside `IconBadge`) instead of a full-bleed 34×34 tile.
4. **Sticky tabs on top, no hero header.** Keep the sticky pill tabs anchored directly at the top of the settings page; place agent and user identity inside the General tab.

| Rule | Broken | Replacement |
| --- | --- | --- |
| `settingskit-filled-islands` | Outlined `IconLock` or stroke `<svg>` inside `IconBadge` or a tab | `@central-icons-react/round-filled-radius-2-stroke-2/IconLock` |
| `settingskit-line-utility` | Filled chevron, arrow, plus, or menu action icon | Outlined/line icon (`ChevronGrabberVerticalIcon`, `PlusIcon`, `TrashIcon`) |
| `settingskit-tab-icon-color` | Tab icon inheriting `--muted` or `#000` | `text-[var(--tab-icon)]` / `text-[var(--tab-icon-active)]` |
| `settingskit-service-favicon` | `<BoatAppIcon />` 34×34 full-bleed blue tile | `<IconBadge><ServiceFavicon url="https://boat.dev" /></IconBadge>` |
| `settingskit-sticky-top-tabs` | `<header><EeveeOrb />...</header>` above the sticky tabs | Sticky tabs at top; compact agent/user row inside the General tab |
