# Changelog

All notable changes to Nexus are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Releases are driven by git tags (`vX.Y.Z`); the agent binary is built
reproducibly and signed offline — see [OPERATOR-KEYS.md](OPERATOR-KEYS.md) and
the "Supply chain & agent integrity" section of the README.

## [Unreleased]

## [0.6.0] - 2026-12-16

Agent release: the Packages tab searches the machine's own apt and shows apt's
plan before installing or removing, in one window from the plan to the live
log; the backend's Ubuntu package catalog is gone. Each screen shows only the
actions the user's role may start, and the network and SSH access
configuration is reserved to ADMIN. **New agent version (0.6.0).**

### Upgrading from 0.5.0 — read first
- **Agents: update them to 0.6.0** ("Update the agent", or the bulk action).
  The Packages tab needs it: an older agent cannot search or plan, and the tab
  says "update the agent (0.6.0 or later)" instead of results.
  `install-agent.sh` — and so the sudoers it writes — has not changed since
  0.5.0: the plan runs as a transient task through the existing `privhelper *`
  line, no re-run is needed. Upgrade the agents after the new server is
  validated.
- **Database:** one migration, applied by the backend at start:
  `DROP TABLE "AptPackage"` — the package catalog (a copy of Ubuntu noble's
  public index, downloaded daily). Nothing of yours is in it, but a migration is
  never undone: back up first as usual (UPGRADING.md, "1. Back up"). The
  backend no longer downloads from archive.ubuntu.com (an egress rule for it
  can go), and `GET /api/packages/search`, `GET /api/packages/suites`,
  `POST /api/packages/refresh` now answer 404.
- **Role changes — check your accounts before upgrading:**
  - OPERATOR → **ADMIN only**: the firewall (enable / disable, add / remove a
    rule, the Security tab's policy), netplan Apply, "Harden SSH", fail2ban,
    deleting a system account. An OPERATOR who needs them must become ADMIN.
    (Before, an OPERATOR could apply a firewall / netplan / SSH change but not
    confirm it: it was always reverted.)
  - READONLY → **OPERATOR+**: starting the update list check by hand ("Check" /
    "Re-check", "Refresh the index"). The automatic checks are unchanged.
  - A package plan (the Packages tab's Install / Remove) is OPERATOR+, one at a
    time per machine and at most 10 per minute per user (429 beyond).
  - Buttons the role cannot use are now hidden instead of failing with 403;
    the Settings link is shown to ADMIN only.
- **Automatic updates:** where Nexus enabled them, the Security tab shows them
  as not active after the agent update: apply them again to write the keys
  that stop unattended-upgrades from removing packages or rebooting.
- `MIN_AGENT_VERSION` stays `0.0.0`: agents 0.5.0 keep working with this
  server, without the package search and plan.

### Security — vite updated for GHSA-p4f5-76q4-ffq7 (critical, dev server)
- vite 6.4.3 → 6.4.6 (frontend) and 8.0.16 → 8.1.7 (backend, through
  vitest; now a direct dev dependency, `~8.1.7`, so the lockfile cannot fall
  back below the fix). The flaw is in vite's **dev server** exposed on the
  network: neither image runs it (the frontend image ships static files, the
  backend image has no vite), but `dependency-audit-*` refuses any critical
  advisory and the fix is a patch release. Versions published before
  2026-12-03 only (`npm install --before`), 14 days at least.

### Behaviour change — the network and SSH configuration is ADMIN only (ADMIN-NETCFG)
- **An OPERATOR can no longer** change the firewall (enable / disable, allow /
  deny, remove a rule, the Security tab's firewall policy —
  `firewall.enable|disable|allow|deny|rule_remove|apply_policy`), apply netplan
  (`netplan.apply`) or harden sshd (`sshd.harden`, its preview included): these
  actions are now ADMIN only (`ADMIN_NETCFG_ACTIONS` in `ADMIN_ONLY_ACTIONS`),
  like their watchdog confirmation (`/firewall|netplan|sshd/confirm`), which
  already was. Before, an OPERATOR could apply such a change but never confirm
  it: it was always reverted after 60 / 120 s. Their buttons are hidden for an
  OPERATOR; reading the firewall, netplan and listening services is unchanged.
- **Nor** delete a system account (`user.delete`, `userdel -r` of a human
  account — an admin's own SSH login and home included) or install fail2ban
  (`security.harden_fail2ban`, whose ban settings are the caller's: a strict one
  bans the admins' addresses for days): ADMIN only too (`ADMIN_ACCESS_ACTIONS`,
  ADMIN-ACCESS). Creating an account without sudo stays OPERATOR (no password,
  no key — adding a key is ADMIN); the other hardenings (sysctl network,
  login.defs, banner, core dumps, automatic updates) stay OPERATOR.
- To keep an operator's access to these actions, give the account the ADMIN
  role.
- Settings: the menu link is shown to ADMIN only (the settings are read and
  written by ADMIN); the Nautilus integration's fields are read-only for the
  other roles, without the token field.

### Automatic updates never remove a package nor reboot (ADMIN-ACCESS, agent)
- "Enable automatic updates" (`security.enable_auto_updates`) now writes
  `Unattended-Upgrade::Remove-Unused-Dependencies`,
  `Remove-New-Unused-Dependencies` and `Automatic-Reboot` to `"false"` in
  `/etc/apt/apt.conf.d/20auto-upgrades`. unattended-upgrades defaults
  `Remove-New-Unused-Dependencies` to **true** in its code (2.9 to 2.12: Ubuntu
  24.04, 26.04, Debian 12 — its shipped `50unattended-upgrades` leaves the key
  commented): a machine where Nexus enabled it removed the dependencies an
  upgrade left unused, outside any simulation Nexus showed (SAFE-APT). Checked
  on the three: apt reads the three keys as false, and installing the package
  after Nexus wrote the file leaves it unchanged. A host admin who sets a key in
  `50unattended-upgrades` keeps the last word (read after).
- Old kernels: `Remove-Unused-Kernel-Packages` keeps its default (true) —
  unattended-upgrades never removes the running kernel, and keeping every old
  kernel fills `/boot`.
- A machine where an older agent enabled automatic updates shows them as **not
  active** in the Security tab until they are applied again (the file must
  carry the three keys).

### Each screen shows only the actions your role may start (RO-BUTTONS, frontend)
- A read-only account no longer sees buttons the backend would refuse:
  Updates (Update all, Security only, hold / unhold — a held package keeps
  its lock icon), Services (start / restart / stop), Scheduling (enable /
  disable a timer), Firewall (enable / disable, add / remove a rule), Network
  (the netplan editor is read-only, no Apply), Files (upload), Users (create /
  delete an account), Security (the remediations — their preview is the action
  with `dry_run`, refused too — and the firewall policy), node exporter
  (install / uninstall), Alerts (acknowledge / resolve). Repair, Restart the
  services, Install Lynis and the audit schedule were already hidden.
- ADMIN-only actions are hidden from the other roles: the fleet update
  (Dashboard), adding a machine and the bulk actions with their selection
  (Machines), the SMTP / webhook / thresholds / lifecycle settings (a note
  instead of default values with a Save button the backend refused) and the
  Nautilus integration's Save / Test.
- ONE definition of the rights in the frontend (`services/roles.ts`,
  `hooks/useRole.ts`), tested against the backend's `checkRoleForAction`; no
  screen compares the role itself any more. Display only — the backend stays
  the authority.

### The backend's apt catalog is removed (PKG-SEARCH-3)
- Gone: the `AptPackage` table (migration `20261216120000_drop_apt_package_catalog`:
  `DROP TABLE`, its full-text index goes with it), its ingestion at start-up
  and daily refresh (the backend no longer downloads Ubuntu noble's
  `Packages.gz` from archive.ubuntu.com — one outbound connection less), and
  the routes `GET /api/packages/search`, `GET /api/packages/suites`,
  `POST /api/packages/refresh`. The Packages tab searches the machine's own
  apt (PKG-SEARCH-1/2), whatever its distribution.
- Upgrading: the migration only drops the catalog, a copy of public data with
  no other use; nothing to back up. Clients of the removed routes get 404.

### Packages tab — the machine's own apt, one window from plan to log (PKG-SEARCH-2, frontend)
- The search is the machine's (`package.search`): its distribution, its
  repositories, its dpkg state — launched on submit only (each search is an
  audited action on the machine), no distribution menu any more. Each row shows
  its state (installed, removed with its configuration, held, incomplete,
  Provides match), the installed version of an installed package and the
  version apt would install for an absent one; more than 50 matches = "the 50
  closest of N, refine the search".
- The date of the machine's apt index, and "Refresh the index" (= the update
  check: `apt-get update` under the apt lock; the date and the rows are read
  again when its answer arrives).
- Install / Remove = ONE window: the machine's plan (version, origin, download,
  disk space, what is installed / upgraded `from → to` / removed — removals in
  red, critical ones marked; SAFE-APT's refusal or the critical-machine refusal
  with their reason, then no confirm button; "nothing to do"; apt's error; a
  warning when the plan was computed in the agent's unit) → Cancel / Install →
  the same window becomes the live log (`task.progress` of THIS request) →
  "Close (the installation goes on)", reopened from the tab ("View the log",
  also after coming back to a running task, with its log so far) → Done /
  Failed. Nexus installs the machine's candidate: choosing or pinning a version
  is done over SSH (said in the window).
- A half-installed package (`incomplete`) gets "Diagnose": the Updates tab
  opens with the apt diagnosis brought into view and highlighted.
- Messages: machine offline, agent too old ("update the agent (0.6.0 or
  later)"), no apt, read-only role (no Install / Remove buttons), one plan at a
  time on the machine, too many plans (with the delay).
- The journal's view is `TaskLogContent` (the body of `TaskLogDrawer`, same
  size): the package window turns into it, no second journal component.
- Fix: starting the update list check by hand ("Check" / "Re-check" in
  Updates, "Refresh the index" in Packages, `POST /api/machines/:id/updates/check`)
  now requires OPERATOR or ADMIN — `system.package_list` was in
  `READ_ONLY_ACTIONS` although it runs `apt-get update` as root under the apt
  lock, so a read-only account could start it. Both buttons are hidden for a
  read-only account. The automatic checks (the 24 h sweep for
  `UPDATES_AVAILABLE`, the re-check after an update) are unchanged.

### Packages — the machine searches and plans with its own apt (PKG-SEARCH-1, agent + backend)
- New read-only agent actions (agent 0.6.0), no apt lock:
  - `package.search {query}`: `apt-cache search --names-only` (the query is a
    package name's characters, `.`/`+` escaped: `g++` no longer matches
    everything), ranked exact name > name prefix > name contains > Provides only
    (`mail-transport-agent` → postfix, exim…), at most 50 results + the total;
    for each: dpkg state (installed, removed with its configuration `rc`, held,
    incomplete — `iU`, `iF`… — to send to the apt diagnosis), the installed
    version of an installed package, the candidate version of an absent one
    (never an installed package's candidate: it is subject to phasing, which apt
    ignores from the agent's unit); and the date of apt's index (last
    `apt-get update`). Runs in the agent's own unit as `nexus-agent` (no sudo,
    no task).
  - `package.plan {operation: install|remove, package}`: the simulation
    (`apt-get -s`) of the very step the install/remove task runs — version,
    origins, what is added or upgraded, what is removed (critical ones marked),
    download size and disk delta — and SAFE-APT's verdict on it (`refused`,
    `CRITICAL_REMOVAL`), computed by the same code as the task's. It runs as a
    new read-only transient task `pkg-plan` (privhelper, as root: the
    install/remove task's own context — apt applies phasing only as root,
    never from the agent's unit, so an install that also upgrades an installed,
    phased dependency is planned as the task will run it); `execution: "task"`.
    Only when the task cannot start, the agent computes it in its unit
    (`execution: "unit-fallback"`). Cost measured on Ubuntu 26.04 (systemd
    container): +0.1 to 0.35 s over the in-unit path (`systemd-run` ≈ 50 ms);
    the rest is apt's own simulation, identical on both paths. A plan's files
    (meta, log, output, result) are pruned after 24 h, not 30 days: a
    simulation has no audit value (the request is in the Nexus journal). The
    agent's "answer sent" markers of every task are now removed after 48 h
    (they were never removed).
