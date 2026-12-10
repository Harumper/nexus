# CLAUDE.md

Context for AI assistants working on this codebase. Human contributors should read `README.md` first.

## Architecture invariants

- **Capability model was REMOVED** (commit `f651d5f`). Do NOT re-introduce `Capability`/`MachineCapability` tables. If you find references to `capabilities[]` in old code or docs, they're bugs.
- **The PROBE/AGENT machine type was REMOVED** (AGENT-007). There is now **ONE agent type**, fully capable; its root capabilities are defined by the sudoers generated at install. Do NOT re-introduce a `Machine.type`/`MachineType` enum, a `probeAllowedActions` map, an `IsProbeMode`, a `--type` installer flag, or a `NEXUS_AGENT_TYPE` env. The read-only/write distinction is enforced by **central RBAC** (role-based), not by machine type.
- **Actions Go have a `Capability() string` method** — this is a metadata label for logging, NOT a runtime check. Don't wire it to any access control.
- **`READ_ONLY_ACTIONS`** (`backend/src/services/machine-manager.ts`) is the single source of truth for which actions are reads (vs mutations). It gates `READONLY` users in `privileged-actions.ts` (WEB-AUTHZ). When adding a read-only action, add it here. It lives **backend-only** now (no agent-side mirror).
- **Server key pinning is MANDATORY** (isolation between projects). The agent `log.Fatal`s at boot if no server public key is configured (`main.go`), and `Enroll()` refuses to enroll without it (`enrollment.go`). The pinned key anchors the trust at enrollment in **two** ways: the enrollment request is **sealed (ECIES/ECDH P-256) against the pinned key** (`seal.go`), and the server's enrollment **response signature is verified against the pinned key** — the key echoed in the response is only used for an equality check, never as a derivation base (`enrollment.go`). (NB: in protocol v2 enrollment establishes **identity only** — it derives no channel secret; the session secret comes later from the runtime ECDHE X25519 handshake. The older "ECDH shared secret derived against the pinned key at enrollment" wording was v1 and no longer applies.) `install-agent.sh` requires `--server-public-key-file` for any (re-)enrollment. Don't reintroduce an optional/warning fallback.
- **One Nexus agent per machine.** Agent paths/identity are NOT namespaced (`nexus-agent` user, `/var/lib/nexus`, `/etc/nexus`, `/etc/sudoers.d/nexus-agent`, service `nexus-agent`). A second deployment installing an agent on the same host would collide. If multi-instance is ever needed, namespace these by deployment id.
- **Action idempotency**: the agent dedups by `request_id` (`idemCache` in `main.go`, 10-min TTL) and re-sends the memorized response instead of re-executing. Never re-execute a mutating action on redelivery. The frontend dispatch retry (`b898f9f`) must only retry on pre-send errors (`not connected`), never after the message is sent.

## Re-enrollment / uninstall

- `install-agent.sh --uninstall` (alias `--purge`): full removal (service, binary, keys, shared secret, config, snapshots, sudoers, user, group).
- `install-agent.sh --reenroll`: purges residual identity/state (keys, `shared.secret`, old server key, unconfirmed watchdog snapshots, inbox, old config) BEFORE reinstalling — fixes the "agent skips enrollment because `shared.secret` exists" deadlock.
- Enrollment token is optional on re-run when a local `shared.secret` exists (sudoers/binary refresh path).
- Backend `POST /api/machines/:id/re-enroll` regenerates token+ECDSA, **disconnects the agent**, invalidates old install tokens, and returns a bootstrap command flagged `--reenroll`. The UI "Re-enroll" button (MachineDetail) routes through `/machines/:id/enroll` which calls `reEnrollMachine` for already-enrolled machines.

## Watchdog-revert pattern

Firewall (`60s`), netplan (`120s`) and **sshd hardening (`120s`)** use the same pattern:

