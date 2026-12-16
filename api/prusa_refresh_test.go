package api

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jbat66/PrintWatcher/camera"
	"github.com/jbat66/PrintWatcher/db"
	"github.com/jbat66/PrintWatcher/models"
)

func refreshJWT(expires int64) string {
	return "header." + base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf(`{"exp":%d}`, expires))) + ".signature"
}

func prusaRefreshFixture(t *testing.T, count int) (*Handler, *db.DB, []*models.Camera) {
	t.Helper()
	h, d := newTestHandler(t)
	h.cameraNow = func() time.Time { return time.Unix(1000, 0) }
	var cams []*models.Camera
	for i := 0; i < count; i++ {
		printer := models.PrinterConfig{Name: fmt.Sprint("printer", i), Type: "prusalink", Enabled: true}
		if err := d.CreatePrinter(&printer); err != nil {
			t.Fatal(err)
		}
		id, err := d.CreateCamera("rtsp://10.0.0.51/live", "Buddy", &printer.ID, models.PrusaCameraCredentials{CameraToken: fmt.Sprint("camera", i), AccessToken: refreshJWT(999), RefreshToken: "refresh-1"})
		if err != nil {
			t.Fatal(err)
		}
		cam, _ := d.GetCamera(id)
		cams = append(cams, cam)
	}
	return h, d, cams
}

