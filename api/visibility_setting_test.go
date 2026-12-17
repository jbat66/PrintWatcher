package api

import "testing"

func TestHideUnreachablePrinterSettingValidation(t *testing.T) {
	for _, value := range []string{"0", "1"} {
		got, err := validateSetting("hide_printer_when_unreachable", value)
		if err != nil || got != value {
			t.Fatalf("%q: got %q, %v", value, got, err)
		}
	}
	for _, value := range []string{"", "true", "2", "-1"} {
		if _, err := validateSetting("hide_printer_when_unreachable", value); err == nil {
			t.Fatalf("accepted invalid boolean %q", value)
		}
	}
}
