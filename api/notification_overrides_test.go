package api

import (
	"github.com/jbat66/PrintWatcher/models"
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
