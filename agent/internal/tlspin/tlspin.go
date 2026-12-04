// Package tlspin — INSTALL-4d: the CA an agent trusts for its connections to
// the Nexus server, when that server uses the self-signed CA its frontend
// generates (no public certificate).
//
// NEXUS_CA_FILE (written by install-agent.sh --ca-file → /etc/nexus/ca.crt)
// PINS the trust: the certificates it holds REPLACE the system roots for the
// wss:// channel and the signed upgrade download — not added to them. Unset =
// the system roots (a server with a public certificate). A configured file that
// cannot be loaded is fatal at boot (never a silent fallback to the system roots).
package tlspin

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"net/http"
	"os"
	"sync"
	"time"
)

var (
	mu     sync.RWMutex
	pinned *x509.CertPool
	source string
)

// ParseCAs returns a pool holding ONLY the CERTIFICATE blocks of pemData (at
// least one; anything else in the file is an error).
func ParseCAs(pemData []byte) (*x509.CertPool, int, error) {
	pool := x509.NewCertPool()
	n := 0
	rest := pemData
	for {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		if block.Type != "CERTIFICATE" {
			return nil, 0, fmt.Errorf("unexpected PEM block %q (only CERTIFICATE)", block.Type)
		}
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return nil, 0, fmt.Errorf("invalid certificate: %w", err)
		}
		pool.AddCert(cert)
		n++
	}
	if n == 0 {
		return nil, 0, fmt.Errorf("no PEM certificate")
	}
	return pool, n, nil
}

// Load pins the CA(s) of path. Empty path = no pinning (system roots).
func Load(path string) (int, error) {
	if path == "" {
		return 0, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, fmt.Errorf("read %s: %w", path, err)
	}
	pool, n, err := ParseCAs(data)
	if err != nil {
		return 0, fmt.Errorf("%s: %w", path, err)
	}
	mu.Lock()
	pinned, source = pool, path
	mu.Unlock()
	return n, nil
}

// Pinned reports whether a CA file is pinned, and which.
func Pinned() (bool, string) {
	mu.RLock()
	defer mu.RUnlock()
	return pinned != nil, source
}

// TLSConfig: the pinned roots, or nil (= Go defaults: system roots).
func TLSConfig() *tls.Config {
	mu.RLock()
	defer mu.RUnlock()
	if pinned == nil {
		return nil
	}
	return &tls.Config{RootCAs: pinned, MinVersion: tls.VersionTLS12}
}

// HTTPClient for every connection to the Nexus server (wss:// handshake,
// upgrade download).
func HTTPClient(timeout time.Duration) *http.Client {
	cfg := TLSConfig()
	if cfg == nil {
		return &http.Client{Timeout: timeout}
	}
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.TLSClientConfig = cfg
	return &http.Client{Timeout: timeout, Transport: t}
}
