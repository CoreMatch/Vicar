package bridge

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/CoreMatch/Vicar/bridgeapi"
	"github.com/google/uuid"
)

type service struct {
	config  Config
	adapter Adapter
	feature Feature
	byGroup map[string]string
	db      *sql.DB
	client  *http.Client
	ctx     context.Context
	wg      sync.WaitGroup
	healthy atomic.Bool
}

func Serve(ctx context.Context, config Config, adapter Adapter, register FeatureRegistrar) error {
	if err := config.validate(); err != nil {
		return err
	}
	db, closeDB, err := bridgeapi.OpenSQLite(config.Database, schema)
	if err != nil {
		return err
	}
	defer closeDB()
	if err := recoverStore(db, time.Now()); err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	b := &service{
		config: config, adapter: adapter, db: db, ctx: ctx,
		client: bridgeapi.Client(2500 * time.Millisecond), byGroup: make(map[string]string),
	}
	for destination, group := range config.Groups {
		b.byGroup[group.ExternalID] = destination
	}
	b.healthy.Store(true)
	mux := bridgeapi.Mux(func() bool { return b.healthy.Load() && adapter.Ready() })
	mux.HandleFunc("POST /v1/messages", b.submitHTTP)
	mux.HandleFunc("GET /v1/messages/{message_id}", b.statusHTTP)
	if register != nil {
		b.feature, err = register(Dependencies{
			Mux: mux, DB: db, Adapter: adapter, Groups: config.Groups,
			Submit: b.submit, Statuses: b.panelStatuses,
		})
		if err != nil {
			return err
		}
	}
	adapterDone := make(chan error, 1)
	b.wg.Go(func() {
		adapterDone <- adapter.Run(ctx, b.admit)
		cancel()
	})
	b.wg.Go(b.run)
	err = config.Listener.Serve(ctx, mux)
	cancel()
	b.wg.Wait()
	if b.feature != nil {
		b.feature.Close()
	}
	return errors.Join(err, <-adapterDone)
}

func (b *service) producer(r *http.Request) (string, Service, bool) {
	for name, service := range b.config.Services {
		if bridgeapi.Authorized(r.Header.Get("Authorization"), service.producerToken) {
			return name, service, true
		}
	}
	return "", Service{}, false
}

func (b *service) submitHTTP(w http.ResponseWriter, r *http.Request) {
	name, service, ok := b.producer(r)
	if !ok {
		bridgeapi.Failure(w, 401, "invalid_credentials", "Invalid producer credential")
		return
	}
	var fields map[string]json.RawMessage
	err := bridgeapi.Decode(r.Body, 8192, &fields)
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		bridgeapi.Failure(w, 413, "invalid_request", "Request body is too large")
		return
	}
	var text, destination string
	key := r.Header.Get("Idempotency-Key")
	if err != nil || len(fields) != 2 || json.Unmarshal(fields["destination"], &destination) != nil ||
		json.Unmarshal(fields["text"], &text) != nil || !bridgeapi.DestinationPattern.MatchString(destination) ||
		!bridgeapi.KeyPattern.MatchString(key) || PlainText(text) == "" {
		bridgeapi.Failure(w, 400, "invalid_request", "Invalid message or idempotency key")
		return
	}
	if !slices.Contains(service.Destinations, destination) {
		bridgeapi.Failure(w, 403, "insufficient_auth_level", "Destination is not authorized")
		return
	}
	result, err := b.submit(name, destination, key, PlainText(text), 2*time.Minute)
	switch {
	case errors.Is(err, ErrConflict):
		bridgeapi.Failure(w, 409, "botbridge_idempotency_conflict", "Idempotency key already used")
	case errors.Is(err, ErrCapacity):
		w.Header().Set("Retry-After", "2")
		bridgeapi.Failure(w, 429, "botbridge_capacity_reached", "Producer queue is full")
	case err != nil:
		b.unavailable(w, err)
	default:
		status := 200
		if result.Created {
			status = 202
		}
		bridgeapi.Success(w, status, result.MessageStatus)
	}
}

func (b *service) statusHTTP(w http.ResponseWriter, r *http.Request) {
	name, _, ok := b.producer(r)
	if !ok {
		bridgeapi.Failure(w, 401, "invalid_credentials", "Invalid producer credential")
		return
	}
	row, err := scanWork(b.db.QueryRow("SELECT "+columns+" FROM work WHERE id=? AND service=? AND kind='active'",
		r.PathValue("message_id"), name))
	switch {
	case errors.Is(err, sql.ErrNoRows):
		bridgeapi.Failure(w, 404, "botbridge_message_not_found", "Message not found")
	case err != nil:
		b.unavailable(w, err)
	default:
		bridgeapi.Success(w, 200, statusData(row))
	}
}

func (b *service) unavailable(w http.ResponseWriter, err error) {
	slog.Error("Bridge HTTP handler failed", "error", err)
	bridgeapi.Failure(w, 503, "botbridge_unavailable", "Service unavailable")
}

func (b *service) workerError(err error) {
	if err != nil {
		b.healthy.Store(false)
		slog.Error("Durable worker failed", "error", err)
	}
}

