package config

import "testing"

func TestMaxSchemaMB(t *testing.T) {
	t.Setenv("SUPERMATRIX_ADMIN_HOST", "matrix.test")
	t.Setenv("SUPERMATRIX_ROOT_PASSWORD", "pw")
	t.Setenv("SUPERMATRIX_ROOT_PASSWORD_FILE", "")
	for v, want := range map[string]int{"": 16, "1": 1, "24": 24, "0": 0, "25": 0, "-1": 0, "8MB": 0} {
		t.Setenv("SUPERMATRIX_MAX_SCHEMA_MB", v)
		c, err := Load()
		if want == 0 {
			if err == nil {
				t.Errorf("%q: accepted", v)
			}
			continue
		}
		if err != nil || c.SchemaMB() != want {
			t.Errorf("%q: got %d, %v; want %d", v, c.SchemaMB(), err, want)
		}
	}
}
