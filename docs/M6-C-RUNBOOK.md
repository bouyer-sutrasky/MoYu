# MoYu M6-C runbook

This runbook covers release, backup, and recovery for MoYu M6-C on `jd-mc`.
See [Deployment](./DEPLOYMENT.md) for the latest live snapshot. Before a release,
confirm the running units and read the manifest for the exact release you are
deploying or restoring. The paths and identities below describe the 2026-11-16
baseline.

## Current entry and services

| component | unit | user | listen |
| --- | --- | --- | --- |
| API + web | `moyu-m6c-api.service` | `moyu-m6c` | `127.0.0.1:4310` |
| supervisor | `moyu-m6c-supervisor.service` | `moyu-m6c` | `127.0.0.1:4491` |
| dispatcher | `moyu-m6c-dispatcher.service` | `moyu-m6c` | none |
| runtime instances | started by the supervisor | per-repository identity when configured; otherwise the candidate fallback | `3461/3462`, `3463/3464`, `3465/3466` |
| review checks | child of the supervisor | `moyu-m6c-check` / per-repository check identity when configured | none |

As of 2026-11-17 the public entry `https://moyu.sutrasky.com` is nginx →
`127.0.0.1:4310` and therefore reaches the M6-C stack. The old
`moyu.service` is stopped but still enabled; do not start it while the M6-C
stack owns the entry. The three M6-C services must always run from the same
immutable release and manifest.

## Paths

```
/opt/moyu-m6c/current                     atomic symlink to one release
/opt/moyu-m6c/releases/<sha>              immutable release directories
/opt/moyu-m6c/artifacts/superagent-<sha>  pinned dsh-superagent artifact
/opt/moyu-m6c/profile-template            DSH profile template
/opt/moyu-m6c/runtime/{node24,pnpm}       Node 24 and standalone pnpm
/etc/moyu-m6c/{api,supervisor,dispatcher}.env   0600 root-owned values
/etc/moyu-m6c/instances.json              repository -> profile/port mapping
/var/lib/moyu-m6c/{dsh,credentials,instances,logs,worktrees,artifacts}
/var/lib/moyu-m6c/dsh/homes/<profile>     runtime HOME for a dynamic profile
```

Never edit files inside `/opt/moyu-m6c/releases/<sha>` after it is built. A new
release is a new directory; `current` changes atomically.

## Runtime homes

Each runtime starts with `HOME`/`DSH_HOME` set to its own home, so it reads
`$HOME/.config/gh-agent` for the managed GitHub account instead of the shared
supervisor home (which the runtime cannot read). Pinned profiles keep their
`runtimeHome` from `instances.json`; dynamically allocated profiles get
`DSH_HOME/homes/<profile>`. The home also contains the isolated `.env`,
`.credentials.yaml`, `.ssh`, `state/<profile>` and a `profiles` symlink to the
shared profile root.

The supervisor copies the agent `gh` configuration from
`<dirname(DSH_HOME)>/.config/gh-agent`; set `GITHUB_CONFIG_DIR` only when an
isolated deployment keeps that credential store elsewhere. A missing source
fails `prepare` with the source path rather than starting a runtime that cannot
verify its GitHub account.

### Pinned shared-repository identity

An organisation-shared repository must have a fixed low-privilege runtime
identity; the supervisor refuses to start it as the supervisor uid, root, or
the GitHub App broker uid. Pin it in `/etc/moyu-m6c/instances.json` together
with a dedicated `runtimeHome`:

1. create a nologin group/user with a fixed uid/gid and a home under
   `/var/lib/moyu-m6c/homes/<profile>`;
2. add `runtimeUid`, `runtimeGid` and `runtimeHome` to the repository's
   `instances.json` entry (all three are required together);
3. restart the supervisor, which reads the manifest at start;
4. wake the instance and verify `/proc/<pid>/status` shows that uid/gid and
   that `HOME`/`DSH_HOME` point at the pinned home.

