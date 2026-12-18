package poller

import (
	"github.com/jbat66/PrintWatcher/db"
	"github.com/jbat66/PrintWatcher/models"
	"testing"
)

func TestPrinterNotificationOverridesAreIsolatedAndCanBeDisabled(t *testing.T) {
	d, err := db.Open(t.TempDir() + "/test.db")
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	for key, value := range map[string]string{"notify_on_complete": "1", "notify_checkpoint1_percent": "5", "notify_checkpoint1_delay_seconds": "0", "pushover_user_key": "shared-user"} {
		if err := d.SetSetting(key, value); err != nil {
			t.Fatal(err)
		}
	}
	first := models.PrinterConfig{Name: "First", Type: "prusalink", URL: "http://first", APIKey: "key", NotificationOverrides: models.NotificationOverrides{Enabled: true, Events: map[string]string{"notify_on_complete": "0", "notify_checkpoint1_percent": "100", "notify_checkpoint1_delay_seconds": "12", "notify_complete_sound": "none", "notify_complete_image": "none", "notify_complete_title": "Custom"}}}
	second := models.PrinterConfig{Name: "Second", Type: "prusalink", URL: "http://second", APIKey: "key"}
	for _, printer := range []*models.PrinterConfig{&first, &second} {
		if err := d.CreatePrinter(printer); err != nil {
			t.Fatal(err)
		}
	}
	p := New(d)
	if p.notifySettingBool("notify_on_complete", first.ID) || !p.notifySettingBool("notify_on_complete", second.ID) {
		t.Fatal("printer event isolation failed")
	}
	if p.notifySettingPercent("notify_checkpoint1_percent", 5, first.ID) != 100 || p.notifySettingPercent("notify_checkpoint1_percent", 5, second.ID) != 5 {
		t.Fatal("checkpoint isolation failed")
	}
	for key, want := range first.NotificationOverrides.Events {
		got, err := p.printerNotifySetting(first.ID, key)
		if err != nil || got != want {
			t.Fatalf("%s: %q %v", key, got, err)
		}
	}
	first.NotificationOverrides.Enabled = false
	if err := d.UpdatePrinter(&first); err != nil {
		t.Fatal(err)
	}
	if !p.notifySettingBool("notify_on_complete", first.ID) {
		t.Fatal("global settings were not restored")
	}
	stored, _ := d.GetPrinter(first.ID)
	if stored.NotificationOverrides.Events["notify_complete_title"] != "Custom" {
		t.Fatal("disabled override values lost")
	}
}
