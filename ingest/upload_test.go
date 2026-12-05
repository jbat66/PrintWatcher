package ingest

import (
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jbat66/PrintWatcher/db"
	"github.com/jbat66/PrintWatcher/models"
)

func TestSlicerUploadsForPrusaAndKlipper(t *testing.T) {
	for _, tc := range []struct {
		kind, name string
		print      bool
		code       int
	}{
		{"snapmaker-u1", "part.gcode", false, 201}, {"snapmaker-u1", "part.GCODE", true, 201},
		{"snapmaker-u1", "part.bgcode", true, 400}, {"prusalink", "part.bgcode", false, 201},
		{"prusalink", "part.txt", false, 400},
	} {
		t.Run(tc.kind+tc.name, func(t *testing.T) {
			root := t.TempDir()
			database, err := db.Open(filepath.Join(root, "test.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer database.Close()
			printer := models.PrinterConfig{Name: "target", Type: tc.kind}
			if err := database.CreatePrinter(&printer); err != nil {
				t.Fatal(err)
			}
			targetID, err := database.CreateIngestTarget("model", &printer.ID, "target", "key")
			if err != nil {
				t.Fatal(err)
			}
			target := &models.IngestTarget{ID: targetID, PrinterID: &printer.ID}
			h := New(database, root)
			relays, prints := 0, 0
			h.relay = func(job, printerID int64) {
				if printerID != printer.ID {
					t.Error("wrong relay printer")
				}
				relays++
			}
			h.dispatch = func(job, printerID int64) {
				if printerID != printer.ID {
					t.Error("wrong print printer")
				}
				prints++
			}
			r := httptest.NewRequest("PUT", "/upload", strings.NewReader("G28"))
			if tc.print {
				r.Header.Set("Print-After-Upload", "?1")
			}
			w := httptest.NewRecorder()
			h.upload(w, r, target, "usb/"+tc.name)
			if w.Code != tc.code {
				t.Fatalf("%d %s", w.Code, w.Body.String())
			}
			if tc.code == 201 {
				if tc.print && prints != 1 || !tc.print && relays != 1 {
					t.Fatalf("relays=%d prints=%d", relays, prints)
				}
			} else if relays+prints != 0 {
				t.Fatal("invalid file dispatched")
			}
		})
	}
}
