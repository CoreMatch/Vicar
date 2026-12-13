package monitor

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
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
	s := &service{db: db, checks: map[string]Check{check.ID: check},
		config: Config{AdditionalBridges: []Bridge{{BridgeURL: "http://127.0.0.1:2805"}, {BridgeURL: "http://127.0.0.1:2806"}}},
		profile: Profile{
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
	notices(3)
	for range 3 {
		var id string
		if err := db.QueryRow("SELECT id FROM notices LIMIT 1").Scan(&id); err != nil {
			t.Fatal(err)
		}
		if err := s.settleNotice(id, acceptedDelivery, now); err != nil {
			t.Fatal(err)
		}
	}
	record(true, 2)
	notices(3)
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

func TestIndependentBridges(t *testing.T) {
	db, closeDB, err := bridgeapi.OpenSQLite(":memory:", schema)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDB()
	receiver := func(destination, token string, status int) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var data map[string]string
			if json.NewDecoder(r.Body).Decode(&data) != nil || data["destination"] != destination || r.Header.Get("Authorization") != "Bearer "+token || r.Header.Get("Idempotency-Key") == "" {
				t.Error("misrouted notice", destination)
			}
			w.WriteHeader(status)
		}))
	}
	for i, name := range []string{"CMD", "SEND", "TG_CMD", "TG_SEND"} {
		t.Setenv(name, strings.Repeat(string(rune('a'+i)), 32))
	}
	first := receiver("primary", strings.Repeat("b", 32), 503)
	defer first.Close()
	second := receiver("secondary", strings.Repeat("d", 32), 202)
	defer second.Close()
	cfg := Config{Listener: bridgeapi.Listener{Database: ":memory:", Port: 2803}, BridgeURL: first.URL, Destination: "primary", CommandTokenEnv: "CMD", ProducerTokenEnv: "SEND", AdditionalBridges: []Bridge{{BridgeURL: second.URL, Destination: "secondary", CommandTokenEnv: "TG_CMD", ProducerTokenEnv: "TG_SEND"}}}
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	s := service{db: db, config: cfg, ctx: t.Context(), client: first.Client(), profile: Profile{Command: "mc.status", Reply: func(string, Snapshot) string { return "online" }}}
	s.healthy.Store(true)
	for _, b := range cfg.bridges() {
		for _, destination := range []string{"primary", "secondary"} {
			event := bridgeapi.Command{SpecVersion: "1.0", ID: "test", Source: "urn:test", Type: bridgeapi.CommandType, Time: time.Now(), DataContentType: "application/json", Data: bridgeapi.CommandData{Destination: destination, Locale: "en", Command: "mc.status"}}
			data, _ := json.Marshal(event)
			r := httptest.NewRequest("POST", "/v1/commands", bytes.NewReader(data))
			r.Header.Set("Content-Type", "application/cloudevents+json")
			r.Header.Set("Authorization", "Bearer "+b.commandToken)
			w := httptest.NewRecorder()
			s.command(w, r)
			want := 403
			if destination == b.Destination {
				want = 200
			}
			if w.Code != want {
				t.Fatal(destination, w.Code, w.Body)
			}
		}
		if _, err := db.Exec("INSERT INTO notices VALUES (?, 'test', ?)", b.Destination, time.Now().UnixMilli()); err != nil {
			t.Fatal(err)
		}
		s.send(b, b.Destination, "test")
	}
	var id string
	if err := db.QueryRow("SELECT group_concat(id) FROM notices").Scan(&id); err != nil || id != "primary" {
		t.Fatal(id, err)
	}
	cfg.AdditionalBridges[0].ProducerTokenEnv = "CMD"
	if cfg.Validate() == nil {
		t.Fatal("accepted shared credential")
	}
}
