# Buddy camera restart through Prusa Connect

Available in the published stable release **v2026.12.16.8** and later. In Unraid, use `ghcr.io/jbat66/printwatcher:latest` and update the container. Existing camera credentials remain saved when switching from `:test` with the same appdata directory. The temporary always-available test button and its server-side bypass are removed from the stable release.

In Settings → Cameras → Edit camera, **Prusa Connect camera restart (optional for Prusa cameras)** accepts the camera token plus either an account access token or an optional refresh token.

## Automatic access-token renewal

One-time setup:

1. Open a separate private/incognito browser window and sign in to `https://connect.prusa3d.com` using an account with permission to control the camera.
2. Open Developer Tools → Storage (Firefox) or Application (Chrome) → Local Storage → `https://connect.prusa3d.com`.
3. Copy `auth.refresh_token` into PrintWatcher’s **Prusa Connect refresh token** field. Keep the existing camera token. You may leave the access-token field blank; an expired saved access token is also fine.
4. Save the camera settings, then close that private window **without signing out**. Continue using your normal browser login separately.

Prusa rotates refresh tokens. A browser and PrintWatcher sharing the same refresh token can invalidate each other’s saved authorization. The separate private session gives PrintWatcher its own grant; closing that window stops its browser from refreshing it. Use a different grant for another PrintWatcher installation as well.

Before a manual camera restart, PrintWatcher renews an absent, expired, or nearly expired access token using the saved refresh token. It saves the new access token and replacement refresh token together, including for other configured cameras sharing that grant. Simultaneous refreshes are serialized. Updated tokens survive container restarts. The browser does not need to remain open.

If camera authorization rejects an otherwise-current access token, PrintWatcher refreshes and retries authorization once. Transport errors are not retried automatically because a reboot command might already have been sent. No camera restart is scheduled automatically. If Prusa revokes or expires the refresh grant, reconnect using a fresh private login session.

Access-only setup still works: copy `auth.access_token` from browser storage. A `Bearer ` prefix is accepted. Access-only tokens need manual replacement when they expire. Other cameras need none of these fields. Saved fields open blank; leave them blank to keep saved values. **Remove all saved Prusa Connect credentials** clears the camera, access, and refresh tokens. Printer API keys and account passwords are not used.

The **Camera Restart** button appears on the assigned printer card when all three checks pass:

1. The assigned camera has its camera token plus an access or refresh token saved.
2. PrintWatcher has observed no complete camera frame for longer than 60 seconds during ongoing LIVE or SNAP requests.
3. A fresh server-side ping to the camera succeeds.

Eligibility is checked about every 15 seconds while the page is visible. One-minute stall history survives stream retries and card rebuilds. Pausing monitoring for more than a minute, changing the camera URL or assignment, or restarting PrintWatcher starts a new observation window. Any complete frame resets the stall timer; repeated identical complete frames count as activity. PLATE thumbnails do not count as camera frames.

Restart is manual. Clicking rechecks all conditions on the server and sends the camera reboot trigger through Prusa Connect. It requests a restart of the Buddy camera independently of printer controls. The response means the command was sent; recovery is confirmed when frames arrive again. After sending a command, a fresh minute of failed observation is required before another restart becomes available. Cloud access must work even when the local stream is stalled.

Camera, access, and refresh tokens are stored in PrintWatcher’s configuration database and included in configuration exports, like printer API keys. Normal camera and dashboard responses expose only a configured flag, not the saved tokens.

## Checking renewal and restart failures

To test renewal without waiting for an access token to expire:

1. Save a valid refresh token using the separate private session described above, and keep the existing camera token.
2. In Edit camera, replace the account access token with this deliberately expired test value: `eyJhbGciOiJub25lIn0.eyJleHAiOjF9.test`.
3. Save. The next eligible manual Camera Restart must renew access before sending the reboot command. The stable button still requires all three conditions above; changing the token does not bypass the stall or ping checks.
4. When the camera restarts, renewal and authorization succeeded. PrintWatcher saves the replacement access and refresh tokens, so no cleanup is needed. Leaving a saved access field blank would preserve its old value rather than force renewal.

The user confirmed this expired-token renewal test successfully restarted their Buddy camera on the test branch before promotion to stable.

A failed restart request displays a browser alert with the server error, including token renewal, authorization, camera-offline, or signaling errors. A browser-to-PrintWatcher network failure also displays an alert. Successful command delivery does not guarantee the camera recovers: there is no separate popup if the command was sent but the camera never resumes frames. Check LIVE or SNAP for recovery.

## Protocol reference

Observed from Prusa Connect web client release `connect-app@2026.51`, December 16, 2026:

- [Prusa’s camera restart documentation](https://help.prusa3d.com/article/buddy3d-camera_821264).
- [Web client camera implementation](https://connect.prusa3d.com/assets/CamerasPage-BKqOVcSW.js) and [protobuf definitions](https://connect.prusa3d.com/assets/CamerasView-Cqm7i1_u.js).
- Production peer: `wss://camera-signaling.prusa3d.com/socket.io/?EIO=4&transport=websocket`, with TLS verification.
- Socket.IO connect auth: camera token. Binary `client_authentication` event: protobuf fields 1 = camera token, 2 = `client`, 3 = account JWT. ACK 0 permits delivery; ACK 5 indicates the camera is offline.
- Binary `trigger` event: `CameraTrigger` field 9 (`start_device_reboot`) = 1 (`ENABLE`), field 11 = camera token.

Prusa may change its web-client signaling. Errors are reported to the user without automatically repeating the reboot command. Tests use a local simulated signaling server and never reboot a physical camera.

## OAuth refresh reference

The current [Prusa Connect web client](https://connect.prusa3d.com/assets/jwt-Db_cKbgU.js) renews authorization using `POST https://account.prusa3d.com/o/token/` with form fields `grant_type=refresh_token`, `refresh_token`, and the public Connect web client ID from [environment.js](https://connect.prusa3d.com/environment.js). PrintWatcher follows that exchange, verifies TLS, rejects redirects, bounds the response, and keeps tokens out of ordinary API responses and error messages. This is the web-client authorization flow, which Prusa may change.