1. Agent takes a snapshot to `/var/lib/nexus-agent/{firewall|netplan|sshd}-snapshot-<reqid>...`
2. Applies the mutation
3. Arms `time.AfterFunc` to revert if not confirmed
4. Backend `POST /api/machines/:id/{firewall|netplan|sshd}/confirm` sends `action.confirm` signed WS message (request_id prefix routes the agent dispatch: `netplan-`/`sshd-`/else→firewall `HandleConfirm`)
5. Agent cancels the timer + deletes the snapshot
6. **Dead-man's switch**: on agent boot, `RecoverPendingSnapshots()` / `RecoverPendingNetplan()` / `RecoverPendingSshd()` scans snapshot dir and reverts anything left (covers agent crash during the window)

When adding a new watchdog action, follow this exact pattern. Don't invent variants. **`sshd.harden` and `firewall.apply_policy` both follow it** — sshd has its own confirm route; `firewall.apply_policy` reuses the firewall watchdog/route (one snapshot for the whole policy).

## Security hardening module (Security posture)

`SecurityTab` tab on MachineDetail. Read-only **Lynis** (FOSS) audit (`security.audit`, parses `lynis-report.dat` on the agent side → score/warnings/suggestions + remediation state) then "1-click" remediations (with confirmation) mapped to agent actions:
- `security.harden_fail2ban`, `security.enable_auto_updates` (install a utility — AGENT-only).
- `sshd.harden`: drop-in `/etc/ssh/sshd_config.d/99-nexus-hardening.conf`, **`sshd -t` before reload**, reload via **SIGHUP** (`systemctl reload ssh` remains blocked in sudoers), 120s watchdog.
- `firewall.apply_policy`: `network.listening_services` (`ss`, read-only) proposes the ports → ufw allow + enable, 60s watchdog. SSH always allowed (anti-lockout).

The agent's `security.audit` answer goes through `services/security-audit-relay.ts` (BUGS-R0 2a): success → persisted + `security.audit.result`, ANY failure → `security.audit.failed` (stable code from the agent error prefix), both with `request_id`; the dialog matches its own `request_id` and gives up only past the agent's 5-min limit.

Anti-lock-out = golden rule: never disable password/root SSH by default, always watchdog + `sshd -t`. When you add a remediation: Go action (`security`/`firewall` capability), **sudoers in both places**, read-only → add to `READ_ONLY_ACTIONS` (backend), mutation → do NOT add it.

## Transient tasks (BUGS-R0 3b)

apt/dpkg (system update, `package.install`/`remove`, the 4 specialized installers, `monitoring.uninstall_node_exporter` = a `pkg-remove` task re-attached as its own action via `taskActionOverrides`), `sysctl -p` of the fixed hardening files and `script.execute` run as a systemd transient unit `nexus-task-<request_id>`: the agent calls `sudo privhelper task <type> <request_id> [args]` (`agent/internal/privhelper/task.go`), `actions.RunTask` follows `/var/log/nexus/tasks/<id>.log` + `/var/lib/nexus-tasks/<id>.result.json`, and `PendingTasks`/`ResumeTask` re-attach after an agent restart (an answer is marked delivered only once SENT). Rules: **never a `systemd-run` sudoers line**; no caller argument reaches `systemd-run` (the unit re-reads type + args from the root-owned meta); a new type = an entry in `taskTypes` + `taskSteps` (absolute paths, fixed argv) + refusal tests in `task_test.go` + `taskActionID`/`buildTaskAnswer`; its systemd limit + 5 min = the backend's `TASK_RULES` expiry (tested). A failed action returns `*ActionFailure{Msg, Data}` → `success:false` WITH data. Progress lines always carry the request id (`OnTaskProgress`). The unit has NO sandbox: the boundary is sudoers + privhelper validation (THREAT-MODEL §5.2).

## Security rules

