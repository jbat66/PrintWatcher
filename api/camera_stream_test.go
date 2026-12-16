package api

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestCameraRelayClosesStalledPartialFrame(t *testing.T) {
	for _, wire := range []string{
		"--cam\r\nContent-Type: image/jpeg\r\n\r\n\xff\xd8partial",
		"--cam\r\nContent-Type: image/jpeg\r\n\r\n\xff\xd8ok\xff\xd9\r\n--cam\r\nContent-Type: image/jpeg\r\n\r\n\xff\xd8partial",
	} {
		source, producer := io.Pipe()
		defer source.Close()
		defer producer.Close()
		go func() { producer.Write([]byte(wire)) }()
		w := httptest.NewRecorder()
		done := make(chan error, 1)
		go func() {
			done <- relayCameraStream(context.Background(), w, source, "multipart/x-mixed-replace; boundary=cam", 30*time.Millisecond)
		}()
		select {
		case err := <-done:
			if err == nil {
				t.Fatal("stalled input should terminate")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("stalled source was not closed")
		}
		if strings.Contains(wire, "ok") && !bytes.Contains(w.Body.Bytes(), []byte("\xff\xd8ok\xff\xd9")) {
			t.Fatal("complete frame was not forwarded before stall")
		}
	}
}

func TestCameraRelayAllowsRepeatedIdenticalFrames(t *testing.T) {
	wire := ""
	for range 3 {
		wire += "--cam\r\nContent-Type: image/jpeg\r\n\r\n\xff\xd8same\xff\xd9\r\n"
	}
	wire += "--cam--\r\n"
	w := httptest.NewRecorder()
	frames := 0
	err := relayCameraStream(context.Background(), w, io.NopCloser(strings.NewReader(wire)), "multipart/x-mixed-replace; boundary=cam", time.Second, func() { frames++ })
	if frames != 3 {
		t.Fatalf("complete frame observer: %d", frames)
	}
	if err != io.EOF {
		t.Fatalf("relay: %v", err)
	}
	if bytes.Count(w.Body.Bytes(), []byte("\xff\xd8same\xff\xd9")) != 3 {
		t.Fatal("identical frames must remain valid activity")
	}
	if w.Header().Get("X-Accel-Buffering") != "no" {
		t.Fatal("stream buffering must be disabled")
	}
}

func TestFetchCameraTransportPreservesFramesAndBoundary(t *testing.T) {
	for _, fetch := range []bool{false, true} {
		w := httptest.NewRecorder()
		if fetch {
			w.Header().Set("X-PrintWatcher-Stream-Type", "pending")
		}
		wire := "--cam\r\nContent-Type: image/jpeg\r\n\r\n\xff\xd8same\xff\xd9\r\n--cam--\r\n"
		relayCameraStream(context.Background(), w, io.NopCloser(strings.NewReader(wire)), "multipart/x-mixed-replace; boundary=cam", time.Second)
		ct := w.Header().Get("Content-Type")
		if fetch {
			if ct != "application/octet-stream" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatalf("fetch headers: %v", w.Header())
			}
			ct = w.Header().Get("X-PrintWatcher-Stream-Type")
		}
		if !strings.HasPrefix(ct, "multipart/x-mixed-replace; boundary=") || !bytes.Contains(w.Body.Bytes(), []byte("\xff\xd8same\xff\xd9")) {
			t.Fatalf("missing frames or boundary: %v", w.Header())
		}
	}
}

func TestFetchSnapshotLiveUsesBinaryTransport(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	w := httptest.NewRecorder()
	w.Header().Set("X-PrintWatcher-Stream-Type", "pending")
	streamJPEGFrames(ctx, w, func(context.Context) ([]byte, error) { cancel(); return []byte{255, 216, 255, 217}, nil }, time.Millisecond)
	if w.Header().Get("Content-Type") != "application/octet-stream" || !strings.HasPrefix(w.Header().Get("X-PrintWatcher-Stream-Type"), "multipart/x-mixed-replace; boundary=") {
		t.Fatalf("snapshot headers: %v", w.Header())
	}
}

func TestSnapshotLiveStopsAfterFreshFramesFail(t *testing.T) {
	count := 0
	err := streamJPEGFramesWithTimeout(context.Background(), httptest.NewRecorder(), func(ctx context.Context) ([]byte, error) {
		count++
		if count == 1 {
			return []byte{255, 216, 255, 217}, nil
		}
		<-ctx.Done()
		return nil, ctx.Err()
	}, time.Millisecond, 30*time.Millisecond)
	if err == nil || !strings.Contains(fmt.Sprint(err), "no fresh camera frame") {
		t.Fatalf("expected stale-frame timeout, got %v", err)
	}
}

func TestSnapshotExtractsOneJPEGFromMJPEG(t *testing.T) {
	wire := "--cam\r\nContent-Type: image/jpeg\r\n\r\n\xff\xd8same\xff\xd9\r\n--cam--\r\n"
	frame, err := cameraSnapshot(strings.NewReader(wire), "multipart/x-mixed-replace; boundary=cam")
	if err != nil || string(frame) != "\xff\xd8same\xff\xd9" {
		t.Fatalf("frame=%v err=%v", frame, err)
	}
	if _, err := cameraSnapshot(strings.NewReader(wire), "image/jpeg"); err == nil {
		t.Fatal("missing boundary accepted")
	}
}
