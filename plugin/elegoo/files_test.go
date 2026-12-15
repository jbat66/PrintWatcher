package elegoo

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"reflect"
	"testing"

	"github.com/jbat66/PrintWatcher/models"
)

func TestCC2FileListFiltersSortsAndProvidesPreviewReferences(t *testing.T) {
	p := New(models.PrinterConfig{URL: "http://printer.local"})
	p.requestParams = func(_ context.Context, method int, params map[string]any) (json.RawMessage, error) {
		if method != 1044 || params["storage_media"] != "local" || params["path"] != "/" {
			t.Fatalf("wrong listing: %d %+v", method, params)
		}
		return json.RawMessage(`{"file_list":[{"filename":"old.gcode","size":1048576,"create_time":10},{"filename":"new + one.gcode","create_time":20},{"filename":"folder","type":"directory"},{"filename":"../bad.gcode"},{"filename":"video.mp4"}]}`), nil
	}
	files, err := p.GetRecentFiles(context.Background(), 0)
	if err != nil || len(files) != 2 || files[0].FileName != "new + one.gcode" || files[1].SizeMB != 1 || files[0].Origin != "local" {
		t.Fatalf("files=%+v err=%v", files, err)
	}
	ref, err := url.Parse(files[0].ThumbnailPath)
	if err != nil || ref.Path != thumbnailPath || ref.Query().Get("file_name") != "new + one.gcode" || ref.Query().Get("storage_media") != "local" {
		t.Fatalf("preview: %v %v", ref, err)
	}
	files, err = p.GetRecentFiles(context.Background(), 1)
	if err != nil || len(files) != 1 || files[0].Path != "new + one.gcode" {
		t.Fatalf("limit: %+v %v", files, err)
	}
	p.requestParams = func(context.Context, int, map[string]any) (json.RawMessage, error) { return json.RawMessage(`{}`), nil }
	if _, err := p.GetRecentFiles(context.Background(), 0); err == nil {
		t.Fatal("missing list treated as empty")
	}
}

func TestCC2DeletionRequiresIdleAndConfirmsFileIsGone(t *testing.T) {
	for _, mode := range []string{"deleted", "still-listed", "printer-error", "list-error", "busy"} {
		t.Run(mode, func(t *testing.T) {
			p := New(models.PrinterConfig{URL: "http://printer.local"})
			p.request = func(context.Context, int) (json.RawMessage, error) {
				state := 1
				if mode == "busy" {
					state = 2
				}
				return json.RawMessage(fmt.Sprintf(`{"machine_status":{"status":%d}}`, state)), nil
			}
			var methods []int
			p.requestParams = func(_ context.Context, method int, params map[string]any) (json.RawMessage, error) {
				methods = append(methods, method)
				if params["storage_media"] != "local" {
					t.Fatal("wrong storage")
				}
				if method == 1047 {
					if !reflect.DeepEqual(params["file_path"], []string{"part.gcode"}) || params["filename"] != nil {
						t.Fatalf("wrong deletion shape: %+v", params)
					}
					if mode == "printer-error" {
						return nil, fmt.Errorf("rejected")
					}
					return json.RawMessage(`{"error_code":0}`), nil
				}
				if method != 1044 {
					t.Fatalf("unexpected command: %d", method)
				}
				if mode == "list-error" {
					return nil, fmt.Errorf("disconnected")
				}
				if mode == "still-listed" {
					return json.RawMessage(`{"file_list":[{"filename":"part.gcode"}]}`), nil
				}
				return json.RawMessage(`{"file_list":[]}`), nil
			}
			err := p.DeleteFile(context.Background(), "local", "part.gcode")
			if (err == nil) != (mode == "deleted") {
				t.Fatalf("unexpected result: %v", err)
			}
			if mode == "busy" && len(methods) != 0 {
				t.Fatal("busy printer received delete command")
			}
			if mode == "deleted" && !reflect.DeepEqual(methods, []int{1047, 1044}) {
				t.Fatalf("deletion not verified: %v", methods)
			}
		})
	}
}
