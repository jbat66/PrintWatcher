package camera

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestPrusaRestartAuthenticatesAndSendsOnlyCameraReboot(t *testing.T) {
	for _, code := range []int{0, 3, 5} {
		t.Run(fmt.Sprint(code), func(t *testing.T) {
			done := make(chan bool, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
				if err != nil {
					t.Error(err)
					done <- false
					return
				}
				defer conn.Close()
				conn.SetReadDeadline(time.Now().Add(3 * time.Second))
				readWant := func(kind int, want []byte) bool {
					actualKind, actual, err := conn.ReadMessage()
					if err != nil || kind != actualKind || !bytes.Equal(actual, want) {
						t.Errorf("unexpected protocol message: kind=%d data=%q err=%v", actualKind, actual, err)
						return false
					}
					return true
				}
				conn.WriteMessage(websocket.TextMessage, []byte(`0{"sid":"test","upgrades":[],"pingInterval":25000,"pingTimeout":20000}`))
				if !readWant(websocket.TextMessage, []byte(`40{"token":"camera"}`)) {
					done <- false
					return
				}
				conn.WriteMessage(websocket.TextMessage, []byte(`40{"sid":"client"}`))
				if !readWant(websocket.TextMessage, []byte(`451-1["client_authentication",{"_placeholder":true,"num":0}]`)) {
					done <- false
					return
				}
				identity := append([]byte{10, 6}, []byte("camera")...)
				identity = append(identity, 18, 6)
				identity = append(identity, []byte("client")...)
				identity = append(identity, 26, 3)
				identity = append(identity, []byte("jwt")...)
				if !readWant(websocket.BinaryMessage, identity) {
					done <- false
					return
				}
				conn.WriteMessage(websocket.TextMessage, []byte("2"))
				if !readWant(websocket.TextMessage, []byte("3")) {
					done <- false
					return
				}
				conn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("431[%d]", code)))
				if code != 0 {
					_, _, err := conn.ReadMessage()
					if err == nil {
						t.Error("rejected session received another command")
					}
					done <- false
					return
				}
				if !readWant(websocket.TextMessage, []byte(`451-["trigger",{"_placeholder":true,"num":0}]`)) {
					done <- false
					return
				}
				trigger := append([]byte{72, 1, 90, 6}, []byte("camera")...)
				done <- readWant(websocket.BinaryMessage, trigger)
			}))
			defer server.Close()
			err := restartPrusaCamera(context.Background(), "camera", "jwt", "ws"+strings.TrimPrefix(server.URL, "http"), websocket.DefaultDialer)
			if (err == nil) != (code == 0) {
				t.Fatalf("authentication code %d: %v", code, err)
			}
			if delivered := <-done; delivered != (code == 0) {
				t.Fatal("incorrect command delivery")
			}
		})
	}
}

func TestPrusaRestartRejectsExpiredAccessToken(t *testing.T) {
	payload := base64.RawURLEncoding.EncodeToString([]byte(`{"exp":1}`))
	err := restartPrusaCamera(context.Background(), "camera", "header."+payload+".signature", "ws://unused.invalid", websocket.DefaultDialer)
	if err == nil || !strings.Contains(err.Error(), "expired") {
		t.Fatalf("expired token: %v", err)
	}
}
