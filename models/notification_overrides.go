package models

import (
	"database/sql/driver"
	"encoding/json"
	"fmt"
)

// NotificationOverrides contains Events only; Pushover credentials remain global.
type NotificationOverrides struct {
	Enabled bool              `json:"enabled" yaml:"enabled"`
	Events  map[string]string `json:"events,omitempty" yaml:"events,omitempty"`
}

func (n NotificationOverrides) Value() (driver.Value, error) {
	b, e := json.Marshal(n)
	return string(b), e
}
func (n *NotificationOverrides) Scan(v any) error {
	var b []byte
	switch x := v.(type) {
	case string:
		b = []byte(x)
	case []byte:
		b = x
	case nil:
		*n = NotificationOverrides{}
		return nil
	default:
		return fmt.Errorf("invalid notification overrides")
	}
	if len(b) == 0 {
		*n = NotificationOverrides{}
		return nil
	}
	return json.Unmarshal(b, n)
}
