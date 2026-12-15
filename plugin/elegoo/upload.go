package elegoo

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jbat66/PrintWatcher/models"
)

const uploadChunkBytes = 1 << 20

func validateUpload(storage, filename string) error {
	if storage != "local" {
		return fmt.Errorf("CC2 uploads require local storage")
	}
	if len(filename) > 255 || strings.ContainsAny(filename, "\r\n\x00") {
		return fmt.Errorf("invalid CC2 filename")
	}
	_, err := models.PrinterUploadStorage("elegoo-cc2", filename)
	return err
}

func (p *Plugin) UploadFile(ctx context.Context, storage, filename string, data []byte, printAfter bool) (string, int64, error) {
	if err := validateUpload(storage, filename); err != nil {
		return "", 0, err
	}
	if len(data) == 0 {
		return "", 0, fmt.Errorf("cannot upload an empty file")
	}
	if _, err := p.host(); err != nil {
		return "", 0, err
	}
	if printAfter {
		if err := p.readyToPrint(ctx); err != nil {
			return "", 0, err
		}
	}
	u, _ := url.Parse(p.config.URL)
	u.Path, u.RawPath, u.RawQuery = "/upload", "", ""
	// Required by the CC2 transfer protocol as a whole-file integrity checksum.
	checksum := md5.Sum(data)
	for offset := 0; offset < len(data); offset += uploadChunkBytes {
		end := min(offset+uploadChunkBytes, len(data))
		r, err := http.NewRequestWithContext(ctx, http.MethodPut, u.String(), bytes.NewReader(data[offset:end]))
		if err != nil {
			return "", 0, err
		}
		r.Header.Set("Content-Type", "application/octet-stream")
		r.Header.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", offset, end-1, len(data)))
		r.Header.Set("X-File-Name", filename)
		r.Header.Set("X-File-MD5", hex.EncodeToString(checksum[:]))
		r.Header.Set("X-Token", p.config.APIKey)
		response, err := p.uploadClient.Do(r)
		if err != nil {
			return "", 0, fmt.Errorf("CC2 upload failed at byte %d: %w", offset, err)
		}
		body, readErr := io.ReadAll(io.LimitReader(response.Body, (64<<10)+1))
		response.Body.Close()
		if response.StatusCode < 200 || response.StatusCode >= 300 {
			return "", 0, fmt.Errorf("CC2 upload rejected at byte %d (HTTP %d); check access code and printer status", offset, response.StatusCode)
		}
		var result struct {
			Code *int `json:"error_code"`
		}
		if readErr != nil || len(body) > 64<<10 || json.Unmarshal(body, &result) != nil || result.Code == nil {
			return "", 0, fmt.Errorf("CC2 returned an invalid upload confirmation at byte %d", offset)
		}
		if *result.Code != 0 {
			return "", 0, fmt.Errorf("CC2 rejected upload chunk at byte %d (code %d)", offset, *result.Code)
		}
	}
	// An overwritten file may have a new preview under the same name.
	p.thumbnailMu.Lock()
	p.thumbnailCache = thumbnailCache{}
	p.thumbnailMu.Unlock()
	if printAfter {
		if err := p.StartPrint(ctx, storage, filename); err != nil {
			return filename, time.Now().Unix(), fmt.Errorf("file uploaded to CC2 local storage, but printing did not start: %w", err)
		}
	}
	return filename, time.Now().Unix(), nil
}

func (p *Plugin) readyToPrint(ctx context.Context) error {
	status, err := p.GetStatus(ctx)
	if err != nil {
		return fmt.Errorf("cannot verify CC2 is ready to print: %w", err)
	}
	if status.State != models.StateIdle {
		return fmt.Errorf("CC2 is not idle; upload without Print immediately or wait for the printer")
	}
	return nil
}

func (p *Plugin) StartPrint(ctx context.Context, storage, filename string) error {
	if err := validateUpload(storage, filename); err != nil {
		return err
	}
	if err := p.readyToPrint(ctx); err != nil {
		return err
	}
	_, err := p.requestParams(ctx, 1020, map[string]any{
		"storage_media": "local", "filename": filename,
		"config": map[string]any{"delay_video": false, "printer_check": true, "print_layout": "A", "bedlevel_force": false, "slot_map": []any{}},
	})
	return err
}
