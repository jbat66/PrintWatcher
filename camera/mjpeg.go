package camera

import (
	"fmt"
	"io"
	"mime"
	"mime/multipart"
)

// ReadMJPEGSnapshot extracts one bounded JPEG from a live camera response.
func ReadMJPEGSnapshot(source io.Reader, contentType string) ([]byte, error) {
	_, params, err := mime.ParseMediaType(contentType)
	if err != nil || params["boundary"] == "" {
		return nil, fmt.Errorf("camera stream boundary missing")
	}
	part, err := multipart.NewReader(source, params["boundary"]).NextPart()
	if err != nil {
		return nil, err
	}
	data, err := io.ReadAll(io.LimitReader(part, MaxImageBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) < 4 || len(data) > MaxImageBytes || data[0] != 255 || data[1] != 216 || data[len(data)-2] != 255 || data[len(data)-1] != 217 {
		return nil, fmt.Errorf("camera did not return a complete JPEG")
	}
	return data, nil
}
