package api

import (
	"log/slog"
	"net/http"

	"github.com/jbat66/PrintWatcher/camera"
)

func (h *Handler) serveRTSP(w http.ResponseWriter, r *http.Request, raw string, snapshot bool, onFrame ...func()) {
	if snapshot {
		data, err := camera.Snapshot(r.Context(), raw)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		for _, observe := range onFrame {
			if observe != nil {
				observe()
			}
		}
		w.Header().Set("Content-Type", "image/jpeg")
		w.Header().Set("Cache-Control", "no-cache, no-store")
		w.Write(data)
		return
	}
	s, err := camera.Start(r.Context(), raw, false)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer s.Close()
	if err := relayCameraStream(r.Context(), w, s, "multipart/x-mixed-replace; boundary=printwatcher", cameraStallTimeout, onFrame...); err != nil && r.Context().Err() == nil {
		slog.Debug("RTSP stream ended; browser will reconnect", "reason", err)
	}
}
