// Package bridgeapi implements the shared Vicar HTTP conventions.
package bridgeapi

import (
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
)

const CommandType = "org.corematch.botbridge.command.requested.v1"

var (
	DestinationPattern = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,63}$`)
	KeyPattern         = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)
	bearerPattern      = regexp.MustCompile(`^[A-Za-z0-9._~+/-]+=*$`)
)

type Command struct {
	SpecVersion     string      `json:"specversion"`
	ID              string      `json:"id"`
	Source          string      `json:"source"`
	Type            string      `json:"type"`
	Time            time.Time   `json:"time"`
	DataContentType string      `json:"datacontenttype"`
	Data            CommandData `json:"data"`
}

type CommandData struct {
	Command     string `json:"command"`
	Destination string `json:"destination"`
	Locale      string `json:"locale"`
}

func (d *CommandData) UnmarshalJSON(b []byte) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(b, &fields); err != nil {
		return err
	}
	if len(fields) != 3 {
		return errors.New("expected exactly three command fields")
	}
	for _, field := range []string{"command", "destination", "locale"} {
		if _, ok := fields[field]; !ok {
			return errors.New("missing command field " + field)
		}
	}
	type data CommandData
	return json.Unmarshal(b, (*data)(d))
}

func SupportedLocale(locale string) bool { return locale == "zh-CN" || locale == "en" }

func Authorized(authorization, secret string) bool {
	token, ok := strings.CutPrefix(authorization, "Bearer ")
	actual, expected := sha256.Sum256([]byte(token)), sha256.Sum256([]byte(secret))
	return ok && secret != "" && subtle.ConstantTimeCompare(actual[:], expected[:]) == 1
}

func Fingerprint(value string) string {
	hash := sha256.Sum256([]byte(value))
	return hex.EncodeToString(hash[:])
}

func Env(name string) (string, error) {
	value := os.Getenv(name)
	if name == "" || value == "" || value != strings.TrimSpace(value) {
		return "", errors.New("missing or invalid environment variable " + name)
	}
	return value, nil
}

func Token(name string) (string, error) {
	value, err := Env(name)
	if err != nil {
		return "", err
	}
	if len(value) < 32 || !bearerPattern.MatchString(value) {
		return "", errors.New("invalid bearer credential in " + name)
	}
	return value, nil
}

func ServiceURL(value string, localOnly bool) (string, error) {
	u, err := url.Parse(value)
	if err != nil {
		return "", errors.New("invalid service URL")
	}
	host := u.Hostname()
	loopback := host == "localhost" || host == "127.0.0.1" || host == "::1"
	if host == "" || u.User != nil || u.Fragment != "" || u.RawQuery != "" || u.ForceQuery ||
		strings.Contains(value, "#") || (localOnly && !loopback) ||
		(u.Scheme != "https" && !(u.Scheme == "http" && loopback)) {
		return "", errors.New("invalid service URL")
	}
	return strings.TrimSuffix(u.String(), "/"), nil
}

func Client(timeout time.Duration) *http.Client {
	client := &http.Client{
		Timeout: timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("unexpected HTTP redirect")
		},
	}
	caPath := os.Getenv("VICAR_EXTRA_CA_CERTS")
	if caPath == "" {
		caPath = os.Getenv("NODE_EXTRA_CA_CERTS")
	}
	if caPath != "" {
		certs, err := os.ReadFile(caPath)
		pool, poolErr := x509.SystemCertPool()
		switch {
		case err != nil || poolErr != nil || pool == nil || !pool.AppendCertsFromPEM(certs):
			slog.Warn("Could not load the configured extra CA certificates")
		default:
			transport := http.DefaultTransport.(*http.Transport).Clone()
			transport.TLSClientConfig = &tls.Config{RootCAs: pool}
			client.Transport = transport
		}
	}
	return client
}

func Decode(r io.Reader, limit int64, dst any) error {
	b, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return err
	}
	if int64(len(b)) > limit {
		return &http.MaxBytesError{Limit: limit}
	}
	return json.Unmarshal(b, dst)
}

type envelope struct {
	Success bool              `json:"success"`
	Message string            `json:"message"`
	Data    any               `json:"data,omitempty"`
	Code    string            `json:"code,omitempty"`
	Meta    map[string]string `json:"meta"`
}

func respond(w http.ResponseWriter, status int, body envelope) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	body.Meta = map[string]string{"request_id": uuid.NewString()}
	_ = json.NewEncoder(w).Encode(body)
}

func Success(w http.ResponseWriter, status int, data any) {
	message := "OK"
	if status == http.StatusAccepted {
		message = "Accepted"
	}
	respond(w, status, envelope{Success: true, Message: message, Data: data})
}

func Failure(w http.ResponseWriter, status int, code, message string) {
	respond(w, status, envelope{Code: code, Message: message})
}

func Mux(ready func() bool) *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		Failure(w, http.StatusNotFound, "route_not_found", "Route not found")
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		Success(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) {
		if !ready() {
			Failure(w, http.StatusServiceUnavailable, "botbridge_unavailable", "Service is not ready")
			return
		}
		Success(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	return mux
}