- Backend: `GET /api/machines/:id/packages/search?q=` (every role:
  `package.search` is in `READ_ONLY_ACTIONS`) and
  `GET /api/machines/:id/packages/plan?operation=&package=` — OPERATOR or ADMIN
  only (the install's role: a plan starts a root task; READONLY → `403
  FORBIDDEN`, checked before anything else), one plan at a time per machine
  (`429 PLAN_RUNNING`), at most 10 plans per minute per user (`429
  PLAN_RATE_LIMITED` + `Retry-After`), in the backend's memory. A removal plan on a critical machine
  carries the backend's own refusal (`critical_refusal`, the isCritical check the
  task makes). Codes: machine offline `503 AGENT_NOT_CONNECTED`, agent without
  the action (before 0.6.0) `409 AGENT_UPDATE_REQUIRED` ("update the agent"), no
  apt `422 UNSUPPORTED`.
- Phasing never applies to installing an absent package (apt 3.2
  `depcache.cc` `PhasingApplied`: not installed → not phased): an absent
  package's candidate is what an install takes.
- Tested on the real outputs of Ubuntu 24.04, Ubuntu 26.04 and Debian 12
  (`agent/internal/pkgsearch/testdata`).

### CI — the version commit's master pipeline no longer turns red (ASSEMBLE-PENDING)
- On `master`, the pipeline of a version commit wants the new agent as soon as
  its tag exists, but that agent is published and signed only later
  (`nexus-release.sh`): `assemble-backend` failed with "nexus-agent/0.5.0/SHA256SUMS
  not in the Package Registry (HTTP 404)". On a branch pipeline, when neither
  signature (`.minisig`) of that agent version is in the Package Registry — the
  binaries published meanwhile by the tag pipeline's `release-build` or not —
  the job now exits with the reserved code 3 — allowed: orange job, green
  pipeline — and says the assembly will be done through `nexus-release.sh`. Any
  other case stays a red failure (tag pipeline, one signature only, bad
  signature, `SHA256SUMS` missing next to the signatures, registry refused or
  unreachable); every other failure of the job is exit 1.
- `deploy-prod` refuses, before anything reaches the server, when
  `backend-signed:<key>` is not in the registry (none when `assemble-backend`
  exited 3).
- `fetch_signed_agent` reported an unreachable Package Registry as "HTTP 000000":
  now "HTTP 000".

### Release — the published images must be pullable without credentials (GHCR-CHECK)
- `publish-ghcr` now pulls each release image the way an install does,
  anonymously: `GET /v2/<image>/manifests/<version>` (OCI manifest, OCI index,
  Docker v2) must answer 200 for every image of `docker-compose.release.yml`,
  after the pushes and before the GitHub Release. Otherwise the job fails:
  "private or missing image: make the package public on GitHub" — re-run once
  it is public (images kept, the Release completed). Found with v0.5.0: the
  frontend package on ghcr.io was private (UNAUTHORIZED for an anonymous
  pull), the backend public.
- The job also refuses, before any push, a `docker-compose.release.yml` whose
  default images are not the ones it publishes.
- `docker-compose.release.yml`: the `NEXUS_VERSION` hint no longer cites a stale
  example version ("e.g. 0.3.0"): it is the version of the GitHub Release the
  file comes from.

### Interface — one version shown: the server's (VERSION-BADGE)
- The "V2" badge next to the logo is gone: a leftover of the "Nexus v2"
  rework, hard-coded since the first commit, it was neither the Nexus version
  nor the agent protocol. The one version the interface shows is the
  server's (`/api/version`, NEXUS_VERSION), at the bottom of the sidebar.
- The agent protocol appears only where it means something, labelled
  "protocol v2": on the machine page next to the agent version (connected
  agent — the server refuses any other protocol) and in the documentation's
  security section. It leaves the sidebar version's tooltip.

### Task journals — progress rewritten in place shown as a terminal shows it (JOURNAL-CR)
- dpkg rewrites "(Reading database ... N%" in place with carriage returns; the
  journal window showed all twenty intermediate states run together on one
  line. It now shows what a terminal shows — the text after the last carriage
  return: "(Reading database ... 11875 files and directories currently
  installed.)". Display only: the stored log, the line count and the line
  offsets do not change, and journals recorded before benefit too.
- The simulation of apt's plan before an install, a removal or a repair
  (SAFE-APT, UPD-2d) has its own heading, "Checking apt's plan…", instead of
  the generic "Running…".

## [0.5.0] - 2026-12-11

Agent release: the Lynis audit and the update list run as transient tasks,
apt diagnosis and repair, restart of the services left on old libraries,
protections against lock-out and against apt removing what the system needs,
numbered task journals; security posture (findings, acceptances, fleet view,
scheduled audits in local time). **New agent version (0.5.0).**

### Upgrading from 0.4.0 — read first
- **Agents: updating the agent is enough** ("Update the agent", or the bulk
  action). `install-agent.sh` — and so the sudoers it writes — has not changed
  since 0.4.0: the new tasks go through the existing `privhelper *` line, no
  re-run is needed and no new "Redeploy required" badge appears. A host that
  still shows that badge was not refreshed for 0.4.0: see UPGRADING.md,
  "4. The agents". Upgrade the agents after the new server is validated (an
  agent never goes back to an older version by itself).
- **Database:** five migrations, applied by the backend at start (findings
  and acceptances, audit schedules, audit execution mode, schedule time zone,
  needrestart state). Back up first (UPGRADING.md, "1. Back up"); a migration
  is never undone.
- **The hardening index may drop at the first audit with agent 0.5.0.** Lynis
  now runs outside the agent's sandbox and sees more (measured: 59 instead of
  61 on the same host). That audit starts a new reference: it is not compared
  with the previous one and raises no index-drop or new-warning alert.
- **Fewer "pending" updates.** Phased updates (Ubuntu's progressive rollout)
  and held packages are counted as deferred, not pending: a machine that
  showed 15 updates may now show 11, plus 4 deferred with their reason
  (phased N %, held, kept back). The `UPDATES_AVAILABLE` alert
  follows the new count. If the list check cannot run as a task, its fallback
  cannot see phasing and the Updates panel says so.
- **Actions refused that were accepted before** (agent 0.5.0, on every machine,
  critical or not) — do them by hand on the host if you really mean it:
  - ANTI-LOCKOUT: stopping, restarting, reloading or disabling SSH or the
    agent in any form (`ssh.socket`, `ssh@….service`…); stopping or disabling
    `systemd-networkd`, `networking`, `NetworkManager`; any target, slice,
    mount, swap, scope or device unit (services, timers, sockets and paths
    only); any systemctl verb but start, stop, restart, reload, enable,
    disable (`mask`, `kill`, `isolate`…).
  - SAFE-APT: an install or removal whose apt plan would remove a critical
    package along the way (e.g. removing `openssh-client` takes
    `openssh-server` with it) → `CRITICAL_REMOVAL`; removing openssh-server,
    systemd, systemd-sysv, sudo, apt, dpkg, libc6, init, linux-image-generic
    or the running kernel even when asked; apt's essential-package warning; a failed simulation stops before
    any change → `SIMULATION_FAILED`.
  - Restarting services after an update: SSH, the agent, the system's own
    components, networking, container runtimes and graphical sessions are
    never restarted by Nexus — a machine reboot is proposed instead. The
    restart needs `needrestart` on the host (`NEEDRESTART_MISSING` otherwise).
- `MIN_AGENT_VERSION` stays `0.0.0`: agents 0.4.0 keep working with this
  server, without the new features (previous findings sheet, no restart
  button, no reboot reasons).

### Task journals — numbered lines, no duplicate after an agent restart (NUM-LOG, agent)

- The agent sends each line of a task's journal with its byte offset in the
  task's log (`offset`); the lines it makes up (Lynis heartbeat, "Done.") carry
  none. The backend ignores an offset it already has: after an agent restart,
  the replayed log is never stored nor shown twice — even when the first run
  had a heartbeat line in between, which made UPD-2a's comparison take the
  replay for new output and duplicate it.
- Agents before 0.5.0 (no offset) keep UPD-2a's comparison.
- After a backend restart in the middle of a task, the lines it lost stay
  lost: the agent's replay never appends them out of order.
- Tested: every line a command writes follows its own `[nexus-task] run:`
  marker in the journal (every task type, fake binaries), and the offsets of a
  real task's log are the same when it is read again.

### Security — SSH can no longer be stopped through the agent, whatever the unit (ANTI-LOCKOUT, agent)

- The agent's service helper (`privhelper svc`) refused stop / restart /
  reload / disable of `ssh`, `sshd` and `nexus-agent` only as `.service`:
  `ssh.socket` — how Ubuntu 22.10+ serves SSH — and `ssh@….service`
  connection instances got through, so stopping or disabling SSH could lock
  the administrators out. The rule now compares the unit's base name (type
  suffix `.service` / `.socket` / `.target` / `.path` / `.timer` and
  `@instance` dropped), on every machine, critical or not. Starting or
  enabling them stays allowed.
- The helper accepts six verbs only — start, stop, restart, reload, enable,
  disable: `mask`, `kill`, `isolate` and every other systemctl verb are
  refused, for any unit.
- The network stays up: `systemd-networkd`, `networking` and `NetworkManager`
  are never stopped nor disabled, on every machine (restart and reload stay
  allowed).
- Only services, timers, sockets and paths are managed: a target (`start
  rescue.target`, `poweroff.target`), a slice (`stop system.slice` stops every
  service, SSH included), a mount, a swap, a scope or a device is refused for
  every verb.

### Packages — apt's plan checked before any install or removal (SAFE-APT, agent)

- Every `apt-get install` / `apt-get remove` a task runs (package install and
  removal, the node exporter, Fluent Bit, fail2ban and unattended-upgrades
  installers) is simulated first (`apt-get -s`, same arguments). Nothing runs
  when the plan would remove a critical package:
  - removed along the way (a conflict, a package depending on the one
    removed): always refused — e.g. removing `openssh-client` would also
    remove `openssh-server`;
  - asked for explicitly: refused for what the system needs (openssh-server,
    systemd, sudo, apt, dpkg, libc6, init, the running kernel…); the service
    packages (docker, nginx, postgresql) stay removable, refused by the backend
    on a critical machine as before;
  - apt's "essential packages will be removed" warning: always refused.
- A failed simulation stops the task before anything changes.
- An install whose simulation removes nothing runs with `--no-remove`: if the
  plan changed in between and would now remove a package, apt stops ("Packages
  need to be removed but remove is disabled") and nothing is changed.
- New outcomes `CRITICAL_REMOVAL` and `SIMULATION_FAILED` (Packages tab
  messages; the tool installers' task error code).

### Updates — restart the services still running old code, reboot proposed (UPD-2e, agent)

- After an update (or an apt repair), the agent keeps needrestart's scan
  (`needrestart -b -r l`, valid for the current boot only) and sends it with
  every heartbeat. The Updates panel lists the services still running old
  libraries and restarts them on request (confirmation listing the units;
  OPERATOR): a `svc-restart` transient task, `systemctl restart` one unit at a
  time, through privhelper — no new sudoers line.
- Some services are never restarted by Nexus — SSH and the Nexus agent, the
  system's own components (dbus, systemd-*, sessions, getty), networking,
  container runtimes, graphical sessions: they are shown with the reason and
  a machine reboot is proposed instead (the page's usual REBOOT confirmation).
  The agent, the privhelper (which re-reads needrestart at run time and skips
  a unit it no longer lists) and the backend each check the list.
- A critical machine: its critical services are not sent (shown, "do it by
  hand") and the backend refuses them (`CRITICAL_PROTECTED`); the reboot stays
  blocked.
- `Machine.rebootRequired` is now written from the heartbeat (it never was),
  with its reasons: `system` (`/var/run/reboot-required`), `kernel` (a newer
  kernel is installed), `services` (deferred services). An agent before 0.5.0
  reports only the file; its update result's needrestart list is shown as
  before, without the restart button.
- Migration `20261211060000_needrestart_state`: `Machine.needRestart` (JSON)
  and `Machine.rebootReasons`.

### Updates — the list check no longer runs `apt` (APT-STABLE, agent)

- `apt list --upgradable` is gone: apt itself warns its CLI is not stable for
  scripts. The list now comes from `apt-get -s upgrade` (new versions and
  origins in the `Inst` lines), `dpkg-query -W` (installed versions) and
  `apt-cache policy` (candidate, origin and phasing of the deferred and held
  packages). Same list as before — proven on the real outputs of Ubuntu 24.04,
  Ubuntu 26.04 (apt 3.2) and Debian 12, compared with `apt list` on the same
  machines.
- When the simulation fails (e.g. broken dependencies), the list is still
  complete: `apt-cache policy` of every installed package; nothing is marked
  deferred but the held packages, and the panel says the simulation failed.
- Limit: where the list comes from `apt-cache policy` (that fallback, and a
  held package apt does not name), "an update" means a candidate version
  different from the installed one — there is no Debian version comparison,
  so a candidate OLDER than the installed version (unusual pinning) would be
  shown as an update.

### Updates — apt diagnosis and repair from the Updates panel (UPD-2d, agent)

- **Diagnose** (read-only, any role): held apt/dpkg locks with the process
  holding them, half-installed or half-configured packages (`dpkg --audit`),
  broken dependencies (`apt-get check`) and what `apt-get -f install` would
  install or remove. Highlighted after a failed update.
- **Repair** (operator, behind a confirmation): *finish configuring*
  (`dpkg --configure -a`), *fix dependencies* (`apt-get -f install`) and
  *refresh the index* (`apt-get update`). After a repair the list is checked
  again and the diagnosis re-run.
- Safety, enforced by the agent on every machine: Nexus **never removes an
  apt/dpkg lock** — with a lock held every repair is refused and the holder
  named; *fix dependencies* is **simulated first** and refused if it would
  remove a critical package (the critical-machine list plus `dpkg`, `libc6`,
  the init system and the running kernel) or an essential one; with no
  removal in the plan it runs with `--no-remove`. The confirmation sends the
  exact list of packages it showed: the agent simulates again just before
  running and refuses (`PLAN_CHANGED`) if the plan now removes anything not in
  that list — the diagnosis then runs again to show the new plan.
- Both run as transient tasks through the agent's helper: no new sudoers line.

### Updates — the list check runs like the update, and says why a package waits (UPD-2c, agent)

- The update list is now checked by a transient task (`apt-check`, 10 min
  limit) run as root through the agent's privileged helper, in the same
  environment as the update itself: phasing and holds are seen exactly as
  `apt-get upgrade` sees them. If the task cannot start (sudoers older than the
  agent), the agent checks from its own sandbox — where apt does not apply
  phasing: the answer is marked `unit-fallback` and the panel warns that
  phased updates may show as installable.
- Checked against real apt output of Ubuntu 24.04, Ubuntu 26.04 (apt 3.2) and
  Debian 12 (no phasing).
- Each deferred update says why: **phased N %** (Ubuntu's progressive
  rollout), **held** (`apt-mark hold`) or **kept back** (needs packages added
  or removed). The Updates panel shows it on the package and sums it up
  ("2 deferred updates (1 phased, 1 held)").
- A failed apt simulation is no longer silent: the check says so, and the
  panel warns that deferred updates cannot be told apart (only held packages
  are still set apart).
- Every command the agent and its helper run uses the `C.UTF-8` locale,
  whatever the machine's language: apt, ufw, dpkg… output is no longer
  misread on a non-English host. Exception: a script run by "Run script"
  keeps the machine's own locale (`/etc/locale.conf`, else
  `/etc/default/locale`).
- `system.health_summary` no longer counts updates, and the
  `system.updates_available` action is removed: the one count is the last
  list check's (UPD-2b).
- The check's task now expires after 15 min (was 3), the panel waits 16 min.

### Security — the schedule editor: hour, minute and time zone (LYNIS-UX-6b)

- The audit schedule editor now sets the day, the hour, the minute (by
  quarter-hours) and the time zone — your browser's by default, any IANA zone
  can be chosen. The schedule is saved as such and keeps that local time all
  year round; it is always shown with its zone, and its next run in that zone.
- A schedule saved before this version is in UTC: it is flagged "Old schedule
  in UTC — Edit to switch to your time zone". The editor then proposes it in
  your zone at the same moment (e.g. Sunday 23:00 UTC → Monday 00:00
  Europe/Paris); nothing changes until you save.
- The schedule rules (tooltip) are up to date: schedules are checked every
  minute, a missed audit is caught up once within 12 hours, and what happens
  on the nights the clocks change.
- "List checked on …" no longer shows seconds.
- "Last signal" is now "Last activity" (machine page, machine card,
  enrollment): since WS-ORDER, any message from the agent counts, not only
  its heartbeat.

### Agents — each connection's messages handled in their order (WS-ORDER)

- The backend now handles the messages of one agent connection one after the
  other, in their arrival order (connections of different machines still run
  in parallel). Before, each message went through the database on its own
  and a later one could finish first: an update's journal could show apt's
  output before the step it belongs to, and the last lines of a task sent
  just before its result could be dropped. No agent change is needed.
- Guards: a message still running after 30 s no longer holds the
  connection's next messages (logged); a connection whose queue fills up is
  first slowed down (reading paused, never more than 10 s at a time, so the
  keepalive ping is still answered), then closed and logged past 1,000
  messages or 32 MiB — never a silent drop.
- A machine whose messages wait in that queue (a heartbeat behind a burst of
  update lines) no longer risks being marked offline: any data received on
  its established session counts as a sign of life (written at most every
  15 s; it never brings an offline machine back — only a heartbeat does).

### Updates & audit — the journal is a centred window again (TASKLOG-MODAL)

- The live journal of a system update and of a Lynis audit opens again as a
  centred window (it was a side panel since UPD-2a), on a desktop as on a
  phone. Everything else stays: it can be closed at any time, the task goes
  on, and "View log" / "Audit running…" reopens it with the lines received
  meanwhile.
- Its heading says the step the task is at — "Updating the package index…",
  "Installing packages…", "Lynis audit running…", then "Done" or "Failed" —
  read from the agent's step markers, instead of apt's last raw line. The
  Updates tab's progress bar shows the same step.

### Security — scheduled audits keep their local time (LYNIS-UX-6a, backend)

- A schedule is now a local time (hour **and minute**) in an IANA time zone:
  "Friday 11:00 Europe/Paris" entered in December runs at 11:00 Paris in April
  too. It used to be stored in UTC and moved to 12:00 with summer time. The
  next run times are computed by [croner](https://github.com/hexagon/croner)
  (11.0.1, MIT, no dependency). Daylight saving nights: a time that does not
  exist (02:30 when clocks go forward) runs at 03:00; a time that happens
  twice runs once.
- Existing schedules are migrated as is (time zone `UTC`, minute 0): exactly
  the same runs as before. The editor that picks a time zone comes with the
  next change (UX-6b); until then it keeps saving in UTC.
- Due audits are checked every minute (was every 5 minutes): a machine's own
  schedule starts at the minute asked; a group's machines are spread over the
  hour that follows.
- A slot missed (Nexus stopped, machine offline) is caught up within 12 hours,
  one audit only; later than that, the next slot. Saving a schedule never
  starts an audit for a time already passed today.
- A scheduled slot can never start two audits on a machine, even with two
  backends running.
- Migration `20261211050000_audit_schedule_timezone`: `minute`, `timeZone`,
  `nextRunAt` on schedules; `scheduledSlot` (unique per machine) on tasks.

### Updates — one count everywhere (UPD-2b)

- The machine page's banner and Attention panel, the machines list (new badge)
  and the Updates tab show the SAME number: the updates apt would install now,
  from the last list check, with its date. Deferred updates (phased or held)
  are shown apart ("15 deferred") and no longer counted — a machine whose 15
  pending packages are all phased no longer shows "15 updates".
- The number refreshes as soon as a check ends — after an update, "Check
  again", or a scheduled check — without reloading the page.
- `UPDATES_AVAILABLE` alerts use that count (deferred updates no longer fire
  them). They used to poll the agent's raw `apt list` every 5 min; they are now
  evaluated after each check, and Nexus re-checks the list of a machine a rule
  targets when it is older than 24 h (at most 3 machines per 5-minute sweep,
  skipped when apt is busy). A machine never checked keeps its alert state.
- The raw update count of the agent's health summary is no longer used (the
  agent keeps sending it until its next version).

### Fixed — theme colours

- Icons, buttons and the security trend chart that used `--nx-accent` (defined
  by no theme) were drawn without colour: they now use the theme's primary
  colour, in every theme. The "Run an audit" button's text now uses
  `--nx-primary-text` (it read the undefined `--nx-primary-foreground`). A test
  checks that every `var(--nx-…)` used by the frontend is defined in each theme.

### Security tab — scheduling and the audit in the background (LYNIS-UX-5)

- "Schedule…" sits next to "Run an audit"; the line below gives the schedule,
  its next run and "Edit"; its rules are in a tooltip. The schedule editor
  opens in a dialog (the separate card at the bottom of the tab is gone). The
  Lynis version, the last detection and "Check again" move to the card's
  footer. Times in this header are shown without seconds.
- A machine's own schedule now runs at the exact time asked ("next on …");
  only a group schedule spreads its machines over the following hour ("next
  around …"), each machine always at the same minute. No migration: existing
  machine schedules simply stop being shifted by up to 59 minutes.
- The audit's drawer can be closed at any time: the audit goes on, the tab
  shows "Audit running…", which reopens the drawer with the journal so far. A
  result received while it is closed refreshes the tab (with a notice); a
  failure stays behind the indicator. An audit found running when the tab
  opens is followed the same way (indicator, no drawer forced open).

### Updates — the journal and the list re-check (UPD-2a)

- After a successful update, the re-check of the list no longer disappears
  silently: when it cannot start (apt busy, refused, update task not closed)
  the Updates panel says so — the list shown predates the update — and the
  backend logs it. It starts only once the update's task is closed, and never
  twice for one update (a duplicate answer from an agent that restarted).
- The update journal no longer repeats itself: an agent that restarts during
  an update replays its log from the start; those lines (and a "Done." after
  the end) are neither stored nor shown again. The panel also ignores another
  request's lines.
- One live-journal drawer for the system update and the Lynis audit. The
  update's opens as soon as it starts; it can be closed at any time (the update
  goes on) and reopened with "View the log", with every line so far.

### Supervision — `/health` on the web address

- `https://<your Nexus>/health` (same address as the web interface) returns
  the backend's health check as JSON: `200`, or `503` when the database is
  unreachable; still no version. A stopped backend answers `502`/`504` within
  a few seconds. Any other `/health…` path (`/health/`, `/healthz`, `/HEALTH`…)
  answers `404` instead of the web interface's page; so does `/nginx-health`
  over https (it is the container's own healthcheck, on port 80 inside the
  container). Documented in the README ("Supervision — health check URL").

### Security — critical-machine protection on every path (SEC-CRIT)
- The removal of a critical package on a critical machine was NOT refused when
  it went through the package task route or bulk dispatch: the check read
  `params.name`, those paths send `params.packages[]`. The check now reads the
  whole list (a list or a string, as the agent accepts, plus the legacy `name`)
  and refuses if ONE package is critical — read as apt reads a name: `:arch`,
  `=version`, `/release`, a trailing `-`, and an unanchored regular expression
  (apt 2.8 removes openssh-server AND openssh-client for `remove ssh.`).
- The refusal now happens before any task is recorded (no RUNNING task, no apt
  lock taken) on the task and apt-locked paths; `dispatchAction` still checks
  (defence in depth). HTTP 400 with the stable code `CRITICAL_PROTECTED`.
- Critical services are matched on the unit systemd acts on: `ssh.socket`,
  `postgresql@16-main.service`, `docker.socket`… are refused like `ssh`,
  `postgresql`, `docker`.
- Every task-backed or bulk action declares its protection
  (`CRITICAL_RULES`, `machine-protection.ts`); a new task type without a
  declaration fails the tests.
- Residual risk, not covered: apt may remove a critical package INDIRECTLY
  (removing a library it depends on, or installing a conflicting package —
  `apt-get install docker.io` removes docker-ce). Closing it needs an agent-side
  simulation (`apt-get -s`) before the removal or install.

### Changed — Lynis audit from the agent's raw report, outside its sandbox (LYNIS-AGENT)
- New agent version (ships in v0.5.0 with GO-2). The audit answer carries the
  raw lines of `lynis-report.dat` for a fixed list of keys (findings, details,
  vulnerable packages, hardening index, Lynis version, dates, OS name, test
  lists, exception/manual events, firewall state) — never the host inventory
  (hostname, installed packages, network data…). The agent no longer interprets
  them: the backend derives the summary (`expandAuditData`). Agents up to 0.4.0
  are still understood, with the previous (degraded) findings sheet.
- Lynis now runs as a transient task (`lynis-audit`), and the listening ports
  as another (`listening-ports`, `ss -Htlnp`): no argument at all, fixed
  binaries, re-attached after an agent restart, logged like the apt tasks. If
  the task cannot start, the agent falls back to the previous path and says so
  (`execution`). Measured on the same systemd host (Lynis 3.0.9, Ubuntu 24.04,
  two runs per path, identical within each path): same 235 tests run, same
  218 skipped, same warning; the task path sees **two more suggestions**
  (FILE-6310: /home and /tmp on separate partitions — the sandbox hid the
  mounts), hardening index **59 instead of 61**. The index of a machine may
  therefore drop by a few points at the first audit with this agent: the
  previous one was slightly optimistic.
- The firewall assistant shows the process behind each listening port
  (`sshd`, `systemd-resolve`…) instead of `?`.
- "Harden SSH" offers four explicit options, unchecked by default:
  `MaxAuthTries 3`, `AllowTcpForwarding no`, `AllowAgentForwarding no`,
  `MaxSessions` (1–10). Nexus's defaults do not change. The preview shows the
  exact drop-in for the chosen options; the agent refuses any unknown option or
  wrong type. On the Lynis sheet these settings read "deliberate gap" with the
  reason, and point to the option.
- sysctl hardening adds `fs.protected_fifos = 2`, `kernel.sysrq = 0` and
  `kernel.unprivileged_bpf_disabled = 1` (the last one cannot be undone
  without a reboot — said in the preview).
- Each audit records how Lynis ran: transient task, fallback inside the
  agent's sandbox, or an agent up to 0.4.0 (migration: every existing audit =
  the latter). A fallback audit is flagged on the Security tab and the sheet
  ("possibly skewed"), never raises an index-drop or new-warning alert, and is
  never used as a comparison baseline: the next audit is compared with the
  last clean one. When the mode changes between two audits (the first audit
  with this agent), nothing is compared or alerted on ("new audit method:
  difference not compared") and that audit becomes the new baseline — same
  rule for the alerts, the sheet, the trend and the fleet view's Δ.
- Known limit: when the method changes, a real degradation at the same time is
  not reported that once (it is detected at the next audit;
  HARDENING_INDEX_BELOW stays active).
- IP forwarding (KRNL-6000) is marked "not applicable" automatically when
  Docker is present on the machine — a normal acceptance by "Nexus
  (automatic)", audited, created once and never put back after an operator
  revokes it. `kernel.modules_disabled` gets a "Mark not applicable…" button
  with a prefilled reason.

### Security — agent built with Go 1.26.12 (GO-2)
- `govulncheck` found three Go standard-library vulnerabilities reachable from
  the agent's code, fixed in Go 1.26.12: GO-2026-7049 (HTTPS proxy HTTP/2
  connection pooled under the target authority), GO-2026-7051 (excessive CPU in
  IDNA processing), GO-2026-7052 (excessive CPU in ReverseProxy with many
  trailers), all in `net/http`. The agent is now built with Go 1.26.12
  (`toolchain go1.26.12`, `golang:1.26.12-alpine` pinned by digest in
  agent/Dockerfile, the CI jobs and the reproducible-build docs; official
  archive sha256 checked against go.dev): 0 reachable vulnerabilities, build
  still reproducible (same sha256 twice, amd64 and arm64).
