import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyUpdateResponse,
  relayUpdateResponse,
  UPDATE_TAIL_LINES,
} from "../../src/services/update-result-relay";
import {
  DPKG_REPAIR_COMMANDS,
  UPDATE_FAILURE_CODES,
  updateFailureKey,
} from "../../../frontend/src/services/update-result";
import { requestEventOwner } from "../../../frontend/src/services/request-owner";

// BUGS-R0 3a — the system update tells the truth: the outcome comes from the
// agent's final answer (relayed as update.result), never from the 100 %
// progress line the agent sends even when apt fails. Agent 0.3.0, no change.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// What agent 0.3.0 accumulates in data.output (system_update.go: its own
// progress lines + apt's output), as seen in the BUG 3 reproduction.
const PRE = "Updating package index...\nInstalling updates...\n";
const EXDEV_RUN =
  PRE +
  "Preparing to unpack .../base-files_13ubuntu10.5_amd64.deb ...\n" +
  "Unpacking base-files (13ubuntu10.5) over (13ubuntu10.4) ...\n" +
  "dpkg: error processing archive /var/cache/apt/archives/base-files_13ubuntu10.5_amd64.deb (--unpack):\n" +
  " unable to make backup link of './usr/lib/os-release' before installing new version: Invalid cross-device link\n" +
  "dmesg: read kernel buffer failed: Operation not permitted\n" +
  "Errors were encountered while processing:\n /var/cache/apt/archives/base-files_13ubuntu10.5_amd64.deb\n" +
  "E: Sub-process /usr/bin/dpkg returned an error code (1)\nDone.";
const agentAnswer = (output: string, ok: boolean, count = 0) => ({
  action_id: "system.update",
  request_id: "req-1",
  success: true, // agent 0.3.0: err == nil even when apt failed
  data: { success: ok, output, package_count: count, ...(ok ? {} : { error_output: "exit status 100" }) },
});

