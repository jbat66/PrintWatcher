package camera

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestPrusaRefreshExchangeAndRotation(t *testing.T) {
	for _, rotates := range []bool{true, false} {
		t.Run(fmt.Sprint(rotates), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				r.ParseForm()
				if r.Method != "POST" || r.URL.RawQuery != "" || r.Header.Get("Content-Type") != "application/x-www-form-urlencoded" || r.Form.Get("grant_type") != "refresh_token" || r.Form.Get("refresh_token") != "old-secret" || r.Form.Get("client_id") != prusaConnectClientID {
					t.Errorf("incorrect OAuth refresh request")
				}
				if rotates {
					fmt.Fprint(w, `{"access_token":"new-access","refresh_token":"new-refresh","token_type":"Bearer"}`)
				} else {
					fmt.Fprint(w, `{"access_token":"new-access","token_type":"Bearer"}`)
				}
			}))
			defer server.Close()
			tokens, err := refreshPrusaAccessToken(context.Background(), "old-secret", server.URL, server.Client())
			wantRefresh := "old-secret"
			if rotates {
				wantRefresh = "new-refresh"
			}
			if err != nil || tokens.AccessToken != "new-access" || tokens.RefreshToken != wantRefresh {
				t.Fatalf("tokens=%+v err=%v", tokens, err)
			}
		})
	}
}

func TestPrusaRefreshFailuresDoNotExposeCredentials(t *testing.T) {
	for _, tc := range []struct {
		status int
		body   string
	}{{400, `{"error":"invalid_grant","error_description":"old-secret"}`}, {429, `old-secret`}, {500, `old-secret`}, {200, `{"refresh_token":"old-secret"}`}, {200, `not json`}, {302, `old-secret`}} {
		t.Run(fmt.Sprint(tc.status)+tc.body, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(tc.status); fmt.Fprint(w, tc.body) }))
			defer server.Close()
			_, err := refreshPrusaAccessToken(context.Background(), "old-secret", server.URL, server.Client())
			if err == nil || strings.Contains(err.Error(), "old-secret") {
				t.Fatalf("unsafe renewal failure: %v", err)
			}
		})
	}
}

func TestPrusaAccessExpiryMargin(t *testing.T) {
	now := time.Unix(1000, 0)
	for _, tc := range []struct {
		expires int64
		want    bool
	}{{999, true}, {1060, true}, {1061, false}, {4600, false}} {
		payload := base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf(`{"exp":%d}`, tc.expires)))
		if got := PrusaAccessNeedsRefresh("header."+payload+".signature", now); got != tc.want {
			t.Fatalf("expires=%d refresh=%t", tc.expires, got)
		}
	}
	if !PrusaAccessNeedsRefresh("", now) || PrusaAccessNeedsRefresh("opaque-legacy-access", now) {
		t.Fatal("incorrect missing/opaque access handling")
	}
}

func TestPrusaRefreshNeverForwardsCredentialsThroughRedirects(t *testing.T) {
	forwarded := false
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { forwarded = true }))
	defer target.Close()
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Location", target.URL)
		w.WriteHeader(http.StatusTemporaryRedirect)
	}))
	defer source.Close()
	client := prusaOAuthClient()
	client.Transport = source.Client().Transport
	if _, err := refreshPrusaAccessToken(context.Background(), "refresh-secret", source.URL, client); err == nil {
		t.Fatal("redirect accepted")
	}
	if forwarded {
		t.Fatal("credentials forwarded to a redirect target")
	}
}
