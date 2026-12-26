package e2etest

import (
	"strings"
	"testing"

	"main/config"
)

// Plan and apply take documents up to the configured size and say what the
// limit is past it.
func TestSchemaMaxSize(t *testing.T) {
	docOf := func(bytes int) string {
		const head = "version: 1\n"
		return head + "#" + strings.Repeat("x", bytes-len(head)-2) + "\n"
	}
	try := func(e *env, atMost string, fits, over int) {
		t.Helper()
		for _, path := range []string{"/v1/schema/plan", "/v1/schema/apply"} {
			e.schemaReq("POST", path, e.token, docOf(fits), 200)
			if out := e.schemaReq("POST", path, e.token, docOf(over), 413); !strings.Contains(out, "at most "+atMost+" MB") {
				t.Fatalf("%s: %s", path, out)
			}
		}
	}
	try(newEnv(t), "16", 5<<20, 16<<20+1) // 5 MB was refused when the limit was fixed at 4
	try(newEnvWith(t, func(c *config.Config) { c.MaxSchemaMB = 1 }), "1", 1<<20, 1<<20+1)
}
