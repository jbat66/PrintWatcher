package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jbat66/PrintWatcher/models"
)

func TestCameraRestartRequiresAllThreeConditions(t *testing.T) {
	for _, mode := range []string{"success", "no-credentials", "under-minute", "exact-minute", "no-ping", "recovered", "recovered-during-ping", "unobserved-gap", "hidden"} {
		t.Run(mode, func(t *testing.T) {
			h, d := newTestHandler(t)
			printer := models.PrinterConfig{Name: "Core", Type: "prusalink", URL: "http://10.0.0.50", Enabled: true}
			if err := d.CreatePrinter(&printer); err != nil {
				t.Fatal(err)
			}
			creds := models.PrusaCameraCredentials{CameraToken: "camera-secret", AccessToken: "account-secret"}
			if mode == "no-credentials" {
				creds = models.PrusaCameraCredentials{}
			}
			id, err := d.CreateCamera("rtsp://10.0.0.51/live", "Buddy", &printer.ID, creds)
			if err != nil {
				t.Fatal(err)
			}
			cam, _ := d.GetCamera(id)
			now := time.Unix(1000, 0)
			h.cameraNow = func() time.Time { return now }
			h.observeCamera(*cam, false)
			now = now.Add(45 * time.Second)
			h.observeCamera(*cam, false)
			switch mode {
			case "under-minute":
				now = now.Add(14 * time.Second)
			case "exact-minute":
				now = now.Add(15 * time.Second)
			case "unobserved-gap":
				now = now.Add(61 * time.Second)
			default:
				now = now.Add(16 * time.Second)
			}
			if mode == "recovered" {
				h.observeCamera(*cam, true)
			}
			if mode == "hidden" {
				d.HidePrinter(printer.ID)
			}
			pings, restarts := 0, 0
			h.cameraPing = func(_ context.Context, host string) diagnosticSample {
				pings++
				if host != "10.0.0.51" {
					t.Fatal("pinged printer rather than camera")
				}
				if mode == "no-ping" {
					return diagnosticSample{Error: "unreachable"}
				}
				if mode == "recovered-during-ping" {
					h.observeCamera(*cam, true)
				}
				ms := 3.0
				return diagnosticSample{MS: &ms}
			}
			h.cameraRestart = func(_ context.Context, cameraToken, accountToken string) error {
				restarts++
				if cameraToken != "camera-secret" || accountToken != "account-secret" {
					t.Fatal("wrong credentials")
				}
				return nil
			}
			path := fmt.Sprintf("/api/printers/%d/", printer.ID)
			w := do(h.handlePrinterByID, "GET", path+"camera-restart-status", "")
			var status struct {
				Eligible bool `json:"eligible"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &status); err != nil {
				t.Fatal(err)
			}
			if status.Eligible != (mode == "success") {
				t.Fatalf("button eligibility: %s", w.Body.String())
			}
			w = do(h.handlePrinterByID, "POST", path+"camera-restart", "")
			if (w.Code == 200) != (mode == "success") || (restarts == 1) != (mode == "success") {
				t.Fatalf("restart status=%d calls=%d body=%s", w.Code, restarts, w.Body.String())
			}
			if mode == "success" {
				w = do(h.handlePrinterByID, "POST", path+"camera-restart", "")
				if w.Code != 409 || restarts != 1 {
					t.Fatal("immediate repeat restart allowed")
				}
			}
			if mode == "no-credentials" || mode == "under-minute" || mode == "exact-minute" || mode == "hidden" {
				if pings != 0 {
					t.Fatal("pinged an ineligible camera")
				}
			}
		})
	}
}

func TestOptionalPrusaCredentialsStayPrivateAndCanBeKeptOrCleared(t *testing.T) {
	h, d := newTestHandler(t)
	w := do(h.handleCameras, "POST", "/api/cameras", `{"url":"rtsp://10.0.0.51/live","name":"Buddy","prusa_camera_token":"camera-secret","prusa_connect_access_token":"account-secret","prusa_refresh_token":"refresh-secret"}`)
	if w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	var result struct {
		ID int64 `json:"id"`
	}
	json.Unmarshal(w.Body.Bytes(), &result)
	w = do(h.handleCameras, "GET", "/api/cameras", "")
	if strings.Contains(w.Body.String(), "camera-secret") || strings.Contains(w.Body.String(), "account-secret") || strings.Contains(w.Body.String(), "refresh-secret") || !strings.Contains(w.Body.String(), `"has_prusa_connect":true`) {
		t.Fatalf("credential exposure/flag: %s", w.Body.String())
	}
	path := fmt.Sprintf("/api/cameras/%d", result.ID)
	w = do(h.handleCameraByID, "PUT", path, `{"url":"rtsp://10.0.0.51/live","name":"Renamed"}`)
	if w.Code != 204 {
		t.Fatalf("update: %d %s", w.Code, w.Body.String())
	}
	cam, _ := d.GetCamera(result.ID)
	if cam.PrusaCameraToken != "camera-secret" || cam.PrusaConnectAccessToken != "account-secret" || cam.PrusaRefreshToken != "refresh-secret" {
		t.Fatal("blank fields erased saved credentials")
	}
	w = do(h.handleCameraByID, "PUT", path, `{"url":"rtsp://10.0.0.51/live","name":"Renamed","clear_prusa_connect":true}`)
	cam, _ = d.GetCamera(result.ID)
	if w.Code != 204 || cam.HasPrusaConnect || cam.PrusaCameraToken != "" || cam.PrusaConnectAccessToken != "" || cam.PrusaRefreshToken != "" || cam.HasPrusaRefresh {
		t.Fatal("clear credentials failed")
	}
	w = do(h.handleCameras, "POST", "/api/cameras", `{"url":"rtsp://10.0.0.52/live","prusa_camera_token":"partial"}`)
	if w.Code != 400 {
		t.Fatal("partial credentials accepted")
	}
}

func TestCameraRestartEndpointMethods(t *testing.T) {
	h, _ := newTestHandler(t)
	for _, suffix := range []string{"camera-restart", "camera-restart-status"} {
		w := httptest.NewRecorder()
		h.handlePrinterByID(w, httptest.NewRequest("PUT", "/api/printers/1/"+suffix, nil))
		if w.Code != 405 {
			t.Fatal(w.Code)
		}
	}
}

func TestUnconditionalCameraRestartExistsOnlyInTestBuilds(t *testing.T) {
	for _, mode := range []string{"stable", "test", "missing-credentials"} {
		t.Run(mode, func(t *testing.T) {
			h, d := newTestHandler(t)
			h.allowTestCameraRestart = mode != "stable"
			printer := models.PrinterConfig{Name: "Core", Type: "prusalink", URL: "http://10.0.0.50", Enabled: true}
			if err := d.CreatePrinter(&printer); err != nil {
				t.Fatal(err)
			}
			creds := models.PrusaCameraCredentials{CameraToken: "camera", AccessToken: "account"}
			if mode == "missing-credentials" {
				creds = models.PrusaCameraCredentials{}
			}
			if _, err := d.CreateCamera("rtsp://10.0.0.51/live", "Buddy", &printer.ID, creds); err != nil {
				t.Fatal(err)
			}
			h.cameraPing = func(context.Context, string) diagnosticSample {
				t.Fatal("test override must bypass ping")
				return diagnosticSample{}
			}
			calls := 0
			h.cameraRestart = func(_ context.Context, cameraToken, accountToken string) error {
				calls++
				if cameraToken != "camera" || accountToken != "account" {
					t.Fatal("wrong camera tokens")
				}
				return nil
			}
			path := fmt.Sprintf("/api/printers/%d/camera-restart", printer.ID)
			// The original endpoint still requires its usual conditions, even in a test build.
			w := do(h.handlePrinterByID, "POST", path, "")
			if w.Code != 409 || calls != 0 {
				t.Fatal("original restart conditions changed")
			}
			w = do(h.handlePrinterByID, "POST", path+"?test=true", "")
			want := 200
			if mode == "stable" {
				want = 403
			}
			if mode == "missing-credentials" {
				want = 409
			}
			if w.Code != want || (calls == 1) != (mode == "test") {
				t.Fatalf("override=%d calls=%d body=%s", w.Code, calls, w.Body.String())
			}
			view := h.buildPrinterWithStatus(printer, nil)
			if view.TestCameraRestart != (mode != "stable") {
				t.Fatal("incorrect test UI capability")
			}
		})
	}
}
