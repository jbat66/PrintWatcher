package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/jbat66/PrintWatcher/models"
	"github.com/jbat66/PrintWatcher/plugin"
)

type visibilityPrinter struct {
	plugin.PrinterPlugin
	connected, closed chan struct{}
}

func (p *visibilityPrinter) Connect(ctx context.Context) error {
	close(p.connected)
	<-ctx.Done()
	return ctx.Err()
}
func (p *visibilityPrinter) GetStatus(ctx context.Context) (*models.PrinterStatus, error) {
	return nil, ctx.Err()
}
func (p *visibilityPrinter) Close() error        { close(p.closed); return nil }
func (p *visibilityPrinter) DisplayName() string { return "Visibility test" }

func TestHiddenPrinterRetainsSettingsAndStopsConnection(t *testing.T) {
	h, d := newTestHandler(t)
	created := make(chan *visibilityPrinter, 4)
	plugin.Register("visibility-test", func(models.PrinterConfig) plugin.PrinterPlugin {
		p := &visibilityPrinter{connected: make(chan struct{}), closed: make(chan struct{})}
		created <- p
		return p
	})
	body := `{"name":"Stored printer","type":"visibility-test","url":"http://printer.local","api_key":"saved-code","model":"CC2","hide_model":true,"notification_sound_limit":2,"enabled":false}`
	w := do(h.addPrinter, "POST", "/api/printers", body)
	if w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	var cfg models.PrinterConfig
	if err := json.Unmarshal(w.Body.Bytes(), &cfg); err != nil {
		t.Fatal(err)
	}
	path := fmt.Sprintf("/api/printers/%d", cfg.ID)
	check := func(enabled bool) {
		t.Helper()
		got, err := d.GetPrinter(cfg.ID)
		if err != nil || got.Enabled != enabled || got.APIKey != "saved-code" || got.Model != "CC2" || !got.HideModel || got.NotificationSoundLimit != 2 {
			t.Fatalf("configuration not preserved: %+v, %v", got, err)
		}
	}
	check(false)
	select {
	case <-created:
		t.Fatal("hidden printer created a connection")
	default:
	}
	w = httptest.NewRecorder()
	h.getDiagnostics(w, httptest.NewRequest("GET", path+"/diagnostics", nil), cfg.ID)
	if w.Code != 409 {
		t.Fatalf("hidden diagnostics: %d", w.Code)
	}
	// Enable, then hide an active printer: its persistent connection must close.
	var fields map[string]any
	json.Unmarshal([]byte(body), &fields)
	fields["enabled"] = true
	encoded, _ := json.Marshal(fields)
	if w := do(h.handlePrinterByID, "PUT", path, string(encoded)); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	p := <-created
	select {
	case <-p.connected:
	case <-time.After(time.Second):
		t.Fatal("printer did not start")
	}
	if w := do(h.handlePrinterByID, "PUT", path, body); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	select {
	case <-p.closed:
	case <-time.After(time.Second):
		t.Fatal("hidden printer connection was not closed")
	}
	check(false)
	if h.poller.GetDisplayName(cfg.ID) != "" {
		t.Fatal("hidden printer still registered with poller")
	}
	// Older API clients omitting enabled must not accidentally restore it.
	delete(fields, "enabled")
	encoded, _ = json.Marshal(fields)
	if w := do(h.handlePrinterByID, "PUT", path, string(encoded)); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	check(false)
	// Restore using the saved settings.
	fields["enabled"] = true
	encoded, _ = json.Marshal(fields)
	if w := do(h.handlePrinterByID, "PUT", path, string(encoded)); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	check(true)
	p = <-created
	select {
	case <-p.connected:
	case <-time.After(time.Second):
		t.Fatal("printer did not resume")
	}
	if w := do(h.handlePrinterByID, "POST", path+"/hide", ""); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	check(false)
	select {
	case <-p.closed:
	case <-time.After(time.Second):
		t.Fatal("cleanup did not close connection")
	}
}

func TestHidePrinterRejectsWrongMethodAndMissingPrinter(t *testing.T) {
	h, _ := newTestHandler(t)
	for _, tc := range []struct {
		method string
		code   int
	}{{"GET", 405}, {"POST", 404}} {
		w := do(h.handlePrinterByID, tc.method, "/api/printers/999/hide", "")
		if w.Code != tc.code {
			t.Fatalf("%s: %d %s", tc.method, w.Code, w.Body.String())
		}
	}
}
