package monitor

import (
	"database/sql"
	"errors"
	"net/http"
	"time"

	"github.com/CoreMatch/Vicar/bridgeapi"
	"github.com/google/uuid"
)

const noticeLifetime = 2 * time.Minute

type deliveryOutcome int

const (
	acceptedDelivery deliveryOutcome = iota
	retryableDelivery
	ambiguousDelivery
	rejectedDelivery
)

type transition struct {
	Change
	incident string
}

type pendingNotice struct {
	id, route string
	uncertain bool
	created   int64
}

// An interrupted attempt may have reached the bridge. Retain the original
// idempotency key and never treat it as a known-unsent notice on startup.
func recoverNotices(db *sql.DB) error {
	_, err := db.Exec("UPDATE notice_delivery SET in_flight=0,uncertain=1 WHERE in_flight=1")
	return err
}

func migrateNoticeState(tx *sql.Tx, bridges []Bridge) error {
	result, err := tx.Exec("INSERT OR IGNORE INTO monitor_migrations(name) VALUES ('route-notified-state-v1')")
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err != nil || count == 0 {
		return err
	}
	for _, bridge := range bridges {
		if _, err := tx.Exec(`
			INSERT OR IGNORE INTO route_capability(route,capability,notified,last_sent)
			SELECT ?,id,notified,last_sent FROM capability`, bridge.key()); err != nil {
			return err
		}
	}
	return nil
}

