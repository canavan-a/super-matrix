// Package bridgepub runs public bridges: ports on the server itself that
// lead, through a relay, to a target on that relay's network. The server
// plays the part a relay plays for an ordinary bridge (tunnel.ListenBridge)
// and opens each stream straight to the far relay with Hub.Dial.
package bridgepub

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log"
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"

	"main/registry"
	"main/tunnel"
)

// Limits on who can hold what open on one public bridge.
const (
	perIPConns = 32   // TCP connections from one address
	perIPFlows = 64   // UDP senders (address:port) from one address
	perBridge  = 4096 // connections or senders in all
)

type active struct {
	l       tunnel.Listener
	tlsHost string // the name TLS is terminated for; "" passes bytes through
	bl      *tunnel.BridgeListener

	mu    sync.Mutex
	perIP map[netip.Addr]int
	total int
}

// Manager keeps the server listening on exactly the enabled public
// bridges' ports.
type Manager struct {
	reg  *registry.Registry
	hub  *tunnel.Hub
	addr string

	mu     sync.Mutex
	active map[string]*active
	health map[string]string // by port (PortID)
	portOf map[string]int    // PortID → port number

	// Certs gives TLS bridges their certificates; nil (TLS off on the
	// server) leaves them unbound, with an error in Health.
	Certs Certs

	// OnChange is called when a bridge's listen status changes.
	OnChange func()
}

// Certs is what TLS bridges need from the certificate manager.
type Certs interface {
	// ForHost is a TLS config serving host's certificate.
	ForHost(host string) *tls.Config
	// Warm gets host's certificate ahead of the first client.
	Warm(host string)
}

// New makes a manager that binds public bridges on addr ("" for all
// addresses).
func New(reg *registry.Registry, hub *tunnel.Hub, addr string) *Manager {
	return &Manager{reg: reg, hub: hub, addr: addr, active: map[string]*active{}, health: map[string]string{}}
}

// Run retries ports that couldn't be bound until ctx ends, then closes
// every listener.
func (m *Manager) Run(ctx context.Context) {
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			m.closeAll()
			return
		case <-t.C:
			m.Reconcile()
		}
	}
}

// Reconcile opens listeners for new public bridges and closes those of
// removed, disabled or changed ones.
func (m *Manager) Reconcile() {
	type spec struct {
		l       tunnel.Listener
		tlsHost string
		bridge  string // the bridge's ID; the key is its port's (PortID)
	}
	// One listener per port: a ranged bridge is a block of them.
	want := map[string]spec{}
	for _, b := range m.reg.PublicBridges() {
		for k := 0; k < b.Ports(); k++ {
			l := b.Listener()
			l.ID, l.Host, l.Port = b.PortID(k), m.addr, b.ListenPort+k
			s := spec{l: l, bridge: b.ID}
			if b.TLS && b.Protocol == "tcp" && b.Host != "" {
				s.tlsHost = b.Host
			}
			want[l.ID] = s
		}
	}
	m.mu.Lock()
	for id, a := range m.active {
		if w, ok := want[id]; !ok || w.l != a.l || w.tlsHost != a.tlsHost {
			a.bl.Close()
			delete(m.active, id)
		}
	}
	health := make(map[string]string, len(want))
	m.portOf = make(map[string]int, len(want))
	for id, s := range want {
		m.portOf[id] = s.l.Port
	}
	for id, s := range want {
		l := s.l
		if _, ok := m.active[id]; ok {
			health[id] = "ok"
			continue
		}
		var tlsConf *tls.Config
		if s.tlsHost != "" {
			if m.Certs == nil {
				health[id] = "tls: TLS is off on this server"
				continue
			}
			tlsConf = m.Certs.ForHost(s.tlsHost)
			m.Certs.Warm(s.tlsHost)
		}
		a := &active{l: l, tlsHost: s.tlsHost, perIP: map[netip.Addr]int{}}
		bl, err := tunnel.ListenBridgeTLS(l, m.opener(s.bridge, id), m.admit(s.bridge, a), tlsConf)
		if err != nil {
			if m.health[id] != "listen: "+err.Error() {
				log.Printf("public bridge %s on %s/%d: %v", id, l.Protocol, l.Port, err)
			}
			health[id] = "listen: " + err.Error()
			continue
		}
		a.bl = bl
		m.active[id] = a
		health[id] = "ok"
		if s.tlsHost != "" {
			log.Printf("public bridge %s listening on %s :%d (TLS for %s)", id, l.Protocol, l.Port, s.tlsHost)
		} else {
			log.Printf("public bridge %s listening on %s :%d", id, l.Protocol, l.Port)
		}
	}
	changed := !sameMap(health, m.health)
	m.health = health
	m.mu.Unlock()
	if changed && m.OnChange != nil {
		m.OnChange()
	}
}

// Health is each public bridge's listen status: "ok", or the bind error
// (for a range, the first port that failed, named).
func (m *Manager) Health() map[string]string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]string, len(m.health))
	for k, v := range m.health {
		id, _, ranged := strings.Cut(k, "/")
		if ranged && v != "ok" {
			if a := m.portOf[k]; a > 0 {
				v = fmt.Sprintf("port %d: %s", a, v)
			}
		}
		if cur, seen := out[id]; !seen || (cur == "ok" && v != "ok") {
			out[id] = v
		}
	}
	return out
}

func (m *Manager) closeAll() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, a := range m.active {
		a.bl.Close()
		delete(m.active, id)
	}
}

var errGone = errors.New("bridge disabled or deleted")

// opener opens streams for one port of bridge id: to the far relay's target
// for that port.
func (m *Manager) opener(id, port string) tunnel.Opener {
	return func(ctx context.Context) (net.Conn, error) {
		b := m.reg.Bridge(id)
		if b == nil || !b.Enabled || !b.Public() {
			return nil, errGone
		}
		return m.hub.Dial(ctx, b.ToRelayID, port)
	}
}

// admit checks the bridge's allow list (as it is now, so edits apply to
// new connections without rebinding) and the per-address limits.
func (m *Manager) admit(id string, a *active) tunnel.Admit {
	limit := perIPConns
	if a.l.Protocol == "udp" {
		limit = perIPFlows
	}
	return func(ip netip.Addr) (func(), bool) {
		b := m.reg.Bridge(id)
		if b == nil || !b.Allowed(ip) {
			return nil, false
		}
		a.mu.Lock()
		defer a.mu.Unlock()
		if a.perIP[ip] >= limit || a.total >= perBridge {
			return nil, false
		}
		a.perIP[ip]++
		a.total++
		var once sync.Once
		return func() {
			once.Do(func() {
				a.mu.Lock()
				defer a.mu.Unlock()
				if a.perIP[ip]--; a.perIP[ip] <= 0 {
					delete(a.perIP, ip)
				}
				a.total--
			})
		}, true
	}
}

func sameMap(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}
	return true
}
