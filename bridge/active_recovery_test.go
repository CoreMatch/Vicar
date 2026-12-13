package bridge

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/CoreMatch/Vicar/bridgeapi"
)

func TestActiveSendDatabaseRecoveryAndAuthorization(t *testing.T) {
	database := filepath.Join(t.TempDir(), "bridge.sqlite")
	adapter := recordingAdapter{delivered: make(chan Event, 16)}
	cfg := Config{
		Groups: map[string]Group{"community": {ExternalID: "test-group"}, "other": {ExternalID: "other-group"}},
		Services: map[string]Service{
			"mc": {producerToken: "mc-test", Destinations: []string{"community"}},
			"ha": {producerToken: "ha-test", Destinations: []string{"other"}},
		},
	}
	open := func() (*service, func() error) {
		t.Helper()
		db, closeDB, err := bridgeapi.OpenSQLite(database, schema)
		if err != nil {
			t.Fatal(err)
		}
		if err := recoverStore(db, time.Now()); err != nil {
			_ = closeDB()
			t.Fatal(err)
		}
		return &service{db: db, adapter: adapter, config: cfg, ctx: t.Context()}, closeDB
	}

	b, closeDB := open()
	defer func() { _ = closeDB() }()
	submit := func(key, token, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, "/v1/messages", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+token)
		r.Header.Set("Idempotency-Key", key)
		b.submitHTTP(w, r)
		return w
	}
	status := func(id, token string, want int) MessageStatus {
		t.Helper()
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodGet, "/v1/messages/"+id, nil)
		r.Header.Set("Authorization", "Bearer "+token)
		r.SetPathValue("message_id", id)
		b.statusHTTP(w, r)
		if w.Code != want {
			t.Fatalf("status HTTP %d, want %d: %s", w.Code, want, w.Body)
		}
		var result struct{ Data MessageStatus }
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result.Data
	}
	read := func(id string) work {
		t.Helper()
		row, err := scanWork(b.db.QueryRow("SELECT "+columns+" FROM work WHERE id=?", id))
		if err != nil {
			t.Fatal(err)
		}
		return row
	}

	const body = `{"destination":"community","text":"Test transition"}`
	happyResponse := submit("delivered", "mc-test", body)
	var happy struct{ Data Submission }
	if err := json.Unmarshal(happyResponse.Body.Bytes(), &happy); err != nil || happyResponse.Code != http.StatusAccepted {
		t.Fatalf("proactive submit: HTTP %d, %v", happyResponse.Code, err)
	}
	if row := read(happy.Data.ID); row.status != "queued" || row.replyID.Valid {
		t.Fatalf("expected queued proactive send: %+v", row)
	} else if err := b.deliver(row, row.text.String); err != nil {
		t.Fatal(err)
	}
	select {
	case delivery := <-adapter.delivered:
		if delivery.Group != "test-group" || delivery.Content != "Test transition" || delivery.ID != "" {
			t.Fatalf("unexpected proactive delivery: %+v", delivery)
		}
	default:
		t.Fatal("active send did not reach the simulated provider")
	}
	if result := status(happy.Data.ID, "mc-test", http.StatusOK); result.Status != "delivered" {
		t.Fatalf("accepted message state: %+v", result)
	}
	var concurrent [8]*httptest.ResponseRecorder
	var group sync.WaitGroup
	for i := range concurrent {
		group.Go(func() { concurrent[i] = submit("repeated", "mc-test", body) })
	}
	group.Wait()

	var id string
	var newCount int
	for _, response := range concurrent {
		if response.Code == http.StatusAccepted {
			newCount++
		} else if response.Code != http.StatusOK {
			t.Fatalf("duplicate HTTP %d: %s", response.Code, response.Body)
		}
		var reply struct{ Data Submission }
		if err := json.Unmarshal(response.Body.Bytes(), &reply); err != nil {
			t.Fatal(err)
		}
		if id == "" {
			id = reply.Data.ID
		}
		if id == "" || reply.Data.ID != id || reply.Data.Status != "queued" {
			t.Fatalf("duplicate returned a different result: %+v", reply.Data)
		}
	}
	if newCount != 1 {
		t.Fatalf("accepted %d new submissions, want 1", newCount)
	}
	if response := submit("repeated", "mc-test", strings.Replace(body, "Test transition", "Other text", 1)); response.Code != http.StatusConflict {
		t.Fatalf("different content with same key: HTTP %d", response.Code)
	}
	if response := submit("denied", "ha-test", body); response.Code != http.StatusForbidden {
		t.Fatalf("other producer submitted to unauthorized group: HTTP %d", response.Code)
	}
	if response := submit("invalid", "bad-test", body); response.Code != http.StatusUnauthorized {
		t.Fatalf("invalid credential: HTTP %d", response.Code)
	}

	row := read(id)
	// SQLite must already contain the sending state if the process loses its
	// connection after the provider accepts the message.
	if _, err := b.db.Exec(`CREATE TRIGGER lose_ack BEFORE UPDATE OF status ON work
		WHEN OLD.status='sending' AND NEW.status='delivered'
		BEGIN SELECT RAISE(ABORT, 'simulated failed delivery commit'); END`); err != nil {
		t.Fatal(err)
	}
	if err := b.deliver(row, row.text.String); err == nil {
		t.Fatal("simulated loss did not interrupt the delivery commit")
	}
	select {
	case delivery := <-adapter.delivered:
		if delivery.Group != "test-group" || delivery.Content != "Test transition" || delivery.ID != "" {
			t.Fatalf("unexpected proactive delivery: %+v", delivery)
		}
	default:
		t.Fatal("active send did not reach the simulated provider")
	}
	if state := read(id).status; state != "sending" {
		t.Fatalf("state before restart = %q", state)
	}

	deniedResponse := submit("revoked", "ha-test", `{"destination":"other","text":"Queued before revocation"}`)
	var denied struct{ Data Submission }
	if err := json.Unmarshal(deniedResponse.Body.Bytes(), &denied); err != nil || deniedResponse.Code != http.StatusAccepted {
		t.Fatalf("queue before revocation: HTTP %d, %v", deniedResponse.Code, err)
	}
	if err := closeDB(); err != nil {
		t.Fatal(err)
	}
	cfg.Services["ha"] = Service{producerToken: "ha-test", Destinations: []string{"community"}}
	b, closeDB = open()
	if result := status(id, "mc-test", http.StatusOK); result.Status != "unknown" || result.Failure != "delivery_unknown" {
		t.Fatalf("lost delivery after restart: %+v", result)
	}
	status(id, "ha-test", http.StatusNotFound)
	if duplicate := submit("repeated", "mc-test", body); duplicate.Code != http.StatusOK ||
		!strings.Contains(duplicate.Body.String(), id) || !strings.Contains(duplicate.Body.String(), `"status":"unknown"`) {
		t.Fatalf("replayed submission after restart: HTTP %d, %s", duplicate.Code, duplicate.Body)
	}
	if row := read(id); row.text.Valid || row.replyID.Valid || row.attempts != 1 {
		t.Fatalf("unexpected persisted record after restart: %+v", row)
	}
	if _, err := b.db.Exec("DROP TRIGGER lose_ack"); err != nil {
		t.Fatal(err)
	}
	row = read(denied.Data.ID)
	if err := b.deliver(row, row.text.String); err != nil {
		t.Fatal(err)
	}
	if result := status(denied.Data.ID, "ha-test", http.StatusOK); result.Status != "failed" || result.Failure != "delivery_denied" {
		t.Fatalf("revoked send after restart: %+v", result)
	}
	select {
	case delivery := <-adapter.delivered:
		t.Fatalf("terminal or revoked work reached the adapter: %+v", delivery)
	default:
	}
}
