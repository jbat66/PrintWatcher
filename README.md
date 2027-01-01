<p align="center"><img src="web/icon-512.png" alt="PrintWatcher" width="320"></p>

# PrintWatcher
![Build Status](https://img.shields.io/github/actions/workflow/status/jbat66/PrintWatcher/build.yaml) ![License](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)

A self-hosted dashboard for monitoring multiple 3D printers — OctoPrint, PrusaLink, Snapmaker U1/Klipper, and Elegoo Centauri Carbon 2 — from a single web interface.

I originally wrote a Bash script to monitor my Prusa Core One+. I wanted a large display I could see across the room, along with an alert sound. It worked for a while, but I had to run it on Linux or Windows’ WSL. Then I discovered [PrintSpy](https://github.com/ccmpbll/printspy) on Unraid as a Docker application and thought it was great. I wanted to add more and take it in a slightly different direction, so I forked it and built PrintWatcher with the help of Codex.

The following has been added or expanded since the fork:

- Added RTSP camera support alongside HTTP cameras, including snapshots, live viewing, and notification images.
- Added Snapmaker U1 and other Klipper printers through Moonraker, including authentication, printer controls, progress, layers, temperatures, thumbnails, and file management.
- Integrated the U1’s built-in camera for fresh snapshots and continuously updating live viewing.
- Improved remaining-time and ETA estimates for Klipper printers.
- Expanded dashboard uploads to include U1/Klipper printers, with printer-specific file validation, model grouping, and optional immediate printing.
- Improved temperature displays with larger, centered readings and smaller Fahrenheit values beside the current Celsius temperatures.
- Added camera enlargement and mobile landscape viewing, including a centered remaining-time overlay.
- Added full-screen dashboard and per-printer Zoom modes, with the zoomed camera above the printer information.
- Added configurable browser alert sounds per printer, independent mute controls, and alert acknowledgement for errors, paused prints, filament changes, and completed prints.
- Enhanced Pushover checkpoints to allow 100% completion and configurable notification delays.
- Improved browser refresh and camera recovery behavior, including fixes for stale assets and black camera images on phones.
- Established GitHub Container Registry publishing, Unraid installation support, automated tests, container smoke checks, and GitHub releases without Docker Hub.
- Added per-printer connection diagnostics with continuously updated average, low, and high ping times, plus packet-loss reporting for printer and camera hosts.
- Highlighted the Remaining block with a cyan background and black countdown for easier viewing in normal and Zoom modes.
- Added automatic recovery for stalled live cameras, with a reconnecting indicator, controlled retries, and recovery after returning from phone sleep or a background tab.
- Improved live-camera compatibility with iPhone browsers while retaining automatic stream recovery.
- Adopted date-based versioning using `vYYYY.MM.DD.I`, with matching annotated release tags.

## What it does

Each printer gets a row in the dashboard: webcam/snapshot, progress/ETA, temps, and smart plug power state/control. Updates push live via SSE. Everything's configured through the settings page — no config files, no restart needed.

## Supported platforms

- **PrusaLink** — supported, but only tested on MK4S and Core One
- **OctoPrint** — technically supported, but nothing to test against at this point
- **Snapmaker U1 or other Klipper** — supported through Moonraker, including the U1 built-in camera when exposed by Moonraker


- **Elegoo Centauri Carbon 2** — LAN MQTT monitoring, print controls, and built-in camera support; tested against simulated protocol responses, awaiting physical-printer verification.

Plugin architecture — new platforms should be straightforward to add.

## Features

### Core (all platforms)

- Real-time dashboard updates via SSE, no manual refresh
- Hide unused printers using the card’s **Hide** button (between History and Zoom) or printer settings. This stops polling without deleting their configuration; restore them from Settings.
- Per-printer Diagnostics toggle — continuous ten-ping batches show whole-millisecond average and low–high latency, with packet loss reported separately.
- Prominent remaining-time display — cyan background, black countdown, and dark charcoal label in normal and zoomed printer cards.
- Optional Buddy camera **Camera Restart** through Prusa Connect, shown only after more than one minute without complete frames and a successful camera ping. Configure optional tokens in Edit camera; an optional refresh token automatically renews account access before a manual restart. See [setup and behavior](docs/prusa-camera-restart.md).
- Automatic live-camera recovery — reconnects after 15 seconds without a complete frame, with retries backing off from 2 to 30 seconds.
- Live-camera recovery preserves Zoom and enlarged views; hidden-tab connections resume when the app becomes visible again.
- Print control — pause, resume, cancel
- File Manager for OctoPrint, PrusaLink, and U1/Klipper printers — browse every file on its storage, one-click reprint, download, or delete, thumbnail and material/tool previews for every file (native on OctoPrint, cached from the file's own metadata on PrusaLink)
- Print history per printer, with configurable retention (days, 0 = keep forever) and real thumbnails per entry. Use **Delete** beside an entry, then click again to confirm; it removes that PrintWatcher record and thumbnail, updates the summary, and keeps the file on the printer.
- Pushover notifications — print started/checkpoints/complete/failed/error, each independently configurable: priority, sound, image source (camera/thumbnail/none), and custom title/message templates
- Smart plug power control via a directly-configured Tasmota device, independent of any platform plugin, assignable to any printer — HTTP-direct (default) or MQTT (push-based, opt-in per plug)
- Auto-off after idle timeout and thermal runaway protection (second layer on top of firmware protection) for printers with an assigned smart plug
- Camera feed via HTTP or RTSP cameras, assignable to any printer — snapshot/live/plate-thumbnail toggle buttons under each card's image, with an optional global setting to hide the whole section for a printer while it's unreachable
- Multi-user login with per-account passwords, no roles/tiers
- Config backup/restore as YAML
- Printer reordering, optional free-text "model" field, dark mode, responsive layout

### OctoPrint

- Auto-detects camera stack (MJPEG or camera-streamer), printer name, and installed plugins
- Native smart plug power control + energy monitoring, auto-detected via the Tasmota or PSU Control plugin
- Layer progress display (needs the DisplayLayerProgress plugin)
- Live webcam streaming, with a snapshot/live toggle

### PrusaLink

- Next filament-change countdown and ETA, when reported by the printer — Remaining shows `37m (20m)` and ETA shows the print finish time followed by the filament-change time in parentheses. These appear in normal and Zoom cards; no extra value is shown when unavailable.

- Snapshot only — no live stream from the printer's own camera (assign an HTTP or RTSP camera for a live feed)
- No native power control over the API — use a directly-configured smart plug instead
- Keepalive ping — keeps idle printers' wifi up; paused while the printer is off
- File upload from the dashboard, with an optional "print immediately"
- PrusaLink printers with an assigned smart plug are polled only once a minute while offline with every plug off
- Slicer print-host target — point PrusaSlicer/OrcaSlicer's "Send to printer" (PrusaLink mode) at PrintWatcher, pinned to one specific printer; "Upload" relays automatically once the printer's online, "Upload and Print" also powers it on first if it's off — no manual step either way
- Print history enriched with real per-print metadata — material, filament used/cost, layer height, duration vs. estimate, and per-tool breakdown for multi-material prints — parsed directly from the file's own slicer metadata, since none of this is exposed over PrusaLink's API

### Snapmaker U1 or other Klipper

- Connect through Moonraker — in Settings → Add Printer, select **Snapmaker U1 or other Klipper** and enter the printer’s Moonraker URL and API key. Use the printer’s HTTP address if it serves Moonraker, or include port 7125 for the direct API. Use **Test Connection** before saving.
- Print progress, ETA, active tool and bed temperatures, chamber temperature when available, and the active print’s thumbnail
- Moonraker print controls and `.gcode` file management, with upload-only or **Print immediately**
- U1 built-in camera support when exposed by Moonraker — SNAP shows its latest image and LIVE refreshes it once per second; an assigned HTTP or RTSP camera takes precedence

### Preview colors

PrintWatcher displays thumbnails in their original colors. Core One/PrusaLink and U1/Klipper previews come from the printer or the thumbnail embedded by the slicer. If your slicer supports color thumbnails, enable them and reslice/re-upload the file. Grayscale source images stay grayscale; PrintWatcher cannot recover their true colors. This applies to both PLATE and the small preview beside LIVE.

### Elegoo Centauri Carbon 2

- Local monitoring through the printer’s MQTT broker: printer state, progress, elapsed/remaining time, ETA, layers, hotend/bed temperatures, and chamber temperature when reported.
- One maintained MQTT connection with registration reused across polls and controls, plus the required heartbeat; connection tests close their temporary session and removing/disabling the printer releases its connection. Offline cards show the CC2 connection error to help distinguish registration limits from timeouts.
- Pause, resume, and cancel through the CC2 command protocol; existing browser alerts, history tracking, smart plugs, diagnostics, and Zoom work with the reported state.
- Built-in camera LIVE view on port 8080, with SNAP and notification images extracted from the MJPEG feed. Assigned HTTP or RTSP cameras override the built-in camera.
- In Settings → Add Printer, select **Elegoo Centauri Carbon 2**. Enable **LAN-only mode** on the printer and enter its HTTP base address and **LAN access code**. **Printer serial number (optional)** can be left blank: PrintWatcher discovers it using authenticated HTTP system information or a directed UDP query to that printer, then saves it after a successful status exchange. Manual serial entry remains available if discovery is blocked. The SDK’s factory access-code default is `123456` if unchanged. Use **Test Connection** before saving; a discovered serial is filled into the optional field for saving. Saving with the field blank also lets the background poller discover and persist it automatically. No separate MQTT broker configuration is required.
- Requires outbound access to the printer’s MQTT port **1883** and camera port **8080**. Automatic serial discovery additionally uses the configured HTTP address and, if needed, directed UDP port **52700**; it does not broadcast across the network. No cloud login or firmware replacement is required for the LAN integration.
- Plate previews are retrieved through the LAN MQTT thumbnail command and displayed in PLATE mode and beside the live camera. Images are cached, with retries when a preview is temporarily unavailable.
- Dashboard uploads accept `.gcode` files and use authenticated, 1 MiB chunked HTTP transfers into local storage. Upload-only and **Print immediately** are supported; immediate printing verifies the printer is idle and enables automatic bed leveling. Prepare the printer’s filament beforehand; a separate Canvas tray-mapping selector is not included.
- The **Files** button lists local G-code files with previews and Print/Reprint and Delete actions. Deletion requires an idle printer and is confirmed by listing the files again. Stock firmware does not expose file downloads, so Download is omitted. Slicer print targets are not yet exposed for this printer type. This integration uses the Carbon **2** protocol, not the original Centauri Carbon protocol.
- Protocol implementation follows [Elegoo’s CC2 SDK](https://github.com/ELEGOO-3D/elegoo-link/tree/main/src/lan/adapters/elegoo_fdm_cc2). Built-in camera behavior is described in the [CC2 protocol observations](https://github.com/danielcherubini/elegoo-homeassistant/blob/main/docs/CC2_PROTOCOL.md). Physical-printer validation is still needed; firmware differences may affect behavior.

## Quick start

```bash
docker run -d \
  --name printwatcher \
  -p 8080:8080 \
  -v printwatcher-data:/data \
  ghcr.io/jbat66/printwatcher:latest
```

Open `http://<docker host IP>:8080` — first run prompts you to create a login. Once in, click the settings gear and add your first printer. Use the printer’s URL and its API key or PrusaLink username and password.

### Test builds

To follow experimental builds in Unraid, set **Repository** to:

```text
ghcr.io/jbat66/printwatcher:test
```

Buddy camera restart and automatic token renewal are available in published stable releases starting with **v2026.12.16.8**. Use `:latest` for these features. The earlier `:test` image may still contain the temporary testing button; that button and its bypass are removed from the stable release.

Pushes to `codex/prusa-camera-restart-test` run the browser and Go race tests, build and smoke-test a container, and publish `:test` plus the exact app version. Test releases are GitHub prereleases; `:latest` continues to track the stable release. Use Unraid’s **Check for Updates** and update the container to install a newer test build.

Each completed test change needs a new date-based `VERSION` and matching annotated tag. Start the tag annotation with `Test release:` and push the branch and tag atomically so the workflow can verify them together. See [test release instructions](.github/TEST_RELEASES.md).

### Compact dashboard

Use **Compact view** in the header for small screens: each printer shows its name, status, remaining time, ETA, progress, and next filament-change timing when available. Cards use one column on phones and multiple columns on wider screens. Idle and offline cards are shorter. Pending alerts retain the bright orange background and acknowledgement controls. **Hide**, beside each printer name, hides that printer and stops polling; restore it in its printer settings. Use **Normal view** to return to full printer cards. The selection is remembered in each browser/device; Compact does not load camera streams or thumbnails.

### Settings navigation

Starting with **v2026.12.17.7**, stable PrintWatcher provides settings as a full page with a sidebar and **Dashboard > Settings** breadcrumb. It retains the dashboard gear and all current settings, with full-page editors, named breadcrumbs, grouped cards, and switches. The logo and name also return to the dashboard. No newer PrintSpy settings or account dropdown are added.

In Unraid, use `ghcr.io/jbat66/printwatcher:latest` and update the container. Users switching from `:testmenu` can keep their existing appdata and settings. Camera viewing pauses while settings is open and resumes on return; successful saves briefly show **Saved ✓** on the button. General settings also offers an option to hide unreachable printer cards without stopping polling. See the [settings guide](docs/settings-menu-test.md).

### Per-printer notification Events

Global Settings → Notifications → Events remain the default for all printers. In an individual printer editor, enable **Override Global Notification settings** to customize its Events only: enabled events, checkpoint percentages (1–100%), titles, messages, sounds, images, checkpoint delays, and high priority. The first override starts from current global values. Turning the switch off restores global inheritance while retaining the saved printer overrides. Pushover user key and app token stay global; browser alert sounds are unchanged. YAML backups include these overrides.

### Saving individual settings

Saving an individual printer, smart plug, camera, or slicer print target keeps its editor open and briefly changes the Save button to **Saved ✓**. New items become saved items in place, so saving again updates the same item. There is no separate “Saved.” message below the button. Slicer targets still show their generated connection details so you can copy them. Cancel returns to the parent list without saving further edits; it does not undo changes already saved.

### Docker Compose

```yaml
services:
  printwatcher:
    image: ghcr.io/jbat66/printwatcher:latest
    ports:
      - "8080:8080"
    volumes:
      - printwatcher-data:/data
    restart: unless-stopped

volumes:
  printwatcher-data:
```

### Unraid

The container template is [UNRAID/printwatcher.xml](UNRAID/printwatcher.xml). It uses `ghcr.io/jbat66/printwatcher:latest`, maps host port `8086` to container port `8080`, and stores data under `/mnt/user/appdata/printwatcher`. The template icon and update URL point to this repository. HTTP and RTSP cameras require outbound connectivity from the container; no additional incoming camera port is needed.

The Build and Publish workflow tests and publishes to GitHub Container Registry using the built-in `GITHUB_TOKEN`, matching Prusa-Print-Monitor. Every release uses `vYYYY.MM.DD.I`, where the date is in America/Denver and `I` starts at 1 each day. Update `VERSION` for each logical change, commit it with the changes, and push a matching annotated Git tag. Tag pushes publish `latest`, the exact versioned image, and a GitHub release. Pushes to `main` run CI; manual publishing is also available. No Docker Hub account or extra registry secrets are required. The package must be public for Unraid to pull it without signing in; check the package settings after its first publication.

## Configuration

All printer management is done through the web UI — open the settings page to add, edit, reorder, and remove printers. No config files needed.

### Login

First run redirects to a setup page to create the first account. Add or remove additional users from Settings → Users. No roles or permission tiers — every account has full access.

### Smart plugs

OctoPrint printers with the Tasmota or PSU Control plugin installed get power control automatically — nothing to configure. For everything else (PrusaLink or an OctoPrint printer without the plugin), add a Tasmota device directly under Settings → Smart Plugs and assign it to a printer. Plugs are managed independently of printers, so deleting a printer unassigns its plug instead of deleting it.

Each plug can use either connection mode:
- **Direct HTTP** (default) — polled over the network on each printer's own poll interval, no extra setup
- **MQTT** — push-based via a broker instead of polling; configure the broker under Settings → MQTT Broker (host:port, optional TLS/username/password), then set the plug's mode to MQTT and enter its Tasmota topic

Both modes can be mixed freely across plugs.

### Cameras

Enter an HTTP camera base URL such as `http://192.168.1.50` for cameras exposing `/snapshot` and `/stream`, or a complete RTSP URL such as `rtsp://user:password@192.168.1.50:554/stream1`. URL-encode special characters in credentials. RTSP uses TCP and is decoded on the server to JPEG snapshots and browser-compatible MJPEG live video (up to 1280 pixels wide at 5 fps). Notification image attachments also support RTSP.

The Docker image includes FFmpeg. For native installations, install FFmpeg and ensure `ffmpeg` is on the server process PATH. Unreachable streams time out; up to eight RTSP decoders can run concurrently across live views and snapshots. Configure RTSP camera orientation and image quality in its own web interface; the in-app camera controls apply to compatible HTTP cameras only. LAN camera addresses are supported; loopback, link-local and multicast addresses are blocked.

Any printer type can get a webcam feed by assigning an HTTP camera or RTSP stream under Settings → Cameras — useful for PrusaLink, which has no webcam support of its own. Assigning a camera overrides whatever webcam a printer's own plugin would otherwise show. Cameras are managed independently of printers, so deleting a printer unassigns its camera instead of deleting it.

### Connection diagnostics

Use **Diagnostics** at the far right of a printer card to show compact connection information to its left. While enabled, PrintWatcher continuously pings the printer and any separate camera host, roughly once per second, updating the average and low–high range after each batch of ten attempts. For example: `Printer: 20 ms avg · 18–22 ms | Camera: 12 ms avg · 10–15 ms`. Failed attempts appear separately as `2/10 lost`; latency uses successful replies only. A camera using the printer’s hostname shows `Camera: Same host` without duplicate tests. The latest completed batch stays visible while the next runs. Turning Diagnostics off, leaving the page, or removing the printer stops testing. Each browser controls its own toggles, including in Zoom mode. Pings originate from the PrintWatcher server/container and measure ICMP reachability, not printer API or camera-feed health; devices that block ICMP can work normally while showing no ping replies. Docker includes the ping utility, and native installations need `ping` available on PATH with permission to send ICMP. Diagnostics shows permission or availability errors if ping cannot run.

### Camera viewing and recovery

Use **Zoom** beside a printer’s History button to fill the screen with its complete card. The full-width camera appears above the printer information, with camera modes, printer controls, and status retained. The app header and other printers are hidden. **Unzoom** or Escape returns to the dashboard. Native fullscreen is requested where supported, with a browser-filling fallback. Files and History dialogs remain available while zoomed.

Use **Full screen** to the left of Upload to display the entire dashboard fullscreen; click **Exit full screen** or press Escape to return. The button is hidden in browsers without a supported fullscreen API.

LIVE cameras are monitored for complete JPEG frames. The app requests a binary stream with an explicit framing header to avoid native multipart handling in iPhone browsers; direct image clients still receive standard MJPEG. If no frame arrives for 15 seconds, PrintWatcher reconnects that camera automatically, preserving its card, Zoom, or enlarged-camera view. A small **Reconnecting camera…** overlay appears while retrying; retries back off from 2 seconds to a maximum of 30 seconds. Identical images still count as arriving frames, so a motionless scene does not trigger recovery. Live connections pause when the browser tab is hidden and restart when it becomes visible again, including after returning from phone sleep. Debug logging records server-side stream failures and stalls; browser developer tools also show retry reasons. The U1 additionally checks that its snapshot file is fresh. Other cameras that actively transmit an old image cannot be distinguished from a stationary scene through frame arrival alone.

On desktop, click a LIVE camera to enlarge it. A single line reads “Time Remaining for [printer name]” above the unchanged large time value, with Return to dashboard and sound controls sharing one row below. Click again, press Escape, or use Return to dashboard to restore the normal view. Enter or Space also toggles a keyboard-selected camera.

On a phone or tablet, tap the LIVE video for a video-only landscape view, then tap again to return. The app requests native fullscreen and landscape orientation when supported. If the browser blocks either feature, a rotated landscape view fills the available browser viewport; browser bars may remain visible. An always-visible Remaining overlay is centered at the bottom of the mobile video; it uses white text on a translucent black background and rotates with the landscape view. Tap anywhere, including the overlay, to return.

### Browser alerts

Browser sounds are independent of global and per-printer Pushover Events settings. Completion sounds follow an observed print finishing: either an explicit FINISHED job state, or progress reaching a displayed 100% followed by idle when the printer clears its job. Zero remaining time or an ordinary printing-to-idle transition alone does not trigger completion.

In each printer's configuration, choose **Select Notification Sound** below the thermal temperature limits. Under it, **Notification Sound Limit** sets the maximum number of plays per alert on each viewing device. The default, **0**, repeats without a limit; **1** plays once. Reaching the limit stops audio but leaves **Acknowledge Alert** visible until acknowledged. Each new alert starts a fresh count. Choose None to disable browser alerts for that printer. The bundled choices are Alarm Sound Effect, Clock Chimes, Cuckoo, and Red Alert; Docker includes the MP3s in `/usr/local/share/printwatcher/web/sounds`.

Click **Enable sounds** in the top bar on each viewing device to unlock browser audio. The first successful status establishes a baseline. Subsequent errors/attention conditions, paused prints (including AI-triggered and manual pauses), reported filament-change requests, and confirmed print completion trigger the printer's sound, repeating every 60 seconds until the configured sound limit is reached or **Acknowledge Alert** is clicked. Reaching the limit leaves the alert pending until acknowledged. A pending alert highlights the printer card with a bright orange background and thick matching border in normal and Zoom modes, even while muted or after the printer resumes; acknowledging it restores the normal card background. Normal printing, resuming, cancellation, and returning to Idle do not start alerts. Acknowledging a paused-print alert silences it until another alert condition occurs; repeated reports of the same pause do not rearm it. Completion requires a reported FINISHED job state. Each printer has independent **Mute/Unmute** controls beside History; muting suppresses that printer's audio without acknowledging its alert. Each browser keeps its own mute/pending state; reloading establishes a new baseline. Keep the dashboard open and the device awake, since browsers can suspend background audio. Pushover settings continue to work independently.

### Dashboard uploads

The top **Upload** menu includes PrusaLink and U1/Klipper printers, grouped by model. PrusaLink accepts `.gcode` and `.bgcode` on USB/removable storage; U1/Klipper accepts `.gcode` in Moonraker's `gcodes` storage. Both support upload-only or **Print immediately**. File types are checked before transfer and again by the server.

### Slicer print targets

Create a target under Settings → Slicer print targets, pinned to a PrusaLink or Snapmaker U1/Klipper printer. PrusaLink targets accept `.gcode` and `.bgcode` and upload to USB/removable storage; U1/Klipper targets accept `.gcode` only and upload to Moonraker’s `gcodes` storage. Unsupported file types are rejected before staging. In PrusaSlicer or OrcaSlicer, add a physical printer using the **PrusaLink** host type for either printer platform (PrintWatcher translates the upload to the destination printer’s API) and set:

- **Host:** the URL shown on the target, `http://<printwatcher-host>:<port>/ingest/<label>` (the target's label or numeric id both work)
- **API key / password:** the target's own API key, sent by the slicer as the `X-Api-Key` header. It is separate from your login and from the status API key, and this endpoint does not use the login session.

"Upload" stages the file and relays it to the printer as soon as it is online; "Upload and Print" also powers the printer on first if needed and then starts the print. A wrong key returns `401` and an unknown label or id returns `404`. Staged files are kept under `PRINTWATCHER_DATA_DIR/ingest/` until they have been relayed.

### Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PRINTWATCHER_PORT` | `8080` | HTTP server port |
| `PRINTWATCHER_DATA_DIR` | `/data` | Data directory: the SQLite database (`printwatcher.db`) plus `ingest/<job id>/` staging folders for slicer uploads that haven't been relayed to a printer yet. Mount it on persistent storage with room for a few uploaded print files. |

## Getting your OctoPrint API key

1. Open your OctoPrint web interface
2. Go to **Settings** (wrench icon) → **API**
3. Copy the **Global API Key**, or create a new one under **Application Keys**

## Tech stack

- **Go** backend — single binary, low resource usage
- **SQLite** — no external database needed
- **Vanilla HTML/CSS/JS** frontend — no build step, no framework
- **Docker** — amd64 container

## Building from source

```bash
# Requires Go 1.26+ and CGO (for SQLite)
make build

# Or with Docker
make docker
```

## Contributing

PrintWatcher is in early development. If you'd like to contribute:

- Open an issue to discuss before submitting large changes
- Bug reports with `docker logs` output are especially helpful

## License

AGPL-3.0 — see [LICENSE](LICENSE) for details.
