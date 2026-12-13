package bridge

import (
	"database/sql"
	"errors"
	"math/rand/v2"
	"slices"
	"strings"
	"time"
)

func (b *service) run() {
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	cleanup := time.Time{}
	commands := make(map[string]<-chan struct{})
	var active <-chan struct{}
	for {
		select {
		case <-b.ctx.Done():
			return
		case now := <-ticker.C:
			if !b.healthy.Load() {
				return
			}
			b.workerError(b.expire(now))
			if !now.Before(cleanup) {
				b.workerError(b.cleanup(now))
				cleanup = now.Add(time.Minute)
			}
			if !b.healthy.Load() || !b.adapter.Ready() {
				continue
			}
			for name := range b.config.Services {
				if !available(commands[name]) {
					continue
				}
				row, err := scanWork(b.db.QueryRow("SELECT "+columns+" FROM work WHERE kind='command' AND status='queued' AND service=? ORDER BY created LIMIT 1", name))
				if err == nil {
					commands[name] = b.work(func() error { return b.processCommand(row) })
				} else if !errors.Is(err, sql.ErrNoRows) {
					b.workerError(err)
				}
			}
			if available(active) {
				row, err := scanWork(b.db.QueryRow(`SELECT `+columns+` FROM work AS w WHERE kind='active' AND status='queued' AND due<=?
					AND (SELECT count(*) FROM active_attempt AS a WHERE a.destination=w.destination AND a.at>?)<2
					ORDER BY (w.service GLOB 'chat:*'), created LIMIT 1`, now.UnixMilli(), now.Add(-time.Minute).UnixMilli()))
				if err == nil {
					active = b.work(func() error { return b.deliver(row, row.text.String) })
				} else if !errors.Is(err, sql.ErrNoRows) {
					b.workerError(err)
				}
			}
		}
	}
}

func available(done <-chan struct{}) bool {
	if done == nil {
		return true
	}
	select {
	case <-done:
		return true
	default:
		return false
	}
}

func (b *service) work(process func() error) <-chan struct{} {
	done := make(chan struct{})
	b.wg.Go(func() {
		defer close(done)
		b.workerError(process())
	})
	return done
}

func (b *service) expire(now time.Time) error {
	_, err := b.db.Exec(`UPDATE work SET status='failed',failure='delivery_expired',updated=?,text=NULL,provider_message_id=NULL,sender=NULL
		WHERE status='queued' AND expires<=?`, now.UnixMilli(), now.UnixMilli())
	return err
}

func (b *service) cleanup(now time.Time) error {
	if _, err := b.db.Exec("DELETE FROM work WHERE updated<? AND status IN ('delivered','failed','unknown')",
		now.Add(-7*24*time.Hour).UnixMilli()); err != nil {
		return err
	}
	if _, err := b.db.Exec("DELETE FROM active_attempt WHERE at<=?", now.Add(-time.Minute).UnixMilli()); err != nil {
		return err
	}
	if b.feature != nil {
		return b.feature.Cleanup(now)
	}
	return nil
}

func (b *service) processCommand(row work) error {
	now := time.Now().UnixMilli()
	claimed, err := b.db.Exec("UPDATE work SET status='handling',updated=? WHERE id=? AND status='queued' AND expires>?", now, row.id, now)
	if err != nil {
		return err
	}
	count, err := claimed.RowsAffected()
	if err != nil || count == 0 {
		return err
	}
	text := row.text.String
	locale := row.locale.String
	if locale == "" {
		locale = "zh-CN"
	}
	if text == "" {
		if b.feature != nil && row.sender.Valid {
			locale = b.feature.Locale(b.ctx, row.sender.String, locale)
		}
		text = b.commandReply(b.ctx, row.id, row.service, row.command.String, row.destination, locale, time.UnixMilli(row.created))
		if text == "" {
			text = unavailableText(locale)
		}
	}
	if b.ctx.Err() != nil {
		// Recover "handling" on restart so a canceled callback can be retried.
		return nil
	}
	if _, err := b.db.Exec("UPDATE work SET text=?,locale=?,sender=NULL,status='queued',updated=? WHERE id=? AND status='handling'", text, locale, time.Now().UnixMilli(), row.id); err != nil {
		return err
	}
	if b.adapter.Ready() {
		return b.deliver(row, text)
	}
	return nil
}

func (b *service) deliver(row work, text string) error {
	now := time.Now()
	if now.UnixMilli() >= row.expires {
		return b.finish(row.id, "failed", "delivery_expired")
	}
	group, configured := b.config.Groups[row.destination]
	active := row.kind == "active"
	if !configured {
		return b.finish(row.id, "failed", "delivery_denied")
	}
	if active {
		if strings.HasPrefix(row.service, "chat:") {
			if b.feature == nil || !b.feature.CanDeliver(row.service, row.destination) {
				return b.finish(row.id, "failed", "delivery_denied")
			}
		} else if !slices.Contains(b.config.Services[row.service].Destinations, row.destination) {
			// A queued message may have outlived the producer's destination grant.
			return b.finish(row.id, "failed", "delivery_denied")
		}
	}
	tx, err := b.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	changed, err := tx.Exec("UPDATE work SET status='sending',attempts=attempts+1,updated=? WHERE id=? AND status='queued'", now.UnixMilli(), row.id)
	if err != nil {
		return err
	}
	count, err := changed.RowsAffected()
	if err != nil || count != 1 {
		return err
	}
	if active {
		if _, err := tx.Exec("INSERT INTO active_attempt VALUES (?,?)", row.destination, now.UnixMilli()); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	result := b.adapter.Send(b.ctx, group.ExternalID, text, row.replyID.String)
	if result.Status == "retry" {
		if active && row.attempts < 2 {
			backoff := max(result.RetryAfter, time.Second<<row.attempts+time.Duration(rand.IntN(250))*time.Millisecond)
			due := time.Now().Add(backoff).UnixMilli()
			if due < row.expires {
				_, err := b.db.Exec("UPDATE work SET status='queued',due=?,updated=? WHERE id=?", due, time.Now().UnixMilli(), row.id)
				return err
			}
		}
		result.Status = "failed"
	}
	if result.Status != "failed" && result.Status != "delivered" && result.Status != "unknown" {
		result = Delivery{Status: "unknown", Code: "delivery_unknown"}
	}
	return b.finish(row.id, result.Status, result.Code)
}

func (b *service) finish(id, status, code string) error {
	_, err := b.db.Exec("UPDATE work SET status=?,failure=nullif(?,''),updated=?,text=NULL,provider_message_id=NULL,sender=NULL WHERE id=?",
		status, code, time.Now().UnixMilli(), id)
	return err
}
