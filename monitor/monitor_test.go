package monitor

import (
	"testing"
	"time"

	"github.com/CoreMatch/Vicar/bridgeapi"
)

func TestTransitionBaselineDebounceAndRecovery(t *testing.T) {
	db, closeDB, err := bridgeapi.OpenSQLite(":memory:", schema)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDB()
	check := Check{ID: "mc.health", Interval: 30 * time.Second}
	s := &service{db: db, checks: map[string]Check{check.ID: check}, profile: Profile{
		Capabilities: []string{"mc"},
		Notice:       func(_ string, changes []Change, _ time.Time) string { return changes[0].State },
	}}
	// Begin with a SQLite observation written in the existing v1 format.
	now := time.Now()
	_, err = db.Exec("INSERT INTO samples VALUES ('mc.health',NULL,1,1,?,?)",
		now.UnixMilli(), `{"ok":true,"online":0}`)
	if err != nil {
		t.Fatal(err)
	}
	record := func(ok bool, samples int) {
		t.Helper()
		for range samples {
			now = now.Add(30 * time.Second)
			if err := s.record(check, Result{OK: ok}, now); err != nil {
				t.Fatal(err)
			}
			if err := s.changes(now); err != nil {
				t.Fatal(err)
			}
		}
	}
	notices := func(want int) {
		t.Helper()
		var found int
		if err := db.QueryRow("SELECT count(*) FROM notices").Scan(&found); err != nil || found != want {
			t.Fatalf("want %d notices, got %d, %v", want, found, err)
		}
	}
	record(true, 1)
	notices(0)
	record(false, 1)
	record(true, 1)
	notices(0)
	record(false, 2)
	notices(0)
	record(false, 1)
	notices(1)
	record(true, 2)
	notices(2)
}
