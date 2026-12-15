package elegoo

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"sort"
	"strings"

	"github.com/jbat66/PrintWatcher/models"
)

func (p *Plugin) GetRecentFiles(ctx context.Context, limit int) ([]models.RecentFile, error) {
	data, err := p.requestParams(ctx, 1044, map[string]any{"storage_media": "local", "path": "/"})
	if err != nil {
		return nil, err
	}
	var result struct {
		Files *[]struct {
			Filename string `json:"filename"`
			Size     int64  `json:"size"`
			Created  int64  `json:"create_time"`
			Type     string `json:"type"`
		} `json:"file_list"`
	}
	if json.Unmarshal(data, &result) != nil || result.Files == nil {
		return nil, fmt.Errorf("CC2 did not return a complete local file list")
	}
	out := make([]models.RecentFile, 0, len(*result.Files))
	for _, file := range *result.Files {
		if file.Type == "directory" || validateUpload("local", file.Filename) != nil {
			continue
		}
		ref := thumbnailPath + "?" + url.Values{"file_name": {file.Filename}, "storage_media": {"local"}}.Encode()
		out = append(out, models.RecentFile{FileName: file.Filename, Path: file.Filename, Origin: "local", UploadedAt: file.Created, SizeMB: float64(max(0, file.Size)) / (1 << 20), ThumbnailPath: ref})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].UploadedAt > out[j].UploadedAt })
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (p *Plugin) DeleteFile(ctx context.Context, storage, filename string) error {
	if err := validateUpload(storage, filename); err != nil {
		return err
	}
	if err := p.readyToPrint(ctx); err != nil {
		return fmt.Errorf("wait until the CC2 is idle before deleting files: %w", err)
	}
	// Unlike thumbnail (file_name) and print (filename), delete requires
	// file_path as an array, as used by Elegoo's LAN web interface.
	if _, err := p.requestParams(ctx, 1047, map[string]any{"storage_media": "local", "file_path": []string{filename}}); err != nil {
		return err
	}
	files, err := p.GetRecentFiles(ctx, 0)
	if err != nil {
		return fmt.Errorf("CC2 accepted deletion but confirmation failed: %w", err)
	}
	for _, file := range files {
		if strings.EqualFold(file.Path, filename) {
			return fmt.Errorf("CC2 still lists the file after deletion; refresh and try again")
		}
	}
	p.thumbnailMu.Lock()
	p.thumbnailCache = thumbnailCache{}
	p.thumbnailMu.Unlock()
	return nil
}
