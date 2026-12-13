package monitor

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/CoreMatch/Vicar/bridgeapi"
)

type outboxFixture struct {
	service   *service
	filename  string
	closeDB   func() error
	check     Check
	startedAt time.Time
}

func newOutboxFixture(t *testing.T, config Config) *outboxFixture {
	t.Helper()
	health := Check{ID: "join.health", Interval: 30 * time.Second}
	s := &service{
		ctx: t.Context(), config: config,
		client: bridgeapi.Client(time.Second), checks: map[string]Check{health.ID: health},
		profile: Profile{Capabilities: []string{"join"}, Notice: func(_ string, changes []Change, _ time.Time) string {
			return changes[0].State
		}},
	}
	f := &outboxFixture{
		service: s, check: health, startedAt: time.Now().Truncate(time.Second),
		filename: filepath.Join(t.TempDir(), "monitor.db"),
	}
	f.reopen(t)
	t.Cleanup(func() { _ = f.closeDB() })
	return f
}

func (f *outboxFixture) reopen(t *testing.T) {
	t.Helper()
	if f.closeDB != nil {
		if err := f.closeDB(); err != nil {
			t.Fatal(err)
		}
	}
	db, closeDB, err := bridgeapi.OpenSQLite(f.filename, schema)
	if err != nil {
		t.Fatal(err)
	}
	f.service.db, f.closeDB = db, closeDB
	if err := recoverNotices(db); err != nil {
		t.Fatal(err)
	}
}

func (f *outboxFixture) observe(t *testing.T, seconds int, ok bool) {
	t.Helper()
	now := f.at(seconds)
	if err := f.service.record(f.check, Result{OK: ok}, now); err != nil {
		t.Fatal(err)
	}
	if err := f.service.changes(now); err != nil {
		t.Fatal(err)
	}
}

func (f *outboxFixture) at(seconds int) time.Time {
	return f.startedAt.Add(time.Duration(seconds) * time.Second)
}

func (f *outboxFixture) incident(t *testing.T) {
	t.Helper()
	f.observe(t, 0, true)
	f.observe(t, 10, true)
	f.observe(t, 20, false)
	f.observe(t, 30, false)
	f.observe(t, 40, false)
}

func (f *outboxFixture) pending(t *testing.T, route Bridge) (id, body string) {
	t.Helper()
	if err := f.service.db.QueryRow(`
		SELECT coalesce(max(n.id),''),coalesce(max(n.text),'')
		FROM notices n JOIN notice_routes r USING(id) WHERE r.route=?`, route.key()).Scan(&id, &body); err != nil {
		t.Fatal(err)
	}
	return id, body
}

func TestOutboxRetriesExpiredUnsentOnFreshEvidencePerRoute(t *testing.T) {
	const token = "unit-test-producer"
	requests := make(chan string, 3)
	unavailable := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- r.Header.Get("Idempotency-Key")
		bridgeapi.Failure(w, http.StatusTooManyRequests, "botbridge_capacity_reached", "queue full")
	}))
	defer unavailable.Close()
	accepted := Bridge{BridgeURL: "http://127.0.0.1:2804", Destination: "primary"}
	rejected := Bridge{BridgeURL: unavailable.URL, Destination: "secondary", producerToken: token}
	f := newOutboxFixture(t, Config{
		BridgeURL: accepted.BridgeURL, Destination: accepted.Destination, AdditionalBridges: []Bridge{rejected},
	})
	f.incident(t)
	acceptedID, _ := f.pending(t, accepted)
	originalID, body := f.pending(t, rejected)
	if acceptedID == "" || originalID == "" || originalID == acceptedID || body != "unavailable" {
		t.Fatalf("incorrect initial outbox: accepted=%q secondary=%q %q", acceptedID, originalID, body)
	}
	if err := f.service.settleNotice(acceptedID, acceptedDelivery, f.at(41)); err != nil {
		t.Fatal(err)
	}
	f.service.send(rejected, originalID, body)
	f.service.send(rejected, originalID, body)
	for range 2 {
		select {
		case id := <-requests:
			if id != originalID {
				t.Fatalf("retry changed idempotency key to %q", id)
			}
		default:
			t.Fatal("missing bridge request")
		}
	}
	for _, seconds := range []int{60, 80, 100, 120, 140, 159} {
		f.observe(t, seconds, false)
	}
	if err := f.service.changes(f.at(160)); err != nil {
		t.Fatal(err)
	}
	if id, _ := f.pending(t, rejected); id != "" {
		t.Fatalf("reused expired notice with old evidence: %q", id)
	}
	f.observe(t, 161, false)
	if id, body := f.pending(t, rejected); id == "" || id == originalID || body != "unavailable" {
		t.Fatalf("fresh failure should get a new key: %q %q", id, body)
	}
	if id, _ := f.pending(t, accepted); id != "" {
		t.Fatalf("healthy bridge received a duplicate for the same incident: %q", id)
	}
}

