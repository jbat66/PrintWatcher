package api

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jbat66/PrintWatcher/models"
)

// Set by the test image build only. Stable and ordinary local builds keep it disabled.
var testCameraRestartBuild = "false"

func TestCameraRestartEnabled() bool { return testCameraRestartBuild == "true" }

type cameraHealthRecord struct {
	url                              string
	printerID                        int64
	started, lastFrame, lastActivity time.Time
	restarting                       bool
}

func cameraCredentials(req cameraRequest, existing *models.Camera) (models.PrusaCameraCredentials, error) {
	var result models.PrusaCameraCredentials
	if req.ClearPrusaConnect {
		return result, nil
	}
	if existing != nil {
		result.CameraToken = existing.PrusaCameraToken
		result.AccessToken = existing.PrusaConnectAccessToken
		result.RefreshToken = existing.PrusaRefreshToken
	}
	if value := strings.TrimSpace(req.PrusaCameraToken); value != "" {
		result.CameraToken = value
	}
	if value := strings.TrimSpace(req.PrusaConnectAccessToken); value != "" {
		result.AccessToken = strings.TrimSpace(strings.TrimPrefix(value, "Bearer "))
	}
	if value := strings.TrimSpace(req.PrusaRefreshToken); value != "" {
		result.RefreshToken = value
	}
	if (result.CameraToken == "") != (result.AccessToken == "" && result.RefreshToken == "") {
		return result, fmt.Errorf("provide a camera token and an access or refresh token, or leave all empty")
	}
	if len(result.CameraToken) > 512 || len(result.AccessToken) > 16384 || len(result.RefreshToken) > 16384 || strings.ContainsAny(result.CameraToken+result.AccessToken+result.RefreshToken, "\r\n\x00") {
		return result, fmt.Errorf("invalid optional Prusa Connect credentials")
	}
	return result, nil
}

func (h *Handler) cameraRestartConfigured(printerID int64) bool {
	cam, err := h.db.GetCameraForPrinter(printerID)
	return err == nil && cam.HasPrusaConnect
}

// This clock is injectable so eligibility boundary tests need no sleeps.
func (h *Handler) cameraTime() time.Time {
	if h.cameraNow != nil {
		return h.cameraNow()
	}
	return time.Now()
}

func (h *Handler) cameraObserver(cam models.Camera) func() {
	if !cam.HasPrusaConnect || cam.PrinterID == nil {
		return nil
	}
	h.observeCamera(cam, false)
	return func() { h.observeCamera(cam, true) }
}

func (h *Handler) observeCamera(cam models.Camera, frame bool) {
	if cam.PrinterID == nil {
		return
	}
	now := h.cameraTime()
	h.cameraHealthMu.Lock()
	defer h.cameraHealthMu.Unlock()
	if h.cameraHealth == nil {
		h.cameraHealth = make(map[int64]*cameraHealthRecord)
	}
	record := h.cameraHealth[cam.ID]
	if record == nil || record.url != cam.URL || record.printerID != *cam.PrinterID || now.Sub(record.lastActivity) > time.Minute {
		record = &cameraHealthRecord{url: cam.URL, printerID: *cam.PrinterID, started: now}
		h.cameraHealth[cam.ID] = record
	}
	record.lastActivity = now
	if frame {
		record.lastFrame = now
	}
}

func (h *Handler) cameraStalledLocked(cam *models.Camera, now time.Time) (time.Duration, bool) {
	record := h.cameraHealth[cam.ID]
	if record == nil || cam.PrinterID == nil || record.printerID != *cam.PrinterID || record.url != cam.URL || record.restarting || now.Sub(record.lastActivity) > time.Minute {
		return 0, false
	}
	baseline := record.lastFrame
	if baseline.IsZero() {
		baseline = record.started
	}
	elapsed := now.Sub(baseline)
	return elapsed, elapsed > time.Minute
}

