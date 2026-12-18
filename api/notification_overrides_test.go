package api

import (
	"encoding/json"
	"github.com/jbat66/PrintWatcher/models"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestNotificationOverrideValidation(t *testing.T) {
	for _, key := range []string{"pushover_app_token", "pushover_user_key", "mqtt_password", "notify_unknown"} {
		if validateNotificationOverrides(models.NotificationOverrides{Enabled: true, Events: map[string]string{key: "secret"}}) == nil {
			t.Fatalf("accepted non-event key %s", key)
		}
	}
	for _, value := range []string{"101", "0", "-1"} {
		if validateNotificationOverrides(models.NotificationOverrides{Events: map[string]string{"notify_checkpoint1_percent": value}}) == nil {
			t.Fatalf("accepted invalid percentage %s", value)
		}
	}
	if err := validateNotificationOverrides(models.NotificationOverrides{Events: map[string]string{"notify_checkpoint1_percent": "100", "notify_checkpoint1_delay_seconds": "12", "notify_on_complete": "0", "notify_complete_image": "none"}}); err != nil {
		t.Fatal(err)
	}
	p := models.PrinterConfig{NotificationOverrides: models.NotificationOverrides{Enabled: true, Events: map[string]string{"notify_on_error": "1"}}}
	if err := applyNotificationOverrides(&p, nil); err != nil || !p.NotificationOverrides.Enabled {
		t.Fatal("omitted override cleared existing settings")
	}
}

// Exercise the real save and fresh-read API, rather than an in-memory editor.
func TestPrinterOverrideSaveAndReload(t *testing.T) {
	h, database := newTestHandler(t)
	p := models.PrinterConfig{Name: "Test", Type: "octoprint", URL: "http://printer", APIKey: "test"}
	if err := database.CreatePrinter(&p); err != nil {
		t.Fatal(err)
	}
	body := `{"name":"Test","type":"octoprint","url":"http://printer","api_key":"test","enabled":false,"notification_overrides":{"enabled":true,"events":{"notify_on_complete":"0","notify_checkpoint1_percent":"100","notify_checkpoint1_delay_seconds":"12"}}}`
	w := httptest.NewRecorder()
	h.updatePrinter(w, httptest.NewRequest(http.MethodPut, "/api/printers/1", strings.NewReader(body)), p.ID)
	if w.Code != http.StatusOK {
		t.Fatalf("save: %d %s", w.Code, w.Body.String())
	}
	w = httptest.NewRecorder()
	h.getPrinter(w, httptest.NewRequest(http.MethodGet, "/api/printers/1", nil), p.ID)
	var saved models.PrinterConfig
	if err := json.Unmarshal(w.Body.Bytes(), &saved); err != nil {
		t.Fatal(err)
	}
	if !saved.NotificationOverrides.Enabled || saved.NotificationOverrides.Events["notify_checkpoint1_percent"] != "100" || saved.NotificationOverrides.Events["notify_checkpoint1_delay_seconds"] != "12" {
		t.Fatalf("lost override on reload: %+v", saved.NotificationOverrides)
	}
	w = httptest.NewRecorder()
	h.listPrinters(w, httptest.NewRequest(http.MethodGet, "/api/printers", nil))
	var list []models.PrinterWithStatus
	if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || !list[0].Config.NotificationOverrides.Enabled {
		t.Fatalf("list lost override: %s", w.Body.String())
	}
}
