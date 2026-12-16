package camera

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

var ErrPrusaCameraAuthorization = errors.New("Prusa camera authorization failed")

// The current Prusa Connect camera UI uses Socket.IO binary protobuf events.
// This deliberately targets only CameraTrigger.start_device_reboot (field 9),
// never the printer command API. See docs/prusa-camera-restart.md.
func RestartPrusaCamera(ctx context.Context, cameraToken, accessToken string) error {
	return restartPrusaCamera(ctx, cameraToken, accessToken, "wss://camera-signaling.prusa3d.com/socket.io/?EIO=4&transport=websocket", websocket.DefaultDialer)
}

func restartPrusaCamera(parent context.Context, cameraToken, accessToken, endpoint string, dialer *websocket.Dialer) error {
	if cameraToken == "" || accessToken == "" {
		return fmt.Errorf("optional Prusa Connect camera and access tokens are required")
	}
	if parts := strings.Split(accessToken, "."); len(parts) == 3 {
		payload, _ := base64.RawURLEncoding.DecodeString(parts[1])
		var claims struct {
			Expires int64 `json:"exp"`
		}
		if json.Unmarshal(payload, &claims) == nil && claims.Expires > 0 && time.Now().Unix() >= claims.Expires {
			return fmt.Errorf("%w: Prusa Connect access token expired; configure automatic renewal or replace it in Edit camera", ErrPrusaCameraAuthorization)
		}
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	conn, resp, err := dialer.DialContext(ctx, endpoint, nil)
	if resp != nil && err != nil {
		resp.Body.Close()
	}
	if err != nil {
		return fmt.Errorf("could not connect to Prusa camera signaling")
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	deadline, _ := ctx.Deadline()
	conn.SetReadDeadline(deadline)
	conn.SetWriteDeadline(deadline)
	conn.SetReadLimit(1 << 20)
	read := func() (string, error) {
		for {
			kind, data, err := conn.ReadMessage()
			if err != nil {
				return "", fmt.Errorf("Prusa camera signaling closed or timed out")
			}
			if kind != websocket.TextMessage {
				continue
			}
			message := string(data)
			if strings.HasPrefix(message, "2") {
				if conn.WriteMessage(websocket.TextMessage, []byte("3"+message[1:])) != nil {
					return "", fmt.Errorf("Prusa camera signaling heartbeat failed")
				}
				continue
			}
			return message, nil
		}
	}
	message, err := read()
	if err != nil {
		return err
	}
	if !strings.HasPrefix(message, "0{") {
		return fmt.Errorf("unexpected Prusa camera signaling handshake")
	}
	auth, _ := json.Marshal(map[string]string{"token": cameraToken})
	if err := conn.WriteMessage(websocket.TextMessage, append([]byte("40"), auth...)); err != nil {
		return fmt.Errorf("could not open Prusa camera session")
	}
	for {
		message, err = read()
		if err != nil {
			return err
		}
		if strings.HasPrefix(message, "44") {
			return fmt.Errorf("Prusa camera session rejected; check optional credentials")
		}
		if strings.HasPrefix(message, "40") {
			break
		}
	}
	send := func(event, ack string, payload []byte) error {
		header, _ := json.Marshal([]any{event, map[string]any{"_placeholder": true, "num": 0}})
		if conn.WriteMessage(websocket.TextMessage, append([]byte("451-"+ack), header...)) != nil || conn.WriteMessage(websocket.BinaryMessage, payload) != nil {
			return fmt.Errorf("could not send Prusa camera command")
		}
		return nil
	}
	identity := protoString(nil, 1, cameraToken)
	identity = protoString(identity, 2, "client")
	identity = protoString(identity, 3, accessToken)
	if err := send("client_authentication", "1", identity); err != nil {
		return err
	}
	for {
		message, err = read()
		if err != nil {
			return err
		}
		if strings.HasPrefix(message, "44") || strings.HasPrefix(message, `42["error"`) {
			return fmt.Errorf("%w: update the access token and check camera permissions", ErrPrusaCameraAuthorization)
		}
		if strings.HasPrefix(message, "431[") {
			var codes []int
			if json.Unmarshal([]byte(message[3:]), &codes) != nil || len(codes) != 1 {
				return fmt.Errorf("unexpected Prusa camera authentication response")
			}
			if codes[0] == 5 {
				return fmt.Errorf("Prusa Connect reports this camera offline; restart cannot be delivered")
			}
			if codes[0] != 0 {
				return fmt.Errorf("%w: update the access token and check camera permissions", ErrPrusaCameraAuthorization)
			}
			break
		}
	}
	trigger := protoString([]byte{9 << 3, 1}, 11, cameraToken)
	return send("trigger", "", trigger)
}

func protoString(dst []byte, field int, value string) []byte {
	dst = binary.AppendUvarint(dst, uint64(field<<3|2))
	dst = binary.AppendUvarint(dst, uint64(len(value)))
	return append(dst, []byte(value)...)
}
