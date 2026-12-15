package elegoo

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const thumbnailPath = "/__printwatcher_cc2_thumbnail"

type thumbnailCache struct {
	key         string
	data        []byte
	contentType string
	checked     time.Time
}

// The printer returns previews over MQTT, not an HTTP image endpoint.
// This private reference is resolved by AuthenticatedDo so the existing
// dashboard and notification image paths can both use it.
func (p *Plugin) thumbnailURL(status []byte) string {
	var wire struct {
		Print struct {
			Filename string `json:"filename"`
			Storage  string `json:"storage_media"`
		} `json:"print_status"`
	}
	if json.Unmarshal(status, &wire) != nil || wire.Print.Filename == "" {
		return ""
	}
	storage := wire.Print.Storage
	if storage == "" {
		storage = "local"
	}
	u, err := url.Parse(p.config.URL)
	if err != nil || u.Hostname() == "" {
		return ""
	}
	u.Path = thumbnailPath
	u.RawQuery = url.Values{"file_name": {wire.Print.Filename}, "storage_media": {storage}}.Encode()
	return u.String()
}

func (p *Plugin) isThumbnailRequest(u *url.URL) bool {
	base, err := url.Parse(p.config.URL)
	return err == nil && u.Scheme == base.Scheme && u.Host == base.Host && u.Path == thumbnailPath
}

func (p *Plugin) thumbnailResponse(r *http.Request) (*http.Response, error) {
	filename, storage := r.URL.Query().Get("file_name"), r.URL.Query().Get("storage_media")
	if filename == "" || len(filename) > 4096 {
		return nil, fmt.Errorf("invalid CC2 thumbnail filename")
	}
	switch storage {
	case "local", "u-disk", "sd-card":
	default:
		return nil, fmt.Errorf("invalid CC2 thumbnail storage")
	}
	p.thumbnailMu.Lock()
	defer p.thumbnailMu.Unlock()
	key := r.URL.RawQuery
	cached := &p.thumbnailCache
	ttl := 5 * time.Minute
	if len(cached.data) == 0 {
		ttl = 20 * time.Second
	}
	if cached.key != key || time.Since(cached.checked) >= ttl {
		data, err := p.requestParams(r.Context(), 1045, map[string]any{"storage_media": storage, "file_name": filename})
		// Cancelled requests are retried immediately, rather than caching failure.
		if r.Context().Err() != nil {
			return nil, r.Context().Err()
		}
		*cached = thumbnailCache{key: key, checked: time.Now()}
		if err == nil {
			var result struct {
				Thumbnail string `json:"thumbnail"`
			}
			if json.Unmarshal(data, &result) == nil {
				cached.data, cached.contentType = decodeThumbnail(result.Thumbnail)
			}
		}
	}
	code := http.StatusOK
	if len(cached.data) == 0 {
		code = http.StatusNotFound
	}
	header := make(http.Header)
	header.Set("Content-Type", cached.contentType)
	return &http.Response{StatusCode: code, Header: header, Body: io.NopCloser(bytes.NewReader(cached.data)), ContentLength: int64(len(cached.data)), Request: r}, nil
}

func decodeThumbnail(encoded string) ([]byte, string) {
	if strings.HasPrefix(encoded, "data:image/") {
		_, encoded, _ = strings.Cut(encoded, ",")
	}
	if len(encoded) == 0 || len(encoded) > 1<<20 {
		return nil, ""
	}
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, ""
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > 4096 || cfg.Height > 4096 {
		return nil, ""
	}
	switch format {
	case "png", "jpeg":
		return data, "image/" + format
	}
	return nil, ""
}
