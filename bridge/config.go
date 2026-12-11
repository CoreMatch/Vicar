package bridge

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"slices"
	"strings"

	"github.com/CoreMatch/Vicar/bridgeapi"
)

type Config struct {
	bridgeapi.Listener
	Source   string             `json:"source"`
	Services map[string]Service `json:"services"`
	Groups   map[string]Group   `json:"groups"`
}

type Service struct {
	CommandURL       string   `json:"commandURL"`
	CommandTokenEnv  string   `json:"commandTokenEnv"`
	ProducerTokenEnv string   `json:"producerTokenEnv"`
	Destinations     []string `json:"destinations"`
	commandToken     string
	producerToken    string
}

type Group struct {
	ExternalIDEnv string            `json:"externalIdEnv"`
	Locale        string            `json:"locale"`
	Routes        map[string]string `json:"routes"`
	ExternalID    string            `json:"-"`
}

// LoadConfig reads the core settings and the composition root's provider settings.
func LoadConfig(path string, config *Config, extensions any) error {
	body, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(body, config); err != nil {
		return err
	}
	if extensions != nil {
		return json.Unmarshal(body, extensions)
	}
	return nil
}

func (c *Config) validate() error {
	if err := c.Listener.Validate(); err != nil {
		return err
	}
	source, err := url.Parse(c.Source)
	if err != nil || !source.IsAbs() {
		return errors.New("expected an absolute CloudEvent source")
	}
	if len(c.Services) == 0 || len(c.Groups) == 0 {
		return errors.New("configure at least one service and group")
	}
	secrets := make(map[string]bool)
	for name, service := range c.Services {
		if name == "" || strings.HasPrefix(name, "chat:") {
			return errors.New("invalid service name")
		}
		service.CommandURL, err = bridgeapi.ServiceURL(service.CommandURL, false)
		if err != nil {
			return fmt.Errorf("%s command endpoint: %w", name, err)
		}
		service.commandToken, err = bridgeapi.Token(service.CommandTokenEnv)
		if err != nil {
			return err
		}
		service.producerToken, err = bridgeapi.Token(service.ProducerTokenEnv)
		if err != nil {
			return err
		}
		for _, token := range []string{service.commandToken, service.producerToken} {
			if secrets[token] {
				return errors.New("configure independent directional credentials")
			}
			secrets[token] = true
		}
		if service.Destinations == nil {
			return errors.New("expected producer destinations")
		}
		for _, destination := range service.Destinations {
			if _, ok := c.Groups[destination]; !ok {
				return errors.New("unknown producer destination")
			}
		}
		c.Services[name] = service
	}
	externalIDs := make(map[string]bool)
	for name, group := range c.Groups {
		if !bridgeapi.DestinationPattern.MatchString(name) {
			return errors.New("invalid destination alias")
		}
		if group.Locale == "" {
			group.Locale = "zh-CN"
		}
		if !bridgeapi.SupportedLocale(group.Locale) {
			return errors.New("invalid group locale")
		}
		group.ExternalID, err = bridgeapi.Env(group.ExternalIDEnv)
		if err != nil {
			return err
		}
		if externalIDs[group.ExternalID] {
			return errors.New("configure unique external groups")
		}
		externalIDs[group.ExternalID] = true
		for command, service := range group.Routes {
			if (command != "mc.status" && command != "ha.status") ||
				!slices.Contains(c.Services[service].Destinations, name) {
				return errors.New("invalid command route")
			}
		}
		c.Groups[name] = group
	}
	return nil
}
