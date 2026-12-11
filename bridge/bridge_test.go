package bridge

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/CoreMatch/Vicar/bridgeapi"
)

type recordingAdapter struct{ delivered chan Event }

type mentionRecorder struct {
	Feature
	texts []string
}

func (*mentionRecorder) Admit(_ Event, _, text string) bool {
	return text == "帮助" || text == "bind"
}

func (f *mentionRecorder) AdmitMention(_ Event, _, text string) { f.texts = append(f.texts, text) }

func TestMentionFallbackRunsAfterCommands(t *testing.T) {
	feature := &mentionRecorder{}
	s := &service{ctx: context.Background(), feature: feature, byGroup: map[string]string{"group": "community"}}
	s.healthy.Store(true)
	for _, text := range []string{"", "bind", "ha status", "mc\tstatus", "/unknown", "你好"} {
		s.admit(Event{Group: "group", ID: "message", Content: text, Plain: true, Mentioned: true})
	}
	s.admit(Event{Group: "group", ID: "message", Content: "普通群聊", Plain: true})
	s.admit(Event{Group: "group", ID: "message", Content: "附件", Mentioned: true})
	s.admit(Event{Group: "group", ID: "message", Content: "机器人", Plain: true, Mentioned: true, Bot: true})
	s.admit(Event{Group: "group", ID: "message", Content: "引用追问", Quoted: true, Mentioned: true})
	s.admit(Event{Group: "group", ID: "message", Content: "", Quoted: true, Mentioned: true})
	s.admit(Event{Group: "group", ID: "message", Content: "/bind", Quoted: true, Mentioned: true})
	s.admit(Event{Group: "group", ID: "message", Content: "ha status", Quoted: true, Mentioned: true})
	if len(feature.texts) != 2 || feature.texts[0] != "你好" || feature.texts[1] != "引用追问" {
		t.Fatalf("unexpected fallback messages: %q", feature.texts)
	}
}

func (recordingAdapter) Name() string                           { return "qq" }
func (recordingAdapter) Instance() string                       { return "test" }
func (recordingAdapter) Ready() bool                            { return true }
func (recordingAdapter) Run(context.Context, func(Event)) error { return nil }
func (a recordingAdapter) Send(ctx context.Context, group, text, replyID string) Delivery {
	a.delivered <- Event{Group: group, Content: text, ID: replyID}
	return Delivery{Status: "delivered"}
}

func TestV1QueueAndCommand(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var command bridgeapi.Command
		if err := bridgeapi.Decode(r.Body, 8192, &command); err != nil ||
			command.Data.Command != "mc.status" || command.Data.Destination != "community" ||
			r.Header.Get("Authorization") != "Bearer command" {
			t.Errorf("invalid callback %v, %v", command, err)
			w.WriteHeader(400)
			return
		}
		bridgeapi.Success(w, 200, map[string]any{"reply": map[string]string{"text": "Running"}})
	}))
	defer upstream.Close()
	db, closeDB, err := bridgeapi.OpenSQLite(":memory:", schema)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDB()
	adapter := recordingAdapter{make(chan Event, 8)}
	s := &service{
		adapter: adapter, db: db, client: upstream.Client(), ctx: context.Background(),
		byGroup: map[string]string{"group": "community"},
		config: Config{Source: "urn:vicar:test", Groups: map[string]Group{
			"community": {ExternalID: "group", Locale: "en", Routes: map[string]string{"mc.status": "mc"}},
		}, Services: map[string]Service{
			"mc": {CommandURL: upstream.URL, commandToken: "command", producerToken: "producer", Destinations: []string{"community"}},
		}},
	}
	s.healthy.Store(true)
	s.admit(Event{Group: "group", ID: "command", Sender: "sender", Content: "/mc status", Plain: true})
	s.admit(Event{Group: "group", ID: "command", Sender: "sender", Content: "/mc status", Plain: true})
	if !s.healthy.Load() {
		t.Fatal("enqueue failed")
	}
	var count int
	if err := db.QueryRow("SELECT count(*) FROM work WHERE kind='command'").Scan(&count); err != nil || count != 1 {
		t.Fatalf("want one queued command, got %d, %v", count, err)
	}
	row, err := scanWork(db.QueryRow("SELECT " + columns + " FROM work WHERE kind='command'"))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.processCommand(row); err != nil {
		t.Fatal(err)
	}
	if result := <-adapter.delivered; result.Content != "Running" || result.ID != "command" {
		t.Fatalf("unexpected command reply: %+v", result)
	}

	submit := func(body string, wantStatus int) Submission {
		r := httptest.NewRequest("POST", "/v1/messages", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer producer")
		r.Header.Set("Idempotency-Key", "test-key")
		w := httptest.NewRecorder()
		s.submitHTTP(w, r)
		if w.Code != wantStatus {
			t.Fatalf("want %d, got %d, %s", wantStatus, w.Code, w.Body)
		}
		var reply struct{ Data Submission }
		if err := json.NewDecoder(w.Body).Decode(&reply); err != nil {
			t.Fatal(err)
		}
		return reply.Data
	}
	first := submit(`{"destination":"community","text":"hello < & 文"}`, 202)
	second := submit(`{"destination":"community","text":" hello < & 文 "}`, 200)
	if first.ID == "" || first.ID != second.ID {
		t.Fatal("idempotent submission changed ID")
	}
	submit(`{"destination":"community","text":"different"}`, 409)
	if _, err := db.Exec("UPDATE work SET status='sending' WHERE id=?", first.ID); err != nil {
		t.Fatal(err)
	}
	if err := recoverStore(db, time.Now()); err != nil {
		t.Fatal(err)
	}
	row, err = scanWork(db.QueryRow("SELECT "+columns+" FROM work WHERE id=?", first.ID))
	if err != nil || row.status != "unknown" || row.failure.String != "delivery_unknown" {
		t.Fatalf("interrupted delivery was not recovered safely: %+v, %v", row, err)
	}
}
