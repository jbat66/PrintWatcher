package camera

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jbat66/PrintWatcher/netguard"
)

// Public OAuth client shipped by Prusa Connect's web app (environment.js).
const prusaConnectClientID = "MRHTlZhZqkNrrQ6FUPtjyusAz8nc59ErHXP8XkS4"

type PrusaOAuthTokens struct{ AccessToken, RefreshToken string }

func PrusaAccessNeedsRefresh(token string, now time.Time) bool {
	if token == "" {
		return true
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return false
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return false
	}
	var claims struct {
		Expires int64 `json:"exp"`
	}
	return json.Unmarshal(payload, &claims) == nil && claims.Expires > 0 && claims.Expires <= now.Add(time.Minute).Unix()
}

func prusaOAuthClient() *http.Client {
	return &http.Client{Transport: netguard.Transport(), Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func RefreshPrusaAccessToken(ctx context.Context, refresh string) (PrusaOAuthTokens, error) {
	client := prusaOAuthClient()
	defer client.CloseIdleConnections()
	return refreshPrusaAccessToken(ctx, refresh, "https://account.prusa3d.com/o/token/", client)
}

func refreshPrusaAccessToken(parent context.Context, refresh, endpoint string, client *http.Client) (PrusaOAuthTokens, error) {
	var out PrusaOAuthTokens
	if refresh == "" {
		return out, fmt.Errorf("configure an optional Prusa refresh token in Edit camera")
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	form := url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refresh}, "client_id": {prusaConnectClientID}}
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return out, fmt.Errorf("could not prepare Prusa token renewal")
	}
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	r.Header.Set("Accept", "application/json")
	resp, err := client.Do(r)
	if err != nil {
		return out, fmt.Errorf("Prusa token renewal is temporarily unavailable; try again later")
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, (64<<10)+1))
	if err != nil || len(body) > 64<<10 {
		return out, fmt.Errorf("Prusa returned an unreadable token renewal response")
	}
	var result struct {
		Access  string `json:"access_token"`
		Refresh string `json:"refresh_token"`
		Type    string `json:"token_type"`
		Error   string `json:"error"`
	}
	valid := json.Unmarshal(body, &result) == nil
	if resp.StatusCode != http.StatusOK {
		if valid && result.Error == "invalid_client" {
			return out, fmt.Errorf("Prusa rejected the Connect OAuth client; update PrintWatcher and use a refresh token from the Connect web app")
		}
		if valid && result.Error == "invalid_grant" {
			return out, fmt.Errorf("Prusa refresh authorization expired, was revoked, or was reused by another client; save a fresh refresh token from a separate private login session")
		}
		if resp.StatusCode == http.StatusTooManyRequests {
			return out, fmt.Errorf("Prusa token renewal was rate-limited; try again later")
		}
		return out, fmt.Errorf("Prusa token renewal failed (HTTP %d); try again or reconnect in Edit camera", resp.StatusCode)
	}
	if !valid || result.Access == "" || len(result.Access) > 16384 || len(result.Refresh) > 16384 || strings.ContainsAny(result.Access+result.Refresh, "\r\n\x00") || (result.Type != "" && !strings.EqualFold(result.Type, "Bearer")) {
		return out, fmt.Errorf("Prusa returned an invalid token renewal response")
	}
	if result.Refresh == "" {
		result.Refresh = refresh
	}
	return PrusaOAuthTokens{AccessToken: result.Access, RefreshToken: result.Refresh}, nil
}