- **Sudoers**: every `exec.Command("sudo", ...)` or `exec.Command("/usr/bin/sudo", ...)` in agent code must have a matching line in `scripts/install-agent.sh`. Use fixed paths (no PATH lookup), escape wildcards carefully. Audit tests enforce this.
- **No shell interpolation**: never `sh -c "... $userInput ..."`. Pass args as slices to `exec.Command`. When writing files with user content, use tempfiles + `sudo install` (see `users.go` sshkey add/remove).
- **Validation regexes**: POSIX login names `^[a-z_][a-z0-9_-]{0,31}$`, service names `^[a-zA-Z0-9@_.\-]+(\.service)?$`, package names `^[a-z0-9][a-z0-9+.\-]*$`. Reuse constants, don't re-declare.
- **isCritical flag** blocks `system.reboot`, stop/restart of critical services (docker/nginx/ssh/postgres/...), and remove of critical packages. See `backend/src/services/machine-protection.ts`.
- **nexus-agent service protection**: hardcoded in `agent/internal/actions/services.go` — cannot be stopped/restarted by itself.
- **Privileged user actions** (`sshkey.add`/`sshkey.remove`/`user.update_sudo`, and `user.create` with `sudo:true`) create access that *survives agent removal* and is no longer revocable by Nexus. They are gated in `backend/src/services/privileged-actions.ts`, enforced centrally in `dispatchAction()` (covers sync/async/bulk/batch): **disabled by default** (`ALLOW_USER_PRIVILEGE_MGMT=true` to enable) **and ADMIN-only**. Reads (`user.list`/`sshkey.list`) stay open. The frontend mirrors this via the `userPrivilegeMgmt` feature flag in `/api/auth/config`, but the backend is the authority — never rely on the UI gating alone.

## Coding conventions

- **Go actions**: one file per feature group (`firewall.go`, `users.go`). Each action = struct with `ID()/Capability()/Validate()/Execute()` methods. Register in `init()`.
- **Prisma migrations**: never use `prisma db push --accept-data-loss` in production CI — it breaks `GENERATED` columns (tsvector). Use `prisma migrate deploy`.
- **Frontend components**: one file per tab in `frontend/src/components/*Tab.tsx`. CSS variables (`var(--nx-*)`) for colors, not Tailwind color classes directly. Check existing tabs for patterns.
- **API helpers**: all in `frontend/src/services/api.ts`. Group by feature (firewall, network, etc.).
- **Tests**: `backend/tests/e2e/*.test.ts` use Vitest with file-presence + content-pattern assertions. They don't actually execute actions — they verify structural cohesion. 317 tests currently. Add tests when adding new features.

## Common pitfalls