func (s *service) changes(now time.Time) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	bridges := s.config.bridges()
	if err := migrateNoticeState(tx, bridges); err != nil {
		return err
	}
	if err := expireNotices(tx, now); err != nil {
		return err
	}
	statuses := make(map[string]Status, len(s.profile.Capabilities))
	for _, id := range s.profile.Capabilities {
		status, err := s.status(tx, id, now)
		if err != nil {
			return err
		}
		statuses[id] = status
	}
	for _, bridge := range bridges {
		route := bridge.key()
		busy, err := retainCurrentNotice(tx, route, statuses)
		if err != nil {
			return err
		}
		if !busy {
			if err := s.queueRouteChanges(tx, route, statuses, now); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

func observedIncident(status Status) string {
	switch status.State {
	case "available":
		return "available"
	case "degraded", "unavailable":
		return "affected"
	default:
		return ""
	}
}

// Supersede known-unsent work if the grouped evidence changed while queued.
// Work that may already be accepted keeps its key until it is resolved.
func retainCurrentNotice(tx *sql.Tx, route string, statuses map[string]Status) (bool, error) {
	var id string
	var inFlight, uncertain bool
	err := tx.QueryRow(`
		SELECT d.id,d.in_flight,d.uncertain
		FROM notice_delivery d JOIN notice_routes r USING(id) WHERE r.route=?`, route).Scan(&id, &inFlight, &uncertain)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil || inFlight || uncertain {
		return err == nil, err
	}
	items, err := noticeTransitions(tx, id)
	if err != nil {
		return false, err
	}
	for _, item := range items {
		if observedIncident(statuses[item.ID]) != item.incident {
			_, err := tx.Exec("DELETE FROM notices WHERE id=?", id)
			return false, err
		}
	}
	return true, nil
}

func (s *service) queueRouteChanges(tx *sql.Tx, route string, statuses map[string]Status, now time.Time) error {
	var eligible []transition
	ready := false
	for _, id := range s.profile.Capabilities {
		status := statuses[id]
		incident := observedIncident(status)
		if incident == "" {
			if _, err := tx.Exec("UPDATE route_capability SET pending_at=NULL WHERE route=? AND capability=? AND pending_at IS NOT NULL", route, id); err != nil {
				return err
			}
			continue
		}
		var notified string
		var pending sql.NullInt64
		var blocked sql.NullString
		var last, recheck int64
		err := tx.QueryRow(`
			SELECT notified,pending_at,last_sent,recheck_after,blocked_state
			FROM route_capability WHERE route=? AND capability=?`, route, id).Scan(&notified, &pending, &last, &recheck, &blocked)
		if errors.Is(err, sql.ErrNoRows) {
			if _, err := tx.Exec("INSERT INTO route_capability(route,capability,notified,last_sent) VALUES (?,?,?,0)", route, id, incident); err != nil {
				return err
			}
			continue
		}
		if err != nil {
			return err
		}
		if blocked.Valid && blocked.String != incident {
			if _, err := tx.Exec("UPDATE route_capability SET blocked_state=NULL WHERE route=? AND capability=?", route, id); err != nil {
				return err
			}
			blocked = sql.NullString{}
		}
		if incident == notified || blocked.Valid || status.Observed.UnixMilli() <= recheck {
			if pending.Valid {
				if _, err := tx.Exec("UPDATE route_capability SET pending_at=NULL WHERE route=? AND capability=?", route, id); err != nil {
					return err
				}
			}
			continue
		}
		if !pending.Valid {
			pending.Int64 = now.UnixMilli()
			if _, err := tx.Exec("UPDATE route_capability SET pending_at=? WHERE route=? AND capability=?", pending.Int64, route, id); err != nil {
				return err
			}
		}
		if incident == "available" || now.UnixMilli()-last >= (5*time.Minute).Milliseconds() {
			eligible = append(eligible, transition{Change{id, status.State}, incident})
			ready = ready || now.Sub(time.UnixMilli(pending.Int64)) >= s.profile.GroupWindow
		}
	}
	if !ready {
		return nil
	}
	replies := make([]Change, 0, len(eligible))
	for _, item := range eligible {
		replies = append(replies, item.Change)
	}
	id := uuid.NewString()
	if _, err := tx.Exec("INSERT INTO notices VALUES (?,?,?)", id, s.profile.Notice(s.config.Locale, replies, now), now.UnixMilli()); err != nil {
		return err
	}
	if _, err := tx.Exec("INSERT INTO notice_routes VALUES (?,?)", id, route); err != nil {
		return err
	}
	if _, err := tx.Exec("INSERT INTO notice_delivery(id) VALUES (?)", id); err != nil {
		return err
	}
	for _, item := range eligible {
		if _, err := tx.Exec("INSERT INTO notice_transitions VALUES (?,?,?)", id, item.ID, item.incident); err != nil {
			return err
		}
	}
	return nil
}

func noticeTransitions(tx *sql.Tx, id string) ([]transition, error) {
	rows, err := tx.Query("SELECT capability,incident FROM notice_transitions WHERE id=?", id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var items []transition
	for rows.Next() {
		var item transition
		if err := rows.Scan(&item.ID, &item.incident); err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

func expireNotices(tx *sql.Tx, now time.Time) error {
	rows, err := tx.Query(`
		SELECT n.id,r.route,d.uncertain,n.created
		FROM notices n JOIN notice_delivery d USING(id) JOIN notice_routes r USING(id)
		WHERE d.in_flight=0 AND n.created<=?`, now.Add(-noticeLifetime).UnixMilli())
	if err != nil {
		return err
	}
	var expired []pendingNotice
	for rows.Next() {
		var item pendingNotice
		if err := rows.Scan(&item.id, &item.route, &item.uncertain, &item.created); err != nil {
			_ = rows.Close()
			return err
		}
		expired = append(expired, item)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for _, item := range expired {
		if item.uncertain {
			// A lost acknowledgment is not permission to send again with a new key.
			if err := applyNotice(tx, item.id, item.route, acceptedDelivery, now); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec(`
				UPDATE route_capability SET pending_at=NULL,recheck_after=?
				WHERE route=? AND capability IN (SELECT capability FROM notice_transitions WHERE id=?)`,
				time.UnixMilli(item.created).Add(noticeLifetime).UnixMilli(), item.route, item.id); err != nil {
				return err
			}
			if _, err := tx.Exec("DELETE FROM notices WHERE id=?", item.id); err != nil {
				return err
			}
		}
	}
	// Existing v1 outbox rows retain their IDs and original expiration behavior.
	_, err = tx.Exec("DELETE FROM notices WHERE created<=? AND id NOT IN (SELECT id FROM notice_delivery)",
		now.Add(-noticeLifetime).UnixMilli())
	return err
}

func (s *service) startNotice(id string, now time.Time) (bool, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	var inFlight sql.NullBool
	err = tx.QueryRow(`
		SELECT d.in_flight FROM notices n LEFT JOIN notice_delivery d USING(id)
		WHERE n.id=? AND n.created>?`, id, now.Add(-noticeLifetime).UnixMilli()).Scan(&inFlight)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil || inFlight.Bool {
		return false, err
	}
	if inFlight.Valid {
		if _, err := tx.Exec("UPDATE notice_delivery SET in_flight=1 WHERE id=?", id); err != nil {
			return false, err
		}
	}
	return true, tx.Commit()
}

func classifyNoticeResponse(response *http.Response) deliveryOutcome {
	switch response.StatusCode {
	case http.StatusOK, http.StatusAccepted:
		return acceptedDelivery
	case http.StatusTooManyRequests, http.StatusServiceUnavailable:
		var reply struct {
			Success bool   `json:"success"`
			Code    string `json:"code"`
		}
		if bridgeapi.Decode(response.Body, 8192, &reply) == nil && !reply.Success &&
			(reply.Code == "botbridge_unavailable" || reply.Code == "botbridge_capacity_reached") {
			return retryableDelivery
		}
		return ambiguousDelivery
	default:
		if response.StatusCode >= 300 && response.StatusCode < 500 && response.StatusCode != http.StatusRequestTimeout {
			return rejectedDelivery
		}
		return ambiguousDelivery
	}
}

func (s *service) settleNotice(id string, outcome deliveryOutcome, now time.Time) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var route string
	var uncertain bool
	err = tx.QueryRow("SELECT r.route,d.uncertain FROM notice_delivery d JOIN notice_routes r USING(id) WHERE d.id=?", id).Scan(&route, &uncertain)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		if outcome == acceptedDelivery || outcome == rejectedDelivery {
			_, err = tx.Exec("DELETE FROM notices WHERE id=?", id)
		} else {
			err = nil // Continue retrying an existing v1 row with its original key.
		}
	case err != nil:
		return err
	case outcome == retryableDelivery || outcome == ambiguousDelivery:
		_, err = tx.Exec("UPDATE notice_delivery SET in_flight=0,uncertain=? WHERE id=?", uncertain || outcome == ambiguousDelivery, id)
	default:
		if uncertain && outcome == rejectedDelivery {
			// A later rejection cannot prove the earlier attempt was not accepted.
			outcome = acceptedDelivery
		}
		err = applyNotice(tx, id, route, outcome, now)
	}
	if err != nil {
		return err
	}
	return tx.Commit()
}

func applyNotice(tx *sql.Tx, id, route string, outcome deliveryOutcome, now time.Time) error {
	var err error
	if outcome == acceptedDelivery {
		_, err = tx.Exec(`
			UPDATE route_capability AS c SET notified=t.incident,pending_at=NULL,last_sent=?,blocked_state=NULL
			FROM notice_transitions t WHERE t.id=? AND c.route=? AND c.capability=t.capability`,
			now.UnixMilli(), id, route)
	} else {
		_, err = tx.Exec(`
			UPDATE route_capability AS c SET blocked_state=t.incident,pending_at=NULL
			FROM notice_transitions t WHERE t.id=? AND c.route=? AND c.capability=t.capability`, id, route)
	}
	if err != nil {
		return err
	}
	_, err = tx.Exec("DELETE FROM notices WHERE id=?", id)
	return err
}
