package db

import "github.com/jbat66/PrintWatcher/models"

// SaveDiscoveredPrinterIdentity only fills a blank serial for the same
// connection configuration. A late poll must not overwrite an edit or manual SN.
func (db *DB) SaveDiscoveredPrinterIdentity(c models.PrinterConfig) (bool, error) {
	if c.Type != "elegoo-cc2" || c.Username == "" {
		return false, nil
	}
	result, err := db.conn.Exec(`UPDATE printers SET username=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND type=? AND url=? AND api_key=? AND trim(username)=''`, c.Username, c.ID, c.Type, c.URL, c.APIKey)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n > 0, err
}
