package prusalink

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/jbat66/PrintWatcher/models"
)

func TestFilamentChangeCountdown(t *testing.T) {
	for _, tc := range []struct {
		name, status, job string
		want              int
	}{
		{"status countdown", `,"filament_change_in":1200`, "", 1200},
		{"due now", `,"filament_change_in":0`, "", 0},
		{"missing", "", "", -1},
		{"null", `,"filament_change_in":null`, "", -1},
		{"negative", `,"filament_change_in":-1`, "", -1},
		{"job fallback", "", `,"filament_change_in":600`, 600},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v1/status":
					fmt.Fprintf(w, `{"printer":{"state":"PRINTING"},"job":{"id":1%s}}`, tc.status)
				case "/api/v1/job":
					fmt.Fprintf(w, `{"id":1,"state":"PRINTING","time_remaining":2220,"file":{"display_name":"part.gcode"}%s}`, tc.job)
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			p := New(models.PrinterConfig{URL: server.URL})
			p.client = server.Client()
			got, err := p.GetStatus(context.Background())
			if err != nil || got.Job == nil {
				t.Fatalf("status=%+v err=%v", got, err)
			}
			if tc.want < 0 {
				if got.Job.FilamentChangeIn != nil {
					t.Fatal("unavailable countdown must be omitted")
				}
			} else if got.Job.FilamentChangeIn == nil || *got.Job.FilamentChangeIn != tc.want {
				t.Fatalf("countdown=%v", got.Job.FilamentChangeIn)
			}
		})
	}
}
