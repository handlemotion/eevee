# Granola Boat.dev Base Snapshot

Every cloud task worker runs in its own isolated Boat.dev sandbox started from a **base snapshot** containing the unmodified Antigravity CLI (`agy`), `git`, `gh`, and Node.js ≥ 22.18.

Adapted from `handlemotion/dorks/infra/snapshot`.

## Building the snapshot

From a machine with the [Boat CLI](https://docs.boat.dev) signed in (`boat login`):

```sh
boat new --type default --no-env --no-auto-stop   # prints <build-id>
boat scp infra/snapshot/boat-install.sh <build-id>:boat-install.sh
boat exec <build-id> -- bash boat-install.sh
boat snapshot <build-id> granola-base-$(date +%Y%m%d)
boat rm <build-id>
```

Then save the snapshot name (e.g. `granola-base-20261219`) in Granola Settings (`BOAT_SNAPSHOT`) at `https://granola.handlemotion.com`.

> **Compliance note:** Never sign in to `agy` or store any API keys inside the base snapshot. Each user connects their own Google AI subscription through Granola's unmodified `agy acp --login` flow, which is sealed per-user in D1 and injected exclusively into that user's own task sandboxes.
