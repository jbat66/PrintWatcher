package api

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"strconv"
	"time"

	"github.com/jbat66/PrintWatcher/camera"
)

const cameraStallTimeout = 15 * time.Second

// Some printers expose only MJPEG, even on their snapshot URL. Extract one
// complete JPEG for SNAP and notification attachments instead of holding a stream.
func cameraSnapshot(source io.Reader, contentType string) ([]byte, error) {
	return camera.ReadMJPEGSnapshot(source, contentType)
}

// Watch complete frames, rather than socket activity: headers or a partial
// JPEG must not keep a broken upstream stream alive indefinitely.
func relayCameraStream(ctx context.Context, w http.ResponseWriter, source io.ReadCloser, contentType string, timeout time.Duration, onFrame ...func()) error {
	_, params, err := mime.ParseMediaType(contentType)
	if err != nil || params["boundary"] == "" {
		return fmt.Errorf("camera did not return an MJPEG stream")
	}
	watchdog := time.AfterFunc(timeout, func() {
		slog.Debug("Camera stream stalled; closing upstream", "timeout", timeout)
		source.Close()
	})
	defer watchdog.Stop()
	reader := multipart.NewReader(source, params["boundary"])
	writer := multipart.NewWriter(w)
	controller := http.NewResponseController(w)
	setCameraStreamType(w, "multipart/x-mixed-replace; boundary="+writer.Boundary())
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	for {
		part, err := reader.NextPart()
		if err != nil {
			return err
		}
		frame, err := io.ReadAll(io.LimitReader(part, camera.MaxImageBytes+1))
		if err != nil {
			return err
		}
		if len(frame) < 4 || len(frame) > camera.MaxImageBytes || frame[0] != 0xff || frame[1] != 0xd8 || frame[len(frame)-2] != 0xff || frame[len(frame)-1] != 0xd9 {
			return fmt.Errorf("camera returned an incomplete or oversized JPEG")
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		for _, observe := range onFrame {
			if observe != nil {
				observe()
			}
		}
		watchdog.Reset(timeout)
		controller.SetWriteDeadline(time.Now().Add(timeout))
		out, err := writer.CreatePart(textproto.MIMEHeader{"Content-Type": {"image/jpeg"}, "Content-Length": {strconv.Itoa(len(frame))}})
		if err != nil {
			return err
		}
		if _, err = out.Write(frame); err != nil {
			return err
		}
		if err = controller.Flush(); err != nil {
			return err
		}
	}
}

// Fetch clients receive identical framed bytes without invoking browser-native
// multipart processing. Ordinary <img> clients retain the standard MIME type.
func setCameraStreamType(w http.ResponseWriter, contentType string) {
	if w.Header().Get("X-PrintWatcher-Stream-Type") != "" {
		w.Header().Set("X-PrintWatcher-Stream-Type", contentType)
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		return
	}
	w.Header().Set("Content-Type", contentType)
}