func TestPrusaRefreshSharedAcrossConcurrentCamerasAndPersisted(t *testing.T) {
	h, d, cams := prusaRefreshFixture(t, 2)
	var refreshes, restarts atomic.Int32
	h.prusaRefresh = func(_ context.Context, refresh string) (camera.PrusaOAuthTokens, error) {
		refreshes.Add(1)
		if refresh != "refresh-1" {
			t.Errorf("stale refresh token reused")
		}
		return camera.PrusaOAuthTokens{AccessToken: refreshJWT(4600), RefreshToken: "refresh-2"}, nil
	}
	h.cameraRestart = func(_ context.Context, _ string, access string) error {
		restarts.Add(1)
		if access != refreshJWT(4600) {
			return fmt.Errorf("old access token used")
		}
		return nil
	}
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for _, cam := range cams {
		wg.Go(func() { errs <- h.restartPrusaWithRefresh(context.Background(), cam) })
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if refreshes.Load() != 1 || restarts.Load() != 2 {
		t.Fatalf("refresh=%d restart=%d", refreshes.Load(), restarts.Load())
	}
	for _, cam := range cams {
		saved, _ := d.GetCamera(cam.ID)
		if saved.PrusaRefreshToken != "refresh-2" || saved.PrusaConnectAccessToken != refreshJWT(4600) {
			t.Fatal("rotated tokens not persisted for shared grant")
		}
	}
	// A new handler after a container restart must use saved credentials.
	reopened := New(context.Background(), d, h.poller)
	reopened.cameraNow = h.cameraNow
	reopened.prusaRefresh = func(context.Context, string) (camera.PrusaOAuthTokens, error) {
		t.Fatal("unexpired persisted access was refreshed")
		return camera.PrusaOAuthTokens{}, nil
	}
	reopened.cameraRestart = h.cameraRestart
	if err := reopened.restartPrusaWithRefresh(context.Background(), cams[0]); err != nil {
		t.Fatal(err)
	}
}

func TestPrusaAuthRetryOnlyBeforeCommandDelivery(t *testing.T) {
	for _, mode := range []string{"authorization", "transport"} {
		t.Run(mode, func(t *testing.T) {
			h, d, cams := prusaRefreshFixture(t, 1)
			cam := cams[0]
			if err := d.UpdateCamera(cam.ID, cam.URL, cam.Name, cam.PrinterID, models.PrusaCameraCredentials{CameraToken: cam.PrusaCameraToken, AccessToken: refreshJWT(3000), RefreshToken: "refresh-1"}); err != nil {
				t.Fatal(err)
			}
			cam, _ = d.GetCamera(cam.ID)
			calls, refreshes := 0, 0
			h.prusaRefresh = func(context.Context, string) (camera.PrusaOAuthTokens, error) {
				refreshes++
				return camera.PrusaOAuthTokens{AccessToken: refreshJWT(4600), RefreshToken: "refresh-2"}, nil
			}
			h.cameraRestart = func(_ context.Context, _ string, access string) error {
				calls++
				if calls == 1 {
					if mode == "authorization" {
						return fmt.Errorf("%w: rejected", camera.ErrPrusaCameraAuthorization)
					}
					return errors.New("transport lost")
				}
				if access != refreshJWT(4600) {
					t.Fatal("retry used old access")
				}
				return nil
			}
			err := h.restartPrusaWithRefresh(context.Background(), cam)
			if mode == "authorization" {
				if err != nil || calls != 2 || refreshes != 1 {
					t.Fatalf("auth retry err=%v calls=%d refresh=%d", err, calls, refreshes)
				}
			} else if err == nil || calls != 1 || refreshes != 0 {
				t.Fatalf("transport command was retried: %v %d %d", err, calls, refreshes)
			}
		})
	}
}

func TestPrusaRefreshFailureAndConcurrentEditNeverRestartOrOverwrite(t *testing.T) {
	for _, mode := range []string{"renewal-error", "edited"} {
		t.Run(mode, func(t *testing.T) {
			h, d, cams := prusaRefreshFixture(t, 2)
			cam := cams[0]
			h.prusaRefresh = func(context.Context, string) (camera.PrusaOAuthTokens, error) {
				if mode == "renewal-error" {
					return camera.PrusaOAuthTokens{}, fmt.Errorf("authorization revoked")
				}
				if err := d.UpdateCamera(cam.ID, cam.URL, cam.Name, cam.PrinterID, models.PrusaCameraCredentials{CameraToken: cam.PrusaCameraToken, AccessToken: "user-access", RefreshToken: "user-refresh"}); err != nil {
					t.Fatal(err)
				}
				return camera.PrusaOAuthTokens{AccessToken: refreshJWT(4600), RefreshToken: "refresh-2"}, nil
			}
			h.cameraRestart = func(context.Context, string, string) error { t.Fatal("failed renewal triggered restart"); return nil }
			if err := h.restartPrusaWithRefresh(context.Background(), cam); err == nil {
				t.Fatal("renewal failure was hidden")
			}
			saved, _ := d.GetCamera(cam.ID)
			want := "refresh-1"
			if mode == "edited" {
				want = "user-refresh"
			}
			if saved.PrusaRefreshToken != want {
				t.Fatal("saved credentials were overwritten")
			}
		})
	}
}

func TestPrusaRefreshOnlyCredentialsNeedNoCopiedAccessToken(t *testing.T) {
	h, d, cams := prusaRefreshFixture(t, 1)
	cam := cams[0]
	d.UpdateCamera(cam.ID, cam.URL, cam.Name, cam.PrinterID, models.PrusaCameraCredentials{CameraToken: cam.PrusaCameraToken, RefreshToken: "refresh-1"})
	cam, _ = d.GetCamera(cam.ID)
	if !cam.HasPrusaConnect || !cam.HasPrusaRefresh || cam.HasPrusaAccess {
		t.Fatal("refresh-only credential flags incorrect")
	}
	h.prusaRefresh = func(context.Context, string) (camera.PrusaOAuthTokens, error) {
		return camera.PrusaOAuthTokens{AccessToken: refreshJWT(4600), RefreshToken: "refresh-2"}, nil
	}
	h.cameraRestart = func(_ context.Context, _ string, access string) error {
		if access != refreshJWT(4600) {
			t.Fatal("access token was not obtained")
		}
		return nil
	}
	if err := h.restartPrusaWithRefresh(context.Background(), cam); err != nil {
		t.Fatal(err)
	}
}
