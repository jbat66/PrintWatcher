package elegoo

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/eclipse/paho.mqtt.golang/packets"
	"github.com/jbat66/PrintWatcher/models"
)

func TestStatusMapping(t *testing.T) {
	for _, tc := range []struct {
		state, sub int
		want       models.PrinterState
		job        string
	}{
		{1, 0, models.StateIdle, ""}, {2, 2075, models.StatePrinting, "PRINTING"}, {2, 2502, models.StatePaused, "PAUSED"},
		{2, 2505, models.StatePaused, "PAUSED"}, {2, 2077, models.StateIdle, "FINISHED"}, {2, 2504, models.StateIdle, "STOPPED"},
		{5, 0, models.StateBusy, ""}, {14, 0, models.StateError, "ERROR"}, {15, 0, models.StateAttention, ""},
	} {
		wire := fmt.Sprintf(`{"machine_status":{"status":%d,"sub_status":%d,"progress":42},"print_status":{"filename":"part.gcode","print_duration":100,"remaining_time_sec":200,"total_duration":300,"current_layer":20,"total_layer":100},"extruder":{"temperature":215,"target":220},"heater_bed":{"temperature":60,"target":65},"ztemperature_sensor":{"temperature":34}}`, tc.state, tc.sub)
		got, err := decodeStatus([]byte(wire))
		if err != nil || got.State != tc.want {
			t.Fatalf("%s: %+v %v", wire, got, err)
		}
		if tc.job != "" && (got.Job == nil || got.Job.JobState != tc.job || got.Job.RemainingSecs != 200 || got.Job.CurrentLayer != 20) {
			t.Fatalf("job: %+v", got.Job)
		}
		if got.Temps.HotendActual != 215 || !got.Temps.HasChamber || got.Temps.ChamberActual != 34 {
			t.Fatalf("temps: %+v", got.Temps)
		}
	}
	if _, err := decodeStatus([]byte(`{"extruder":{"temperature":200}}`)); err == nil {
		t.Fatal("delta accepted as full snapshot")
	}
}

func TestControlMethodsAndInputValidation(t *testing.T) {
	p := New(models.PrinterConfig{URL: "http://printer.local", Username: "SN123", APIKey: "code"})
	var methods []int
	p.request = func(_ context.Context, method int) (json.RawMessage, error) {
		methods = append(methods, method)
		return json.RawMessage(`{"error_code":0}`), nil
	}
	p.PausePrint(context.Background())
	p.ResumePrint(context.Background())
	p.CancelPrint(context.Background())
	if fmt.Sprint(methods) != "[1021 1023 1022]" {
		t.Fatal(methods)
	}
	if p.GetWebcamURL() != "http://printer.local:8080/" {
		t.Fatal(p.GetWebcamURL())
	}
	p.config.Username = "bad/#"
	if _, err := p.host(); err == nil {
		t.Fatal("wildcard serial accepted")
	}
	p.config.Username = "SN123"
	p.config.URL = "http://user:secret@printer.local"
	if _, err := p.host(); err == nil {
		t.Fatal("URL credentials accepted")
	}
}

// Simulate firmware that rejects re-registration on an established connection.
func cc2Broker(conn net.Conn, clientID string, events chan<- string) error {
	defer conn.Close()
	subscribed := map[string]bool{}
	registered := false
	publish := func(topic string, payload []byte) error {
		out := packets.NewControlPacket(packets.Publish).(*packets.PublishPacket)
		out.TopicName = topic
		out.Payload = payload
		return out.Write(conn)
	}
	for {
		packet, err := packets.ReadPacket(conn)
		if err != nil {
			if err == io.EOF || strings.Contains(err.Error(), "closed") {
				return nil
			}
			return err
		}
		switch v := packet.(type) {
		case *packets.ConnectPacket:
			if v.Username != "elegoo" || string(v.Password) != "access-code" {
				return fmt.Errorf("incorrect credentials")
			}
			ack := packets.NewControlPacket(packets.Connack).(*packets.ConnackPacket)
			if err := ack.Write(conn); err != nil {
				return err
			}
		case *packets.SubscribePacket:
			for _, topic := range v.Topics {
				subscribed[topic] = true
			}
			ack := packets.NewControlPacket(packets.Suback).(*packets.SubackPacket)
			ack.MessageID = v.MessageID
			ack.ReturnCodes = make([]byte, len(v.Topics))
			if err := ack.Write(conn); err != nil {
				return err
			}
		case *packets.PublishPacket:
			if strings.HasSuffix(v.TopicName, "/api_register") {
				var reg map[string]string
				if err := json.Unmarshal(v.Payload, &reg); err != nil {
					return err
				}
				topic := "elegoo/SN123/" + reg["request_id"] + "/register_response"
				if !subscribed[topic] {
					return fmt.Errorf("registration response not subscribed")
				}
				message := "ok"
				if registered {
					message = "already registered"
				}
				registered = true
				events <- "register"
				wire, _ := json.Marshal(map[string]string{"client_id": reg["client_id"], "error": message})
				if err := publish(topic, wire); err != nil {
					return err
				}
			} else {
				var req struct {
					ID     int            `json:"id"`
					Method int            `json:"method"`
					Type   string         `json:"type"`
					Params map[string]any `json:"params"`
				}
				json.Unmarshal(v.Payload, &req)
				if !registered || v.TopicName != "elegoo/SN123/"+clientID+"/api_request" {
					return fmt.Errorf("wrong command topic or missing registration")
				}
				if req.Type == "PING" {
					events <- "heartbeat"
					if err := publish("elegoo/SN123/"+clientID+"/api_response", []byte(`{"type":"PONG"}`)); err != nil {
						return err
					}
					continue
				}
				if req.Method != 1002 && req.Method != 1021 && req.Method != 1022 && req.Method != 1023 && req.Method != 1045 {
					return fmt.Errorf("wrong command %d", req.Method)
				}
				if req.Method == 1045 && (req.Params["file_name"] != "part.gcode" || req.Params["storage_media"] != "local" || req.Params["filename"] != nil) {
					return fmt.Errorf("invalid thumbnail parameters: %+v", req.Params)
				}
				events <- "command"
				wire := []byte(fmt.Sprintf(`{"id":%d,"result":{"error_code":0,"machine_status":{"status":1}}}`, req.ID))
				if err := publish("elegoo/SN123/"+clientID+"/api_response", wire); err != nil {
					return err
				}
			}
		case *packets.DisconnectPacket:
			events <- "disconnect"
			return nil
		}
	}
}

