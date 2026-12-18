package api

import (
	"fmt"
	"strings"

	"github.com/jbat66/PrintWatcher/models"
)

func validateNotificationOverrides(n models.NotificationOverrides) error {
	for key, value := range n.Events {
		if !strings.HasPrefix(key, "notify_") {
			return fmt.Errorf("only notification Events can be overridden")
		}
		validated, err := validateSetting(key, value)
		if err != nil {
			return err
		}
		if validated != value {
			return fmt.Errorf("invalid event setting %s", key)
		}
	}
	return nil
}
func applyNotificationOverrides(p *models.PrinterConfig, n *models.NotificationOverrides) error {
	if n == nil {
		return nil
	}
	if err := validateNotificationOverrides(*n); err != nil {
		return err
	}
	p.NotificationOverrides = *n
	return nil
}