The published artifact and its `node_modules` must be readable and traversable
by that uid. `build-patched.sh` normalizes the artifact to `a+rX`; a mode-0700
`node_modules` makes the runtime fail to import `dsh-superagent` with `EACCES`.

A shared repository also requires the GitHub App broker. Add all of these to
`/etc/moyu-m6c/supervisor.env` (the broker owns the App signing key; the
supervisor only asks it for per-repository tokens):

```dotenv
GITHUB_APP_BROKER_UID=<id -u moyu-broker>
GITHUB_APP_BROKER_GID=<id -g moyu-broker>
GITHUB_APP_BROKER_SOCKET=/run/moyu-broker/broker.sock
GITHUB_APP_BROKER_TOKENS_FILE=/var/lib/moyu-broker/tokens.json
GITHUB_APP_RUNTIME_HELPER=/opt/moyu/github-app-credential.mjs
```

`GITHUB_APP_BROKER_UID/GID` own the token mapping file; the uid must differ
from the supervisor uid and from the pinned runtime uid. The socket must exist
as a Unix socket and the helper must be executable. Restart the supervisor after
changing these values.

Binding a shared repository runs a read-only preflight of the pinned identity,
the broker paths **and a real connection to the broker socket** before the
platform writes anything. A stale socket file left by a crashed broker fails
here because the preflight dials it. If the preflight fails, the bind request
returns 409, `repositories.organization_id` is never set, member access stays
closed, and the running personal instance is not stopped.

A successful preflight records `repositories.pending_organization_id` and then
stops and re-provisions the instance. Members derive access from
`organization_id`, which stays null for the whole switch, so a pending or failed
binding never exposes the repository. Only after the supervisor reports the
broker handshake as current and the runtime acknowledges shared mode with
`POST /bridge/v1/mode` does the platform move the pending marker into
`organization_id` and open member access. On any failure the pending marker is
cleared and members stay closed; retry the binding after fixing the deployment.

`SHARED_BINDING_CONFIRM_TIMEOUT_MS` (default 30000) and
`SHARED_BINDING_POLL_INTERVAL_MS` (default 500) bound how long the administrator
waits for that confirmation.

Only one binding attempt may switch a repository at a time. The attempt writes
`repositories.pending_binding_token` and `pending_binding_started_at`; a
duplicate submission returns 409 instead of starting a second switch, and
confirmation or rollback only update the marker while it still carries that
attempt's token, so a failed duplicate cannot undo a binding that another
request confirmed.

`SHARED_BINDING_CLAIM_TTL_MS` (default 600000) is how long a marker survives
before another request may reclaim it. The API refuses to start if it is shorter
than `SHARED_BINDING_CONFIRM_TIMEOUT_MS + 180000`, so a live attempt always
finishes before another request can take over. The attempt renews its marker
immediately before the supervisor switch and again before the Runtime
shared-mode acknowledgement, and the supervisor refuses a switch whose
`bindingToken` no longer matches the repository row. A superseded request
therefore cannot stop or re-provision the instance, cannot write shared mode and
cannot clear the new attempt's state.

A claim left behind by a process that died mid-switch is released the same way:
an expired `pendingOrganizationId` no longer counts as the organisation's shared
target, so an administrator can restore the removed repository or bind a
replacement; the stale marker is cleared under the organisation lock. An
unexpired marker still blocks a second target. The same liveness rule is applied
by the removed-repository restore path.

Renewal and cleanup are mutually exclusive per row. A renewal first takes the
repository row lock and only then evaluates the deadline with the database's
statement time, so a renewal that queued past the TTL cannot succeed using a
timestamp from before the wait. The cleanup re-reads the row with `FOR UPDATE`
and clears it while that lock is held, matching only the repository id and the
organisation marker. It deliberately does not compare the observed start
timestamp: the column keeps PostgreSQL microseconds while a JavaScript `Date`
truncates to milliseconds, so an equality predicate would never match a value
written with `statement_timestamp()`. A cleanup that finds a live claim refuses
the restore/bind instead of releasing it.

