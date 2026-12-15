// Package elegoo implements the Centauri Carbon 2 LAN MQTT protocol.
// Command IDs and status fields follow ELEGOO-3D/elegoo-link's CC2 adapter.
package elegoo

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
	"github.com/jbat66/PrintWatcher/models"
	"github.com/jbat66/PrintWatcher/netguard"
	"github.com/jbat66/PrintWatcher/plugin"
)

func init() {
	plugin.Register("elegoo-cc2", func(c models.PrinterConfig) plugin.PrinterPlugin { return New(c) })
}

type Plugin struct {
	config          models.PrinterConfig
	clientID        string
	operations      chan struct{}
	serialMu        sync.RWMutex
	resolvedSerial  string
	verifiedSerial  string
	discoveryClient *http.Client
	// Injectable request transport for offline mapping/control tests.
	request func(context.Context, int) (json.RawMessage, error)
	dial    func(context.Context, string, string) (net.Conn, error)
}

func New(c models.PrinterConfig) *Plugin {
	c.Username = strings.TrimSpace(c.Username)
	seed := make([]byte, 16)
	rand.Read(seed)
	p := &Plugin{config: c, clientID: "0cli" + hex.EncodeToString(seed)[:6], operations: make(chan struct{}, 1)}
	p.discoveryClient = &http.Client{Transport: netguard.Transport(), Timeout: 2 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	p.request = p.rpc
	p.dial = netguard.Transport().DialContext
	return p
}
func (p *Plugin) Type() string        { return "elegoo-cc2" }
func (p *Plugin) DisplayName() string { return "Elegoo Centauri Carbon 2" }
func (p *Plugin) GetPrinterName(context.Context) string {
	if p.config.Name != "" {
		return p.config.Name
	}
	return p.DisplayName()
}

var serialPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

func (p *Plugin) host() (string, error) {
	u, err := url.Parse(p.config.URL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || (u.Path != "" && u.Path != "/") {
		return "", fmt.Errorf("enter the printer's HTTP base address")
	}
	if p.config.Username != "" && !serialPattern.MatchString(p.config.Username) {
		return "", fmt.Errorf("enter the CC2 serial number from the printer settings")
	}
	return u.Hostname(), nil
}

// Short, serialized sessions avoid retaining scarce printer connection slots.
// Each poll requests a full snapshot (1002), never treating delta events as one.
func (p *Plugin) rpc(parent context.Context, method int) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(parent, 12*time.Second)
	defer cancel()
	select {
	case p.operations <- struct{}{}:
		defer func() { <-p.operations }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	host, err := p.host()
	if err != nil {
		return nil, err
	}
	serial, err := p.resolveSerial(ctx)
	if err != nil {
		return nil, err
	}
	successful := false
	defer func() {
		if !successful && p.config.Username == "" {
			p.serialMu.Lock()
			p.resolvedSerial = ""
			p.verifiedSerial = ""
			p.serialMu.Unlock()
		}
	}()
	key := make([]byte, 16)
	if _, err = rand.Read(key); err != nil {
		return nil, err
	}
	registrationID := hex.EncodeToString(key)
	root := "elegoo/" + serial + "/"
	regTopic := root + registrationID + "/register_response"
	responseTopic := root + p.clientID + "/api_response"
	register := make(chan []byte, 1)
	responses := make(chan []byte, 8)
	options := mqtt.NewClientOptions().AddBroker("tcp://" + net.JoinHostPort(host, "1883")).SetClientID(p.clientID).SetUsername("elegoo").SetPassword(p.config.APIKey).SetAutoReconnect(false).SetConnectRetry(false).SetConnectTimeout(3 * time.Second).SetWriteTimeout(2 * time.Second)
	options.SetCustomOpenConnectionFn(func(_ *url.URL, _ mqtt.ClientOptions) (net.Conn, error) {
		conn, err := p.dial(ctx, "tcp", net.JoinHostPort(host, "1883"))
		if err == nil {
			deadline, _ := ctx.Deadline()
			conn.SetDeadline(deadline)
		}
		return conn, err
	})
	options.SetDefaultPublishHandler(func(_ mqtt.Client, m mqtt.Message) {
		if len(m.Payload()) > 1<<20 {
			return
		}
		data := append([]byte(nil), m.Payload()...)
		if m.Topic() == regTopic {
			select {
			case register <- data:
			default:
			}
		} else if m.Topic() == responseTopic {
			select {
			case responses <- data:
			default:
			}
		}
	})
	client := mqtt.NewClient(options)
	defer client.Disconnect(0)
	wait := func(t mqtt.Token) error {
		select {
		case <-t.Done():
			return t.Error()
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if err := wait(client.Connect()); err != nil {
		return nil, fmt.Errorf("cannot connect to CC2 MQTT; check LAN-only mode, address and access code")
	}
	if err := wait(client.SubscribeMultiple(map[string]byte{regTopic: 0, responseTopic: 0}, nil)); err != nil {
		return nil, fmt.Errorf("CC2 MQTT subscription failed")
	}
	data, _ := json.Marshal(map[string]string{"client_id": p.clientID, "request_id": registrationID})
	if err := wait(client.Publish(root+"api_register", 0, false, data)); err != nil {
		return nil, fmt.Errorf("CC2 registration send failed")
	}
	select {
	case data := <-register:
		var result struct {
			ClientID string `json:"client_id"`
			Error    string `json:"error"`
		}
		if json.Unmarshal(data, &result) != nil || result.ClientID != p.clientID || result.Error != "ok" {
			return nil, fmt.Errorf("CC2 registration rejected; close unused slicer/device connections and verify access code")
		}
	case <-ctx.Done():
		return nil, fmt.Errorf("CC2 registration timed out; verify serial number and LAN-only mode")
	}
	id := int(time.Now().UnixNano() % 2000000000)
	data, _ = json.Marshal(map[string]any{"id": id, "method": method, "params": map[string]any{}})
	if err := wait(client.Publish(root+p.clientID+"/api_request", 0, false, data)); err != nil {
		return nil, fmt.Errorf("CC2 command send failed")
	}
	for {
		select {
		case data := <-responses:
			var response struct {
				ID     json.RawMessage `json:"id"`
				Result json.RawMessage `json:"result"`
				Error  json.RawMessage `json:"error"`
			}
			if json.Unmarshal(data, &response) != nil {
				continue
			}
			responseID, _ := strconv.Atoi(strings.Trim(string(response.ID), `"`))
			if responseID != id {
				continue
			}
			if len(response.Error) > 0 && string(response.Error) != "null" {
				return nil, fmt.Errorf("CC2 rejected command %d", method)
			}
			var result struct {
				Code int `json:"error_code"`
			}
			if len(response.Result) == 0 || json.Unmarshal(response.Result, &result) != nil || result.Code != 0 {
				return nil, fmt.Errorf("CC2 command %d failed", method)
			}
			successful = true
			return response.Result, nil
		case <-ctx.Done():
			return nil, fmt.Errorf("CC2 command %d timed out", method)
		}
	}
}

func (p *Plugin) Connect(ctx context.Context) error { _, err := p.GetStatus(ctx); return err }
func (p *Plugin) GetStatus(ctx context.Context) (*models.PrinterStatus, error) {
	data, err := p.request(ctx, 1002)
	if err != nil {
		return nil, err
	}
	status, err := decodeStatus(data)
	if err == nil {
		p.serialMu.Lock()
		p.verifiedSerial = p.resolvedSerial
		p.serialMu.Unlock()
	}
	return status, err
}

func decodeStatus(data []byte) (*models.PrinterStatus, error) {
	var result struct {
		Machine *struct {
			Status     int     `json:"status"`
			Sub        int     `json:"sub_status"`
			Progress   float64 `json:"progress"`
			Exceptions []int   `json:"exception_status"`
		} `json:"machine_status"`
		Print struct {
			Filename  string `json:"filename"`
			Elapsed   int    `json:"print_duration"`
			Remaining int    `json:"remaining_time_sec"`
			Total     int    `json:"total_duration"`
			Layer     int    `json:"current_layer"`
			Layers    int    `json:"total_layer"`
		} `json:"print_status"`
		Extruder struct {
			Actual float64 `json:"temperature"`
			Target float64 `json:"target"`
		} `json:"extruder"`
		Bed struct {
			Actual float64 `json:"temperature"`
			Target float64 `json:"target"`
		} `json:"heater_bed"`
		Chamber *struct {
			Actual float64 `json:"temperature"`
		} `json:"ztemperature_sensor"`
	}
	if json.Unmarshal(data, &result) != nil || result.Machine == nil {
		return nil, fmt.Errorf("CC2 did not return a complete status snapshot")
	}
	m := result.Machine
	s := &models.PrinterStatus{State: models.StateBusy, LastUpdated: time.Now()}
	jobState := ""
	switch m.Status {
	case 1:
		s.State = models.StateIdle
	case 2:
		s.State = models.StatePrinting
		jobState = "PRINTING"
		switch m.Sub {
		case 2501, 2502, 2505:
			s.State = models.StatePaused
			jobState = "PAUSED"
		case 2077:
			s.State = models.StateIdle
			jobState = "FINISHED"
		case 2503, 2504:
			s.State = models.StateIdle
			jobState = "STOPPED"
		}
	case 14:
		s.State = models.StateError
		jobState = "ERROR"
		s.StateMessage = "Emergency stop"
	case 15:
		s.State = models.StateAttention
		s.StateMessage = "Power-loss recovery"
	}
	for _, code := range m.Exceptions {
		if code != 0 {
			s.State = models.StateError
			jobState = "ERROR"
			s.StateMessage = fmt.Sprintf("Printer error %d", code)
			break
		}
	}
	s.Temps = models.Temperatures{HotendActual: result.Extruder.Actual, HotendTarget: result.Extruder.Target, BedActual: result.Bed.Actual, BedTarget: result.Bed.Target}
	if result.Chamber != nil {
		s.Temps.HasChamber = true
		s.Temps.ChamberActual = result.Chamber.Actual
	}
	if jobState != "" && result.Print.Filename != "" {
		j := result.Print
		s.Job = &models.JobInfo{FileName: j.Filename, Progress: max(0, min(100, m.Progress)), ElapsedSecs: max(0, j.Elapsed), RemainingSecs: max(0, j.Remaining), EstimatedTotal: max(0, j.Total), CurrentLayer: j.Layer, TotalLayers: j.Layers, JobState: jobState}
	}
	return s, nil
}

func (p *Plugin) cameraURL() string {
	u, err := url.Parse(p.config.URL)
	if err != nil || u.Hostname() == "" {
		return ""
	}
	return "http://" + net.JoinHostPort(u.Hostname(), "8080") + "/"
}
func (p *Plugin) GetWebcamURL() string                   { return p.cameraURL() }
func (p *Plugin) GetSnapshotURL() string                 { return p.cameraURL() }
func (p *Plugin) GetThumbnailURL(context.Context) string { return "" }
func (p *Plugin) AuthenticatedDo(c *http.Client, r *http.Request) (*http.Response, error) {
	return c.Do(r)
}
func (p *Plugin) PausePrint(ctx context.Context) error  { _, err := p.request(ctx, 1021); return err }
func (p *Plugin) ResumePrint(ctx context.Context) error { _, err := p.request(ctx, 1023); return err }
func (p *Plugin) CancelPrint(ctx context.Context) error { _, err := p.request(ctx, 1022); return err }
func unsupported() error {
	return fmt.Errorf("CC2 file transfers are not supported in this integration; use ElegooSlicer for files")
}
func (p *Plugin) SetPowerState(context.Context, string, bool) error {
	return fmt.Errorf("assign a smart plug for CC2 power control")
}
func (p *Plugin) GetRecentFiles(context.Context, int) ([]models.RecentFile, error) {
	return nil, unsupported()
}
func (p *Plugin) UploadFile(context.Context, string, string, []byte, bool) (string, int64, error) {
	return "", 0, unsupported()
}
func (p *Plugin) DeleteFile(context.Context, string, string) error { return unsupported() }
func (p *Plugin) DownloadFile(context.Context, string, string) ([]byte, error) {
	return nil, unsupported()
}
func (p *Plugin) StartPrint(context.Context, string, string) error { return unsupported() }