func TestOutboxPreservesUncertainKeyAcrossRestart(t *testing.T) {
	f := newOutboxFixture(t, Config{BridgeURL: "http://127.0.0.1:2805", Destination: "primary"})
	route := f.service.config.bridges()[0]
	f.incident(t)
	originalID, _ := f.pending(t, route)
	started, err := f.service.startNotice(originalID, f.at(41))
	if err != nil || !started {
		t.Fatalf("mark notice in flight: %v", err)
	}
	f.reopen(t)
	if err := f.service.settleNotice(originalID, retryableDelivery, f.at(45)); err != nil {
		t.Fatal(err)
	}
	if id, _ := f.pending(t, route); id != originalID {
		t.Fatalf("restart or retry changed the uncertain idempotency key: %q", id)
	}
	for _, seconds := range []int{60, 80, 100, 120, 140, 160, 161, 170} {
		f.observe(t, seconds, false)
	}
	if id, _ := f.pending(t, route); id != "" {
		t.Fatalf("uncertain expiration produced a duplicate: %q", id)
	}
	f.observe(t, 180, true)
	f.observe(t, 190, true)
	if id, body := f.pending(t, route); id == "" || id == originalID || body != "available" {
		t.Fatalf("confirmed recovery: %q %q", id, body)
	}
}

func TestOutboxSuppressesRecoveryWhenFailureWasNeverSubmitted(t *testing.T) {
	f := newOutboxFixture(t, Config{BridgeURL: "http://127.0.0.1:2806", Destination: "primary"})
	route := f.service.config.bridges()[0]
	f.incident(t)
	originalID, _ := f.pending(t, route)
	if originalID == "" {
		t.Fatal("missing pending notice")
	}
	f.observe(t, 50, true)
	f.observe(t, 60, true)
	if id, _ := f.pending(t, route); id != "" {
		t.Fatalf("recovery should suppress unsent downtime and recovery: %q", id)
	}
	if started, err := f.service.startNotice(originalID, f.at(61)); err != nil || started {
		t.Fatalf("canceled downtime can still be transmitted: %v", err)
	}
}

func TestOutboxMigrationKeepsV1RouteBaselineAndPendingKey(t *testing.T) {
	f := newOutboxFixture(t, Config{BridgeURL: "http://127.0.0.1:2807", Destination: "main"})
	route := f.service.config.bridges()[0]
	if _, err := f.service.db.Exec("INSERT INTO capability VALUES ('join','affected',NULL,?)", f.at(0).UnixMilli()); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.db.Exec("INSERT INTO notices VALUES ('original','existing notice',?)", f.at(0).UnixMilli()); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.db.Exec("INSERT INTO notice_routes VALUES ('original',?)", route.key()); err != nil {
		t.Fatal(err)
	}
	f.observe(t, 10, false)
	f.observe(t, 20, false)
	f.observe(t, 30, false)
	if id, _ := f.pending(t, route); id != "original" {
		t.Fatalf("legacy idempotency key was lost: %q", id)
	}
	if err := f.service.settleNotice("original", acceptedDelivery, f.at(31)); err != nil {
		t.Fatal(err)
	}
	f.observe(t, 40, true)
	f.observe(t, 50, true)
	if id, body := f.pending(t, route); id == "" || body != "available" {
		t.Fatalf("recovery from migrated baseline: %q %q", id, body)
	}
}
