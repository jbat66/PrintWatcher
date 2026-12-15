package elegoo

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/jbat66/PrintWatcher/models"
)

func TestCC2ChunkedUploadAndOptionalStart(t *testing.T) {
	for _, printAfter := range []bool{false, true} {
		t.Run(fmt.Sprint(printAfter), func(t *testing.T) {
			data := bytes.Repeat([]byte("G1 X10 Y20\n"), 110000)
			checksum := md5.Sum(data)
			filename := "plate + one.gcode"
			var transferred, chunks, connections atomic.Int32
			server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				offset := int(transferred.Load())
				end := min(offset+uploadChunkBytes, len(data))
				body, _ := io.ReadAll(r.Body)
				if r.Method != "PUT" || r.URL.Path != "/upload" || r.URL.RawQuery != "" || r.Header.Get("X-Token") != "access-code" ||
					r.Header.Get("X-File-Name") != filename || r.Header.Get("X-File-MD5") != hex.EncodeToString(checksum[:]) ||
					r.Header.Get("Content-Range") != fmt.Sprintf("bytes %d-%d/%d", offset, end-1, len(data)) || !bytes.Equal(body, data[offset:end]) {
					t.Errorf("incorrect CC2 upload request: %s %+v (%d bytes)", r.URL, r.Header, len(body))
					http.Error(w, "bad upload", 400)
					return
				}
				transferred.Add(int32(len(body)))
				chunks.Add(1)
				fmt.Fprint(w, `{"error_code":0}`)
			}))
			server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
				if state == http.StateNew {
					connections.Add(1)
				}
			}
			server.Start()
			defer server.Close()
			p := New(models.PrinterConfig{URL: server.URL, APIKey: "access-code"})
			p.uploadClient.Transport = server.Client().Transport
			p.request = func(context.Context, int) (json.RawMessage, error) {
				return json.RawMessage(`{"machine_status":{"status":1}}`), nil
			}
			started := 0
			p.requestParams = func(_ context.Context, method int, params map[string]any) (json.RawMessage, error) {
				started++
				config, _ := params["config"].(map[string]any)
				if method != 1020 || params["storage_media"] != "local" || params["filename"] != filename || config["printer_check"] != true || int(transferred.Load()) != len(data) {
					t.Fatalf("incorrect/premature start: %d %+v", method, params)
				}
				return json.RawMessage(`{"error_code":0}`), nil
			}
			path, uploadedAt, err := p.UploadFile(context.Background(), "local", filename, data, printAfter)
			if err != nil || path != filename || uploadedAt == 0 || int(transferred.Load()) != len(data) || chunks.Load() != 2 || connections.Load() != 1 {
				t.Fatalf("upload=%q at=%d err=%v chunks=%d connections=%d", path, uploadedAt, err, chunks.Load(), connections.Load())
			}
			if (started == 1) != printAfter {
				t.Fatalf("unexpected start count: %d", started)
			}
		})
	}
}

func TestCC2UploadRejectionNeverStartsPrint(t *testing.T) {
	for _, tc := range []struct {
		body string
		code int
	}{{`{"error_code":1000}`, 200}, {`{}`, 200}, {`not json`, 200}, {`{"error_code":0}`, 403}, {`{"error_code":0}`, 302}} {
		t.Run(fmt.Sprint(tc.code)+tc.body, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(tc.code); fmt.Fprint(w, tc.body) }))
			defer server.Close()
			p := New(models.PrinterConfig{URL: server.URL, APIKey: "code"})
			p.uploadClient.Transport = server.Client().Transport
			p.request = func(context.Context, int) (json.RawMessage, error) {
				return json.RawMessage(`{"machine_status":{"status":1}}`), nil
			}
			p.requestParams = func(context.Context, int, map[string]any) (json.RawMessage, error) {
				t.Fatal("failed upload started printing")
				return nil, nil
			}
			if _, _, err := p.UploadFile(context.Background(), "local", "part.gcode", []byte("G28"), true); err == nil {
				t.Fatal("rejected upload reported success")
			}
		})
	}
}

func TestCC2UploadValidationAndBusyPrinter(t *testing.T) {
	p := New(models.PrinterConfig{URL: "http://printer.local"})
	p.request = func(context.Context, int) (json.RawMessage, error) {
		return json.RawMessage(`{"machine_status":{"status":2}}`), nil
	}
	for _, tc := range []struct {
		storage, name string
		data          []byte
	}{
		{"usb", "part.gcode", []byte("G28")}, {"local", "part.bgcode", []byte("G28")},
		{"local", "../part.gcode", []byte("G28")}, {"local", "bad\n.gcode", []byte("G28")},
		{"local", "empty.gcode", nil}, {"local", "part.gcode", []byte("G28")},
	} {
		if _, _, err := p.UploadFile(context.Background(), tc.storage, tc.name, tc.data, true); err == nil {
			t.Fatalf("invalid/busy upload accepted: %+v", tc)
		}
	}
}
