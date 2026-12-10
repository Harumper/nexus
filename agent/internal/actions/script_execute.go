package actions

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log"
	"os"
	"strconv"

	"github.com/nexus/agent/internal/security"
)

// scriptSigningPubKeyPath: minisign public key(s) DEDICATED to script signing
// (a lock independent of the channel), deployed by the operator at install time
// (root:root 0644). Distinct from the pinned server key (channel) and the release
// key (binary): its own keypair, revocable independently.
const scriptSigningPubKeyPath = "/etc/nexus/script-signing.pub"

func init() { Register(&ScriptExecuteAction{}) }

type ScriptExecuteAction struct{}

func (a *ScriptExecuteAction) ID() string         { return "script.execute" }
func (a *ScriptExecuteAction) Capability() string { return "scripts" }

func (a *ScriptExecuteAction) Validate(params map[string]interface{}) error {
	script, ok := params["script"].(string)
	if !ok || script == "" {
		return fmt.Errorf("required parameter 'script' missing")
	}
	if len(script) > 10240 {
		return fmt.Errorf("script too large (max 10 KB)")
	}
	return nil
}

func (a *ScriptExecuteAction) Execute(params map[string]interface{}) (interface{}, error) {
	return a.ExecuteRequest("", params)
}

// BUGS-R0 3b — the script runs as a TRANSIENT UNIT (privhelper task script):
// privhelper re-verifies the signature AS ROOT and runs a root-owned copy of the
// exact verified bytes (the old `sudo /bin/bash <file>` line ran whatever the
// agent's file held at exec time); systemd kills it at the timeout
// (RuntimeMaxSec). Opt-in: /etc/nexus/allow-remote-script (install-agent.sh
// --allow-remote-script).
func (a *ScriptExecuteAction) ExecuteRequest(rid string, params map[string]interface{}) (interface{}, error) {
	script := params["script"].(string)
	scriptSig, _ := params["script_sig"].(string)

	// ---- CHANNEL-INDEPENDENT LOCK: script signature ----
	// We verify a detached minisign signature over the EXACT script bytes
	// (before any shebang is prepended) against a LOCAL accept-list deployed by
	// the operator. The backend relays `script_sig` but does not hold the offline
	// private key → a compromised channel cannot inject a script.
	// Fail-closed: missing/unreadable/empty key, missing or invalid signature
	// ⇒ refuse, BEFORE any write to disk or execution.
	keys, err := security.LoadMinisignAcceptList(scriptSigningPubKeyPath)
	if err != nil {
		return nil, fmt.Errorf("script signing key missing/invalid: execution refused: %w", err)
	}
	sigOK, signerID := false, uint64(0)
	if scriptSig != "" {
		sigOK, signerID = security.VerifyMinisignAny(keys, []byte(script), []byte(scriptSig))
	}
	if !sigOK {
		return nil, fmt.Errorf("script signature invalid — refusing to execute")
	}

	// Append-only audit: journald (root:systemd-journal store; nexus-agent has
	// READ-only access → it can emit but not rewrite/truncate the past).
	// The principal (web user) is logged on the backend side (AuditLog).
	scriptHash := sha256.Sum256([]byte(script))
	log.Printf("AUDIT script.execute hash=%s signer_keyid=%016x bytes=%d",
		hex.EncodeToString(scriptHash[:]), signerID, len(script))

	timeoutSec := 30
	if t, ok := params["timeout"].(float64); ok && t > 0 {
		timeoutSec = int(t)
	}
	if timeoutSec > 300 {
		timeoutSec = 300 // Max 5 minutes
	}

	// Stage the script and its signature (privhelper re-verifies both).
	scriptDir := "/var/lib/nexus-agent"
	os.MkdirAll(scriptDir, 0700)
	sf, err := os.CreateTemp(scriptDir, "nexus-script-*.sh")
	if err != nil {
		return nil, fmt.Errorf("failed to create temp file: %w", err)
	}
	defer os.Remove(sf.Name())
	_, werr := sf.WriteString(script)
	sf.Close()
	sg, err := os.CreateTemp(scriptDir, "nexus-script-*.sig")
	if err != nil {
		return nil, fmt.Errorf("failed to create temp file: %w", err)
	}
	defer os.Remove(sg.Name())
	_, werr2 := sg.WriteString(scriptSig)
	sg.Close()
	if werr != nil || werr2 != nil {
		return nil, fmt.Errorf("failed to stage the script")
	}

	o, err := RunTask(rid, a.ID(), "script", []string{sf.Name(), sg.Name(), strconv.Itoa(timeoutSec)})
	if err != nil {
		return nil, err
	}
	return buildTaskAnswer(TaskMeta{Type: "script"}, o)
}
