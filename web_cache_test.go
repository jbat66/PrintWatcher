package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

func TestWebAssetsRefreshDespiteCachedValidators(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"index.html", "app.js", "live-camera.js", "settings-page.js", "printer-events.js", "style.css", "manifest.json"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("new release"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	h := freshWebAssets(http.FileServer(http.Dir(dir)))
	for _, path := range []string{"/", "/app.js", "/live-camera.js", "/settings-page.js", "/printer-events.js", "/style.css", "/manifest.json"} {
		t.Run(path, func(t *testing.T) {
			r := httptest.NewRequest("GET", path+"?v=old", nil)
			r.Header.Set("If-Modified-Since", "Wed, 01 Jan 2031 00:00:00 GMT")
			r.Header.Set("If-None-Match", "old")
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != http.StatusOK || w.Body.String() != "new release" || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("stale asset response: %d %v %q", w.Code, w.Header(), w.Body.String())
			}
		})
	}
}

// New settings modules must inherit the same refresh protection as app.js.
func TestEveryDashboardScriptDisablesCaching(t *testing.T) {
	html, err := os.ReadFile("web/index.html")
	if err != nil {
		t.Fatal(err)
	}
	h := freshWebAssets(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) }))
	scripts := regexp.MustCompile(`<script src="([^"]+)"`).FindAllSubmatch(html, -1)
	if len(scripts) == 0 {
		t.Fatal("no dashboard scripts found")
	}
	for _, script := range scripts {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, string(script[1]), nil))
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("script missing cache protection: %s", script[1])
		}
	}
}
