package bridgeapi

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

type Listener struct {
	Database string `json:"database"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	TLS      *struct {
		Cert string `json:"cert"`
		Key  string `json:"key"`
	} `json:"tls"`
}

func (l *Listener) Validate() error {
	if l.Host == "" {
		l.Host = "127.0.0.1"
	}
	if l.TLS == nil && l.Host != "127.0.0.1" && l.Host != "::1" {
		return errors.New("configure TLS before exposing the private listener beyond loopback")
	}
	if l.TLS != nil && (l.TLS.Cert == "" || l.TLS.Key == "") {
		return errors.New("configure both TLS certificate and key")
	}
	if l.Port < 1 || l.Port > 65535 || l.Database == "" || strings.TrimSpace(l.Database) != l.Database {
		return errors.New("invalid listener port or database path")
	}
	return nil
}

func (l Listener) Serve(ctx context.Context, handler http.Handler) error {
	server := &http.Server{
		Addr:              net.JoinHostPort(l.Host, strconv.Itoa(l.Port)),
		Handler:           handler,
		ReadHeaderTimeout: 3 * time.Second,
		ReadTimeout:       5 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       30 * time.Second,
	}
	done := make(chan struct{})
	stopped := make(chan struct{})
	defer close(done)
	go func() {
		defer close(stopped)
		select {
		case <-ctx.Done():
			stop, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			if server.Shutdown(stop) != nil {
				_ = server.Close()
			}
		case <-done:
		}
	}()
	var err error
	if l.TLS == nil {
		err = server.ListenAndServe()
	} else {
		err = server.ListenAndServeTLS(l.TLS.Cert, l.TLS.Key)
	}
	if errors.Is(err, http.ErrServerClosed) {
		// ListenAndServe returns as soon as shutdown starts. Wait for handlers.
		<-stopped
		return nil
	}
	return err
}

// OpenSQLite grants exclusive process ownership and opens the existing SQLite database.
func OpenSQLite(filename, schema string) (*sql.DB, func() error, error) {
	unlock := func() error { return nil }
	dsn := filename
	if filename != ":memory:" {
		absolute, err := filepath.Abs(filename)
		if err != nil {
			return nil, nil, err
		}
		filename = absolute
		dsn = (&url.URL{Scheme: "file", Path: filename}).String()
		// A stopped Node service removes its proper-lockfile directory.
		if _, err := os.Stat(filename + ".lock"); !errors.Is(err, os.ErrNotExist) {
			if err == nil {
				err = errors.New("legacy service owns the database lock")
			}
			return nil, nil, err
		}
		lock, err := os.OpenFile(filename+".go.lock", os.O_CREATE|os.O_RDWR, 0600)
		if err != nil {
			return nil, nil, err
		}
		if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
			_ = lock.Close()
			return nil, nil, err
		}
		unlock = lock.Close
	}
	db, err := sql.Open("sqlite3", dsn+"?_busy_timeout=5000&_foreign_keys=on&_journal_mode=WAL&_synchronous=FULL")
	if err != nil {
		_ = unlock()
		return nil, nil, err
	}
	db.SetMaxOpenConns(1)
	closeDB := func() error { return errors.Join(db.Close(), unlock()) }
	if _, err := db.Exec(schema); err != nil {
		_ = closeDB()
		return nil, nil, err
	}
	return db, closeDB, nil
}
