package api

import (
	"context"
	"fmt"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"strconv"
	"time"
)

func (h *Handler) serveSnapshotLive(w http.ResponseWriter, r *http.Request, id int64) {
	ctx := r.Context()
	fetch := func(ctx context.Context) ([]byte, error) {
		return h.poller.FetchSnapshotLive(ctx, id)
	}
	if err := streamJPEGFrames(ctx, w, fetch, time.Second); err != nil && ctx.Err() == nil {
		slog.Debug("Snapshot live stream ended; browser will reconnect", "printer", id, "reason", err)
	}
}

func streamJPEGFrames(ctx context.Context, w http.ResponseWriter, fetch func(context.Context) ([]byte, error), interval time.Duration) error {
	return streamJPEGFramesWithTimeout(ctx, w, fetch, interval, cameraStallTimeout)
}

func streamJPEGFramesWithTimeout(ctx context.Context, w http.ResponseWriter, fetch func(context.Context) ([]byte, error), interval, timeout time.Duration) error {
	lastFrame := time.Now()
	load := func() ([]byte, error) {
		frameCtx, cancel := context.WithDeadline(ctx, minTime(time.Now().Add(5*time.Second), lastFrame.Add(timeout)))
		defer cancel()
		return fetch(frameCtx)
	}
	frame, err := load()
	if err != nil {
		return err
	}
	writer := multipart.NewWriter(w)
	w.Header().Set("Content-Type", "multipart/x-mixed-replace; boundary="+writer.Boundary())
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	controller := http.NewResponseController(w)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		// The printer may be replacing the JPEG. Keep showing the previous
		// frame until a complete image becomes available again.
		if err == nil {
			lastFrame = time.Now()
			controller.SetWriteDeadline(time.Now().Add(timeout))
			part, writeErr := writer.CreatePart(textproto.MIMEHeader{
				"Content-Type":   {"image/jpeg"},
				"Content-Length": {strconv.Itoa(len(frame))},
			})
			if writeErr != nil {
				return nil
			}
			if _, writeErr = part.Write(frame); writeErr != nil {
				return nil
			}
			if controller.Flush() != nil {
				return nil
			}
		}
		if time.Since(lastFrame) >= timeout {
			return fmt.Errorf("no fresh camera frame for %s", timeout)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			frame, err = load()
		}
	}
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}
