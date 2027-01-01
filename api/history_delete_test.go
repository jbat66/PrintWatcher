package api

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/jbat66/PrintWatcher/models"
)

func TestDeleteHistoryEntryScopedToPrinter(t *testing.T) {
	h, database := newTestHandler(t)
	a := models.PrinterConfig{Name: "A"}
	b := models.PrinterConfig{Name: "B"}
	for _, p := range []*models.PrinterConfig{&a, &b} {
		if err := database.CreatePrinter(p); err != nil {
			t.Fatal(err)
		}
	}
	for _, p := range []models.PrinterConfig{a, b} {
		if err := database.InsertPrintHistory(&models.PrintHistory{PrinterID: p.ID, FileName: "same.gcode", Result: "completed", DurationSecs: 3600, Thumbnail: []byte("thumbnail"), ThumbnailContentType: "image/png"}); err != nil {
			t.Fatal(err)
		}
	}
	entries, _, err := database.ListPrintHistory(a.ID, 20, 0)
	if err != nil || len(entries) != 1 {
		t.Fatalf("seed: %v %v", entries, err)
	}
	entryID := entries[0].ID
	request := func(method string, printerID int64, id string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.handlePrinterByID(w, httptest.NewRequest(method, fmt.Sprintf("/api/printers/%d/history/%s", printerID, id), nil))
		return w
	}
	id := fmt.Sprint(entryID)
	for _, c := range []struct {
		method    string
		printerID int64
		id        string
		code      int
	}{
		{http.MethodGet, a.ID, id, 405}, {http.MethodDelete, a.ID, "bad", 400}, {http.MethodDelete, a.ID, "0", 400},
		{http.MethodDelete, b.ID, id, 404}, {http.MethodDelete, a.ID, id, 204}, {http.MethodDelete, a.ID, id, 404},
	} {
		if w := request(c.method, c.printerID, c.id); w.Code != c.code {
			t.Fatalf("%+v: %d %s", c, w.Code, w.Body.String())
		}
	}
	summary, err := database.GetPrintHistorySummary(a.ID)
	if err != nil || summary.Count != 0 {
		t.Fatalf("summary: %+v %v", summary, err)
	}
	other, _, err := database.ListPrintHistory(b.ID, 20, 0)
	if err != nil || len(other) != 1 {
		t.Fatalf("other printer changed: %v %v", other, err)
	}
	if thumbnail, _, err := database.GetPrintHistoryThumbnail(entryID); err != nil || len(thumbnail) != 0 {
		t.Fatal("deleted thumbnail still exists")
	}
}
