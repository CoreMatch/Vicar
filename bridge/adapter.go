// Package bridge routes platform messages and runs the durable delivery worker.
package bridge

import (
	"context"
	"database/sql"
	"net/http"
	"time"
)

type Event struct {
	Group        string
	ID           string
	Sender       string
	SenderName   string
	Content      string
	MessageIndex string
	Reference    string
	QuotedText   string
	Bot          bool
	Plain        bool
	Quoted       bool
	Mentioned    bool
}

type Delivery struct {
	Status     string
	Code       string
	RetryAfter time.Duration
}

type Adapter interface {
	Name() string
	Instance() string
	Ready() bool
	Run(context.Context, func(Event)) error
	Send(ctx context.Context, group, text, replyID string) Delivery
}

// Button and Panel describe optional rich actions without provider payload fields.
type Button struct {
	ID, Label, Command, URL, Hint string
	Enter                         bool
}

type Panel struct {
	Markdown string
	Rows     [][]Button
}

type PanelSender interface {
	SendPanel(ctx context.Context, group string, panel Panel, replyID string) Delivery
}

type GIFSender interface {
	SendGIF(ctx context.Context, group string, gif []byte, replyID, caption string) Delivery
}

type Feature interface {
	Admit(event Event, destination, text string) bool
	Locale(ctx context.Context, sender, fallback string) string
	Cleanup(now time.Time) error
	CanDeliver(service, destination string) bool
	Close()
}

type FeatureRegistrar func(Dependencies) (Feature, error)

// MentionFallback optionally handles plain or quoted text mentions after command routing.
type MentionFallback interface {
	AdmitMention(event Event, destination, text string)
}

type Dependencies struct {
	Mux      *http.ServeMux
	DB       *sql.DB
	Adapter  Adapter
	Groups   map[string]Group
	Submit   func(service, destination, key, text string, ttl time.Duration) (Submission, error)
	Statuses func(ctx context.Context, event Event, destination, locale string) []string
}
