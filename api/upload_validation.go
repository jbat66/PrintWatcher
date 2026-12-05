package api

import "github.com/jbat66/PrintWatcher/models"

func printerUploadStorage(printerType, filename string) (string, error) {
	return models.PrinterUploadStorage(printerType, filename)
}
