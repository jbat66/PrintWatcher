package api

import (
	"context"
	"errors"
	"fmt"

	"github.com/jbat66/PrintWatcher/camera"
	"github.com/jbat66/PrintWatcher/models"
)

// Renew on demand, before a manual restart. Serializing renewal prevents two
// cameras from consuming the same rotating refresh token concurrently.
func (h *Handler) currentPrusaCredentials(ctx context.Context, expected *models.Camera, force bool) (*models.Camera, error) {
	h.prusaRefreshMu.Lock()
	defer h.prusaRefreshMu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cam, err := h.db.GetCamera(expected.ID)
	if err != nil || !cam.HasPrusaConnect || cam.PrusaCameraToken != expected.PrusaCameraToken || cam.URL != expected.URL || cam.PrinterID == nil || expected.PrinterID == nil || *cam.PrinterID != *expected.PrinterID {
		return nil, fmt.Errorf("camera credentials or assignment changed; check Edit camera and try again")
	}
	needsRefresh := camera.PrusaAccessNeedsRefresh(cam.PrusaConnectAccessToken, h.cameraTime())
	if cam.PrusaRefreshToken == "" || (!force && !needsRefresh) {
		return cam, nil
	}
	// Another camera may already have renewed this grant while we waited.
	if force && cam.PrusaConnectAccessToken != expected.PrusaConnectAccessToken && !needsRefresh {
		return cam, nil
	}
	tokens, err := h.prusaRefresh(ctx, cam.PrusaRefreshToken)
	if err != nil {
		return nil, err
	}
	changed, err := h.db.SavePrusaTokenRefresh(cam.PrusaRefreshToken, tokens.AccessToken, tokens.RefreshToken)
	if err != nil {
		return nil, fmt.Errorf("could not save renewed Prusa credentials; check appdata storage before retrying")
	}
	if changed == 0 {
		return nil, fmt.Errorf("Prusa credentials changed during renewal; check Edit camera and try again")
	}
	saved, err := h.db.GetCamera(cam.ID)
	if err != nil || saved.PrusaCameraToken != expected.PrusaCameraToken || saved.URL != expected.URL || saved.PrinterID == nil || *saved.PrinterID != *expected.PrinterID || saved.PrusaConnectAccessToken != tokens.AccessToken || saved.PrusaRefreshToken != tokens.RefreshToken {
		return nil, fmt.Errorf("Prusa credentials or camera settings changed during renewal; check Edit camera and try again")
	}
	return saved, nil
}

func (h *Handler) restartPrusaWithRefresh(ctx context.Context, cam *models.Camera) error {
	current, err := h.currentPrusaCredentials(ctx, cam, false)
	if err != nil {
		return err
	}
	err = h.cameraRestart(ctx, current.PrusaCameraToken, current.PrusaConnectAccessToken)
	// Authorization rejection occurs before the reboot trigger is sent. Retry
	// only that case once; transport failures may follow an already-sent reboot.
	if errors.Is(err, camera.ErrPrusaCameraAuthorization) && current.PrusaRefreshToken != "" {
		current, refreshErr := h.currentPrusaCredentials(ctx, current, true)
		if refreshErr != nil {
			return refreshErr
		}
		return h.cameraRestart(ctx, current.PrusaCameraToken, current.PrusaConnectAccessToken)
	}
	return err
}
