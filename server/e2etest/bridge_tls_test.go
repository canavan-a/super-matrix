package e2etest

import (
	"bufio"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"fmt"
	"math/big"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"main/config"
)

// testCerts serves one self-signed certificate for every host, and
// records the hosts asked for.
type testCerts struct {
	cert tls.Certificate
	pool *x509.CertPool

	mu    sync.Mutex
	hosts []string
}

func newTestCerts(t *testing.T, names ...string) *testCerts {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: names[0]},
		DNSNames:     names,
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	return &testCerts{cert: tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}, pool: pool}
}

func (c *testCerts) ForHost(host string) *tls.Config {
	c.mu.Lock()
	c.hosts = append(c.hosts, host)
	c.mu.Unlock()
	return &tls.Config{Certificates: []tls.Certificate{c.cert}}
}

func (c *testCerts) Warm(string) {}

func (c *testCerts) asked(host string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, h := range c.hosts {
		if h == host {
			return true
		}
	}
	return false
}

// tlsRoundTrip sends msg over TLS (checking the certificate for name) to
// an echo target and checks the reply.
func tlsRoundTrip(addr, name string, pool *x509.CertPool, msg string) error {
	d := &net.Dialer{Timeout: 2 * time.Second}
	c, err := tls.DialWithDialer(d, "tcp", addr, &tls.Config{ServerName: name, RootCAs: pool})
	if err != nil {
		return err
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(3 * time.Second))
	if _, err := fmt.Fprintf(c, "%s\n", msg); err != nil {
		return err
	}
	line, err := bufio.NewReader(c).ReadString('\n')
	if err != nil {
		return err
	}
	if line != "echo:"+msg+"\n" {
		return fmt.Errorf("got %q", line)
	}
	return nil
}

func wildcardDomain(e *env) string {
	e.t.Helper()
	var doms []struct {
		ID       string
		Wildcard bool
	}
	e.api("GET", "/v1/domains", nil, 200, &doms)
	for _, d := range doms {
		if d.Wildcard {
			return d.ID
		}
	}
	e.t.Fatal("no wildcard domain")
	return ""
}

func TestBridgePublicTLS(t *testing.T) {
	tcpPort, udpPort := freePort(t, "tcp"), freePort(t, "udp")
	certs := newTestCerts(t, "turn.test")
	e := newEnvCerts(t, func(c *config.Config) {
		c.TLS = "acme"
		c.PublicPorts = config.PortSet{{Lo: tcpPort, Hi: tcpPort}, {Lo: udpPort, Hi: udpPort}}
	}, certs)
	b, _ := e.bridgeRelay("b", nil)
	wild := wildcardDomain(e)
	addr := fmt.Sprintf("127.0.0.1:%d", tcpPort)

	var tb struct {
		ID   string
		Host string
		TLS  bool
	}
	e.api("POST", "/v1/bridges", map[string]any{"name": "turns", "protocol": "tcp", "public": true, "listenPort": tcpPort,
		"toRelayId": b, "targetHost": "127.0.0.1", "targetPort": tcpEcho(t), "domainId": wild, "subdomain": "turn", "tls": true}, 201, &tb)
	if !tb.TLS || tb.Host != "turn.test" {
		t.Fatalf("bridge: %+v", tb)
	}
	// The client's TLS ends at the server; the echo target sees plain bytes.
	e.waitFor(func() bool { return tlsRoundTrip(addr, "turn.test", certs.pool, "hello") == nil })
	if !certs.asked("turn.test") {
		t.Fatalf("certificate asked for %v", certs.hosts)
	}
	// Let's Encrypt may be asked for the bridge's name, and no other.
	if !e.reg.CertAllowed("turn.test") || e.reg.CertAllowed("other.test") {
		t.Fatal("certificate policy")
	}
	// Plain TCP gets no further than the handshake.
	if err := tcpRoundTrip(t, addr, "plain"); err == nil {
		t.Fatal("plain TCP got through a TLS bridge")
	}

	// Turning TLS off rebinds the port as a plain bridge.
	e.api("PATCH", "/v1/bridges/"+tb.ID, map[string]any{"tls": false}, 200, nil)
	e.waitFor(func() bool { return tcpRoundTrip(t, addr, "plain") == nil })
	e.api("PATCH", "/v1/bridges/"+tb.ID, map[string]any{"tls": true}, 200, nil)
	e.waitFor(func() bool { return tlsRoundTrip(addr, "turn.test", certs.pool, "again") == nil })

	// Only public TCP bridges with a DNS name can terminate TLS.
	e.api("POST", "/v1/bridges", map[string]any{"name": "u", "protocol": "udp", "public": true, "listenPort": udpPort,
		"toRelayId": b, "targetHost": "127.0.0.1", "targetPort": 1, "domainId": wild, "subdomain": "u", "tls": true}, 400, nil)
	e.api("PATCH", "/v1/bridges/"+tb.ID, map[string]any{"domainId": ""}, 400, nil)
	a, _ := e.bridgeRelay("a", nil)
	e.api("POST", "/v1/bridges", map[string]any{"name": "r", "protocol": "tcp", "fromRelayId": a, "listenPort": freePort(t, "tcp"),
		"toRelayId": b, "targetHost": "127.0.0.1", "targetPort": 1, "tls": true}, 400, nil)
}

func TestBridgePublicTLSOff(t *testing.T) {
	port := freePort(t, "tcp")
	e := newEnvWith(t, func(c *config.Config) { c.PublicPorts = config.PortSet{{Lo: port, Hi: port}} })
	b, _ := e.bridgeRelay("b", nil)
	var out struct{ Error string }
	e.api("POST", "/v1/bridges", map[string]any{"name": "t", "protocol": "tcp", "public": true, "listenPort": port,
		"toRelayId": b, "targetHost": "127.0.0.1", "targetPort": 1, "domainId": wildcardDomain(e), "subdomain": "t", "tls": true}, 400, &out)
	if !strings.Contains(out.Error, "TLS is off") {
		t.Fatal(out.Error)
	}
}

func TestSchemaBridgeTLS(t *testing.T) {
	port := freePort(t, "tcp")
	certs := newTestCerts(t, "turn.test")
	e := newEnvCerts(t, func(c *config.Config) {
		c.TLS = "acme"
		c.PublicPorts = config.PortSet{{Lo: port, Hi: port}}
	}, certs)
	e.bridgeRelay("home", nil)
	doc := fmt.Sprintf(`version: 1
domains: ["*.test"]
bridges:
  turns:
    public: true
    listen_port: %d
    to_relay: home
    target_host: 127.0.0.1
    domain: "*.test"
    subdomain: turn
    tls: true
`, port)
	e.schemaReq("POST", "/v1/schema/apply", e.token, doc, 200)
	var bs []struct {
		Slug string
		TLS  bool
	}
	e.api("GET", "/v1/bridges", nil, 200, &bs)
	if len(bs) != 1 || bs[0].Slug != "turns" || !bs[0].TLS {
		t.Fatalf("bridges: %+v", bs)
	}
	exported := e.schemaReq("GET", "/v1/schema/export", e.token, "", 200)
	if !strings.Contains(exported, "tls: true") {
		t.Fatal(exported)
	}
	// Dropping tls from the document turns it off again.
	e.schemaReq("POST", "/v1/schema/apply", e.token, strings.Replace(doc, "    tls: true\n", "", 1), 200)
	e.api("GET", "/v1/bridges", nil, 200, &bs)
	if bs[0].TLS {
		t.Fatalf("tls still on: %+v", bs)
	}
}