Rows upgraded from `0041` can carry `pending_organization_id` without a token or
start time (the columns `0042` added). Such an incomplete marker cannot be a live
attempt, so the cleanup clears it instead of reporting it released while leaving
it in place; the binding confirmation applies the same rule, which lets a
replacement repository finish binding after the upgrade.

Reverse migration `0041` drops `pending_organization_id`; a database still
holding a pending marker has an unfinished binding, so check it before rolling
back.

## Start and stop

Migrations run **before** the supervisor starts because it reads
`repositories.check_commands`:

```bash
cd /opt/moyu-m6c/current
set -a; . /etc/moyu-m6c/api.env; set +a
# The immutable release has no writable pnpm store. Run the built-in tsx CLI
# directly from the release; it is the same migration entry the package uses.
/opt/moyu-m6c/runtime/node24/bin/node \
  packages/db/node_modules/tsx/dist/cli.mjs \
  packages/db/src/cli/migrate.ts

systemctl start moyu-m6c.slice
systemctl start moyu-m6c-api.service
# Wait for /readyz before starting the supervisor.
systemctl start moyu-m6c-supervisor.service
systemctl start moyu-m6c-dispatcher.service
```

Stop in the reverse order so no dispatcher delivers into a runtime whose
supervisor is already gone:

```bash
systemctl stop moyu-m6c-dispatcher.service
systemctl stop moyu-m6c-supervisor.service
systemctl stop moyu-m6c-api.service
systemctl stop moyu-m6c.slice
```

Instances start on demand. They are deliberately not enabled at boot: a
repository that was sleeping before a host reboot must not be resurrected by
the reboot. The supervisor's persisted `desired_state` is authoritative.

## Health and actual-artifact verification

```bash
curl -fsS http://127.0.0.1:4310/readyz
TOKEN=$(grep '^SUPERVISOR_TOKEN=' /etc/moyu-m6c/supervisor.env | cut -d= -f2-)
curl -fsS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4491/control/v1/health
curl -fsS https://moyu.sutrasky.com/readyz
```

The dispatcher has no HTTP health endpoint. Prove it with the process, its
`dispatcher.ready` log, the durable `runtime_cursors`, and an actual
`deliveries` row.

For every release, run the manifest verifier. It reads `systemctl MainPID`,
`/proc/<pid>/cwd`, `/proc/<pid>/cmdline`, the artifact SHA-256 under the actual
cwd, and the health endpoints:

```bash
node scripts/m6c/verify-running.mjs \
  --manifest docs/evidence/m6c/<run-id>/release-manifest.json \
  --unit-prefix moyu-m6c \
  --release-root "$(readlink -f /opt/moyu-m6c/current)" \
  --supervisor-token-file /etc/moyu-m6c/supervisor-token
```

All three lines must say `OK`. A healthy HTTP response alone is not enough; a
mixed-release stack can still answer one endpoint.

## Logs and credentials

Logs: `/var/lib/moyu-m6c/logs/{api,supervisor,dispatcher}.log` and
`/var/lib/moyu-m6c/logs/<profile>.log`.

Per-repository Bridge credentials are written by the supervisor to
`/var/lib/moyu-m6c/credentials/<repositoryId>.json` (0600). The database stores
only `file:<repositoryId>.json` and a SHA-256 of the callback token. The DSH
credential source is `/var/lib/moyu-m6c/dsh/.env`; never print or commit it.

## Release switch and rollback

A release switch is a **maintenance operation**, not a symlink-only action.

1. Freeze new admission: stop `moyu-m6c-dispatcher.service` first. Wait for
   in-flight deliveries and leases to settle; record the last cursor, delivery,
   operation and lease generation per repository.
2. Stop the supervisor and API. Verify no runtime worker or Bridge port remains.
3. Take a fresh consistent backup set with `scripts/m6c/backup.mjs` and verify
   every part hash before continuing.
4. Point `current` at the already-built candidate release, then start
   API → supervisor → dispatcher. Run `verify-running` after each service is
   healthy.
5. Run one real task, a stop/resume, and a settings readback before reopening
   admission.