- Exception to the 14-day maturity rule: Go 1.26.12 was released on
  2026-12-08. The rule targets third-party dependencies; this is the official
  Go toolchain, in a release made of security fixes only.
- The agent version moves (`agent/go.mod` changed); no dedicated release: it
  ships with the next one.

### Added
- Lynis findings, one card per test with its settings inside (LYNIS-UX-1):
  category, link to the CISOfy control page, a short explanation for the
  common ones, and what Nexus does about each setting — fixed by a Nexus
  remediation (the button brings its row into view; it is still applied from
  there, with its preview and confirmation), set to another value (sshd
  `MaxAuthTries`: Nexus 4, Lynis 3), deliberately never changed (root login
  over SSH, `kernel.modules_disabled`, IP forwarding, `rp_filter`), or not
  covered. Sorted by stated rules: fixable in one click, high impact (Lynis
  warning, vulnerable packages, reboot required, no firewall, root allowed over
  SSH), the rest (folded). PKGS-7392 opens the Updates tab and lists the
  vulnerable packages; KRNL-5830 offers the machine's reboot.
- The Lynis version is shown as "distribution package" (or its path), with a
  sober note when CISOfy has a newer release; Lynis' own "this release is old"
  line is no longer listed as a finding of the machine.
- Backend: `GET /api/machines/:id/security/findings` — the last successful
  audit's findings, normalized once (`services/lynis-findings.ts`). It already
  reads the raw report lines (`report_lines`: detail, solution, `details[]`
  settings, vulnerable packages) that the next agent version will send; with
  current agents, Lynis' repeated lines (SSH-7408 ×10) become one finding.
