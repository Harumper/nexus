package tlspin

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func reset() {
	mu.Lock()
	pinned, source = nil, ""
	mu.Unlock()
}

// A server with its OWN self-signed certificate (httptest servers all share one).
func otherServer(t *testing.T) *httptest.Server {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := &x509.Certificate{
		SerialNumber: big.NewInt(42), Subject: pkix.Name{CommonName: "other"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, DNSNames: []string{"example.com"},
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	srv.StartTLS()
	return srv
}

func writeCA(t *testing.T, srv *httptest.Server) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "ca.crt")
	data := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	if err := os.WriteFile(p, data, 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestNotPinnedByDefault(t *testing.T) {
	reset()
	if n, err := Load(""); n != 0 || err != nil {
		t.Fatalf("empty path: n=%d err=%v", n, err)
	}
	if ok, _ := Pinned(); ok || TLSConfig() != nil {
		t.Fatal("nothing must be pinned without NEXUS_CA_FILE")
	}
}

func TestRefusesWhatIsNotACertificate(t *testing.T) {
	reset()
	dir := t.TempDir()
	cases := map[string]string{
		"empty":       "",
		"garbage":     "not a pem",
		"private key": "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----\n",
		"bad cert":    "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
	}
	for name, content := range cases {
		p := filepath.Join(dir, strings.ReplaceAll(name, " ", "_"))
		os.WriteFile(p, []byte(content), 0o644)
		if _, err := Load(p); err == nil {
			t.Errorf("%s: must be refused", name)
		}
	}
	if _, err := Load(filepath.Join(dir, "absent")); err == nil {
		t.Error("missing file must be refused (no silent fallback)")
	}
	if ok, _ := Pinned(); ok {
		t.Error("a refused file must not pin anything")
	}
}

// The pinned CA is the ONLY trust: the server it signed is accepted, another
// server (another self-signed cert) is refused — and so would be a public one.
func TestPinnedCAIsTheOnlyTrust(t *testing.T) {
	reset()
	ok := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) }))
	defer ok.Close()
	other := otherServer(t)
	defer other.Close()

	// without pinning: the self-signed server is refused (system roots)
	if _, err := HTTPClient(5 * time.Second).Get(ok.URL); err == nil {
		t.Fatal("self-signed server accepted without a pinned CA")
	}
	n, err := Load(writeCA(t, ok))
	if err != nil || n != 1 {
		t.Fatalf("Load: n=%d err=%v", n, err)
	}
	resp, err := HTTPClient(5 * time.Second).Get(ok.URL)
	if err != nil {
		t.Fatalf("pinned server refused: %v", err)
	}
	resp.Body.Close()
	if _, err := HTTPClient(5 * time.Second).Get(other.URL); err == nil {
		t.Fatal("a server NOT signed by the pinned CA was accepted")
	}
	if cfg := TLSConfig(); cfg == nil || cfg.RootCAs == nil || cfg.InsecureSkipVerify {
		t.Fatal("TLS config must carry the pinned roots, never skip verification")
	}
}
