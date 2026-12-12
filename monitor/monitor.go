// Package monitor serves Vicar status callbacks and publishes stable transitions.
package monitor

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/CoreMatch/Vicar/bridgeapi"
	"github.com/google/uuid"
)

const schema = `
CREATE TABLE IF NOT EXISTS samples (
	id TEXT PRIMARY KEY, stable INTEGER, sample INTEGER, streak INTEGER NOT NULL,
	observed INTEGER NOT NULL, detail TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS capability (
	id TEXT PRIMARY KEY, notified TEXT NOT NULL, pending_at INTEGER, last_sent INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notice_routes (
 id TEXT PRIMARY KEY REFERENCES notices(id) ON DELETE CASCADE, route TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notices (
	id TEXT PRIMARY KEY, text TEXT NOT NULL, created INTEGER NOT NULL
);`

type Config struct {
	bridgeapi.Listener
	AdditionalBridges []Bridge `json:"additionalBridges"`
	Destination       string   `json:"destination"`
	Locale            string   `json:"locale"`
	CommandTokenEnv   string   `json:"commandTokenEnv"`
	ProducerTokenEnv  string   `json:"producerTokenEnv"`
	BridgeURL         string   `json:"bridgeURL"`
	commandToken      string
	producerToken     string
}

type Bridge struct {
	Destination                 string `json:"destination"`
	CommandTokenEnv             string `json:"commandTokenEnv"`
	ProducerTokenEnv            string `json:"producerTokenEnv"`
	BridgeURL                   string `json:"bridgeURL"`
	commandToken, producerToken string
}

func (c Config) bridges() []Bridge {
	return append([]Bridge{{Destination: c.Destination, BridgeURL: c.BridgeURL, commandToken: c.commandToken, producerToken: c.producerToken}}, c.AdditionalBridges...)
}

func (b Bridge) key() string { return bridgeapi.Fingerprint(b.BridgeURL + "\x00" + b.Destination) }

// LoadConfig decodes the shared settings together with the caller's target fields.
func LoadConfig(path string, config *Config, target any) error {
	body, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(body, config); err != nil {
		return err
	}
	if err := json.Unmarshal(body, target); err != nil {
		return err
	}
	if err := config.Validate(); err != nil {
		return err
	}
	return nil
}

func (config *Config) Validate() error {
	if err := config.Listener.Validate(); err != nil {
		return err
	}
	if config.Locale == "" {
		config.Locale = "zh-CN"
	}
	if !bridgeapi.SupportedLocale(config.Locale) || !bridgeapi.DestinationPattern.MatchString(config.Destination) {
		return errors.New("invalid locale or destination")
	}
	var err error
	if config.commandToken, err = bridgeapi.Token(config.CommandTokenEnv); err != nil {
		return err
	}
	if config.producerToken, err = bridgeapi.Token(config.ProducerTokenEnv); err != nil {
		return err
	}
	if config.commandToken == config.producerToken {
		return errors.New("configure independent directional credentials")
	}
	config.BridgeURL, err = bridgeapi.ServiceURL(config.BridgeURL, false)
	if err != nil {
		return err
	}
	used := map[string]bool{config.commandToken: true, config.producerToken: true}
	routes := map[string]bool{config.bridges()[0].key(): true}
	for i := range config.AdditionalBridges {
		b := &config.AdditionalBridges[i]
		if !bridgeapi.DestinationPattern.MatchString(b.Destination) {
			return errors.New("invalid bridge destination")
		}
		if b.BridgeURL, err = bridgeapi.ServiceURL(b.BridgeURL, false); err != nil {
			return err
		}
		if routes[b.key()] {
			return errors.New("duplicate bridge destination")
		}
		routes[b.key()] = true
		if b.commandToken, err = bridgeapi.Token(b.CommandTokenEnv); err != nil {
			return err
		}
		if b.producerToken, err = bridgeapi.Token(b.ProducerTokenEnv); err != nil {
			return err
		}
		for _, token := range []string{b.commandToken, b.producerToken} {
			if used[token] {
				return errors.New("configure independent bridge credentials")
			}
			used[token] = true
		}
	}
	return nil
}

type Result struct {
	OK     bool `json:"ok"`
	Online *int `json:"online,omitempty"`
}

type Check struct {
	ID       string
	Interval time.Duration
	Probe    func(context.Context) Result
}

