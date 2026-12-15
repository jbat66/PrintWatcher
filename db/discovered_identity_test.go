package db

import (
	"github.com/jbat66/PrintWatcher/models"
	"testing"
)

func TestDiscoveredSerialPersistsWithoutOverwritingEdits(t *testing.T) {
	d, err := Open(t.TempDir() + "/identity.db")
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	c := models.PrinterConfig{Name: "CC2", Type: "elegoo-cc2", URL: "http://printer.local", APIKey: "code"}
	if err := d.CreatePrinter(&c); err != nil {
		t.Fatal(err)
	}
	learned := c
	learned.Username = "DISCOVERED"
	if changed, err := d.SaveDiscoveredPrinterIdentity(learned); err != nil || !changed {
		t.Fatalf("save: %v %v", changed, err)
	}
	saved, _ := d.GetPrinter(c.ID)
	if saved.Username != "DISCOVERED" {
		t.Fatal("serial not persisted")
	}
	learned.Username = "OTHER"
	if changed, _ := d.SaveDiscoveredPrinterIdentity(learned); changed {
		t.Fatal("existing identity overwritten")
	}
	saved.Username = ""
	saved.URL = "http://new-printer.local"
	d.UpdatePrinter(saved)
	if changed, _ := d.SaveDiscoveredPrinterIdentity(learned); changed {
		t.Fatal("stale URL discovery saved")
	}
	learned.URL = saved.URL
	learned.APIKey = "old-code"
	if changed, _ := d.SaveDiscoveredPrinterIdentity(learned); changed {
		t.Fatal("stale credentials discovery saved")
	}
}