- Each audit keeps its findings (LYNIS-UX-2), so the Security tab says what
  changed since the previous audit: new findings are marked, resolved ones can
  be listed. When one of the two audits came from an agent without per-setting
  detail, the comparison is by test only, and says so.
- A finding can be accepted on a machine — "risk accepted" or "not
  applicable" (e.g. FILE-6310 on a VM) — for one setting or the whole test,
  with a required reason (OPERATOR / ADMIN). Accepted findings leave the
  priorities and are listed apart, with who, when and why; revoking is one
  click. Both acts are in the audit log (`FINDING_ACCEPTED`,
  `FINDING_REVOKED`). The Lynis report and the hardening index are unchanged.
- Migration `20261211010000_lynis_findings_acceptances` (new tables
  `SecurityFinding`, `FindingAcceptance`; no data rewritten). Findings are kept
  for the last 100 audits of each machine; older audits keep their score.
- Fleet security page (menu Analysis → Security, LYNIS-UX-3): one row per
  machine with the last audit's hardening index and its change since the
  previous audit, open warnings / suggestions (accepted findings excluded;
  Lynis' raw counts for an audit made before findings tracking), Lynis version
  and distribution, the last audit's date (flagged after 8 days, or never),
  sortable; then the open findings shared by several machines, warnings first.
  Each machine links to its Security tab (`/machines/:id?tab=security`).
  Read-only, from the database: no machine is queried
  (`GET /api/security/fleet`).
- Scheduled Lynis audits (LYNIS-UX-4): daily or weekly at an hour (UTC), per
  machine (Security tab, OPERATOR) or per group (fleet Security page, ADMIN);
  a machine's own schedule replaces its groups' (disabled = none). Each machine
  starts at a fixed minute within the hour, only when online, never while
  another audit runs, not when Lynis is known to be absent, at most 3 per
  5-minute pass; a failed audit is not retried before the next slot. The fleet
  page shows each machine's schedule.
- Audit schedules are entered and shown in the browser's local time, with the
  UTC equivalent in small (`services/schedule-time.ts`); they are still stored
  in UTC. The local time is computed at the slot's next occurrence, so after a
  daylight saving change it shows the real (shifted) local hour; zones with a
  half-hour offset get the local times the 24 UTC hours fall on.
- Two alert conditions, evaluated after each audit: `HARDENING_INDEX_DROP`
  (the index lost at least N points since the previous audit, default 5) and
  `NEW_LYNIS_WARNING` (a Lynis warning the previous audit did not have,
  accepted findings excluded). Migration
  `20261211020000_lynis_audit_schedules`.

### Fixed
- Posture, health and certificate alerts no longer flap: each heartbeat used to
  "resolve" every alert rule that is not a metric (CPU, memory, disk, load),
  which its own evaluator then fired again. Each type is now resolved only by
  its own evaluator.
- A screen that was left no longer receives live events: a WebSocket closing
  late (page change, re-render) could reconnect on its own and keep feeding the
  screen that left, which reported a task's outcome a second time.
- Installer screens and the Packages tab show the outcome of their task that
  finished while you were away (once per browser tab, within the hour), with
  the time it finished.

### Removed
- Agent: the synchronous `privhelper pkg` operation (no caller since apt runs
  only as a transient task). No sudoers change: it went through the existing
  `privhelper *` line.

## [0.4.0] - 2026-12-10

Reliability release (BUGS-R0): long agent tasks (updates, package installs,
installers, Lynis) are followed from start to end and report their real
outcome; apt runs outside the agent's sandbox. **New agent version (0.4.0).**
**Operator action, once per machine, after upgrading the agent:** re-run
`install-agent.sh` without `--enrollment-token` (sudoers refresh), adding
`--allow-remote-script` on the hosts that run remote scripts — see
UPGRADING.md, "4. The agents".

### Fixed — the agent version of BUGS-R0 (2d + 3b): apt outside the agent's sandbox, real outcomes
**Operator action, once:** re-run `install-agent.sh` on each machine (without
`--enrollment-token`) after upgrading the agent — the sudoers changes of
INSTALL-4c and of this version are picked up together. Until then the agent
reports `SUDOERS_OUTDATED` where a refreshed sudoers is needed (Lynis); the
transient tasks themselves only need the existing `privhelper *` line.
**Remote scripts are refused** until `/etc/nexus/allow-remote-script` exists:
on the hosts that run them, re-run `install-agent.sh` with
`--allow-remote-script`, or create the file as root:
`install -m 0644 -o root -g root /dev/null /etc/nexus/allow-remote-script`
(see UPGRADING.md, "4. The agents").
- **Transient tasks (BUG 3).** The system update, package install / remove,
  the specialized installers (node exporter, Fluent Bit, fail2ban,
  unattended-upgrades), the node exporter removal, `sysctl -p` of the hardening files and `script.execute`
  run as a systemd transient unit `nexus-task-<request_id>`
  (`privhelper task`, strict validation, fixed `systemd-run` argv), outside the
  agent's mount namespace and cgroup: dpkg no longer fails with
  `Invalid cross-device link` (base-files), `sysctl -p` no longer hits a
  read-only `/proc/sys`, and restarting the agent no longer kills dpkg — the
  agent re-attaches to the running task and answers. apt runs with
  `DEBIAN_FRONTEND=noninteractive`, `LC_ALL=C`, `--force-confdef/confold`,
  `NEEDRESTART_MODE=l`; output in `/var/log/nexus/tasks/<request_id>.log`.
- **After an update:** the services needrestart lists are shown (Nexus does not
  restart them); after a dpkg failure, the packages `dpkg --audit` reports.
- **Real outcomes.** A failed action answers `success:false` with its data
  (apt failed → failure, no longer `success:true` + `data.success:false`);
  every progress line carries its request id; the agent logs every failure.
  The backend still understands agent 0.3.0 until the fleet is upgraded.
- **Lynis:** limit 20 min (was 5), a sign of life every 15 s, one audit at a
  time in the agent; "audit already running" (`AUDIT_RUNNING`) and "stale
  sudoers" (`SUDOERS_OUTDATED`) are told apart.
- The sudoers hash is computed by the agent at startup then every 6 h (no
  longer by every `privhelper` call).
- **Tool inventory:** the agent declares which tools are installed (Lynis,
  fail2ban, node exporter, unattended-upgrades, Fluent Bit, needrestart) with
  their version, at startup then on change; the known state (`MachineTool`)
  is fed with it.
- **apt lock for the specialized installers and the node exporter removal**
  (`TOOL_INSTALL` task): refused with `409 TASK_RUNNING` during an update, a
  check or an install, also in bulk (machine skipped with the reason). The node
  exporter removal is a `pkg-remove` transient task too.
- Task limits: update 2 h, install / remove / installers 30 min (systemd
  `RuntimeMaxSec`); the backend's task expiry follows (+5 min).
- **Sudoers:** removed `apt-get upgrade -y -q`,
  `unattended-upgrades --minimal_upgrade_steps`, the two `sysctl -p` lines and
  the opt-in `/bin/bash nexus-script-*.sh` line (sudo-rs refused it): the
  script opt-in is now a root-owned marker `/etc/nexus/allow-remote-script`,
  and the privhelper re-verifies the script's signature as root.

### Fixed — the installer screens follow their task (BUGS-R0 3b, UI)
- fail2ban, automatic updates (Security tab), Fluent Bit (Log shipping) and
  the node exporter install / removal no longer wait on a 1–3 min HTTP
  request: an apt install that took longer showed a timeout while it went on.
  The screen now follows the task to the agent's real answer, shows its last
  output line, and finds it again when you come back to the tab. Another apt
  task running on the machine is named in the message.

### Fixed — Keycloak sessions no longer reload the page and lose it (BUGS-R0 1a/1b)
- A failed token refresh (Wi-Fi blip, laptop waking up, Keycloak restarting) no
  longer redirects to Keycloak: it is retried at the next tick, when the tab
  becomes visible again or when the browser is back online. Only a refresh
  **refused** by Keycloak (session over) signs in again.
- A 401 from the API with Keycloak now forces one token refresh and retries the
  call once — it no longer ends the SSO session (`kc.logout()`).
- Tabs coordinate: one tab refreshes at a time (Web Locks), the others adopt its
  tokens (BroadcastChannel) — one refresh for all tabs, none spending a refresh
  token another tab already rotated. A frozen or stuck tab never blocks the
  others (bounded waits).
- The current page is kept across every sign-in round trip: F5, sign-in again
  after an expired session, local sign-in after a 401 — no more landing on the
  dashboard.
- The sign-in screen is never silent: if authentication has not completed after
  a few seconds, a valid Keycloak session is taken over, otherwise the page is
  reloaded once, then a clear message with a "Sign in again" button is shown.

### Fixed — package install / remove are followed tasks (BUGS-R0 2c)
- `package.install` / `package.remove` run as `PACKAGE_INSTALL` /
  `PACKAGE_REMOVE` tasks under the `apt` lock (new routes `POST
  /api/machines/:id/packages/{install,remove}` with `{"packages": [...]}`,
  names validated, nothing else passed to the agent). An install during a
  system update, a check or another install is refused (`409 TASK_RUNNING`,
  with the running task). The generic action routes refuse both actions.
- The outcome is apt's REAL one: before, the Packages tab said "installed"
  whenever the agent answered, even when apt had failed (agent 0.3.0 reports
  it in `data.success`). Failures are classified (apt locked, package not
  found, failed) and shown with apt's last line.
- The Packages tab finds a running install / removal again when it comes back
  ("Installing nginx… it goes on if you leave the tab").
- The Security tab's "Install Lynis" goes through the same tasks (its index
  refresh is a `PACKAGE_CHECK` task, which also refreshes the Updates list).