type Status struct {
	ID       string
	State    string
	Observed time.Time
	Result   Result
}

type Snapshot struct {
	Statuses []Status
	Latest   time.Time
	Now      time.Time
}

type Change struct {
	ID    string
	State string
}

type Profile struct {
	Command       string
	Capabilities  []string
	Checks        []Check
	GroupWindow   time.Duration
	OnDemandCheck string
	OnDemandAfter time.Duration
	Reply         func(string, Snapshot) string
	Notice        func(string, []Change, time.Time) string
}

type service struct {
	config  Config
	profile Profile
	checks  map[string]Check
	db      *sql.DB
	client  *http.Client
	ctx     context.Context
	wg      sync.WaitGroup
	mu      sync.Mutex
	running map[string]chan struct{}
	healthy atomic.Bool
}

func Serve(ctx context.Context, config Config, profile Profile) error {
	if err := config.Validate(); err != nil {
		return err
	}
	db, closeDB, err := bridgeapi.OpenSQLite(config.Database, schema)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	s := &service{
		config: config, profile: profile, db: db,
		client: bridgeapi.Client(4 * time.Second), ctx: ctx,
		running: make(map[string]chan struct{}), checks: make(map[string]Check),
	}
	for _, check := range profile.Checks {
		s.checks[check.ID] = check
	}
	s.healthy.Store(true)
	mux := bridgeapi.Mux(s.healthy.Load)
	mux.HandleFunc("POST /v1/commands", s.command)
	s.wg.Go(s.run)
	err = config.Listener.Serve(ctx, mux)
	cancel()
	s.wg.Wait()
	return errors.Join(err, closeDB())
}

type rowQuery interface {
	QueryRow(string, ...any) *sql.Row
}

type sample struct {
	stable sql.NullInt64
	value  int64
	streak int
	at     int64
	detail string
}

func readSample(q rowQuery, id string) (sample, error) {
	var row sample
	err := q.QueryRow("SELECT stable,sample,streak,observed,detail FROM samples WHERE id=?", id).
		Scan(&row.stable, &row.value, &row.streak, &row.at, &row.detail)
	if errors.Is(err, sql.ErrNoRows) {
		return row, nil
	}
	return row, err
}

func (s *service) fresh(q rowQuery, id string, now time.Time) (sample, error) {
	row, err := readSample(q, id)
	if now.UnixMilli()-row.at > (2 * s.checks[id].Interval).Milliseconds() {
		return sample{}, err
	}
	return row, err
}

func (s *service) status(q rowQuery, id string, now time.Time) (Status, error) {
	status := Status{ID: id, State: "unknown"}
	live, err := s.fresh(q, id+".health", now)
	if err != nil || live.at == 0 {
		return status, err
	}
	status.Observed = time.UnixMilli(live.at)
	if err := json.Unmarshal([]byte(live.detail), &status.Result); err != nil {
		return status, err
	}
	if !live.stable.Valid {
		return status, nil
	}
	if live.stable.Int64 == 0 {
		status.State = "unavailable"
		return status, nil
	}
	if _, ok := s.checks[id+".smoke"]; !ok {
		status.State = "available"
		return status, nil
	}
	smoke, err := s.fresh(q, id+".smoke", now)
	if smoke.stable.Valid {
		status.State = "available"
		if smoke.stable.Int64 == 0 {
			status.State = "degraded"
		}
	}
	return status, err
}

func (s *service) record(check Check, result Result, now time.Time) error {
	prior, err := s.fresh(s.db, check.ID, now)
	if err != nil {
		return err
	}
	value, threshold := int64(0), 3
	if result.OK {
		value, threshold = 1, 2
	}
	streak := 1
	if prior.at != 0 && prior.value == value {
		streak += prior.streak
	}
	stable := prior.stable
	if streak >= threshold {
		stable = sql.NullInt64{Int64: value, Valid: true}
	}
	detail, err := json.Marshal(result)
	if err != nil {
		return err
	}
	_, err = s.db.Exec("INSERT OR REPLACE INTO samples VALUES (?,?,?,?,?,?)",
		check.ID, stable, value, streak, now.UnixMilli(), string(detail))
	return err
}

func (s *service) failed(err error) {
	if err != nil {
		s.healthy.Store(false)
		slog.Error("Status store unavailable", "error", err)
	}
}