func TestMQTTRegistrationAndFullStatusRequest(t *testing.T) {
	p := New(models.PrinterConfig{URL: "http://printer.local", Username: "SN123", APIKey: "access-code"})
	p.heartbeatEvery = time.Second
	var dials atomic.Int32
	events := make(chan string, 32)
	done := make(chan error, 1)
	p.dial = func(context.Context, string, string) (net.Conn, error) {
		dials.Add(1)
		client, server := net.Pipe()
		go func() { done <- cc2Broker(server, p.clientID, events) }()
		return client, nil
	}
	for range 4 {
		got, err := p.GetStatus(context.Background())
		if err != nil || got.State != models.StateIdle {
			t.Fatalf("status=%+v err=%v", got, err)
		}
	}
	if err := p.PausePrint(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := p.rpcParams(context.Background(), 1045, map[string]any{"file_name": "part.gcode", "storage_media": "local"}); err != nil {
		t.Fatal(err)
	}
	// Wait for a real application heartbeat, then verify polling still works.
	deadline := time.After(3 * time.Second)
	registrations, heartbeats := 0, 0
wait:
	for {
		select {
		case event := <-events:
			if event == "register" {
				registrations++
			}
			if event == "heartbeat" {
				heartbeats++
				break wait
			}
		case <-deadline:
			t.Fatal("heartbeat not sent")
		}
	}
	if _, err := p.GetStatus(context.Background()); err != nil {
		t.Fatal(err)
	}
	p.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	for len(events) > 0 {
		if <-events == "register" {
			registrations++
		}
	}
	if dials.Load() != 1 || registrations != 1 || heartbeats != 1 {
		t.Fatalf("dials=%d registrations=%d heartbeats=%d", dials.Load(), registrations, heartbeats)
	}
	if _, err := p.GetStatus(context.Background()); err == nil {
		t.Fatal("closed plugin reopened a connection")
	}
}

func TestMQTTReconnectsAfterBrokerDisconnect(t *testing.T) {
	p := New(models.PrinterConfig{URL: "http://printer.local", Username: "SN123", APIKey: "access-code"})
	var dials atomic.Int32
	events := make(chan string, 32)
	done := make(chan error, 2)
	servers := make(chan net.Conn, 2)
	p.dial = func(context.Context, string, string) (net.Conn, error) {
		dials.Add(1)
		client, server := net.Pipe()
		servers <- server
		go func() { done <- cc2Broker(server, p.clientID, events) }()
		return client, nil
	}
	if _, err := p.GetStatus(context.Background()); err != nil {
		t.Fatal(err)
	}
	p.sessionMu.Lock()
	old := p.session
	p.sessionMu.Unlock()
	(<-servers).Close()
	select {
	case <-old.lost:
	case <-time.After(3 * time.Second):
		t.Fatal("broker disconnect not detected")
	}
	if _, err := p.GetStatus(context.Background()); err != nil {
		t.Fatal(err)
	}
	p.Close()
	for range 2 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if dials.Load() != 2 {
		t.Fatalf("wanted reconnect, dials=%d", dials.Load())
	}
}