- Fleet install / removal: one task per machine (a machine busy with apt is
  skipped, with the reason). Fixed: the bulk dialog sent `name` where the
  agent expects `packages`, so a bulk install / removal always failed.
- `MachineTask.params` (migration `20261210160000_machine_task_params`): the
  validated params of a task (which packages).

### Fixed — the list of updates and the system update survive leaving the page (BUGS-R0 2c-2)
- The list of pending updates is kept (a `PACKAGE_CHECK` task, with the holds
  and its date): the Updates panel opens on it ("List checked on …") instead
  of an empty panel, and "Check again" starts a new check. Before, the list
  lived in the page only and vanished on a tab switch (BUG 4).
- The system update (`SYSTEM_UPDATE` / `SYSTEM_UPDATE_SECURITY`) is a task:
  coming back to the panel during an update follows it live (output so far,
  then the stream); its outcome and failure code (3a) are kept, and the last
  outcome is shown on opening when it is newer than the list. A successful
  update re-checks the list automatically.
- One apt task at a time per machine (check or update, `apt` lock): a second
  start answers `409 TASK_RUNNING` and the panel follows the running update.
- New routes `POST /api/machines/:id/updates/check` and `/updates/apply`
  (`{"security_only": true}` for security updates only). `system.package_list`,
  `system.update` and `system.update_security` are refused by the generic
  action routes (`409 ACTION_REQUIRES_TASK`).
- Fleet update: `/api/bulk/dispatch` starts ONE TASK PER MACHINE instead of
  sending the raw action; a machine already running an apt task is skipped,
  with the reason. The dashboard's "Update all" dialog goes through it, follows
  each machine, and can be closed at any time without stopping anything.

### Changed — task-managed actions only run through their own route; DB tests in CI (BUGS-R0 2c)
- The generic action routes (`/actions/sync`, `/actions`, `/actions/batch`)
  answer `409 ACTION_REQUIRES_TASK` with the route to use for an action that
  runs as a followed task (`security.audit` → `POST
  /api/machines/:id/security/audit`): it would otherwise run with no task (no
  lock, no live resume, no kept result). Nothing is sent to the agent.
- CI: `test-backend` has a throwaway PostgreSQL 16 service with the
  migrations applied; the MachineTask tests run there (a guard test fails the
  job if they would be skipped).

### Added — long tasks are followed from start to end: the Lynis audit (BUGS-R0 2c-1)
- New `MachineTask` table (migration `20261210140000_add_machine_task`): a long
  action on a machine, recorded with its request id BEFORE it is sent, then
  RUNNING → SUCCEEDED (full result kept) / FAILED (stable code) / EXPIRED (no
  answer by its deadline; a late answer still lands). One running task per
  machine and lock key (partial unique index); the 100 most recent finished
  tasks are kept per machine and kind. Read through `GET
  /api/machines/:id/tasks{,/current,/latest}?kind=`.
- The Lynis audit is the first such task:
  - leaving the Security tab no longer loses it: coming back reopens the
    dialog on the running audit, with its output so far, then live;
  - starting an audit while one is running (another page, another user)
    follows the running one instead (`409 TASK_RUNNING`);
  - the tab shows the last audit's FULL result (warnings and suggestions
    included) with its date, instead of a summary rebuilt from the history.