describe("BUGS-R0 3a — the update's real outcome", () => {
  it("gitlab case (EXDEV in the agent sandbox): failure, sandbox code, dpkg flagged incomplete", () => {
    const o = classifyUpdateResponse(agentAnswer(EXDEV_RUN, false, 3));
    expect(o).toMatchObject({ success: false, code: "SANDBOX_EXDEV", dpkg_incomplete: true, error: "exit status 100" });
  });

  it("apt-get update failed (the agent never reaches 100 %): INDEX_UPDATE_FAILED, nothing changed", () => {
    const out = "Err:1 http://archive.ubuntu.com/ubuntu noble InRelease\n  Temporary failure resolving 'archive.ubuntu.com'\nE: Failed to fetch …";
    expect(classifyUpdateResponse(agentAnswer(out, false))).toMatchObject({
      success: false, code: "INDEX_UPDATE_FAILED", dpkg_incomplete: false,
    });
  });

  it("apt locked by another process (unattended-upgrades)", () => {
    const out = "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 812 (unattended-upgr)\nE: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?";
    expect(classifyUpdateResponse(agentAnswer(out, false)).code).toBe("APT_LOCKED");
  });

  it("a conffile prompt without a terminal: DPKG_FAILED, dpkg incomplete", () => {
    const out = PRE + "Setting up openssh-server ...\ndpkg: error processing package openssh-server (--configure):\n end of file on stdin at conffile prompt\nErrors were encountered while processing:\n openssh-server\nE: Sub-process /usr/bin/dpkg returned an error code (1)";
    expect(classifyUpdateResponse(agentAnswer(out, false))).toMatchObject({ code: "DPKG_FAILED", dpkg_incomplete: true });
  });

  it("each dpkg 'incomplete' signal is recognized on its own", () => {
    for (const line of [
      "dpkg: error processing package foo (--configure):",
      "Errors were encountered while processing:",
      "E: dpkg was interrupted, you must manually run 'dpkg --configure -a' to correct the problem.",
      "E: Sub-process /usr/bin/dpkg returned an error code (1)",
      "dpkg: dependency problems prevent configuration of foo:",
    ]) {
      expect(classifyUpdateResponse(agentAnswer(PRE + line, false)).dpkg_incomplete, line).toBe(true);
    }
    expect(classifyUpdateResponse(agentAnswer(PRE + "E: Some other failure", false)).dpkg_incomplete).toBe(false);
  });

  it("success: no code, the package count; an agent-level error (success:false) is a failure with its error", () => {
    expect(classifyUpdateResponse(agentAnswer(PRE + "Setting up curl ...\nDone.", true, 2))).toMatchObject({
      success: true, code: null, dpkg_incomplete: false, package_count: 2,
    });
    const o = classifyUpdateResponse({ action_id: "system.update", success: false, error: "no supported package manager found" });
    expect(o).toMatchObject({ success: false, code: "UPDATE_FAILED", error: "no supported package manager found" });
  });

  it("the output tail is bounded", () => {
    const long = PRE + Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
    const tail = classifyUpdateResponse(agentAnswer(long, false)).output_tail.split("\n");
    expect(tail).toHaveLength(UPDATE_TAIL_LINES);
    expect(tail[tail.length - 1]).toBe("line 499");
  });

  it("relay: update.result with the request_id, the REAL outcome returned; other actions untouched", () => {
    const sent: any[] = [];
    const ok = relayUpdateResponse("m1", agentAnswer(EXDEV_RUN, false), { broadcast: (m) => sent.push(m) });
    expect(ok).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "update.result", machine_id: "m1", data: { request_id: "req-1", code: "SANDBOX_EXDEV", success: false } });
    expect(relayUpdateResponse("m1", { action_id: "ssl.scan", success: true }, { broadcast: (m) => sent.push(m) })).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it("agent 0.3.0's heuristic stays understood ('Installing updates...' only after apt-get update); agent 2d names the failed step", () => {
    // 0.3.0 (the fleet until it upgrades): no 'Installing updates...' line = apt-get update failed
    expect(classifyUpdateResponse({ success: true, data: { success: false, output: "Updating package index...\nE: Failed to fetch" } }).code).toBe("INDEX_UPDATE_FAILED");
    expect(classifyUpdateResponse({ success: true, data: { success: false, output: "Updating package index...\nInstalling updates...\nE: boom" } }).code).toBe("UPDATE_FAILED");
    // 2d: success:false at the top level, the step named by the transient task
    expect(classifyUpdateResponse({ success: false, error: "x", data: { success: false, output: "[nexus-task] run: apt-get update\nE: Failed", failed_step: "apt-get update" } }).code).toBe("INDEX_UPDATE_FAILED");
    const dpkg = classifyUpdateResponse({ success: false, error: "x", data: { success: false, output: "[nexus-task] run: apt-get upgrade\nE: boom", failed_step: "apt-get upgrade", dpkg_audit: ["base-files"] } });
    expect(dpkg).toMatchObject({ code: "DPKG_FAILED", dpkg_incomplete: true, dpkg_packages: ["base-files"] });
    const ok = classifyUpdateResponse({ success: true, data: { success: true, output: "Setting up x", package_count: 1, needrestart: ["cron.service"] } });
    expect(ok).toMatchObject({ success: true, needrestart: ["cron.service"], dpkg_packages: [] });
    // the agent still sends a final 100 % line, with the request id now
    const tasks = read("agent/internal/actions/tasks.go");
    expect(tasks).toContain("OnTaskProgress(rid, actionID, line, p, at)"); // NUM-LOG: + the line's offset
    expect(tasks).toContain('send("Done.", 100, NoOffset)'); // LYNIS-AGENT: not for the quiet listening-ports task; NUM-LOG: a made-up line, no offset
  });

  it("handler: the audit log and the failure counter use the real outcome", () => {
    const h = read("backend/src/websocket/handler.ts");
    expect(h).toMatch(/const updateOutcome = relayUpdateResponse\(machineId, payload, \{\s*broadcast: broadcastToDashboard,[\s\S]*?\}\);\s*const succeeded = updateOutcome \?\? (?:packageOutcome\?\.success \?\? )?(?:aptOutcome\?\.success \?\? )?(?:restartOutcome\?\.success \?\? )?payload\.success;/);
    expect(h).toContain('const action = succeeded ? "ACTION_COMPLETE" : "ACTION_FAILED";');
    expect(h).toContain("success: succeeded,");
  });
});

