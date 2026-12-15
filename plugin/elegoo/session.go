package elegoo

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
)

// The CC2 maintains an application-level registration, not just an MQTT login.
// Retain it across polls and commands; reconnecting for each poll can exhaust
// registrations or cause duplicate-registration rejection on real firmware.
type mqttSession struct {
	client       mqtt.Client
	requestTopic string
	responses    chan []byte
	lost         chan struct{}
	lostOnce     sync.Once
	closeOnce    sync.Once
	cancel       context.CancelFunc
	connMu       sync.Mutex
	conn         net.Conn
	lastPong     atomic.Int64
}

func (s *mqttSession) markLost() { s.lostOnce.Do(func() { close(s.lost) }) }
func (s *mqttSession) close() {
	s.closeOnce.Do(func() {
		s.cancel()
		s.markLost()
		if s.client != nil {
			s.client.Disconnect(100)
		}
		s.connMu.Lock()
		if s.conn != nil {
			s.conn.Close()
		}
		s.connMu.Unlock()
	})
}

func (p *Plugin) Close() error {
	p.sessionMu.Lock()
	p.closed = true
	s := p.session
	p.session = nil
	p.sessionMu.Unlock()
	if s != nil {
		s.close()
	}
	return nil
}
func (p *Plugin) dropSession(s *mqttSession) {
	p.sessionMu.Lock()
	if p.session == s {
		p.session = nil
	}
	p.sessionMu.Unlock()
	s.close()
}