### Changed — the machine page no longer polls the agent (BUGS-R0 2e)
- The "Attention required" panel shows the health and certificate signals the
  backend last saw (new `GET /api/machines/:id/signals`, kept from every
  `system.health_summary` / `ssl.scan` answer, including the alert
  evaluators'), with the date they were obtained. It re-reads them every
  minute only while the browser tab is visible — no agent call. Before, each
  open page ran both actions on the agent every 60 s, even in a hidden tab.
- The agent is asked only when the backend knows nothing yet (after a backend
  restart: the signals are kept in memory) or when the user clicks "Reload".

### Added — the Security tab knows whether Lynis is installed (BUGS-R0 2b)
- The Security tab shows the right button for the known Lynis state: "Run the
  audit" with the Lynis version when it is installed, "Install Lynis"
  (operators, with confirmation, through `package.install`) when it is not —
  instead of starting an audit that can only fail. The date of the last
  detection is shown, with a "Check again" link.
- Nothing is sent to the agent at each visit: the state is kept in the
  database (new `MachineTool` table, migration `20261210120000_add_machine_tool`)
  and updated by audit results, by the "Lynis not installed" answer of an audit
  (Lynis removed by hand), by installs/removals through Nexus, and by "Check
  again" (reads `/usr/sbin/lynis`, `/usr/bin/lynis`, `/usr/local/bin/lynis`).
  A Lynis found only in `/usr/local/bin` is reported as not usable by the agent.
- Installing is harmless when Lynis was already installed by hand. When apt
  does not know the package, the index is refreshed once and the install
  retried.

### Fixed — the system update tells the truth (BUGS-R0 3a)
- A failed update (single machine or batch) no longer shows "Update done": the
  outcome now comes from the agent's final answer, not from the last progress
  line (sent even when apt fails). A failure of `apt-get update` no longer
  leaves the screen spinning forever.
- The failure is explained: apt locked by another process, package index
  unreachable, dpkg error, or the agent's sandbox refusing to replace a system
  file ("Invalid cross-device link", e.g. `base-files` — fixed in a coming agent
  version; meanwhile run the update over SSH). When dpkg is left half-configured,
  the panel shows what to run on the host (`sudo dpkg --configure -a`,
  `sudo apt-get -f install`).
- The audit log records a failed update as failed. No agent change.

### Fixed — the Lynis audit always shows the agent's real answer (BUGS-R0 2a)
- A failed audit (Lynis not installed, sudo refused, the agent's 5-minute
  limit, any other error) is now shown at once in the audit dialog with a
  translated message — instead of "Timed out" after 3 min 15. No agent change:
  the server recognizes the messages of agent 0.3.0.
- The dialog waits up to 6 minutes (beyond the agent's own limit, which
  always answers) and reacts only to its own audit, not to another user's
  audit on the same machine.

## [0.3.0] - 2026-12-04

First public release: images on ghcr.io, GitHub Release with the signed agent,
server installed with `install.sh` (README, "Quick start"). Versions 0.1.0 and
0.2.0 were internal and never published.

### Publication — two manual buttons on master, one way to publish each thing (PUBLISH-BUTTONS)
- **`publish-github`** (master): pushes the pipeline's commit as GitHub `master`
  and the tags it contains — fast-forward only, never `--force` (a diverged GitHub
  `master` or a tag published elsewhere fails the job, saying what to do); the
  token goes through `GIT_ASKPASS`, never a URL or a command line; the log lists
  tracked files that look sensitive (not blocking yet). Replaces the GitLab push
  mirror.
- **`publish-ghcr`** (master) replaces `publish-release`: one click publishes the
  release of the pipeline's commit — images on ghcr.io **and** the GitHub
  Release. Version from both `package.json` (and the CHANGELOG); release tag on
  that commit (`vX.Y.Z`, else the highest `vX.Y.Z-rc.N`); the **tag pipeline's**
  images (`backend-signed:<tag>` with its signed agent verified again,
  `frontend:<tag>`), never a `-dev` build; the tag must be on GitHub before
  anything is pushed. The version tag is never rewritten, `X.Y` / `latest` as in
  R4 (never for an rc); Release with binaries, signatures, `SHA256SUMS`, key,
  notes + ghcr.io digests, an rc as a prerelease. Already published → refused; a
  publication interrupted before the Release is completed.
- The tag pipeline publishes nothing: its manual jobs are `assemble-backend` and
  `deploy-prod`.
- Images are keyed by **tag** in a tag pipeline (`backend:vX.Y.Z`) and by commit
  otherwise: the master and tag pipelines of one commit no longer overwrite each
  other's `backend:<sha>` / `backend-signed:<sha>` / `frontend:<sha>`.

### Changed
- **The add-machine wizard is disabled while `AGENT_BACKEND_URL` is not usable**
  (INSTALL-4a). It must be an `https://` URL, not a loopback address
  (`localhost`, `127.x`, `::1`) and not a documentation placeholder
  (`example.com/.net/.org`, `*.example`, `*.invalid` — `.env.example` ships one).
  Until then, creating a machine, regenerating its install commands and
  re-enrolling it answer `409 AGENT_INSTALL_UNAVAILABLE` **before any change**
  (no orphan machine, no install token, no agent disconnected), and the wizard
  shows the reason and the fix. Never a refusal at boot: the backend warns, the
  rest of Nexus and the upgrade of enrolled agents keep working.
  - `docker-compose.yml` no longer defaults `AGENT_BACKEND_URL` to
    `http://localhost:26031`. Local dev: `ALLOW_INSECURE_AGENT_URL=true` accepts
    an `http://` or loopback URL, and the generated command then adds
    `--insecure` by itself for an `http://` URL; a placeholder is refused even then.
  - **Upgrade note**: check that your `.env` sets `AGENT_BACKEND_URL` to the
    `https://` URL your hosts reach — otherwise adding machines is disabled.
- **The agent supports Debian and Ubuntu (and derivatives) only — clear refusal
  elsewhere** (INSTALL-4c). `install-agent.sh` reads `/etc/os-release` (parsed,
  never sourced: `ID`/`ID_LIKE` must contain `debian` or `ubuntu`) and requires
  systemd running and `/usr/bin/apt-get`; otherwise it stops with the reason
  **before any change on the host** (`--uninstall` still works anywhere). The
  bootstrap command checks the OS too, before the single-use download token is
  spent.
  - The `dnf`/`yum` sudoers lines are removed, with the agent's dnf/yum update
    paths and `privhelper pkg`'s dnf/yum branches (apt only). This changes the
    agent (`agent/`): the next release carries a new agent version, and the
    sudoers hash changes — enrolled agents show "sudoers outdated" until their
    install is refreshed (`install-agent.sh` without `--enrollment-token`).
- **The install command no longer trusts the Nexus server for what it runs**
  (INSTALL-4b). A compromised server served both the binary and the script that
  was supposed to check it.
  - **`install-agent.sh` comes from the GitHub Release of the server's version**
    (`…/releases/download/vX.Y.Z/install-agent.sh`, published by `publish-ghcr`
    with its sha256 in `SHA256SUMS` and the notes) and runs only if its sha256 is
    the one shown in the UI and in the README (a test keeps the README equal to
    the script). GitHub unreachable, or a version without a Release (`-dev`) →
    the server's copy, with an explicit warning, the same sha256 checked; a
    different script from GitHub is removed, without fallback.
  - **The binary, still served by the server, is verified by the script before
    any change on the host**, against the project release key written in
    `install-agent.sh` — `minisign` if installed, else OpenSSL ≥ 3.0 (key id,
    Ed25519 signature, trusted comment). The signature is fetched just before the
    binary (`GET /api/agents/download/signature`, same token, not spent: no
    signature on the server = no download). Checks run on a root-owned copy,
    which is what gets installed.
  - **`/etc/nexus/release.pub` is the key that verified the binary** (the
    project key written in the script, or `--pubkey-file`), no longer the key the
    command supplies: a `--release-pubkey-file` holding anything else is refused
    before any change, so a compromised server cannot plant its own upgrade key.
    An existing `release.pub` is still kept. Key rotation will be a separate
    mechanism.
  - **What it does not protect**: the command itself comes from the server, so a
    server already compromised when it generates the command is not covered. The
    independent anchor is the sha256 in the README of the version on GitHub — the
    UI, the fallback WARNING and THREAT-MODEL (§5.1, §6.7) say so.
  - `NEXUS_GITHUB_REPO` (owner/name, default `Harumper/nexus`): the repository
    whose Releases the command uses, for forks (declared in `docker-compose.yml`,
    `.env.example`). An invalid value → no GitHub URL (the server's copy, with
    its warning), never another repository.
  - `--pubkey-file <minisign .pub>`: operator-signed builds (the command adds it
    when the server sets `NEXUS_RELEASE_PUBKEY`). `--binary-signature` names
    another `.minisig`; `--allow-unsigned-binary` installs your own `go build`
    without a check (never in the generated commands). The Docker-image binary
    extraction fallback is removed.
  - Manual installs now need the binary's `.minisig` (next to it, or
    `--binary-signature`).
- **A self-signed Nexus that agents can verify** (INSTALL-4d). The frontend's
  self-signed certificate used to be CN-only with no CA: agents (system roots,
  Go ignores the CN) could not connect to it at all.
  - On first start (no certificate), the frontend creates a **local CA**
    (`certs/nexus-ca.key`, `certs/public/nexus-ca.crt`) that issues the server
    certificate with the hosts of `FRONTEND_URL` and `AGENT_BACKEND_URL` as
    subjectAltName — re-issued by the same CA when they change (agents keep their
    pin) or 30 days before expiry. A certificate it did not issue (yours, or the
    old CN-only one) is **never modified**.
  - The backend mounts `certs/public` read-only (never the CA key) and carries the
    CA in the install command (`--cacert` on every `curl` to the server,
    `install-agent.sh --ca-file`) **only** when a TLS handshake to
    `AGENT_BACKEND_URL` shows a certificate it issued, valid for that host —
    behind a proxy with a public certificate nothing changes. The UI says which
    case applies (pinned / public / untrusted / unreachable).
  - The agent **pins** that CA (`NEXUS_CA_FILE=/etc/nexus/ca.crt`): it replaces
    the system roots for `wss://` and the upgrade download; an unusable file is
    fatal at boot. This changes the agent (`agent/`).
  - **Upgrade note**: a self-signed install from an earlier version keeps its
    CN-only certificate (logged at frontend start). To let agents pin a CA:
    delete `certs/nexus.crt` and `certs/nexus.key`, restart the frontend (browsers
    see a new certificate).
- **The port-80 redirect keeps the public https port** (INSTALL-4d): it sent
  `http://host:26032` to `https://host` (443, where nothing listens). It now uses
  the port of `FRONTEND_URL` (443 behind a proxy: unchanged), else
  `FRONTEND_TLS_PORT`. The frontend receives `FRONTEND_URL`, `AGENT_BACKEND_URL`
  and `FRONTEND_TLS_PORT` from `docker-compose.yml`.
- **`install.sh`: install a released server in one command** (INSTALL-5c).
  `curl -fsSLO …/releases/download/vX.Y.Z/install.sh`, check its sha256 (Release
  notes), `sudo bash install.sh --host <name>`. In order, nothing changed before
  the checks pass:
  - checks Docker (daemon reachable), Compose v2, `curl`/`sha256sum`, the host
    (DNS name or IPv4; documentation placeholders refused, loopback warned) and
    that the three ports are free;
  - downloads `docker-compose.release.yml` of the version from the GitHub
    Release and checks it against the Release's `SHA256SUMS`;
  - writes `.env` (`chmod 600`): 4 generated secrets (`POSTGRES_PASSWORD`,
    `JWT_SECRET`, `ECDSA_MASTER_SECRET`, `METRICS_TOKEN`), `FRONTEND_URL` and
    `AGENT_BACKEND_URL` derived from `--host` and the https port. **An existing
    `.env` is kept byte for byte** (an incomplete one is refused, never
    rewritten); a re-run brings the stack up again;
  - `pull`, `up -d`, waits until the three containers are healthy (else shows
    their states and logs);
  - prints the URL, the SHA-256 fingerprint of the local CA, and the FIRST-RUN
    token of the current boot (or that an administrator exists).
  - `publish-ghcr` adds `install.sh` and `docker-compose.release.yml` to the
    Release and its `SHA256SUMS`, with `install.sh`'s sha256 in the notes.
    `NEXUS_INSTALL_VERSION` (its default version) must equal the release:
    checked by `release-version-check` and by `nexus-release.sh` before the tag
    is created.
- **Operator docs, followed as is** (INSTALL-5d). README quick start: Docker
  from Docker's apt repository, then download `install.sh` of the Release,
  check it with `sha256sum -c` against the value in the README (same as the
  Release notes) — never `curl | bash` — and run it. New `UPGRADING.md`
  (back up, change `NEXUS_VERSION`, run the new `install.sh`; automatic
  migrations; rollback = restore the backup, a migration is not undone; agents:
  self-upgrade from the UI, sudoers refresh with `install-agent.sh` without a
  token), `BACKUP.md` (`pg_dump`/`pg_restore`, `.env` and `certs/` with the CA
  key; restore on the same or a new host) and `UNINSTALL.md` (agents, server).
  The README no longer describes the v1 channel (ECDSA + AES-256-GCM).
- **`install.sh` refuses a `.env` of another version** (INSTALL-5d), before any
  change: it used to warn and replace the compose file only, leaving images of
  one version with the compose file of another. Upgrade = change
  `NEXUS_VERSION` in `.env` first (UPGRADING.md).
- **`docker-compose.release.yml`: run a released version without building**
  (INSTALL-5b). Self-contained (same settings and `.env` as
  `docker-compose.yml`, which stays the build-from-source file used by the
  production CI): images `ghcr.io/harumper/nexus-{backend,frontend}:<NEXUS_VERSION>`
  — a fixed version, never `latest`, required (`NEXUS_REGISTRY` for a mirror or
  a fork); `FRONTEND_URL` and `POSTGRES_PASSWORD` required (no development
  default); the UI starts only once the backend is healthy (migrations done);
  backend port on 127.0.0.1 only (browsers and agents go through the frontend),
  PostgreSQL not published; `no-new-privileges` everywhere, backend with no
  capability, log rotation (10 MB × 5); fixed project name `nexus`.
  - Consequence: `/metrics` is not reachable from a remote Prometheus as shipped
    (backend on loopback, nginx does not proxy it). The file documents the two
    ways — publish the backend port on a private interface (plain HTTP), or a
    dedicated nginx `/metrics` route over https — both behind `METRICS_TOKEN`.
- **Frontend healthcheck fixed**: `wget http://localhost/` failed in
  `nginx:alpine` (`localhost` = `::1`, nginx listens on IPv4), and since the
  INSTALL-4d redirect it would also have followed the 301 to the public port,
  which does not exist inside the container. It now checks
  `http://127.0.0.1/nginx-health`, answered on port 80 without redirect (both
  nginx configurations).
- **The first-admin and login pages explain an Origin refusal** (INSTALL-4a): opening the
  UI at an address that is not in `FRONTEND_URL` used to give a generic 403
  ("Forbidden origin"); the page now names the address used and the
  `FRONTEND_URL=` line to set. The refusal carries `code: "ORIGIN_NOT_ALLOWED"`
  (the configured list is not disclosed).
