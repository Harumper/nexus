package transport

import (
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/nexus/agent/internal/tlspin"
	"nhooyr.io/websocket"
)

// INSTALL-4d: the real Connect() over wss:// to a self-signed server — refused
// with the system roots, accepted once its CA is pinned (NEXUS_CA_FILE).
func TestConnectUsesThePinnedCA(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err == nil {
			c.Close(websocket.StatusNormalClosure, "")
		}
	}))
	defer srv.Close()
	url := "wss" + strings.TrimPrefix(srv.URL, "https") + "/ws/agent"

	if err := NewClient(url, "m1").Connect(); err == nil {
		t.Fatal("self-signed server accepted without a pinned CA")
	}
	p := filepath.Join(t.TempDir(), "ca.crt")
	os.WriteFile(p, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}), 0o644)
	if _, err := tlspin.Load(p); err != nil {
		t.Fatal(err)
	}
	if err := NewClient(url, "m1").Connect(); err != nil {
		t.Fatalf("pinned CA: Connect refused: %v", err)
	}
}
