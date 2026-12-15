package api

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jbat66/PrintWatcher/models"
	"github.com/jbat66/PrintWatcher/plugin"
)

type closingTestPrinter struct {
	plugin.PrinterPlugin
	closed *int
}

func (p *closingTestPrinter) Connect(context.Context) error         { return nil }
func (p *closingTestPrinter) GetPrinterName(context.Context) string { return "test" }
func (p *closingTestPrinter) Close() error                          { *p.closed++; return nil }

func TestConnectionTestsReleaseTemporarySessions(t *testing.T) {
	h, d := newTestHandler(t)
	closed := 0
	plugin.Register("test-session-cleanup", func(models.PrinterConfig) plugin.PrinterPlugin { return &closingTestPrinter{closed: &closed} })
	w := httptest.NewRecorder()
	h.handleTestConnection(w, httptest.NewRequest("POST", "/api/test", strings.NewReader(`{"type":"test-session-cleanup","url":"http://printer.local","api_key":"code"}`)))
	if w.Code != 200 || closed != 1 {
		t.Fatalf("new-printer test did not close session: status=%d closed=%d", w.Code, closed)
	}
	config := models.PrinterConfig{Name: "test", Type: "test-session-cleanup", URL: "http://printer.local", APIKey: "code"}
	if err := d.CreatePrinter(&config); err != nil {
		t.Fatal(err)
	}
	w = httptest.NewRecorder()
	h.testPrinter(w, httptest.NewRequest("POST", "/test", nil), config.ID)
	if w.Code != 200 || closed != 2 {
		t.Fatalf("saved-printer test did not close session: status=%d closed=%d", w.Code, closed)
	}
}