- **`nexus-release.sh` starts `assemble-backend`** of the tag pipeline once the
  signatures are uploaded and verified (GitLab API `jobs/:id/play`), then prints
  the pipeline link. Best effort: a job already started, a pipeline or job not
  found, or a token not allowed to run it is reported, never an error.
  `deploy-prod` stays a manual click.

### Fixed
- **`install-agent.sh --uninstall` / `--reenroll` deleted `/opt/nexus`**
  (INSTALL-5d): the agent's (empty) home, but also the default directory of the
  server installed by `install.sh` — `.env` and `certs/` with the CA key — on a
  self-monitored host. Only the agent's own `keys/` and `modules/` are removed
  now, then the directory if it is empty.
- **`nexus-release.sh` waited forever on a release tag** (v0.2.0): it read
  release-build's `dist/VERSION` through GitLab's "latest successful pipeline of
  the ref" artifact endpoint, but since RELEASE-R4 a tag pipeline stays blocked
  on the manual `assemble-backend` — which needs the signatures — so it is never
  "successful" before signing: HTTP 404 until the timeout. The script now finds
  the job explicitly (tag → commit → newest pipeline of the tag on that commit →
  `release-build` → its artifact by job id), refuses at once if the job failed,
  and ignores a pipeline built for another commit. Needs `jq` on the signing
  machine (checked at start).
- **`nexus-release.sh` reported "CHANGELOG.md … has no '## [X.Y.Z]' section"
  while the section was there** (v0.2.0, a ~25 KB CHANGELOG): the check piped
  the file into `grep -q`, which exits at the first match; the writer then got
  SIGPIPE and, under `pipefail`, the check failed most of the time. The
  CHANGELOG and tag-list checks now run `grep` on a here-string (no pipe).

## [0.2.0] - 2026-12-03

### Public release — signed image on ghcr.io, GitHub Release, production on embedded binaries (RELEASE-R4)
- **`assemble-backend`**: `backend-signed:<sha>` = the tested `backend:<sha>` (not
  rebuilt) + the signed agent (amd64, arm64) in `/app/agent/<arch>/`, embedded
  only if every binary matches `SHA256SUMS` and its signature verifies with the
  project key, and the backend in the image resolves it. Manual on a tag (after
  signing), automatic on `master` (agent of the last release).
- **`publish-release`** (manual, `vX.Y.Z` / `vX.Y.Z-rc.N`): checks again, then
  pushes `ghcr.io/harumper/nexus-backend` and `ghcr.io/harumper/nexus-frontend`
  (retagged, not rebuilt): `X.Y.Z` immutable, `X.Y` / `latest` only when it is the
  highest version (never for an rc), pushes verified by digest; creates the
  GitHub Release (binaries, signatures, `SHA256SUMS`, public key, CHANGELOG
  notes, image digests). Re-runnable.
- **Production runs `backend-signed:<sha>`**: `deploy-prod` checks the embedded
  agent and refuses a leftover `/release` override. The `/release` volume leaves
  `docker-compose.yml`; `nexus-release.sh` no longer rsyncs anything (its
  `PROD_HOST`, `PROD_RELEASE_USER`, `NEXUS_RELEASE_SSH_KEY`, `SSH_STRICT` settings
  are gone). Switch procedure, tokens and server clean-up: RELEASING.md.
- **Release candidates** `vX.Y.Z-rc.N`: server version `X.Y.Z-rc.N`, checked
  against `X.Y.Z` (package.json, CHANGELOG); they ship the last final agent.

### Release signing — both architectures, verified rebuild (RELEASE-R3)
- **One release build**: `scripts/build-agent-release.sh`, run by the CI
  (`release-build`) and by the signing machine's rebuild. The agent version now
  also moves when this script changes (its flags decide the bytes).
- **Package Registry**: `release-build` publishes the agent (amd64, arm64,
  `VERSION`, `SHA256SUMS`) to the GitLab generic Package Registry,
  `nexus-agent/<agent version>/`, with the job token — no more 30-day job
  artifacts as the source of a release. Keyed by agent version: a release without
  agent change reuses it; different bytes for a published version are refused;
  every upload is read back.
- **`nexus-release.sh`** signs **both** architectures in one minisign call,
  checks each signature against the project key of the tag, and uploads the
  `.minisig` files to the package; valid signatures already there are reused
  (nothing to sign for a server-only release). **Local rebuild by default**: the
  tag's sources must rebuild to the same sha256 as the CI, or nothing is signed;
  only `--no-rebuild` (explicit, audited) skips it. The rebuild runs with Docker
  (the tag's pinned image) or without it, with a local Go of exactly the pinned
  version (`go version` checked, refused otherwise; `--rebuild-with go|docker`) —
  same script, same bytes. The token must have the `api`
  scope (checked at start; the old docs said `write_api`, which GitLab does not
  have). Until R4 it still rsyncs the release to the production `/release`, now in
  the multi-arch layout.

### Agent — amd64 and arm64 (RELEASE-R2)
- **arm64 agent**: `release-build` builds the agent for amd64 **and** arm64 with
  the same reproducible flags (`-trimpath -buildvcs=false`, static, pinned Go
  image), one `sha256` per architecture (`dist/<arch>/`). The amd64 artifact
  `nexus-agent` stays at the top for `nexus-release.sh`, which signs amd64 only
  until R3.
- **Served per architecture**: the install command and `install-agent.sh` map
  `uname -m` (x86_64 → amd64, aarch64 → arm64) and refuse any other architecture
  with a clear message, before changing anything on the host; the installer also
  refuses a binary built for another architecture. `GET /api/agents/download`
  takes `?arch=` (absent = amd64). Agents now report their architecture on every
  heartbeat and the self-upgrade serves the matching binary; agents that do not
  report it (the whole current fleet) are served amd64.
- **Where the binaries come from**, by priority: the folder in
  `NEXUS_AGENT_RELEASE_DIR` (people who sign their own builds — production:
  `/release`), then the binaries embedded in the image (`/app/agent/<arch>/`,
  filled by the public release in R4), else an explicit `503`. A missing binary
  no longer consumes the single-use download token (it used to: the install
  command could not be re-run once the server was fixed).
  `NEXUS_AGENT_BINARY_PATH`, `NEXUS_AGENT_SIGNATURE_PATH` and
  `NEXUS_AGENT_VERSION_PATH` are replaced by `NEXUS_AGENT_RELEASE_DIR` (the old
  flat `/release` layout is still read, as amd64).
- **Project release key by default**: `keys/nexus-release.pub` (keyid
  `D722D5094AB7F868`) is embedded in install commands unless
  `NEXUS_RELEASE_PUBKEY` replaces it.
- **`nexus-release.sh`** refuses to start when a required variable of
  `~/.config/nexus-release.env` is empty or still a template value
  (`example.com`, `your-group`), naming it — instead of a bare "tags API call
  failed" later. RELEASING.md lists the required variables; curl errors are shown.

## [0.1.0] - 2026-12-03

### Versions — one scheme for releases (RELEASE-R1)
- **One version per release**: tag `vX.Y.Z` = `backend/package.json` =
  `frontend/package.json` = a `## [X.Y.Z]` CHANGELOG section. The new CI job
  `release-version-check` refuses a tag that disagrees (no image, no agent binary
  built from it); `nexus-release.sh` proposes the code's version and checks it
  before creating the tag (it no longer proposes "next patch"), and refuses to
  create a tag without a terminal to confirm on.
- **Server version shown**: baked into the backend image (`NEXUS_VERSION`,
  OCI label `org.opencontainers.image.version`): `X.Y.Z` on a release,
  `X.Y.Z-dev+<sha>` otherwise. Shown in the sidebar, returned by the new
  authenticated `GET /api/version`, and exported as `nexus_build_info` on
  `/metrics` (behind `METRICS_TOKEN`). `/health` stays version-free.
- **Agent version moves only with the agent**: it is now the first release tag
  that contains the last change under `agent/`. Before, every new tag changed it
  (its base was the latest tag), so each server release re-signed the agent and
  flagged the whole fleet "update available".
- **Minimum agent version**: the server declares `MIN_AGENT_VERSION` (`0.0.0`
  for now: no agent is affected). Below it, every action except the agent update
  is refused with `409 AGENT_UNSUPPORTED`, and the machine shows an
  "Agent unsupported" badge.

### Security — build and deployment hardened (CI-HARDEN)
- **Deploy by commit SHA**: `deploy-prod` keeps the same steps (pull, retag
  `nexus-{backend,frontend}:latest`, compose down/up, health gate) but pulls
  `$CI_REGISTRY_IMAGE/{backend,frontend}:<commit sha>` instead of `:latest`, and
  checks that each container runs that image. The server's `.env` is never
  written. Rollback = re-run the older pipeline's `deploy-prod` (DEPLOYING.md).
- **Pinned SSH host key**: `ssh-keyscan` (trust whatever answers) replaced by the
  File variable `PROD_SSH_KNOWN_HOSTS` with `StrictHostKeyChecking yes`.
- **Registry password** passed on ssh's stdin, no longer in the remote command
  line (visible in `ps` on the server); logged out at the end of the job.
- **Builds**: strict shell (`set -euo pipefail`), every push verified against the
  registry (same digest as the local image, 3 attempts, job fails otherwise),
  `BUILDX_NO_DEFAULT_ATTESTATIONS=1`, `org.opencontainers.image.revision` label.
  Removed the build-frontend debug block and the unused `docker network create nexus`.
- `environment.url` of production is the public URL (`PROD_PUBLIC_URL`), not
  `http://<host>:26031`.
- **Action needed before the next deploy**: create the CI/CD variables
  `PROD_SSH_KNOWN_HOSTS` (File) and `PROD_PUBLIC_URL`.

### Fixed — HTTP status of a failed action (ACTION-STATUS)
- `POST /api/machines/:id/actions/sync` answered **408** whenever the action did
  not succeed, including when the agent refused it at once (e.g. no script
  signing key): an explicit refusal looked like a timeout. Now:
  - **502** `{ code: "ACTION_FAILED", error }` — the agent answered
    `success: false`; `error` is the agent's message, verbatim;
  - **408** `{ code: "ACTION_TIMEOUT", error }` — no answer within `timeout`;
  - **503** `{ code: "AGENT_NOT_CONNECTED", error }` — agent not connected,
    nothing sent (was 400). Same on the async route, the Lynis audit route and
    the firewall / ssh / netplan confirm routes.
- Other refusals before sending (RBAC, privileged actions, critical
  protection…) stay 400. Messages are unchanged; the UI shows `error` as before.

### Security — secrets masked in the audit log (AUDIT-REDACT)
- The one-time download token (and the release signature) of `agent.upgrade`
  was stored in clear in the audit log. Every audit write now masks, recursively,
  the value of any key named like token / password / secret / key / signature
  (and variants such as authorization, cookie, credentials, `_sig`) as
  `[redacted]`; booleans and null are kept. This covers `logAudit()` and every
  direct audit write; a test fails if a new one bypasses it.
- Bulky payloads that may themselves hold secrets are summarised instead:
  `script.execute` script → `{ sha256, bytes }`, `fs.upload` file content →
  `{ sha256, bytes, path }` (of the decoded file), `sshkey.add` public key →
  its fingerprint (`SHA256:…`, as `ssh-keygen -lf`; the same value
  `sshkey.list` returns and `sshkey.remove` takes).
- Existing entries can be converted to this format with
  `docker exec nexus-backend node dist/cli/redact-audit.js` (dry run: counts the
  entries to rewrite, per action), then `--apply` after a DB backup. Idempotent
  (a second run rewrites 0 rows); leaves one `SECURITY_ALERT` entry
  (`audit_legacy_redacted`) with the number of rows rewritten. Irreversible by
  design: the old values are gone once rewritten.

### Security — agent built with Go 1.26.11 (GO-1)
- The agent was built with Go 1.23.12 (end of life): `govulncheck` found 35
  standard-library vulnerabilities reachable from the agent's code (net/url,
  crypto/tls, crypto/x509, encoding/pem…). It is now built with Go 1.26.11
  (`go 1.26.0` / `toolchain go1.26.11`, image pinned by digest in
  agent/Dockerfile, CI and the reproducible-build docs): 0 reachable
  vulnerabilities. The build stays reproducible (same sha256 twice).