func waitMQTT(ctx context.Context, t mqtt.Token) error {
	select {
	case <-t.Done():
		return t.Error()
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (p *Plugin) ensureSession(ctx context.Context) (*mqttSession, error) {
	p.sessionMu.Lock()
	s := p.session
	closed := p.closed
	p.sessionMu.Unlock()
	if closed {
		return nil, fmt.Errorf("CC2 connection closed")
	}
	if s != nil {
		select {
		case <-s.lost:
			p.dropSession(s)
		default:
			if s.client.IsConnectionOpen() {
				return s, nil
			}
			p.dropSession(s)
		}
	}
	host, err := p.host()
	if err != nil {
		return nil, err
	}
	serial, err := p.resolveSerial(ctx)
	if err != nil {
		return nil, err
	}
	key := make([]byte, 16)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	registrationID := hex.EncodeToString(key)
	root := "elegoo/" + serial + "/"
	regTopic := root + registrationID + "/register_response"
	responseTopic := root + p.clientID + "/api_response"
	lifetime, cancel := context.WithCancel(context.Background())
	s = &mqttSession{responses: make(chan []byte, 16), lost: make(chan struct{}), cancel: cancel, requestTopic: root + p.clientID + "/api_request"}
	registered := make(chan []byte, 1)
	options := mqtt.NewClientOptions().AddBroker("tcp://" + net.JoinHostPort(host, "1883")).SetClientID(p.clientID).SetUsername("elegoo").SetPassword(p.config.APIKey).SetAutoReconnect(false).SetConnectRetry(false).SetConnectTimeout(3 * time.Second).SetWriteTimeout(2 * time.Second)
	options.SetCustomOpenConnectionFn(func(_ *url.URL, _ mqtt.ClientOptions) (net.Conn, error) {
		conn, err := p.dial(ctx, "tcp", net.JoinHostPort(host, "1883"))
		if err == nil {
			s.connMu.Lock()
			s.conn = conn
			s.connMu.Unlock()
			select {
			case <-lifetime.Done():
				conn.Close()
				return nil, fmt.Errorf("connection closed")
			default:
			}
		}
		return conn, err
	})
	options.SetConnectionLostHandler(func(mqtt.Client, error) { s.markLost() })
	options.SetDefaultPublishHandler(func(_ mqtt.Client, m mqtt.Message) {
		if len(m.Payload()) > 1<<20 {
			return
		}
		data := append([]byte(nil), m.Payload()...)
		if m.Topic() == regTopic {
			select {
			case registered <- data:
			default:
			}
			return
		}
		if m.Topic() != responseTopic {
			return
		}
		var heartbeat struct {
			Type string `json:"type"`
		}
		json.Unmarshal(data, &heartbeat)
		if heartbeat.Type == "PONG" {
			s.lastPong.Store(time.Now().UnixNano())
			return
		}
		select {
		case s.responses <- data:
		default:
		}
	})
	s.client = mqtt.NewClient(options)
	p.sessionMu.Lock()
	if p.closed {
		p.sessionMu.Unlock()
		s.close()
		return nil, fmt.Errorf("CC2 connection closed")
	}
	p.session = s
	p.sessionMu.Unlock()
	fail := func(err error) (*mqttSession, error) { p.dropSession(s); return nil, err }
	if err := waitMQTT(ctx, s.client.Connect()); err != nil {
		return fail(fmt.Errorf("cannot connect to CC2 MQTT; check LAN-only mode, address and access code"))
	}
	if err := waitMQTT(ctx, s.client.SubscribeMultiple(map[string]byte{regTopic: 0, responseTopic: 0}, nil)); err != nil {
		return fail(fmt.Errorf("CC2 MQTT subscription failed"))
	}
	data, _ := json.Marshal(map[string]string{"client_id": p.clientID, "request_id": registrationID})
	if err := waitMQTT(ctx, s.client.Publish(root+"api_register", 0, false, data)); err != nil {
		return fail(fmt.Errorf("CC2 registration send failed"))
	}
	select {
	case data := <-registered:
		var result struct {
			ClientID string `json:"client_id"`
			Error    string `json:"error"`
		}
		if json.Unmarshal(data, &result) != nil {
			return fail(fmt.Errorf("CC2 returned invalid registration data"))
		}
		if result.ClientID != p.clientID {
			return fail(fmt.Errorf("CC2 registration response client ID did not match"))
		}
		if result.Error != "ok" {
			message := "CC2 registration rejected"
			lower := strings.ToLower(result.Error)
			if strings.Contains(lower, "too many") || strings.Contains(lower, "limit") {
				message = "CC2 connection limit reached; close unused slicer/device connections"
			} else if strings.Contains(lower, "already") || strings.Contains(lower, "duplicate") {
				message = "CC2 rejected a duplicate client registration"
			}
			return fail(fmt.Errorf("%s", message))
		}
	case <-s.lost:
		return fail(fmt.Errorf("CC2 disconnected during registration"))
	case <-ctx.Done():
		return fail(fmt.Errorf("CC2 registration timed out; verify serial number and LAN-only mode"))
	}
	s.connMu.Lock()
	if s.conn != nil {
		s.conn.SetDeadline(time.Time{})
	}
	s.connMu.Unlock()
	s.lastPong.Store(time.Now().UnixNano())
	go p.heartbeat(lifetime, s)
	return s, nil
}

func (p *Plugin) heartbeat(ctx context.Context, s *mqttSession) {
	ticker := time.NewTicker(p.heartbeatEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.lost:
			return
		case <-ticker.C:
			if time.Since(time.Unix(0, s.lastPong.Load())) > 3*p.heartbeatEvery {
				p.dropSession(s)
				return
			}
			sendCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			err := waitMQTT(sendCtx, s.client.Publish(s.requestTopic, 0, false, []byte(`{"type":"PING"}`)))
			cancel()
			if err != nil {
				p.dropSession(s)
				return
			}
		}
	}
}

func (p *Plugin) rpc(parent context.Context, method int) (json.RawMessage, error) {
	return p.rpcParams(parent, method, map[string]any{})
}

func (p *Plugin) rpcParams(parent context.Context, method int, params map[string]any) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(parent, 12*time.Second)
	defer cancel()
	select {
	case p.operations <- struct{}{}:
		defer func() { <-p.operations }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	s, err := p.ensureSession(ctx)
	if err != nil {
		if p.config.Username == "" {
			p.serialMu.Lock()
			p.resolvedSerial = ""
			p.verifiedSerial = ""
			p.serialMu.Unlock()
		}
		return nil, err
	}
	id := int(time.Now().UnixNano() % 2000000000)
	data, _ := json.Marshal(map[string]any{"id": id, "method": method, "params": params})
	if err := waitMQTT(ctx, s.client.Publish(s.requestTopic, 0, false, data)); err != nil {
		p.dropSession(s)
		return nil, fmt.Errorf("CC2 command send failed")
	}
	for {
		select {
		case data := <-s.responses:
			var response struct {
				ID     json.RawMessage `json:"id"`
				Result json.RawMessage `json:"result"`
				Error  json.RawMessage `json:"error"`
			}
			if json.Unmarshal(data, &response) != nil {
				continue
			}
			responseID, _ := strconv.Atoi(strings.Trim(string(response.ID), `"`))
			if responseID != id {
				continue
			}
			if len(response.Error) > 0 && string(response.Error) != "null" {
				return nil, fmt.Errorf("CC2 rejected command %d", method)
			}
			var result struct {
				Code int `json:"error_code"`
			}
			if len(response.Result) == 0 || json.Unmarshal(response.Result, &result) != nil || result.Code != 0 {
				return nil, fmt.Errorf("CC2 command %d failed", method)
			}
			return response.Result, nil
		case <-s.lost:
			p.dropSession(s)
			return nil, fmt.Errorf("CC2 MQTT connection lost; reconnecting on next poll")
		case <-ctx.Done():
			p.dropSession(s)
			return nil, fmt.Errorf("CC2 command %d timed out", method)
		}
	}
}
