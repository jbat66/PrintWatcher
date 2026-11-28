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
	err := relayCameraStream(context.Background(), w, io.NopCloser(strings.NewReader(wire)), "multipart/x-mixed-replace; boundary=cam", time.Second)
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
