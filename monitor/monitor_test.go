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
	s.config.AdditionalBridges = []Bridge{{BridgeURL: "http://127.0.0.1:8363"}, {BridgeURL: "http://127.0.0.1:8364"}}
	record(true, 2)
	notices(4)
	var routes int
	if err := db.QueryRow("SELECT COUNT(DISTINCT route) FROM notice_routes").Scan(&routes); err != nil || routes != 3 {
		t.Fatalf("got %d routes, %v", routes, err)
	}
	if err := s.changes(now.Add(3 * time.Minute)); err != nil {
		t.Fatal(err)
	}
	notices(0)
	if err := db.QueryRow("SELECT COUNT(*) FROM notice_routes").Scan(&routes); err != nil || routes != 0 {
		t.Fatal("stale routes", routes, err)
	}
}
