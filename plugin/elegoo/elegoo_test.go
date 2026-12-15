package elegoo

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"strings"
	"testing"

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

func TestMQTTRegistrationAndFullStatusRequest(t *testing.T) {
	p := New(models.PrinterConfig{URL: "http://printer.local", Username: "SN123", APIKey: "access-code"})
	clientSide, serverSide := net.Pipe()
	defer serverSide.Close()
	p.dial = func(context.Context, string, string) (net.Conn, error) { return clientSide, nil }
	done := make(chan error, 1)
	go func() {
		defer serverSide.Close()
		subscribed := map[string]bool{}
		registered := false
		publish := func(topic string, payload []byte) error {
			out := packets.NewControlPacket(packets.Publish).(*packets.PublishPacket)
			out.TopicName = topic
			out.Payload = payload
			return out.Write(serverSide)
		}
		for {
			packet, err := packets.ReadPacket(serverSide)
			if err != nil {
				done <- err
				return
			}
			switch v := packet.(type) {
			case *packets.ConnectPacket:
				if v.Username != "elegoo" || string(v.Password) != "access-code" {
					done <- fmt.Errorf("incorrect credentials")
					return
				}
				ack := packets.NewControlPacket(packets.Connack).(*packets.ConnackPacket)
				if err := ack.Write(serverSide); err != nil {
					done <- err
					return
				}
			case *packets.SubscribePacket:
				for _, topic := range v.Topics {
					subscribed[topic] = true
				}
				ack := packets.NewControlPacket(packets.Suback).(*packets.SubackPacket)
				ack.MessageID = v.MessageID
				ack.ReturnCodes = make([]byte, len(v.Topics))
				if err := ack.Write(serverSide); err != nil {
					done <- err
					return
				}
			case *packets.PublishPacket:
				if strings.HasSuffix(v.TopicName, "/api_register") {
					var reg map[string]string
					if err := json.Unmarshal(v.Payload, &reg); err != nil {
						done <- err
						return
					}
					topic := "elegoo/SN123/" + reg["request_id"] + "/register_response"
					if !subscribed[topic] {
						done <- fmt.Errorf("registration response not subscribed")
						return
					}
					registered = true
					wire, _ := json.Marshal(map[string]string{"client_id": reg["client_id"], "error": "ok"})
					if err := publish(topic, wire); err != nil {
						done <- err
						return
					}
				} else {
					var req struct {
						ID     int `json:"id"`
						Method int `json:"method"`
					}
					json.Unmarshal(v.Payload, &req)
					if !registered || req.Method != 1002 || v.TopicName != "elegoo/SN123/"+p.clientID+"/api_request" {
						done <- fmt.Errorf("wrong command or topic")
						return
					}
					wire := []byte(fmt.Sprintf(`{"id":%d,"result":{"error_code":0,"machine_status":{"status":1}}}`, req.ID))
					if err := publish("elegoo/SN123/"+p.clientID+"/api_response", wire); err != nil {
						done <- err
						return
					}
				}
			case *packets.DisconnectPacket:
				done <- nil
				return
			}
		}
	}()
	got, err := p.GetStatus(context.Background())
	if err != nil || got.State != models.StateIdle {
		t.Fatalf("status=%+v err=%v", got, err)
	}
	if err := <-done; err != nil && err != io.EOF {
		t.Fatal(err)
	}
}
