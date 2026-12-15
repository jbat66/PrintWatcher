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
	"strings"
	"sync"
	"time"

	"github.com/jbat66/PrintWatcher/models"
	"github.com/jbat66/PrintWatcher/netguard"
	"github.com/jbat66/PrintWatcher/plugin"
)

func init() {
	plugin.Register("elegoo-cc2", func(c models.PrinterConfig) plugin.PrinterPlugin { return New(c) })
}

type Plugin struct {
	config           models.PrinterConfig
	clientID         string
	operations       chan struct{}
	serialMu         sync.RWMutex
	sessionMu        sync.Mutex
	session          *mqttSession
	closed           bool
	heartbeatEvery   time.Duration
	resolvedSerial   string
	verifiedSerial   string
	discoveryClient  *http.Client
	uploadClient     *http.Client
	lastThumbnailURL string
	thumbnailMu      sync.Mutex
	thumbnailCache   thumbnailCache
	// Injectable request transport for offline mapping/control tests.
	request       func(context.Context, int) (json.RawMessage, error)
	requestParams func(context.Context, int, map[string]any) (json.RawMessage, error)
	dial          func(context.Context, string, string) (net.Conn, error)
}

func New(c models.PrinterConfig) *Plugin {
	c.Username = strings.TrimSpace(c.Username)
	seed := make([]byte, 16)
	rand.Read(seed)
	p := &Plugin{config: c, clientID: "0cli" + hex.EncodeToString(seed)[:6], operations: make(chan struct{}, 1)}
	p.discoveryClient = &http.Client{Transport: netguard.Transport(), Timeout: 2 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	p.uploadClient = &http.Client{Transport: netguard.Transport(), Timeout: 180 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	p.heartbeatEvery = 10 * time.Second
	p.request = p.rpc
	p.requestParams = p.rpcParams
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

func (p *Plugin) Connect(ctx context.Context) error { _, err := p.GetStatus(ctx); return err }
func (p *Plugin) GetStatus(ctx context.Context) (*models.PrinterStatus, error) {
	data, err := p.request(ctx, 1002)
	if err != nil {
		return nil, err
	}
	status, err := decodeStatus(data)
	if err == nil {
		p.serialMu.Lock()
		if status.Job != nil {
			p.lastThumbnailURL = p.thumbnailURL(data)
		}
		status.ThumbnailURL = p.lastThumbnailURL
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
func (p *Plugin) GetWebcamURL() string   { return p.cameraURL() }
func (p *Plugin) GetSnapshotURL() string { return p.cameraURL() }
func (p *Plugin) GetThumbnailURL(context.Context) string {
	p.serialMu.RLock()
	defer p.serialMu.RUnlock()
	return p.lastThumbnailURL
}
func (p *Plugin) AuthenticatedDo(c *http.Client, r *http.Request) (*http.Response, error) {
	if p.isThumbnailRequest(r.URL) {
		return p.thumbnailResponse(r)
	}
	return c.Do(r)
}
func (p *Plugin) PausePrint(ctx context.Context) error  { _, err := p.request(ctx, 1021); return err }
func (p *Plugin) ResumePrint(ctx context.Context) error { _, err := p.request(ctx, 1023); return err }
func (p *Plugin) CancelPrint(ctx context.Context) error { _, err := p.request(ctx, 1022); return err }
func unsupported() error {
	return fmt.Errorf("CC2 file browsing and downloads are not supported in this integration; use ElegooSlicer for file management")
}
func (p *Plugin) SetPowerState(context.Context, string, bool) error {
	return fmt.Errorf("assign a smart plug for CC2 power control")
}
func (p *Plugin) GetRecentFiles(context.Context, int) ([]models.RecentFile, error) {
	return nil, unsupported()
}
func (p *Plugin) DeleteFile(context.Context, string, string) error { return unsupported() }
func (p *Plugin) DownloadFile(context.Context, string, string) ([]byte, error) {
	return nil, unsupported()
}