- Behaviour changes the agent inherits (go.mod language version → new GODEBUG
  defaults): TLS offers hybrid post-quantum key exchanges by default (larger
  ClientHello), SHA-1 signatures are refused in TLS 1.2 handshakes and in
  certificate verification, `net/url` rejects hosts with extra colons. No agent
  code depends on a custom random source (ignored by crypto/ecdsa and ecdh in
  1.26).
- Existing agents move to the new binary through the signed self-upgrade
  (`scripts/nexus-release.sh`); proven from a Go 1.23 agent on a systemd host.

### Security — dependency updates (DEPS-1)
- **ws 8.23.0** (GHSA-37g9-w4hg-h9qr): an unauthenticated client could open
  `/ws/agent`, flood Ping frames without reading and make the backend buffer
  the automatic Pongs until out of memory (measured: +630 MiB in 30 s from one
  connection). The server now drops such a connection; memory stays flat.
- fastify 5.12.8 (find-my-way 9.10.1, fast-uri 3.1.9), @fastify/jwt 10.2.8
  (fast-jwt 6.3.7), undici 7.30.2, nodemailer 9.1.1; frontend react-router
  7.18.5. No major upgrade. Removed the unused `@fastify/websocket`.
- Remaining advisories need major upgrades (prisma 7, zod 4, nodemailer 10,
  i18next 26+, dev tooling) and are tracked separately.

### Changed — reliable boot (INSTALL-1)
- **`/metrics` and `/api/prometheus/targets` are now fail-closed**: without
  `METRICS_TOKEN` (unset or empty) both routes are **disabled and return 404**
  (logged at boot). Previously they were served without authentication. Set
  `METRICS_TOKEN` to keep scraping; behaviour with a token is unchanged (bearer,
  401 when missing/wrong).
- An empty optional secret (e.g. `METRICS_TOKEN=""`, as rendered by compose when
  unset) is treated as absent instead of crashing the backend at boot. A
  non-empty weak value is still rejected.
- The backend image now applies database migrations at startup
  (`prisma migrate deploy` in the entrypoint, strict): a failed migration stops
  the container instead of starting on a half-migrated schema. The deploy job no
  longer runs migrations itself and fails if the backend does not become healthy.
- `/health` now checks the database (`SELECT 1`, 2 s timeout) and returns
  **503** when it is unreachable.
- PostgreSQL is **no longer published on the host** by the base compose file.
  For local access, copy `docker-compose.override.example.yml` (binds
  `127.0.0.1` only).

### Changed — client IP resolution (INSTALL-2b-1)
- **`TRUSTED_PROXY_HOPS` is removed** (the backend refuses to start if it is
  set). A hop count also trusted direct connections to the published backend
  port, letting a client forge `X-Forwarded-For` (e.g. to bypass the login rate
  limit). The backend now honours `X-Forwarded-For` only from trusted proxy
  addresses: by default its own Docker network minus the gateway (= the
  frontend nginx); override with `TRUSTED_PROXIES` (`none` or an ip/cidr list).
  HTTP (`request.ip`, rate limits, audit) and WebSocket (agent IP binding,
  per-IP connection cap) share the same resolution.
- **New `TRAEFIK_IPS` on the frontend**: **every** reverse proxy in the chain
  in front of nginx allowed to set `X-Forwarded-For` (IPs/CIDRs, comma or space
  separated — e.g. two hops: `TRAEFIK_IPS="10.0.60.10 172.28.0.0/16"`). nginx
  resolves the client IP (realip, rightmost address not listed) and forwards
  only that value, on `/api/` **and** `/ws/`. **Set it before upgrading if
  Nexus runs behind a reverse proxy**, listing all hops: a missing one makes
  every client and agent resolve to that proxy's IP, and agents bound to their
  real IP are refused (`IP binding violation`).
- **Agent IP binding violations are now visible**: the first refusal after
  startup (then at most once per 15 min) logs one `[WS] IP binding diagnostic`
  line with the resolved IP, the socket peer and the raw `X-Forwarded-For`;
  each refused machine gets a `SECURITY_ALERT` audit entry and fires the new
  alert condition `AGENT_IP_BINDING_VIOLATION` (at most once per 15 min per
  machine, resolved when the agent reconnects). A builtin rule (CRITICAL, no
  notification channel) is created once at startup; edit or delete it freely.

### Changed — CSRF defense in depth (INSTALL-2b-3)
- State-changing requests (`POST`/`PUT`/`PATCH`/`DELETE` on `/api/*`) carrying
  an `Origin` header that is not exactly one of `FRONTEND_URL` (including
  `null`) are refused with **403 `Forbidden origin`**, before authentication —
  login and logout included. Requests without `Origin` (curl, scripts, the
  agent installer) are unaffected. The dashboard WebSocket uses the same list.
- `FRONTEND_URL` with several comma-separated origins now works for CORS too
  (the raw string used to be sent as-is).
- **Upgrade note:** open the UI only through an origin listed in
  `FRONTEND_URL` (the one the dashboard WebSocket already requires); another
  URL (e.g. `https://<ip>:26033`) gets 403 on every change — add it to the list.

### Changed — real logout and self-service password change (INSTALL-2e)
- **Logout now revokes the session server-side**, and it revokes **every
  local session of the account** (all browsers, devices and tabs, open
  dashboard WebSockets included) — by design, there is no per-session list. A
  copied cookie stops working after logout.
- **Change your own password** from the new *My account* page (click your name
  in the sidebar), local accounts only: the current password is required (a
  wrong one counts toward the login lockout), the new one follows the password
  policy; all your other sessions are signed out, the current one stays open.
  New `POST /api/auth/change-password` (rate-limited), audited as
  `USER_PASSWORD_CHANGE`.
- `reset-admin` also signs out every existing session of the account.
- **Password policy** (first-admin setup, password change, `reset-admin`):
  at least 12 characters, a blocklist of common passwords, and a strength
  estimate with zxcvbn-ts (common + English + French dictionaries) requiring a
  score of 3/4, the username and email counting against the password. No
  uppercase/digit/symbol rule — a phrase of several uncommon words is the
  intended kind of password. A refusal explains why (warning + suggestions,
  in French or English in the UI). The estimate runs on the server only; the
  web bundle is unaffected.
- Mechanism: new `User.tokenVersion` (migration), carried as `tv` in local
  JWTs. Tokens issued before this release have no `tv` and count as version 0:
  **nobody is logged out by the upgrade**.

### Changed — no default admin; first admin by install token (INSTALL-2c/2d)
- **`admin`/`admin` is gone.** No account is seeded anymore. With local auth
  (`AUTH_MODE=local` or `both`) and no active local administrator, the backend
  prints a single-use **install token** in its logs
  (`docker logs nexus-backend | grep -A6 "FIRST-RUN SETUP"`) and the UI shows a
  setup screen to create the first administrator with it (12+ character
  password, common passwords refused). The token is regenerated at each start
  until an admin exists. Keycloak-only instances have no setup (routes 404).
- **Existing installations:** at startup, an `admin` account whose password is
  still `admin` is disabled and given a random password — active or not — and
  the event is audited. If it was the only local admin and local auth is on, an
  install token is printed. Recreate an admin with the setup screen or the
  rescue command below.
- **Rescue command:** `docker exec -it nexus-backend node dist/cli/reset-admin.js
  [--username admin] [--generate]` creates or resets a local administrator,
  re-enables it and lifts its lockout. The password is typed (hidden) or piped
  on stdin, or generated and printed once — never on the command line. In
  keycloak-only mode it refuses without `--force`.

### Changed — local login lockout (INSTALL-2b-2)
- Every 5th consecutive failed **local** login locks the account's local login
  for 15 min, doubling on each new lockout up to 24 h; attempts during a lock
  do not extend it. A successful login resets the counter; 24 h without a
  failure also forgets the doubling (back to 15 min). Keycloak sign-in and
  existing sessions are never affected.
- The attempt is counted by one atomic SQL statement before the password is
  checked: concurrent attempts cannot exceed the limit (20 simultaneous wrong
  attempts → one lockout, the password compared against the real hash 5 times).
- Unknown account, inactive account, locked account and wrong password return
  the same `401 {"error":"Invalid credentials"}` with the same work (one bcrypt
  comparison); the real reason is recorded as a new `LOGIN_FAILED` audit entry.
- New `User` columns (migration): `failedLoginCount`, `lockedUntil`,
  `lockoutLevel`, `lastFailedLoginAt`.

### Fixed
- **Local authentication (`AUTH_MODE=local` / `both`) works again** (INSTALL-2a).
  Since the switch to the httpOnly cookie, the backend only read an
  `Authorization: Bearer` header, so after a successful local login every
  protected route (and `/api/auth/me`) answered 401. The HTTP middleware and the
  dashboard WebSocket now share one token extraction: an explicit credential
  (Bearer / WebSocket subprotocol) first, then the `nexus_token` cookie.
- `POST /api/auth/logout` no longer requires a valid session: it always clears
  the cookie (with the same attributes as login), so an expired session can log
  out instead of getting a 401 and keeping the cookie.
- A malformed `nexus_token` cookie on the WebSocket upgrade is rejected with 401
  instead of throwing an uncaught `URIError` that could stop the backend.
- Alerts, alert editor, audit log and batch update pages no longer send
  `Authorization: Bearer null` in local mode.
- New optional `SECURE_COOKIES` (`true`/`false`) for the session cookie's
  `Secure` attribute; unset keeps the previous behaviour (Secure when
  `NODE_ENV=production`). Use `false` only for a plain-HTTP install. Any
  other value makes the backend refuse to start with an explicit message.
- Boot errors are logged and exit non-zero instead of an unhandled rejection;
  background tasks (offline check, alert evaluation, cleanups…) log transient
  errors instead of crashing the process.

Baseline for the first public release. Highlights of the current feature set:

### Monitoring
- Metrics (CPU, RAM, disk, load, network) with historical charts
- Processes, storage (LVM), systemd services and timers, cron jobs
- SSL certificate scanning

### Administration
- System updates (apt) with live progress, package install/remove/hold
- Service control, journalctl viewer, user + SSH key management
- Firewall (ufw) and netplan editing, both with watchdog-revert
- Reboot and signed agent self-upgrade

### Fleet operations
- Bulk actions, tags, static/dynamic groups, scheduled profiles

### Alerting
- Metric, connectivity, health, and security conditions
- HMAC-signed webhooks, SMTP email, and real-time WebSocket notifications

### Security
- ECDSA P-256 + AES-256-GCM over WebSocket, mandatory server-key pinning
- RBAC (ADMIN / OPERATOR / READONLY), critical-machine protection
- Offline-signed, reproducible agent binaries with fail-closed verification

[Unreleased]: https://github.com/Harumper/nexus/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/Harumper/nexus/releases/tag/v0.6.0
[0.5.0]: https://github.com/Harumper/nexus/releases/tag/v0.5.0
[0.4.0]: https://github.com/Harumper/nexus/releases/tag/v0.4.0
[0.3.0]: https://github.com/Harumper/nexus/releases/tag/v0.3.0
[0.2.0]: https://github.com/Harumper/nexus/tree/v0.2.0
[0.1.0]: https://github.com/Harumper/nexus/tree/v0.1.0