Rollback to a **compatible** previous release uses the same sequence with the
previous immutable release:

```bash
systemctl stop moyu-m6c-dispatcher.service moyu-m6c-supervisor.service moyu-m6c-api.service
readlink -f /opt/moyu-m6c/current                 # record current and target SHA
ln -sfn /opt/moyu-m6c/releases/<previous-sha> /opt/moyu-m6c/current
systemctl start moyu-m6c-api.service
systemctl start moyu-m6c-supervisor.service
systemctl start moyu-m6c-dispatcher.service
node scripts/m6c/verify-running.mjs --manifest /opt/moyu-m6c/releases/<previous-sha>/release-manifest.json --release-root "$(readlink -f /opt/moyu-m6c/current)"
```

The database migration ledger must be compatible with the target release. Do
**not** delete the live database, delete users, or `rm -rf` the live release to
“roll back”. If schema compatibility is not proven, restore the matching
backup into a dedicated restore database, validate it, and perform an
owner-approved data cutover.

`dropdb`, `userdel`, `rm -rf /opt/moyu-m6c`, and similar commands are **not** part
of upgrade or rollback. They are historical teardown actions that require a
separate owner-approved decommissioning request, a fresh verified backup, and a
confirmed replacement stack.

## Backups and restores

Use the scripts; do not copy a live SQLite file manually.

```bash
node scripts/m6c/backup.mjs --status \
  --db-url-file /etc/moyu-m6c/api.env \
  --dsh-home /var/lib/moyu-m6c/dsh

node scripts/m6c/backup.mjs \
  --set RUN-<timestamp> \
  --out /root/m6c-backups/RUN-<timestamp> \
  --db-url-file /etc/moyu-m6c/api.env \
  --dsh-home /var/lib/moyu-m6c/dsh \
  --worktrees /var/lib/moyu-m6c/worktrees \
  --release-root "$(readlink -f /opt/moyu-m6c/current)" \
  --stop-writers --start-after
```

The backup set contains a PostgreSQL custom dump, consistent SQLite backups
made with `node:sqlite`'s backup API, the DSH state archive, optional worktrees,
and a `manifest.json` with every SHA-256. Restore into a dedicated database
only:

```bash
node scripts/m6c/restore.mjs \
  --set-dir /root/m6c-backups/RUN-<timestamp> \
  --target-db-url-file /root/m6c-restore-db.env \
  --admin-url-file /root/m6c-admin.env \
  --target-dsh-home /var/lib/moyu-m6c-restore/dsh \
  --restore-state
```

Before enabling delivery after a restore, reconcile the recorded GitHub
Issue/PR/comment/commit ids and the `ticket/trigger/delivery/lease/cursor`
rows. The restore script deliberately does not start services or consume
GitHub.

## Plugin rollback

The runtime plugin is loaded through each profile's
`node_modules/dsh-superagent` link. A plugin rollback must update **every**
active profile, then sleep/wake or restart the affected instances and verify
the new PID plus `panel/settings` and `/deployment` values:

```bash
for link in /var/lib/moyu-m6c/dsh/profiles/*/node_modules/dsh-superagent; do
  ln -sfn /opt/moyu-m6c/artifacts/<target-artifact> "$link"
done
```

A link change alone is not evidence: the instance must reload, and the actual
plugin entry hash must be read back from the running process.

## Migrations

The migration count is the number of entries in
`packages/db/migrations/meta/_journal.json`, not a hard-coded 19. As of the
2026-11-16 baseline the journal ends at
`0019_event_dedupe_per_repository`; the live `moyu_m6c` ledger has 20 rows.
Always verify the actual ledger and the target database name before running
`db:migrate`. The `0019` rollback script is guarded and refuses when a later
migration, a duplicate ledger row, a drifted index, or cross-repository event
ids make the old global index unsafe.

## Evidence

Every operation belongs in `docs/evidence/m6c/<run-id>/`: environment, UTC
time, full Git SHA, artifact hash, command, exit code, actual result, and a
locatable path. Sensitive backups and credentials stay in a restricted store,
never in the repository.