describe("BUGS-R0 3a — the UI", () => {
  const panel = read("frontend/src/components/UpdatePanel.tsx");
  const batch = read("frontend/src/components/BatchUpdateDialog.tsx");

  it("no screen concludes on the 100 % progress line anymore", () => {
    for (const src of [panel, batch]) {
      expect(src).not.toMatch(/percent === 100/);
      expect(src).toContain('msg.type === "update.result"');
    }
  });

  it("each screen reacts only to its own request; early results are kept, then replayed", () => {
    expect(requestEventOwner("a", "a")).toBe("mine");
    expect(requestEventOwner("b", "a")).toBe("other");
    expect(requestEventOwner("a", null)).toBe("pending");
    expect(panel).toMatch(/if \(owner === "pending"\) pendingRef\.current\.push\(msg\);\s*else if \(owner === "mine"\) finish\(msg\.data as UpdateResultEvent\);/);
    expect(panel).toMatch(/requestIdRef\.current = res\.request_id;[\s\S]*?for \(const msg of pending\)/);
    expect(batch).toMatch(/requestIdsRef\.current\[r\.machineId\] = r\.requestId;[\s\S]*?idsKnownRef\.current = true;[\s\S]*?for \(const msg of pending\) handleResult\(msg\);/);
  });

  it("both dispatch once their WebSocket listens (at most a few seconds), and the panel never spins forever", () => {
    expect(panel).toMatch(/if \(!launch \|\| !\(connected \|\| wsWaitOver\)\) return;/);
    expect(batch).toMatch(/while \(!connectedRef\.current && Date\.now\(\) < until\)/);
    expect(panel).toContain("Date.now() - lastEventRef.current > UPDATE_SILENCE_MS");
  });

  it("dpkg incomplete: the panel shows the repair commands to run on the host", () => {
    expect(DPKG_REPAIR_COMMANDS).toBe("sudo dpkg --configure -a\nsudo apt-get -f install");
    expect(panel).toMatch(/result\.dpkgIncomplete && \([\s\S]*?role="alert"[\s\S]*?\{DPKG_REPAIR_COMMANDS\}/);
    expect(batch).toContain('(ev.dpkg_incomplete ? " — sudo dpkg --configure -a" : "")');
  });

  it("every failure code has a message in fr and en; backend and UI share the list", () => {
    expect(updateFailureKey("NEW_CODE")).toBe("result.errors.UPDATE_FAILED");
    const relay = read("backend/src/services/update-result-relay.ts");
    for (const lang of ["fr", "en"]) {
      const r = JSON.parse(read(`frontend/src/i18n/locales/${lang}/updatePanel.json`)).result;
      for (const c of UPDATE_FAILURE_CODES) expect(r.errors?.[c], `${lang}.${c}`).toBeTruthy();
      for (const k of ["done_one", "done_other", "silence", "dpkgIncomplete", "dpkgThen"]) expect(r[k], `${lang}.${k}`).toBeTruthy();
    }
    for (const c of UPDATE_FAILURE_CODES) expect(relay).toContain(`"${c}"`);
    expect(JSON.parse(read("frontend/src/i18n/locales/fr/updatePanel.json")).result.errors.SANDBOX_EXDEV).toContain("sudo apt-get upgrade");
  });
});