func (b *service) admit(event Event) {
	if b.ctx.Err() != nil || !b.healthy.Load() || event.Bot || (!event.Plain && !event.Quoted) ||
		event.ID == "" || strings.ContainsAny(event.Content, "\r\n") {
		return
	}
	destination, ok := b.byGroup[event.Group]
	if !ok {
		return
	}
	text := strings.Trim(event.Content, " \t")
	canForward := event.Mentioned && text != "" && !strings.HasPrefix(text, "/")
	if event.Quoted && !canForward {
		return
	}
	switch {
	case text == "/vicar" || (event.Mentioned && text == ""):
		text = "帮助"
	case strings.HasPrefix(text, "/") && len(text) > 1:
		text = text[1:]
	case !event.Mentioned || text == "/":
		return
	}
	if !event.Quoted && b.feature != nil && b.feature.Admit(event, destination, text) {
		return
	}
	var command string
	words := strings.FieldsFunc(text, func(r rune) bool { return r == ' ' || r == '\t' })
	if len(words) == 2 && words[1] == "status" && (words[0] == "mc" || words[0] == "ha") {
		// The v1 command grammar only collapses runs of inner ASCII whitespace.
		if text[0] == ' ' || text[0] == '\t' {
			return
		}
		command = words[0] + ".status"
	}
	group := b.config.Groups[destination]
	name := group.Routes[command]
	if name == "" || event.Quoted {
		if fallback, ok := b.feature.(MentionFallback); ok && command == "" && canForward {
			fallback.AdmitMention(event, destination, text)
		}
		return
	}
	b.workerError(b.enqueueCommand(event, destination, group.Locale, command, name))
}

func (b *service) enqueueCommand(event Event, destination, locale, command, name string) error {
	now := time.Now()
	key := identity(b.adapter.Name(), b.adapter.Instance(), event.Group, event.ID)
	id := uuid.NewSHA1(uuid.NameSpaceURL, []byte(key)).String()
	_, err := b.db.Exec(`INSERT OR IGNORE INTO work
		(id,kind,service,destination,request_key,command,provider_message_id,status,locale,sender,created,updated,due,expires)
		SELECT ?,'command',?,?,?,?,?,'queued',?,?,?,?,?,?
		WHERE (SELECT count(*) FROM work WHERE service=? AND kind='command' AND status IN ('queued','handling','sending'))<32`,
		id, name, destination, key, command, event.ID, locale, event.Sender, now.UnixMilli(), now.UnixMilli(), now.UnixMilli(),
		now.Add(30*time.Second).UnixMilli(), name)
	return err
}

func unavailableText(locale string) string {
	if locale == "en" {
		return "Service status is temporarily unavailable. Try again shortly."
	}
	return "暂时无法取得服务状态，请稍后查询。"
}

func (b *service) panelStatuses(ctx context.Context, event Event, destination, locale string) []string {
	routes := b.config.Groups[destination].Routes
	now := time.Now()
	var results []string
	var wg sync.WaitGroup
	for _, command := range []string{"mc.status", "ha.status"} {
		name := routes[command]
		if name == "" {
			continue
		}
		results = append(results, "")
	}
	i := 0
	for _, command := range []string{"mc.status", "ha.status"} {
		name := routes[command]
		if name == "" {
			continue
		}
		index := i
		i++
		wg.Go(func() {
			key := identity(b.adapter.Name(), b.adapter.Instance(), event.Group, event.ID, command)
			id := uuid.NewSHA1(uuid.NameSpaceURL, []byte(key)).String()
			text := b.commandReply(ctx, id, name, command, destination, locale, now)
			if text == "" {
				label := strings.ToUpper(command[:2]) + " 状态"
				if locale == "en" {
					label = strings.ToUpper(command[:2]) + " status"
				}
				text = label + " · " + unavailableText(locale)
			}
			results[index] = text
		})
	}
	wg.Wait()
	return results
}

func (b *service) commandReply(ctx context.Context, id, service, command, destination, locale string, created time.Time) string {
	config, ok := b.config.Services[service]
	if !ok {
		return ""
	}
	ctx, cancel := context.WithDeadline(ctx, created.Add(6*time.Second))
	defer cancel()
	payload, err := json.Marshal(bridgeapi.Command{
		SpecVersion: "1.0", ID: id, Source: b.config.Source, Type: bridgeapi.CommandType,
		Time: created.UTC(), DataContentType: "application/json",
		Data: bridgeapi.CommandData{Command: command, Destination: destination, Locale: locale},
	})
	if err != nil {
		return ""
	}
	for attempt := 0; attempt < 2 && ctx.Err() == nil; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, config.CommandURL, bytes.NewReader(payload))
		if err != nil {
			return ""
		}
		req.Header.Set("Content-Type", "application/cloudevents+json")
		req.Header.Set("Authorization", "Bearer "+config.commandToken)
		res, err := b.client.Do(req)
		if err == nil {
			if res.StatusCode >= 200 && res.StatusCode < 300 {
				var reply struct {
					Success bool `json:"success"`
					Data    struct {
						Reply struct {
							Text string `json:"text"`
						} `json:"reply"`
					} `json:"data"`
				}
				err := bridgeapi.Decode(res.Body, 8192, &reply)
				res.Body.Close()
				if err == nil && reply.Success {
					return PlainText(reply.Data.Reply.Text)
				}
				return ""
			}
			res.Body.Close()
			if res.StatusCode < 500 && res.StatusCode != 408 && res.StatusCode != 429 {
				return ""
			}
		}
		if attempt == 0 {
			select {
			case <-ctx.Done():
				return ""
			case <-time.After(100 * time.Millisecond):
			}
		}
	}
	return ""
}
