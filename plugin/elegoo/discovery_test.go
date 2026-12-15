package elegoo

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/jbat66/PrintWatcher/models"
)

func TestHTTPSerialDiscoveryAndVerifiedIdentity(t *testing.T) {
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.URL.Path != "/system/info" || r.Header.Get("X-Token") != "access-code" || r.URL.RawQuery != "" {
			t.Error("incorrect discovery request")
		}
		fmt.Fprint(w, `{"error_code":0,"system_info":{"sn":"CC2_TEST123"}}`)
	}))
	defer server.Close()
	p := New(models.PrinterConfig{ID: 7, Type: "elegoo-cc2", URL: server.URL, APIKey: "access-code"})
	p.discoveryClient = server.Client()
	sn, err := p.resolveSerial(context.Background())
	if err != nil || sn != "CC2_TEST123" {
		t.Fatalf("%q %v", sn, err)
	}
	if _, ok := p.DiscoveredConfig(); ok {
		t.Fatal("unverified discovery offered for persistence")
	}
	p.request = func(context.Context, int) (json.RawMessage, error) {
		return json.RawMessage(`{"machine_status":{"status":1}}`), nil
	}
	if _, err := p.GetStatus(context.Background()); err != nil {
		t.Fatal(err)
	}
	cfg, ok := p.DiscoveredConfig()
	if !ok || cfg.ID != 7 || cfg.Username != sn || cfg.APIKey != "access-code" {
		t.Fatalf("identity: %+v %v", cfg, ok)
	}
	p.resolveSerial(context.Background())
	if calls != 1 {
		t.Fatal("discovery should be cached")
	}
}

func TestDirectedUDPDiscoveryFallback(t *testing.T) {
	server := httptest.NewServer(http.NotFoundHandler())
	defer server.Close()
	p := New(models.PrinterConfig{URL: server.URL, APIKey: "code"})
	p.discoveryClient = server.Client()
	var network, address string
	p.dial = func(_ context.Context, n, a string) (net.Conn, error) {
		network, address = n, a
		client, peer := net.Pipe()
		go func() {
			defer peer.Close()
			buf := make([]byte, 1024)
			size, err := peer.Read(buf)
			if err != nil {
				return
			}
			var req struct {
				ID     int `json:"id"`
				Method int `json:"method"`
			}
			json.Unmarshal(buf[:size], &req)
			if req.ID != 0 || req.Method != 7000 {
				t.Error("incorrect discovery command")
			}
			peer.Write([]byte(`{"id":0,"result":{"sn":"UDP_SERIAL"}}`))
		}()
		return client, nil
	}
	sn, err := p.resolveSerial(context.Background())
	if err != nil || sn != "UDP_SERIAL" {
		t.Fatalf("%q %v", sn, err)
	}
	if network != "udp" || address != "127.0.0.1:52700" {
		t.Fatalf("not directed to printer: %s %s", network, address)
	}
}

func TestManualSerialBypassesDiscovery(t *testing.T) {
	p := New(models.PrinterConfig{URL: "http://printer.local", Username: "MANUAL_SN"})
	p.dial = func(context.Context, string, string) (net.Conn, error) {
		t.Fatal("manual serial must not query discovery")
		return nil, nil
	}
	sn, err := p.resolveSerial(context.Background())
	if err != nil || sn != "MANUAL_SN" {
		t.Fatalf("%q %v", sn, err)
	}
	if _, ok := p.DiscoveredConfig(); ok {
		t.Fatal("manual serial must not be overwritten")
	}
}

func TestDiscoveryRejectsInvalidSerial(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `{"system_info":{"sn":"invalid/#"}}`) }))
	defer server.Close()
	p := New(models.PrinterConfig{URL: server.URL})
	p.discoveryClient = server.Client()
	if _, err := p.discoverHTTP(context.Background()); err == nil {
		t.Fatal("wildcard serial accepted")
	}
}

func TestFailedAuthenticationDoesNotKeepDiscoveredIdentity(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `{"system_info":{"sn":"AUTO_SN"}}`) }))
	defer server.Close()
	p := New(models.PrinterConfig{URL: server.URL, APIKey: "bad-code"})
	p.discoveryClient = server.Client()
	p.dial = func(context.Context, string, string) (net.Conn, error) { return nil, fmt.Errorf("connection rejected") }
	if _, err := p.rpc(context.Background(), 1002); err == nil {
		t.Fatal("expected connection failure")
	}
	if _, ok := p.DiscoveredConfig(); ok {
		t.Fatal("failed connection exposed identity for saving")
	}
	p.serialMu.RLock()
	cached := p.resolvedSerial
	p.serialMu.RUnlock()
	if cached != "" {
		t.Fatal("failed discovery should be retried")
	}
}
