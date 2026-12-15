# Changelog

## v2026.12.14.3

- Keep one registered CC2 MQTT connection across polls and controls, with application heartbeats and reconnect-on-loss, instead of repeatedly disconnecting and registering.
- Close temporary connection-test sessions and release background connections on removal, disable, or shutdown.
- Show specific CC2 connection failures on offline cards and distinguish registration limits and duplicate registrations.

## v2026.12.14.2

- Discover the CC2 serial number automatically from its address using authenticated HTTP system information, with directed UDP discovery as a fallback.
- Save verified discovered serials without overwriting manual values or edits to connection settings; fill the optional serial field after a successful connection test.
- Label manual serial-number entry as optional in configuration and remove the mandatory-serial validation.

## v2026.12.14.1

- Add Elegoo Centauri Carbon 2 as a configurable printer type, using its LAN MQTT registration and full-status requests for monitoring and pause/resume/cancel controls.
- Add serial-number and LAN-access-code setup guidance, built-in camera viewing, and JPEG extraction for snapshots and notification images.
- Test against simulated MQTT/status responses; document that physical-printer verification and CC2 file-transfer support remain outstanding.

## v2026.12.11.1

- Show the printer-reported next filament-change countdown in parentheses beside Remaining, and its estimated clock time beside ETA, in normal and zoomed printer cards.
- Read PrusaLink filament_change_in while preserving missing/null values and a change due now; omit parentheses when no countdown is available.

## v2026.12.05.1

- Include Snapmaker U1/Klipper printers in Slicer Print Targets alongside PrusaLink printers.
- Validate slicer uploads by destination printer before staging, and route upload-only, queued, print-after-upload, and retry transfers to the correct storage.
- Document using the PrusaLink slicer host protocol for both platforms, with .gcode-only uploads for U1/Klipper.

## v2026.12.02.4

- Make pending alerts more visible with a bright orange (#FB923C) card background, thick matching border, and black plain header text, while retaining camera and status-box styling.

## v2026.12.02.3

- Highlight printer cards with an amber background while an alert awaits acknowledgement, including in Zoom mode and after muting, reaching the sound limit, or recovery of the printer state.
- Restore the normal card background when the alert is acknowledged.

## v2026.12.02.2

- Sound browser alerts when a printer enters Paused, including AI-triggered and manual pauses, using its configured sound, repeat limit, mute, and acknowledgement controls.
- Avoid rearming acknowledged alerts for repeated reports of the same pause; retain specific filament-change alerts.

## v2026.12.02.1

- Add a per-printer Notification Sound Limit below sound selection: 0 defaults to unlimited, while positive values cap sound plays per alert without clearing the acknowledgement button.
- Save limits in the database and configuration backups, and reset play counts for each new alert.

## v2026.11.30.1

- Use an explicit binary transport for the app’s live-camera frame reader to avoid iPhone/WebKit native multipart handling, preserving stall detection and automatic reconnection.
- Keep standard MJPEG responses for direct image clients and test both HTTP/RTSP relay and U1 snapshot transport headers.

## v2026.11.28.1

- Detect stalled live cameras by complete-frame arrival and automatically reconnect after 15 seconds without a frame, with independent retries backing off from 2 to 30 seconds.
- Add a Reconnecting camera overlay, resume live feeds after backgrounding or phone sleep, and preserve Zoom and enlarged-camera layouts through recovery.
- Close stalled HTTP, RTSP, and U1 snapshot streams on the server, disable proxy buffering, and record recovery reasons in debug logs.

## v2026.11.25.1

- Highlight the Remaining block with a cyan background, black countdown, and dark charcoal label in normal and zoomed cards.
- Round diagnostic average, low, and high ping times to whole milliseconds.

## v2026.11.23.4

- Add per-printer Diagnostics toggles at the far right of each card, showing continuously updated ten-ping latency batches and packet loss for printer and camera hosts.
- Include the ping utility in Docker; cancel diagnostics when disabled or the page closes, and keep controls/results available in Zoom mode.

## v2026.11.23.3

- Highlight remaining-time numbers in soft cyan (#67DDE8) in normal and zoomed printer cards.

## v2026.11.23.2

- Stack the full-width camera above the printer status in Zoom mode, preserving the complete landscape image and camera controls.

## v2026.11.23.1

- Add Zoom/Unzoom beside History to fill the screen with one printer card, including its camera modes, controls, and status, while hiding the dashboard header and other printers.

## v2026.11.22.2

- Show an always-visible, bottom-centered remaining-time overlay on enlarged mobile video without reducing the video area.

## v2026.11.22.1

- Remove the connected-printer count from the header.
- Add a full-screen toggle to the left of Upload, with an Exit full screen label while active.

## v2026.11.21.4

- Toggle enlarged camera viewing with one click or tap on desktop and mobile.
- Restore camera image visibility after a failed request recovers, preventing a hidden image and hidden placeholder from leaving a black view.

## v2026.11.21.3

- Condense the enlarged desktop camera caption and controls without changing the remaining-time value size.
- Add mobile double-tap video-only landscape viewing, native fullscreen/orientation requests where supported, and a rotated fallback.

## v2026.11.21.2

- Include U1/Klipper in Upload with printer-specific G-code validation and storage routing.
- Move Enable sounds to the header and add independent per-printer mute and acknowledgement controls.
- Limit browser alerts to printer errors, filament-change requests, and confirmed print completion.

## v2026.11.21.1

- Double-click LIVE cameras to enlarge them with a prominent Time Remaining display; double-click again or press Escape to return.
- Add per-printer browser alert sound selection, repeating state-change alerts, acknowledgement, and mute controls.
- Bundle four MP3 alert sounds in the Docker image and preserve sound choices in configuration backups.

## v2026.11.20.3

- Fetch fresh app HTML, JavaScript, and CSS on refresh to prevent stale browser assets after updates.
- Match Chamber temperature typography and label placement to Hotend and Bed.

## v2026.11.20.2

- Show the current Hotend, Bed, and Chamber temperatures in Fahrenheit beside Celsius, while retaining Celsius targets.

## v2026.11.20.1

- Improve Klipper remaining time and ETA using successful unchanged-file print history, then slicer timing, with file progress as a fallback.

## v2026.11.17.4

- Wake the Snapmaker U1 built-in camera on demand and wait for a fresh JPEG for SNAP and LIVE.

## v2026.11.17.3

- Advertise the built-in Klipper camera as LIVE-capable once discovered.
- Estimate the current Klipper layer from commanded Z and slicer metadata when the firmware omits it.

## v2026.11.17.2

- Use the Snapmaker U1 built-in camera for SNAP and one-frame-per-second LIVE view.
- Clarify the Klipper printer type and API key labels.

## v2026.11.17.1

- Add Snapmaker U1 support through Moonraker with API-key authentication, monitoring, print controls, and G-code file management.

## v2026.11.03.1

- Allow 100% checkpoints and independent Pushover delays, with camera capture after the delay.

## v2026.11.02.2

- Center each primary stat reading within its box while preserving the current font and box sizes.
- Keep labels clear of centered readings in narrow layouts.

## v2026.11.02.1

- Adopt date-based release versions and matching annotated tags for every change.
- Center the current local time at the top of the dashboard.
- Place elapsed time, remaining time, ETA, hotend, and bed readings beside their labels, with larger desktop values in the existing information boxes.
- Read the embedded `VERSION` for native development builds and display the version with a single leading `v`.
- Verify the running container's reported version before completing publication.
