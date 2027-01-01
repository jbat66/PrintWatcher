package api

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/jbat66/PrintWatcher/db"
)

func (h *Handler) deletePrintHistory(w http.ResponseWriter, r *http.Request, printerID int64, rawID string) {
	if r.Method != http.MethodDelete {
		w.Header().Set("Allow", http.MethodDelete)
		jsonError(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	historyID, err := strconv.ParseInt(rawID, 10, 64)
	if err != nil || historyID <= 0 {
		jsonError(w, "invalid history id", http.StatusBadRequest)
		return
	}
	err = h.db.DeletePrintHistory(printerID, historyID)
	if errors.Is(err, db.ErrNotFound) {
		jsonError(w, "history entry not found for this printer", http.StatusNotFound)
		return
	}
	if err != nil {
		dbFail(w, err, "failed to delete history entry")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
