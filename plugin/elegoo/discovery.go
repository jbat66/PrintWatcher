package elegoo

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/jbat66/PrintWatcher/models"
)

// resolveSerial follows the SDK's authenticated HTTP lookup, with a directed
// discovery query for stock firmware that does not expose /system/info.
// No broadcast or MQTT wildcard subscriptions are used.
func (p *Plugin) resolveSerial(ctx context.Context) (string, error) {
	if p.config.Username != "" {
		return p.config.Username, nil
	}
	p.serialMu.RLock()
	serial := p.resolvedSerial
	p.serialMu.RUnlock()
	if serial != "" {
		return serial, nil
	}
	serial, err := p.discoverHTTP(ctx)
	if err != nil {
		serial, err = p.discoverUDP(ctx)
	}
	if err != nil {
		return "", fmt.Errorf("could not discover CC2 serial number; check LAN-only mode and address, or enter the optional serial number manually")
	}
	p.serialMu.Lock()
	p.resolvedSerial = serial
	p.serialMu.Unlock()
	return serial, nil
}

func (p *Plugin) discoverHTTP(parent context.Context) (string, error) {
	ctx, cancel := context.WithTimeout(parent, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(p.config.URL, "/")+"/system/info", nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("X-Token", p.config.APIKey)
	response, err := p.discoveryClient.Do(req)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("system info unavailable")
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, 16385))
	if err != nil || len(data) > 16384 {
		return "", fmt.Errorf("invalid system info")
	}
	var result struct {
		ErrorCode int `json:"error_code"`
		Info      struct {
			Serial string `json:"sn"`
		} `json:"system_info"`
	}
	if json.Unmarshal(data, &result) != nil || result.ErrorCode != 0 || !serialPattern.MatchString(result.Info.Serial) {
		return "", fmt.Errorf("system info has no valid serial number")
	}
	return result.Info.Serial, nil
}

func (p *Plugin) discoverUDP(parent context.Context) (string, error) {
	host, err := p.host()
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(parent, 2*time.Second)
	defer cancel()
	conn, err := p.dial(ctx, "udp", net.JoinHostPort(host, "52700"))
	if err != nil {
		return "", err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	deadline, _ := ctx.Deadline()
	conn.SetDeadline(deadline)
	if _, err := conn.Write([]byte(`{"id":0,"method":7000}`)); err != nil {
		return "", err
	}
	data := make([]byte, 16385)
	n, err := conn.Read(data)
	if err != nil || n > 16384 {
		return "", fmt.Errorf("discovery response unavailable")
	}
	var result struct {
		ID     *int `json:"id"`
		Result struct {
			Serial string `json:"sn"`
		} `json:"result"`
	}
	if json.Unmarshal(data[:n], &result) != nil || result.ID == nil || *result.ID != 0 || !serialPattern.MatchString(result.Result.Serial) {
		return "", fmt.Errorf("invalid discovery response")
	}
	return result.Result.Serial, nil
}

func (p *Plugin) DiscoveredConfig() (models.PrinterConfig, bool) {
	p.serialMu.RLock()
	defer p.serialMu.RUnlock()
	if p.config.Username != "" || p.verifiedSerial == "" {
		return models.PrinterConfig{}, false
	}
	config := p.config
	config.Username = p.verifiedSerial
	return config, true
}