func (s *service) trigger(check Check) <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	if done := s.running[check.ID]; done != nil {
		return done
	}
	done := make(chan struct{})
	s.running[check.ID] = done
	s.wg.Go(func() {
		result := check.Probe(s.ctx)
		if s.ctx.Err() == nil {
			s.failed(s.record(check, result, time.Now()))
		}
		s.mu.Lock()
		delete(s.running, check.ID)
		close(done)
		s.mu.Unlock()
	})
	return done
}

func (s *service) command(w http.ResponseWriter, r *http.Request) {
	var destination string
	for _, b := range s.config.bridges() {
		if bridgeapi.Authorized(r.Header.Get("Authorization"), b.commandToken) {
			destination = b.Destination
			break
		}
	}
	if destination == "" {
		bridgeapi.Failure(w, 401, "invalid_credentials", "Invalid bridge credential")
		return
	}
	var event bridgeapi.Command
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	err := bridgeapi.Decode(r.Body, 8192, &event)
	_, sourceErr := url.Parse(event.Source)
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		bridgeapi.Failure(w, 413, "invalid_request", "Request body is too large")
		return
	}
	if media != "application/cloudevents+json" || err != nil || sourceErr != nil || strings.TrimSpace(event.Source) == "" ||
		strings.TrimSpace(event.ID) == "" || event.SpecVersion != "1.0" || event.Type != bridgeapi.CommandType ||
		event.Time.IsZero() || event.DataContentType != "application/json" || event.Data.Command != s.profile.Command ||
		!bridgeapi.SupportedLocale(event.Data.Locale) {
		bridgeapi.Failure(w, 400, "invalid_request", "Invalid command event")
		return
	}
	if event.Data.Destination != destination {
		bridgeapi.Failure(w, 403, "insufficient_auth_level", "Destination is not authorized")
		return
	}
	if !s.healthy.Load() {
		bridgeapi.Failure(w, 503, "botbridge_unavailable", "Status store unavailable")
		return
	}
	status, err := s.snapshot(r.Context())
	if r.Context().Err() != nil {
		return
	}
	if err != nil || !s.healthy.Load() {
		s.failed(err)
		bridgeapi.Failure(w, 503, "botbridge_unavailable", "Status store unavailable")
		return
	}
	bridgeapi.Success(w, 200, map[string]any{"reply": map[string]string{"text": s.profile.Reply(event.Data.Locale, status)}})
}

func (s *service) snapshot(ctx context.Context) (Snapshot, error) {
	if id := s.profile.OnDemandCheck; id != "" {
		row, err := readSample(s.db, id)
		if err != nil {
			return Snapshot{}, err
		}
		if time.Since(time.UnixMilli(row.at)) > s.profile.OnDemandAfter {
			select {
			case <-s.trigger(s.checks[id]):
			case <-ctx.Done():
				return Snapshot{}, nil
			}
		}
	}
	now := time.Now()
	out := Snapshot{Now: now}
	tx, err := s.db.Begin()
	if err != nil {
		return out, err
	}
	defer tx.Rollback()
	for _, id := range s.profile.Capabilities {
		status, err := s.status(tx, id, now)
		if err != nil {
			return out, err
		}
		out.Statuses = append(out.Statuses, status)
	}
	var latest sql.NullInt64
	if err := tx.QueryRow("SELECT max(observed) FROM samples").Scan(&latest); err != nil {
		return out, err
	}
	if latest.Valid {
		out.Latest = time.UnixMilli(latest.Int64)
	}
	return out, tx.Commit()
}