func (h *Handler) restartTarget(printerID int64) (*models.Camera, error) {
	p, err := h.db.GetPrinter(printerID)
	if err != nil {
		return nil, fmt.Errorf("printer not found")
	}
	if !p.Enabled {
		return nil, fmt.Errorf("printer is hidden")
	}
	cam, err := h.db.GetCameraForPrinter(printerID)
	if err != nil || !cam.HasPrusaConnect {
		return nil, fmt.Errorf("optional Prusa Connect camera credentials are not configured")
	}
	return cam, nil
}

func (h *Handler) cameraRestartStatus(w http.ResponseWriter, r *http.Request, id int64) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", 405)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	cam, err := h.restartTarget(id)
	if err != nil {
		jsonResponse(w, map[string]any{"eligible": false})
		return
	}
	h.cameraHealthMu.Lock()
	duration, stalled := h.cameraStalledLocked(cam, h.cameraTime())
	h.cameraHealthMu.Unlock()
	eligible := false
	if stalled {
		host, err := diagnosticHost(cam.URL, "")
		if err == nil {
			sample := h.pingRestartCamera(r, host)
			eligible = sample.MS != nil && sample.Error == ""
		}
		// A frame may have arrived while ping was running.
		h.cameraHealthMu.Lock()
		_, stillStalled := h.cameraStalledLocked(cam, h.cameraTime())
		h.cameraHealthMu.Unlock()
		eligible = eligible && stillStalled
	}
	jsonResponse(w, map[string]any{"eligible": eligible, "stalled_seconds": int(duration.Seconds())})
}

func (h *Handler) restartCamera(w http.ResponseWriter, r *http.Request, id int64) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", 405)
		return
	}
	testOverride := r.URL.Query().Get("test") == "true"
	if testOverride && !h.allowTestCameraRestart {
		jsonError(w, "unconditional camera restart is available only in test builds", http.StatusForbidden)
		return
	}
	cam, err := h.restartTarget(id)
	if err != nil {
		jsonError(w, err.Error(), http.StatusConflict)
		return
	}
	if !testOverride {
		h.cameraHealthMu.Lock()
		_, stalled := h.cameraStalledLocked(cam, h.cameraTime())
		h.cameraHealthMu.Unlock()
		if !stalled {
			jsonError(w, "camera must be observed stalled for longer than one minute", http.StatusConflict)
			return
		}
		host, err := diagnosticHost(cam.URL, "")
		if err != nil {
			jsonError(w, "camera host is invalid", 400)
			return
		}
		sample := h.pingRestartCamera(r, host)
		if sample.MS == nil || sample.Error != "" {
			jsonError(w, "camera does not respond to ping; restart is unavailable", http.StatusConflict)
			return
		}
	}
	h.cameraHealthMu.Lock()
	_, stalled := h.cameraStalledLocked(cam, h.cameraTime())
	if testOverride {
		record := h.cameraHealth[cam.ID]
		if record == nil {
			record = &cameraHealthRecord{url: cam.URL, printerID: *cam.PrinterID, started: h.cameraTime()}
			h.cameraHealth[cam.ID] = record
		}
		stalled = !record.restarting
	}
	if stalled {
		h.cameraHealth[cam.ID].restarting = true
		h.cameraHealth[cam.ID].lastActivity = h.cameraTime()
	}
	h.cameraHealthMu.Unlock()
	if !stalled {
		jsonError(w, "camera recovered or a restart is already in progress", http.StatusConflict)
		return
	}
	err = h.restartPrusaWithRefresh(r.Context(), cam)
	h.cameraHealthMu.Lock()
	if record := h.cameraHealth[cam.ID]; record != nil {
		record.restarting = false
		if err == nil {
			record.started = h.cameraTime()
			record.lastFrame = time.Time{}
			record.lastActivity = record.started
		}
	}
	h.cameraHealthMu.Unlock()
	if err != nil {
		jsonError(w, err.Error(), http.StatusBadGateway)
		return
	}
	jsonResponse(w, map[string]any{"success": true, "message": "Camera restart requested through Prusa Connect"})
}

func (h *Handler) pingRestartCamera(r *http.Request, host string) diagnosticSample {
	select {
	case diagnosticSlots <- struct{}{}:
		defer func() { <-diagnosticSlots }()
	default:
		return diagnosticSample{Error: "Ping busy"}
	}
	return h.cameraPing(r.Context(), host)
}
