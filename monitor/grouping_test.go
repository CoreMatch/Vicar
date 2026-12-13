package monitor

import (
	"path/filepath"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/CoreMatch/Vicar/bridgeapi"
)

func TestHAGroupingRestartsAfterStaleEvidence(t *testing.T) {
	database := filepath.Join(t.TempDir(), "monitor.sqlite")
	db, closeDB, err := bridgeapi.OpenSQLite(database, schema)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = closeDB() }()
	checks := make(map[string]Check)
	capabilities := []string{"profile", "join", "skins"}
	for _, id := range capabilities {
		checks[id+".health"] = Check{ID: id + ".health", Interval: 30 * time.Second}
		checks[id+".smoke"] = Check{ID: id + ".smoke", Interval: time.Minute}
	}
	var notices [][]Change
	s := &service{
		db: db, checks: checks,
		profile: Profile{Capabilities: capabilities, GroupWindow: time.Minute,
			Notice: func(_ string, changes []Change, _ time.Time) string {
				notices = append(notices, slices.Clone(changes))
				return "HA transition " + strconv.Itoa(len(notices))
			}},
	}
	now := time.Unix(2_000_000_000, 0)
	start := now
	observe := func(at time.Duration, failing []string) {
		t.Helper()
		now = start.Add(at)
		for _, id := range capabilities {
			for _, role := range []string{".health", ".smoke"} {
				if err := s.record(checks[id+role], Result{OK: role == ".health" || !slices.Contains(failing, id)}, now); err != nil {
					t.Fatal(err)
				}
			}
		}
		if err := s.changes(now); err != nil {
			t.Fatal(err)
		}
	}
	assertState := func(want string) {
		t.Helper()
		for _, id := range capabilities {
			got, err := s.status(s.db, id, now)
			if err != nil || got.State != want {
				t.Fatalf("%s state: %s, want %s, error %v", id, got.State, want, err)
			}
		}
	}

	observe(0, nil)
	assertState("unknown")
	observe(time.Minute, nil)
	assertState("available")
	observe(2*time.Minute, capabilities)
	observe(3*time.Minute, capabilities)
	assertState("available")
	observe(4*time.Minute, capabilities)
	assertState("degraded")
	if len(notices) != 0 {
		t.Fatalf("confirmed failures left the grouping window early: %v", notices)
	}

	// The pending incident did not leave the outbox before the samples expired.
	// Reopen the same store after a disconnected interval.
	if err := closeDB(); err != nil {
		t.Fatal(err)
	}
	db, closeDB, err = bridgeapi.OpenSQLite(database, schema)
	if err != nil {
		t.Fatal(err)
	}
	s.db = db
	now = start.Add(8 * time.Minute)
	assertState("unknown")
	if err := s.changes(now); err != nil {
		t.Fatal(err)
	}
	observe(9*time.Minute, capabilities)
	observe(10*time.Minute, capabilities)
	observe(11*time.Minute, capabilities)
	assertState("degraded")
	if len(notices) != 0 {
		t.Fatalf("fresh confirmation bypassed the grouping window: %v", notices)
	}
	observe(12*time.Minute, capabilities)
	if len(notices) != 1 || len(notices[0]) != len(capabilities) {
		t.Fatalf("expected one notice grouping all degraded capabilities: %v", notices)
	}
	for i, change := range notices[0] {
		if change.ID != capabilities[i] || change.State != "degraded" {
			t.Fatalf("unexpected grouped change: %+v", change)
		}
	}

	var failureID string
	if err := db.QueryRow("SELECT id FROM notices").Scan(&failureID); err != nil {
		t.Fatal(err)
	}
	if err := s.settleNotice(failureID, acceptedDelivery, now); err != nil {
		t.Fatal(err)
	}
	observe(13*time.Minute, nil)
	observe(14*time.Minute, nil)
	if len(notices) != 1 {
		t.Fatalf("recovery left its grouping window early: %v", notices)
	}
	observe(15*time.Minute, nil)
	observe(16*time.Minute, nil)
	if len(notices) != 2 || len(notices[1]) != len(capabilities) {
		t.Fatalf("expected one grouped recovery: %v", notices)
	}
	for _, change := range notices[1] {
		if change.State != "available" {
			t.Fatalf("unexpected recovery: %+v", change)
		}
	}
	var pending string
	if err := db.QueryRow("SELECT COALESCE(group_concat(text), '') FROM notices").Scan(&pending); err != nil {
		t.Fatal(err)
	}
	if pending != "HA transition 2" {
		t.Fatalf("expired notice or duplicate remained in the outbox: %q", pending)
	}
}
