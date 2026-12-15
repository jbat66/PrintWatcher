package elegoo

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/jbat66/PrintWatcher/models"
)

func previewPNG(t *testing.T) []byte {
	t.Helper()
	var b bytes.Buffer
	if err := png.Encode(&b, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestCC2PlateThumbnailUsesMQTTAndCachesPerFile(t *testing.T) {
	p := New(models.PrinterConfig{URL: "http://printer.local"})
	filename, storage := "part + plate 1.gcode", "u-disk"
	p.request = func(context.Context, int) (json.RawMessage, error) {
		return json.RawMessage(fmt.Sprintf(`{"machine_status":{"status":2},"print_status":{"filename":%q,"storage_media":%q}}`, filename, storage)), nil
	}
	imageData := previewPNG(t)
	calls := 0
	p.requestParams = func(_ context.Context, method int, params map[string]any) (json.RawMessage, error) {
		calls++
		if method != 1045 || params["file_name"] != filename || params["storage_media"] != storage || params["filename"] != nil {
			t.Fatalf("wrong preview request: %d %+v", method, params)
		}
		return json.RawMessage(fmt.Sprintf(`{"error_code":0,"thumbnail":%q}`, base64.StdEncoding.EncodeToString(imageData))), nil
	}
	load := func() {
		t.Helper()
		status, err := p.GetStatus(context.Background())
		if err != nil || status.ThumbnailURL == "" {
			t.Fatalf("missing preview: %+v %v", status, err)
		}
		r, err := http.NewRequest("GET", status.ThumbnailURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		response, err := p.AuthenticatedDo(nil, r)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		got, _ := io.ReadAll(response.Body)
		if response.StatusCode != 200 || response.Header.Get("Content-Type") != "image/png" || !bytes.Equal(got, imageData) {
			t.Fatalf("invalid thumbnail: %+v", response)
		}
	}
	load()
	load()
	if calls != 1 {
		t.Fatalf("duplicate MQTT fetches: %d", calls)
	}
	filename, storage = "second.gcode", "local"
	load()
	if calls != 2 {
		t.Fatal("new job reused old plate")
	}
	// A completed job's PLATE can still show its last preview.
	p.request = func(context.Context, int) (json.RawMessage, error) {
		return json.RawMessage(`{"machine_status":{"status":1}}`), nil
	}
	status, err := p.GetStatus(context.Background())
	if err != nil || !strings.Contains(status.ThumbnailURL, "second.gcode") {
		t.Fatalf("lost completed preview: %+v %v", status, err)
	}
}

func TestMissingOrInvalidThumbnailDoesNotBreakPrinterStatusAndCanRecover(t *testing.T) {
	p := New(models.PrinterConfig{URL: "http://printer.local"})
	ref := p.thumbnailURL([]byte(`{"print_status":{"filename":"part.gcode"}}`))
	r, _ := http.NewRequest("GET", ref, nil)
	calls := 0
	available := false
	p.requestParams = func(context.Context, int, map[string]any) (json.RawMessage, error) {
		calls++
		encoded := "not an image"
		if available {
			encoded = base64.StdEncoding.EncodeToString(previewPNG(t))
		}
		return json.RawMessage(fmt.Sprintf(`{"thumbnail":%q}`, encoded)), nil
	}
	for range 2 {
		response, err := p.AuthenticatedDo(nil, r)
		if err != nil || response.StatusCode != 404 {
			t.Fatalf("missing image: %+v %v", response, err)
		}
		response.Body.Close()
	}
	if calls != 1 {
		t.Fatal("missing thumbnail hammered MQTT")
	}
	available = true
	p.thumbnailCache.checked = time.Now().Add(-time.Minute)
	response, err := p.AuthenticatedDo(nil, r)
	if err != nil || response.StatusCode != 200 {
		t.Fatalf("did not recover: %+v %v", response, err)
	}
	response.Body.Close()
	for _, encoded := range []string{"", base64.StdEncoding.EncodeToString([]byte("<html>error</html>")), strings.Repeat("A", (1<<20)+1)} {
		if data, _ := decodeThumbnail(encoded); len(data) != 0 {
			t.Fatal("invalid image accepted")
		}
	}
}