func (s *service) changes(now time.Time) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	type transition struct {
		Change
		incident string
	}
	var eligible []transition
	changed := false
	for _, id := range s.profile.Capabilities {
		status, err := s.status(tx, id, now)
		if err != nil {
			return err
		}
		if status.State == "unknown" {
			continue
		}
		incident := "affected"
		if status.State == "available" {
			incident = "available"
		}
		var notified string
		var pending sql.NullInt64
		var last int64
		err = tx.QueryRow("SELECT notified,pending_at,last_sent FROM capability WHERE id=?", id).Scan(&notified, &pending, &last)
		switch {
		case errors.Is(err, sql.ErrNoRows):
			_, err = tx.Exec("INSERT INTO capability VALUES (?,?,NULL,0)", id, incident)
		case err != nil:
			return err
		case incident == notified:
			if pending.Valid {
				_, err = tx.Exec("UPDATE capability SET pending_at=NULL WHERE id=?", id)
			}
		default:
			if !pending.Valid {
				pending.Int64 = now.UnixMilli()
				_, err = tx.Exec("UPDATE capability SET pending_at=? WHERE id=?", pending.Int64, id)
			}
			if incident == "available" || now.UnixMilli()-last >= (5*time.Minute).Milliseconds() {
				eligible = append(eligible, transition{Change{id, status.State}, incident})
				changed = changed || now.Sub(time.UnixMilli(pending.Int64)) >= s.profile.GroupWindow
			}
		}
		if err != nil {
			return err
		}
	}
	if changed {
		replies := make([]Change, 0, len(eligible))
		for _, next := range eligible {
			replies = append(replies, next.Change)
			if _, err := tx.Exec("UPDATE capability SET notified=?,pending_at=NULL,last_sent=? WHERE id=?",
				next.incident, now.UnixMilli(), next.ID); err != nil {
				return err
			}
		}
		text := s.profile.Notice(s.config.Locale, replies, now)
		for _, b := range s.config.bridges() {
			id := uuid.NewString()
			if _, err := tx.Exec("INSERT INTO notices VALUES (?,?,?)", id, text, now.UnixMilli()); err != nil {
				return err
			}
			if _, err := tx.Exec("INSERT INTO notice_routes VALUES (?,?)", id, b.key()); err != nil {
				return err
			}
		}
	}
	_, err = tx.Exec("DELETE FROM notices WHERE created<=?", now.Add(-2*time.Minute).UnixMilli())
	if err != nil {
		return err
	}
	return tx.Commit()
}

func (s *service) send(b Bridge, id, text string) {
	body, err := json.Marshal(map[string]string{"destination": b.Destination, "text": text})
	if err != nil {
		s.failed(err)
		return
	}
	request, err := http.NewRequestWithContext(s.ctx, "POST", b.BridgeURL+"/v1/messages", bytes.NewReader(body))
	if err != nil {
		s.failed(err)
		return
	}
	request.Header.Set("Authorization", "Bearer "+b.producerToken)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Idempotency-Key", id)
	response, err := s.client.Do(request)
	if err != nil {
		if s.ctx.Err() == nil {
			slog.Warn("Could not reach bridge", "notice_id", id)
		}
		return
	}
	response.Body.Close()
	status := response.StatusCode
	if status >= 500 || status == 408 || status == 429 {
		return
	}
	_, err = s.db.Exec("DELETE FROM notices WHERE id=?", id)
	s.failed(err)
	if status >= 300 {
		slog.Warn("Bridge rejected notice", "notice_id", id, "status", status)
	}
}

func (s *service) run() {
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	due := make(map[string]time.Time)
	var nextSend time.Time
	bridges := s.config.bridges()
	sending := make([]<-chan struct{}, len(bridges))
	for {
		if s.ctx.Err() != nil {
			return
		}
		if s.healthy.Load() {
			now := time.Now()
			for _, check := range s.profile.Checks {
				if !now.Before(due[check.ID]) {
					due[check.ID] = now.Add(check.Interval)
					s.trigger(check)
				}
			}
			s.failed(s.changes(now))
			if s.healthy.Load() && !now.Before(nextSend) {
				nextSend = now.Add(5 * time.Second)
				for i, b := range bridges {
					if sending[i] != nil {
						select {
						case <-sending[i]:
						default:
							continue
						}
					}
					var id, text string
					err := s.db.QueryRow(`SELECT id,text FROM notices LEFT JOIN notice_routes USING(id)
 WHERE route=? OR (route IS NULL AND ?) ORDER BY created LIMIT 1`, b.key(), i == 0).Scan(&id, &text)
					switch {
					case err == nil:
						done := make(chan struct{})
						sending[i] = done
						s.wg.Go(func() { defer close(done); s.send(b, id, text) })
					case !errors.Is(err, sql.ErrNoRows):
						s.failed(fmt.Errorf("read pending notice: %w", err))
					}
				}
			}
		}
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Clock renders the time shared by both localized status integrations.
func Clock(t time.Time) string {
	return t.In(time.FixedZone("SGT", 8*60*60)).Format("15:04")
}
