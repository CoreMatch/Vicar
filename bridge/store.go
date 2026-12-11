package bridge

import (
	"database/sql"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/CoreMatch/Vicar/bridgeapi"
	"github.com/google/uuid"
)

const schema = `
CREATE TABLE IF NOT EXISTS work (
	id TEXT PRIMARY KEY, kind TEXT NOT NULL, service TEXT NOT NULL,
	destination TEXT NOT NULL, request_key TEXT NOT NULL, signature TEXT,
	command TEXT, provider_message_id TEXT, text TEXT, status TEXT NOT NULL, locale TEXT, sender TEXT,
	failure TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL,
	due INTEGER NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
	UNIQUE(kind, service, request_key)
);
CREATE INDEX IF NOT EXISTS work_due ON work (kind, status, due);
CREATE TABLE IF NOT EXISTS active_attempt (destination TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS active_attempt_at ON active_attempt (destination, at);
`

const columns = "id,kind,service,destination,signature,command,provider_message_id,text,status,locale,sender,failure,created,updated,expires,attempts"

type work struct {
	id, kind, service, destination                             string
	signature, command, replyID, text, locale, sender, failure sql.NullString
	status                                                     string
	created, updated, expires                                  int64
	attempts                                                   int
}

type MessageStatus struct {
	ID      string `json:"message_id"`
	Status  string `json:"status"`
	Created string `json:"created_at"`
	Updated string `json:"updated_at"`
	Failure string `json:"failure_code,omitempty"`
}

type Submission struct {
	MessageStatus
	Created bool `json:"-"`
}

var ErrConflict = errors.New("idempotency conflict")
var ErrCapacity = errors.New("queue capacity reached")

var invalidText = regexp.MustCompile(`[\x00-\x09\x0B-\x1F\x7F-\x9F]|(?i)<[\s\p{Z}\x{FEFF}]*(?:@|qqbot-at)`)

func PlainText(value string) string {
	value = trim(value)
	if value == "" || utf8.RuneCountInString(value) > 500 || invalidText.MatchString(value) {
		return ""
	}
	return value
}

func trim(value string) string {
	return strings.TrimFunc(value, func(r rune) bool {
		switch r {
		case '\t', '\n', '\v', '\f', '\r', ' ', '\u00a0', '\u1680', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff':
			return true
		default:
			return 0x2000 <= r && r <= 0x200a
		}
	})
}

func statusData(row work) MessageStatus {
	const layout = "2006-01-02T15:04:05.000Z"
	return MessageStatus{row.id, row.status, time.UnixMilli(row.created).UTC().Format(layout),
		time.UnixMilli(row.updated).UTC().Format(layout), row.failure.String}
}

func scanWork(row *sql.Row) (work, error) {
	var result work
	err := row.Scan(&result.id, &result.kind, &result.service, &result.destination, &result.signature,
		&result.command, &result.replyID, &result.text, &result.status, &result.locale, &result.sender, &result.failure,
		&result.created, &result.updated, &result.expires, &result.attempts)
	return result, err
}

func recoverStore(db *sql.DB, now time.Time) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, column := range []string{"locale", "sender"} {
		var count int
		if err := tx.QueryRow("SELECT count(*) FROM pragma_table_info('work') WHERE name=?", column).Scan(&count); err != nil {
			return err
		}
		if count == 0 {
			if _, err := tx.Exec("ALTER TABLE work ADD COLUMN " + column + " TEXT"); err != nil {
				return err
			}
		}
	}
	if _, err := tx.Exec("UPDATE work SET status='unknown',failure='delivery_unknown',updated=?,text=NULL,provider_message_id=NULL WHERE status='sending'", now.UnixMilli()); err != nil {
		return err
	}
	if _, err := tx.Exec("UPDATE work SET status='queued' WHERE status='handling'"); err != nil {
		return err
	}
	return tx.Commit()
}

func (b *service) submit(service, destination, key, text string, ttl time.Duration) (Submission, error) {
	tx, err := b.db.Begin()
	if err != nil {
		return Submission{}, err
	}
	defer tx.Rollback()
	signature := identity(destination, text)
	previous, err := scanWork(tx.QueryRow("SELECT "+columns+" FROM work WHERE kind='active' AND service=? AND request_key=?", service, key))
	switch {
	case err == nil && previous.signature.String != signature:
		return Submission{}, ErrConflict
	case err == nil:
		return Submission{MessageStatus: statusData(previous)}, nil
	case !errors.Is(err, sql.ErrNoRows):
		return Submission{}, err
	}
	var pending int
	if err := tx.QueryRow("SELECT count(*) FROM work WHERE service=? AND kind='active' AND status IN ('queued','sending')", service).Scan(&pending); err != nil {
		return Submission{}, err
	}
	if pending >= 64 {
		return Submission{}, ErrCapacity
	}
	now, id := time.Now(), uuid.NewString()
	_, err = tx.Exec(`INSERT INTO work
		(id,kind,service,destination,request_key,signature,text,status,created,updated,due,expires)
		VALUES (?,'active',?,?,?,?,?,'queued',?,?,?,?)`, id, service, destination, key, signature, text,
		now.UnixMilli(), now.UnixMilli(), now.UnixMilli(), now.Add(ttl).UnixMilli())
	if err != nil {
		return Submission{}, err
	}
	result := statusData(work{id: id, status: "queued", created: now.UnixMilli(), updated: now.UnixMilli()})
	return Submission{MessageStatus: result, Created: true}, tx.Commit()
}

func identity(parts ...string) string {
	// Keep stored signatures and message keys compatible with JSON.stringify in v1.
	quotes := make([]string, 0, len(parts))
	for _, part := range parts {
		quotes = append(quotes, quoteJSONString(part))
	}
	return bridgeapi.Fingerprint("[" + strings.Join(quotes, ",") + "]")
}

func quoteJSONString(s string) string {
	var out strings.Builder
	const hex = "0123456789abcdef"
	out.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"', '\\':
			out.WriteByte('\\')
			out.WriteRune(r)
		case '\b':
			out.WriteString(`\b`)
		case '\f':
			out.WriteString(`\f`)
		case '\n':
			out.WriteString(`\n`)
		case '\r':
			out.WriteString(`\r`)
		case '\t':
			out.WriteString(`\t`)
		default:
			if r < 32 {
				out.WriteString(`\u00`)
				out.WriteByte(hex[r>>4])
				out.WriteByte(hex[r&15])
			} else {
				out.WriteRune(r)
			}
		}
	}
	out.WriteByte('"')
	return out.String()
}
