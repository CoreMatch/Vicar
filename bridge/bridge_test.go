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

func TestCommandClaimDoesNotResurrectExpiredWork(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("an expired command reached the service")
		bridgeapi.Success(w, 200, map[string]any{"reply": map[string]string{"text": "late reply"}})
	}))
	defer upstream.Close()
	for _, swept := range []bool{false, true} {
		name := "expired before sweep"
		if swept {
			name = "swept after selection"
		}
		t.Run(name, func(t *testing.T) {
			db, closeDB, err := bridgeapi.OpenSQLite(":memory:", schema)
			if err != nil {
				t.Fatal(err)
			}
			defer closeDB()
			adapter := recordingAdapter{make(chan Event, 1)}
			s := &service{
				adapter: adapter, db: db, client: upstream.Client(), ctx: t.Context(),
				byGroup: map[string]string{"group": "community"},
				config: Config{Source: "urn:vicar:test", Groups: map[string]Group{
					"community": {ExternalID: "group", Locale: "en", Routes: map[string]string{"mc.status": "mc"}},
				}, Services: map[string]Service{
					"mc": {CommandURL: upstream.URL, commandToken: "command"},
				}},
			}
			s.healthy.Store(true)
			s.admit(Event{Group: "group", ID: "late", Sender: "sender", Content: "/mc status", Plain: true})
			selected, err := scanWork(db.QueryRow("SELECT " + columns + " FROM work WHERE kind='command'"))
			if err != nil {
				t.Fatal(err)
			}
			if swept {
				if err := s.expire(time.UnixMilli(selected.expires)); err != nil {
					t.Fatal(err)
				}
			} else if _, err := db.Exec("UPDATE work SET expires=? WHERE id=?", time.Now().Add(-time.Second).UnixMilli(), selected.id); err != nil {
				t.Fatal(err)
			}
			if err := s.processCommand(selected); err != nil {
				t.Fatal(err)
			}
			if err := s.expire(time.Now()); err != nil {
				t.Fatal(err)
			}
			row, err := scanWork(db.QueryRow("SELECT "+columns+" FROM work WHERE id=?", selected.id))
			if err != nil || row.status != "failed" || row.failure.String != "delivery_expired" || row.text.Valid || row.sender.Valid || row.replyID.Valid {
				t.Fatalf("expired command was changed: %+v, %v", row, err)
			}
			select {
			case notice := <-adapter.delivered:
				t.Fatalf("expired command reached the group: %+v", notice)
			default:
			}
		})
	}
}

func TestCommandWorkerKeepsOtherRouteAvailableDuringHAOutage(t *testing.T) {
	haCalls := make(chan bridgeapi.Command, 2)
	releaseHA := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var event bridgeapi.Command
		if err := bridgeapi.Decode(r.Body, 8192, &event); err != nil {
			t.Errorf("invalid callback: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch r.URL.Path {
		case "/ha":
			if event.Data.Command != "ha.status" {
				t.Errorf("wrong HA event: %+v", event)
			}
			select {
			case haCalls <- event:
			default:
				t.Error("too many HA attempts")
			}
			select {
			case <-releaseHA:
			case <-r.Context().Done():
				return
			}
			w.WriteHeader(http.StatusServiceUnavailable)
		case "/mc":
			if event.Data.Command != "mc.status" {
				t.Errorf("wrong Minecraft event: %+v", event)
			}
			bridgeapi.Success(w, 200, map[string]any{"reply": map[string]string{"text": "Minecraft entry is reachable"}})
		default:
			t.Errorf("unexpected callback path: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()
	db, closeDB, err := bridgeapi.OpenSQLite(":memory:", schema)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDB()
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	adapter := recordingAdapter{make(chan Event, 4)}
	s := &service{
		adapter: adapter, db: db, client: bridgeapi.Client(2500 * time.Millisecond), ctx: ctx,
		byGroup: map[string]string{"group": "community"},
		config: Config{Source: "urn:vicar:test", Groups: map[string]Group{
			"community": {ExternalID: "group", Locale: "en", Routes: map[string]string{"mc.status": "mc", "ha.status": "ha"}},
		}, Services: map[string]Service{
			"mc": {CommandURL: upstream.URL + "/mc", commandToken: "mc-command"},
			"ha": {CommandURL: upstream.URL + "/ha", commandToken: "ha-command"},
		}},
	}
	s.healthy.Store(true)
	s.wg.Go(s.run)
	defer func() {
		cancel()
		s.wg.Wait()
	}()
	s.admit(Event{Group: "group", ID: "ha-message", Sender: "tester", Content: "/ha status", Plain: true})
	var first bridgeapi.Command
	select {
	case first = <-haCalls:
	case <-ctx.Done():
		t.Fatal("HA callback did not start")
	}
	s.admit(Event{Group: "group", ID: "mc-message", Sender: "tester", Content: "/mc status", Plain: true})
	select {
	case reply := <-adapter.delivered:
		if reply.ID != "mc-message" || reply.Content != "Minecraft entry is reachable" {
			t.Fatalf("expected Minecraft reply while HA is stalled, got %+v", reply)
		}
	case <-ctx.Done():
		t.Fatal("Minecraft reply waited on the HA route")
	}
	close(releaseHA)
	select {
	case retry := <-haCalls:
		if retry.ID != first.ID || retry.Source != first.Source {
			t.Fatalf("retry identity changed: first=%+v, retry=%+v", first, retry)
		}
	case <-ctx.Done():
		t.Fatal("no retry after transient HA failure")
	}
	select {
	case reply := <-adapter.delivered:
		if reply.ID != "ha-message" || reply.Content != unavailableText("en") {
			t.Fatalf("expected one localized HA error reply, got %+v", reply)
		}
	case <-ctx.Done():
		t.Fatal("HA failure did not produce a bounded reply")
	}
}