- **TypeScript enum extensions**: when adding `AlertConditionType` values in schema.prisma, you also need a migration with `ALTER TYPE ... ADD VALUE 'X'` (not a full column change).
- **Prisma types after schema change**: run `npx prisma generate` in `backend/`, then `npx tsc --noEmit` to surface type errors in routes/services.
- **Agent rebuild required** for Go code changes. Local dev: `CGO_ENABLED=0 go build -o /tmp/nexus-agent ./cmd/nexus-agent`.
- **Agent architectures (RELEASE-R2)**: `amd64` and `arm64` only (`release-build` builds both, reproducibly). The agent reports `runtime.GOARCH` at enrollment and on every heartbeat (`agent_arch` → `Machine.arch`); **nothing reported = amd64** (pre-R2 agents). Install maps `uname -m` (x86_64/aarch64; anything else refused before any host change), `/api/agents/download?arch=` (absent = amd64), and the self-upgrade serves the binary of the agent's arch. Binary source = ONE place, `backend/src/services/agent-binaries.ts`: `NEXUS_AGENT_RELEASE_DIR` override (prod: `/release`) > embedded `/app/agent/<arch>/` (R4) > explicit 503 — never a silent fallback between sources, and the download token is claimed only once there is a binary to serve. Release public key: `keys/nexus-release.pub` (project key, default) unless `NEXUS_RELEASE_PUBKEY`.
- **Release signing (RELEASE-R3)**: the release bytes come from ONE script, `scripts/build-agent-release.sh` (CI `release-build` AND the signing machine's rebuild) — never duplicate the `go build` line elsewhere; changing it moves `AGENT_VERSION`. The CI publishes to the generic Package Registry `nexus-agent/<agent version>/` (`scripts/ci-publish-agent-package.sh`: upload once, read back, never replace). `nexus-release.sh` rebuilds locally by default (`--no-rebuild` is the ONLY way to skip it — no env switch; Docker or a local Go of EXACTLY the pinned version, `--rebuild-with`), signs both arches, verifies against the tag's `keys/nexus-release.pub`, uploads the `.minisig`, then starts the tag pipeline's `assemble-backend` (API play, best effort — never fatal; `deploy-prod` is never started by a script). The minisign private key never reaches the CI. It finds release-build's `dist/VERSION` by **job id** (tag → commit → pipeline → job): never via `jobs/artifacts/<ref>/raw`, which only serves the ref's latest *successful* pipeline — a tag pipeline is blocked on the manual `assemble-backend` until after signing.
- **Install trust (INSTALL-4b)**: the generated command takes `install-agent.sh` from the GitHub Release of the server version (`agent-install-script.ts`; fallback = the server's copy, with a warning), and runs it only if its sha256 matches. The script carries the project key (`NEXUS_PROJECT_RELEASE_PUBKEY` = `keys/nexus-release.pub`) and verifies the binary before any host change (minisign, else OpenSSL). **Any change to `install-agent.sh` must update its sha256 in README.md** (enforced by `install-4b.test.ts`). Never generate `--allow-unsigned-binary`; never pipe into `grep -q` / `tail | head` in it (SIGPIPE under pipefail).
- **Server install (INSTALL-5c/5d)**: `scripts/install.sh` → `/opt/nexus` — also the agent's (empty) home on a self-monitored host, so `install-agent.sh` must never `rm -rf /opt/nexus`. **Any change to `install.sh` must update its sha256 (and version) in the README quick start** (`install-5d.test.ts`). The operator docs (README quick start, `UPGRADING.md`, `BACKUP.md`, `UNINSTALL.md`) are meant to be run as is: keep their commands true when scripts change.
- **Agent TLS (INSTALL-4d)**: self-signed = local CA in the frontend (`certs/nexus-ca.key`, `certs/public/nexus-ca.crt`; only `public/` is mounted into the backend). The command carries the CA (`--cacert`, `--ca-file`) only if `agent-tls.ts`'s handshake to `AGENT_BACKEND_URL` sees a cert it issued; the agent pins it (`internal/tlspin`, replaces system roots, fatal if unusable). Never add `InsecureSkipVerify`; never auto-replace a certificate the entrypoint did not issue.
- **Versioning (RELEASE-R1)**: ONE scheme — tag `vX.Y.Z` = `backend/package.json` = `frontend/package.json` = `NEXUS_INSTALL_VERSION` in `scripts/install.sh` (INSTALL-5c) = a `## [X.Y.Z]` CHANGELOG section (CI job `release-version-check` refuses a tag otherwise; `nexus-release.sh` checks it before creating the tag). To release: commit the bumped package.json files + CHANGELOG section, then `scripts/nexus-release.sh`.
  - **Server version** `NEXUS_VERSION` (CI `version` job → build-arg of the backend image): `X.Y.Z` on a release tag, `X.Y.Z-dev+<sha7>` otherwise, package.json + `-dev` for a local build. Exposed by authenticated `GET /api/version`, the UI sidebar and the `nexus_build_info` metric (behind METRICS_TOKEN). **Never on `/health`** (unauthenticated).
  - **Agent version** `AGENT_VERSION` (`-ldflags -X main.Version`, default `"dev"`): moves ONLY when `agent/` changes — the first `vX.Y.Z` tag containing the last commit under `agent/`; `<last tag>+agent.<sha7>` while that commit is not released yet. A server release without agent change keeps the agent version (no new binary/signature, no fleet-wide upgrade). Upgrade completion is detected by **binary SHA match**.
  - **`MIN_AGENT_VERSION`** (`backend/src/services/build-info.ts`, currently `0.0.0`): below it, `dispatchAction` refuses every action except `agent.upgrade` (`AGENT_UNSUPPORTED` → HTTP 409) and the UI flags the machine. Unknown/non-semver versions are not blocked. Raise it only for a real incompatibility, and say so in the CHANGELOG.
- **Frontend Keycloak session (BUGS-R0)**: token refresh goes through `frontend/src/services/kc-session.ts` ONLY — never call `kc.login()`/`kc.logout()` on a refresh or API failure (a network error is retried; only a refresh refused by Keycloak, 400/401, ends the session; an API 401 = one forced refresh + one retry in `api.ts`). Tabs share one refresh (Web Locks + BroadcastChannel; localStorage holds only the generation marker, a number — never a token). Every redirect to sign in first saves the page (`services/return-to.ts`, in-app paths only); `/login` sends back to it. A screen waiting for auth (Login, ProtectedRoute loader) is wrapped in `components/AuthStuckGuard.tsx` (`services/login-guard.ts`): resume a valid kc session → ONE reload per tab (`nexus_login_retry`, cleared on sign-in) → message + "Sign in again" button. Never a silent /login.
- **System update outcome (BUGS-R0 3a)**: agent 0.3.0 answers `success:true` with the real outcome in `data.success`, and sends the 100 % progress line even on failure — the outcome is `update.result` (`services/update-result-relay.ts`, code classified from apt's output, `dpkg_incomplete`), never the progress line; screens match their `request_id` (`frontend/src/services/request-owner.ts`).
- **Tool state (BUGS-R0 2b)**: the Security tab's Lynis button comes from the KNOWN state (`MachineTool`, `services/machine-tools.ts`), never from an agent call at each visit. It is updated by audit results / `LYNIS_NOT_INSTALLED` (`security-audit-relay.ts`), `package.install`/`remove` of lynis (handler), and "Check again" (`services/lynis-ops.ts`: `fs.read` of the FIXED `LYNIS_PATHS`). Agent 0.3.0 reports apt's outcome in `data.success`, not in the top-level `success` — read it there (2d fixes the agent).
- **Long tasks (BUGS-R0 2c)**: a long agent action is a `MachineTask` (`services/machine-tasks.ts`): `startTask` BEFORE `dispatchAction(…, { requestId })` (the answer can arrive in ms), `discardTask` if the dispatch is refused, ended by the answer's relay (`finishTask`) or `expireOverdue` (swept every minute, broadcast `task.updated`). One RUNNING task per (machine, lockKey) = partial unique index `MachineTask_running_lock_key`, in the migration only (Prisma cannot express it — never drop it) → `TaskBusyError` → 409 `TASK_RUNNING` + the running task, which the screen follows. Live output in memory while RUNNING, `log` written at the end. Task-managed actions are listed in `TASK_MANAGED_ACTIONS`: the generic action routes refuse them (409 `ACTION_REQUIRES_TASK` + route); `/api/bulk/dispatch` turns one into a task per machine (`services/task-dispatch.ts` `startTaskedAction`, busy machine = skipped with the reason). apt tasks (`PACKAGE_CHECK`, `SYSTEM_UPDATE(_SECURITY)`) share the `apt` lock; the check is `services/package-check.ts` (list + holds kept as the result, re-run after a successful update); update progress lines go to the running update task (`APT_UPDATE_KINDS`). `package.install`/`remove` are `PACKAGE_INSTALL`/`PACKAGE_REMOVE` (apt lock; params validated by `taskParams` — nothing else reaches the agent; `relayPackageResponse` closes the task BEFORE `resolveResponse` so a flow chaining apt tasks finds the lock free). The 4 specialized installers + the node exporter removal (`APT_LOCKED_ACTIONS`: `monitoring.install_node_exporter`, `monitoring.uninstall_node_exporter`, `logs.install_shipper`, `security.harden_fail2ban`, `security.enable_auto_updates`) keep their generic routes but take the apt lock as a `TOOL_INSTALL` task (`services/locked-action.ts`; sync/async/batch/bulk), closed by `relayLockedActionResponse` before `resolveResponse`. The DB tests (`bugs-r0-tasks.test.ts`) run with `NEXUS_TEST_DATABASE_URL` (CI: `test-backend`'s postgres service, migrations applied; a guard fails the job if they would be skipped; locally: a throwaway PostgreSQL + `prisma migrate deploy`).
- **Machine page signals (BUGS-R0 2e)**: `useMachineAttention` reads the backend's last known `system.health_summary` / `ssl.scan` answers (`services/machine-signals.ts`, fed by `handleActionResponse`; `GET /api/machines/:id/signals`), re-read only while the tab is visible (`frontend/src/services/attention-policy.ts`). Never put an agent call back in a periodic UI timer: the agent is asked only when nothing is known, or on "Reload".
- **Access control is RBAC-only** (no machine type): `dispatchAction` enforces `checkRoleForAction` (READONLY bound to `READ_ONLY_ACTIONS`, OPERATOR for mutations, ADMIN for `script.execute`) + `checkPrivilegedAction` + `checkCriticalProtection`. There is no per-machine-type gate.
- **Bulk dispatch** (`/api/bulk/dispatch`) has its own `BULK_ALLOWED_ACTIONS` whitelist. Netplan/firewall excluded because they need individual confirmation.

## Alerting

- `evaluateMetrics()` — on each heartbeat (fast)
- `evaluateOfflineAlerts()` — every 60s
- `evaluateHealthAlerts()` — every 5 min (polls `system.health_summary` on each AGENT)
- `evaluateCertAlerts()` — every 6h (polls `ssl.scan`)
- `AGENT_IP_BINDING_VIOLATION` — event-driven (no evaluator): fired by the WS handler via `services/agent-ip-binding.ts` (rate-limited per machine), resolved on the agent's next established session

When adding a new alert condition type, update:
1. `prisma/schema.prisma` enum + migration (`ALTER TYPE ... ADD VALUE`)
2. `alert-engine.ts` — either `checkCondition()` (metrics) or a new evaluator (if it needs agent poll)
3. `alerts.ts` route — schema validation
4. `Alerts.tsx` — select options + threshold/targetPattern UI
5. `Docs.tsx` AlertsDoc

## What NOT to do

- **The CI NEVER writes the production `.env`, nor any server configuration file other than `docker-compose.yml`** (permanent rule, see DEPLOYING.md). `deploy-prod` only copies `docker-compose.yml`, pulls `backend-signed:<commit sha>` + `frontend:<commit sha>`, retags `nexus-{backend,frontend}:latest`, compose down/up. No deploy script/step that edits `.env`, overrides or other server config.
- **Never ship a backend image without its signed agent** (RELEASE-R4): production and ghcr.io get `backend-signed:<key>` from `assemble-backend` (key = commit sha on a branch, `vX.Y.Z` on a tag — the master and tag pipelines of one commit never share an image name) (FROM the tested `backend:<sha>`, never rebuilt, + the agent verified against `SHA256SUMS` and `keys/nexus-release.pub` — `scripts/ci-release-lib.sh`). A published ghcr `X.Y.Z` is immutable; `X.Y`/`latest` move only for the highest final version. Do not reintroduce a `/release` volume in `docker-compose.yml` or an rsync in `nexus-release.sh`.
- **One way to publish each thing** (PUBLISH-BUTTONS, `scripts/ci-release-lib.sh`): code + tags → `publish-github` (master, manual, fast-forward only, never `--force`, token via `GIT_ASKPASS`); images + GitHub Release → `publish-ghcr` (master, manual, one click: publishes the TAG pipeline's `backend-signed:<tag>` / `frontend:<tag>` of this commit's release tag — `vX.Y.Z`, else the highest `vX.Y.Z-rc.N` — never a `-dev` image, the version tag never rewritten, then the Release from the Package Registry's signed agent). No GitLab push mirror, nothing published from a tag pipeline (its manual jobs: `assemble-backend`, `deploy-prod`).
- Don't add terminal/VNC/Guacamole integration — user chose the `ssh://` + clipboard approach (commit `896fd76`). The docs page explains OS-specific setup.
- Don't add Docker management — user has Nautilus for that.
- Don't re-introduce capabilities.
- Don't add `nexus-agent` user to dangerous groups beyond `systemd-journal` (for log reading).

## Tier references

- **Tier 0** (shipped): reboot, services, journalctl, firewall+watchdog, apt search FTS
- **Tier 1** (shipped): storage LVM, cron/timers, users+SSH keys, netplan+watchdog
- **Phase B** (shipped): package hold, bulk actions, SSL tracking, extended alerting, self-monitoring docs, isCritical
- **Future**: Phase A real-VM e2e tests, compliance Lynis (only if user has fleet >5 machines), CMD+K palette
