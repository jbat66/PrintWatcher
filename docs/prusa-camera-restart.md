# Buddy camera restart through Prusa Connect

In Settings → Cameras → Edit camera, the **Prusa Connect camera restart (optional for Prusa cameras)** section accepts:

- The camera token shown in Prusa Connect’s Camera Details.
- A current Prusa Connect account access token. In your signed-in browser, use Developer Tools → Storage (Firefox) or Application (Chrome) → Local Storage → `https://connect.prusa3d.com` → `auth.access_token`. Paste the value into PrintWatcher. A `Bearer ` prefix is also accepted. Use an account with permission to control that camera.

These fields are optional. Other cameras need neither field. Both are required to enable this feature. Saved fields open blank; leave them blank to keep the saved tokens. Select **Remove saved Prusa Connect credentials** to clear them. Account access tokens expire; replace the access token when PrintWatcher reports expiry or rejection. Printer API keys and account passwords are not used for camera restart.

The **Camera Restart** button appears on the assigned printer card when all three checks pass:

1. Both optional tokens are saved for the assigned camera.
2. PrintWatcher has observed no complete camera frame for longer than 60 seconds during ongoing LIVE or SNAP requests.
3. A fresh server-side ping to the camera succeeds.

Eligibility is checked about every 15 seconds while the page is visible. One-minute stall history survives stream retries and card rebuilds. Pausing monitoring for more than a minute, changing the camera URL or assignment, or restarting PrintWatcher starts a new observation window. Any complete frame resets the stall timer; repeated identical complete frames count as activity. PLATE thumbnails do not count as camera frames.

## Temporary test button

Test container builds also show an always-visible **Camera Restart** button directly to the right of **Diagnostics**. It skips the stall-duration and ping checks so the integration can be tested while the camera is healthy. The saved camera and account tokens are still required. Clicking without configured tokens shows a configuration error.

The original conditional button and its three checks remain in place. When eligible, both buttons appear. The extra button and its override endpoint are enabled only by the test image build (`TEST_BUILD=true`); stable builds default to disabling both, including if the test code is later merged into main.

Restart is manual. Clicking rechecks all conditions on the server and sends the camera reboot trigger through Prusa Connect. It requests a restart of the Buddy camera independently of printer controls. The response means the command was sent; recovery is confirmed when frames arrive again. After sending a command, a fresh minute of failed observation is required before another restart becomes available. Cloud access must work even when the local stream is stalled.

Tokens are stored in PrintWatcher’s configuration database and included in configuration exports, like printer API keys. Normal camera and dashboard responses expose only a configured flag, not the saved tokens.

## Protocol reference

Observed from Prusa Connect web client release `connect-app@2026.51`, December 16, 2026:

- [Prusa’s camera restart documentation](https://help.prusa3d.com/article/buddy3d-camera_821264).
- [Web client camera implementation](https://connect.prusa3d.com/assets/CamerasPage-BKqOVcSW.js) and [protobuf definitions](https://connect.prusa3d.com/assets/CamerasView-Cqm7i1_u.js).
- Production peer: `wss://camera-signaling.prusa3d.com/socket.io/?EIO=4&transport=websocket`, with TLS verification.
- Socket.IO connect auth: camera token. Binary `client_authentication` event: protobuf fields 1 = camera token, 2 = `client`, 3 = account JWT. ACK 0 permits delivery; ACK 5 indicates the camera is offline.
- Binary `trigger` event: `CameraTrigger` field 9 (`start_device_reboot`) = 1 (`ENABLE`), field 11 = camera token.

Prusa may change its web-client signaling. Errors are reported to the user without automatically repeating the reboot command. Tests use a local simulated signaling server and never reboot a physical camera.
