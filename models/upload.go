package models

import (
	"fmt"
	"path"
	"strings"
)

func PrinterUploadStorage(printerType, filename string) (string, error) {
	if filename == "" || strings.ContainsAny(filename, `/\`) || strings.Contains(filename, "..") {
		return "", fmt.Errorf("invalid filename")
	}
	ext := strings.ToLower(path.Ext(filename))
	switch printerType {
	case "prusalink":
		if ext != ".gcode" && ext != ".bgcode" {
			return "", fmt.Errorf("PrusaLink printers accept .gcode or .bgcode files")
		}
		// PrusaLink internal flash is read-only; removable media accepts writes.
		return "usb", nil
	case "snapmaker-u1":
		if ext != ".gcode" {
			return "", fmt.Errorf("U1/Klipper printers accept .gcode files only")
		}
		return "gcodes", nil
	case "elegoo-cc2":
		if ext != ".gcode" {
			return "", fmt.Errorf("CC2 printers accept .gcode files only")
		}
		return "local", nil
	default:
		return "", fmt.Errorf("select a PrusaLink, Klipper, or CC2 printer")
	}
}
