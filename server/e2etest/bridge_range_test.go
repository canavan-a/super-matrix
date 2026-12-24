package e2etest

import (
	"fmt"
	"net"
	"strconv"
	"testing"

	"main/config"
)

// udpBlock finds n consecutive free UDP ports on loopback and, with serve,
// answers on each with "<port>:<msg>" so a reply says which one it came from.
func udpBlock(t *testing.T, n int, serve bool) int {
	t.Helper()
	for try := 0; try < 50; try++ {
		base := freePort(t, "udp")
		if base+n > 65535 {
			continue
		}
		var held []*net.UDPConn
		ok := true
		for k := 0; k < n; k++ {
			pc, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: base + k})
			if err != nil {
				ok = false
				break
			}
			held = append(held, pc)
		}
		if !ok || !serve {
			for _, pc := range held {
				pc.Close()
			}
			if ok {
				return base
			}
			continue
		}
		for _, pc := range held {
			pc := pc
			t.Cleanup(func() { pc.Close() })
			port := strconv.Itoa(pc.LocalAddr().(*net.UDPAddr).Port)
			go func() {
				buf := make([]byte, 2048)
				for {
					m, from, err := pc.ReadFromUDP(buf)
					if err != nil {
						return
					}
					_, _ = pc.WriteToUDP([]byte(port+":"+string(buf[:m])), from)
				}
			}()
		}
		return base
	}
	t.Fatal("no block of free UDP ports")
	return 0
}

func udpAsk(c *net.UDPConn, msg string) (string, error) {
	if _, err := c.Write([]byte(msg)); err != nil {
		return "", err
	}
	buf := make([]byte, 2048)
	n, err := c.Read(buf)
	return string(buf[:n]), err
}

// A public bridge for a block of ports: port N leads to target_port + (N -
// listen_port), one relay target each, health folded into the bridge.
func TestBridgePublicPortRange(t *testing.T) {
	const n = 3
	pub := udpBlock(t, n, false)
	target := udpBlock(t, n, true)
	e := newEnvWith(t, func(c *config.Config) { c.PublicPorts = config.PortSet{{Lo: pub - 1, Hi: pub + n}} })
	relay, _ := e.bridgeRelay("b", nil)

	var br struct {
		ID            string
		PublicAddress string
		PortCount     int
	}
	e.api("POST", "/v1/bridges", map[string]any{"name": "rtp", "protocol": "udp", "public": true, "listenPort": pub, "portCount": n,
		"toRelayId": relay, "targetHost": "127.0.0.1", "targetPort": target}, 201, &br)
	if br.PortCount != n || br.PublicAddress != fmt.Sprintf("127.0.0.1:%d-%d", pub, pub+n-1) {
		t.Fatalf("bridge %+v", br)
	}
	for k := 0; k < n; k++ {
		c := dialUDP(t, pub+k)
		want := fmt.Sprintf("%d:hi", target+k)
		e.waitFor(func() bool { got, err := udpAsk(c, "hi"); return err == nil && got == want })
	}
	// The relay's health for it is one entry, keyed by the bridge.
	e.waitFor(func() bool {
		var st struct {
			Relays map[string]struct{ Health map[string]string }
		}
		e.api("GET", "/v1/status", nil, 200, &st)
		h := st.Relays[relay].Health
		_, split := h[br.ID+"/0"]
		return h[br.ID] == "ok" && !split
	})

	// Overlaps, either way, are refused; so are ranges on relays, past
	// 65535, outside the allowed ports, or too long.
	post := func(body map[string]any, code int) {
		t.Helper()
		in := map[string]any{"name": "x", "protocol": "udp", "toRelayId": relay, "targetHost": "127.0.0.1", "targetPort": 9}
		for k, v := range body {
			in[k] = v
		}
		e.api("POST", "/v1/bridges", in, code, nil)
	}
	post(map[string]any{"public": true, "listenPort": pub + 1}, 409)
	post(map[string]any{"public": true, "listenPort": pub - 1, "portCount": 2}, 409)
	post(map[string]any{"public": true, "listenPort": pub + n, "portCount": 2}, 400)
	post(map[string]any{"public": true, "listenPort": pub, "portCount": 1001}, 400)
	other, _ := e.bridgeRelay("a", nil)
	post(map[string]any{"fromRelayId": other, "listenPort": 40000, "portCount": 2}, 400)
	post(map[string]any{"fromRelayId": other, "listenPort": 40000}, 201)
	// TCP shares no ports with UDP.
	post(map[string]any{"public": true, "protocol": "tcp", "listenPort": pub + 1}, 201)
}
