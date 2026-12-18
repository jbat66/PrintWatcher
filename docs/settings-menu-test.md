# Settings navigation

These settings changes are included in stable **v2026.12.17.7** and later. In Unraid, set Repository to `ghcr.io/jbat66/printwatcher:latest` and update the container. Keep the same appdata directory to retain settings and credentials when switching from `:testmenu`.

The changes were tested on `codex/testmenu`, with an initial annotated Git tag named `testmenu` and matching date-based version tags. The `:testmenu` image remains a separate preview channel; use `:latest` for stable updates.

Open Settings with the existing dashboard gear. The breadcrumb **Dashboard > Settings** links back to the dashboard. Browser Back/Forward and direct links such as `#/settings/notifications` work.

The sidebar groups only existing PrintWatcher settings:

- **Printers:** printer list, ordering, maintenance, and Add/Edit pages.
- **Plugs & Cameras:** Tasmota plugs, HTTP/RTSP cameras, and slicer print targets.
- **General:** existing global polling, snapshots, history, power, thermal, and debug settings.
- **Notifications:** existing Pushover settings, custom messages, checkpoints, and delays.
- **Integrations:** MQTT broker/state publishing and dashboard status API.
- **Account & Backup:** password, users, and YAML export/import.

Existing per-printer notification sounds and limits, camera restart credentials, supported printer types, and all other settings remain in their corresponding edit pages. Switching sidebar sections keeps unsaved form values. Save uses the same APIs; returning to the dashboard does not save unsaved edits.

No PrintSpy account dropdown, extra settings, or newer features were imported. The settings shell is based on the section structure in [PrintSpy](https://github.com/ccmpbll/printspy/blob/main/web/settings.js). The live reference required authentication, so its public source was used for the initial comparison; the logged-in live screens were inspected for the subsequent styling update.

The testmenu publishing workflow publishes only `:testmenu` and the exact version, and creates a GitHub prerelease. It does not move stable `:latest` or the separate camera-test `:test` image. The initial Git `testmenu` tag stays fixed; future preview image updates use fresh version tags.

## Hide unreachable printer cards

Under General, **Hide Printer Card when a printer is unreachable** defaults to off. When enabled, cards in `offline` or `disconnected` state (including printers without an initial status) disappear. Polling and printer configuration are unchanged; live status updates restore a card when it reconnects. An individually hidden printer always stays hidden and is not polled, regardless of this global option. Turning the global option off restores the normal individual visibility rules. The option is saved in settings and included in YAML backups.

## Updated settings appearance

Starting with v2026.12.17.3, all settings use PrintSpy-style grouped cards, rounded controls, pill navigation, and native checkbox switches. Printer type and smart-plug connection mode use segmented buttons backed by the original select fields. Existing options, validation, saved values, and API handlers are retained.

Add/Edit printer, camera, plug, and slicer target are full settings pages rather than popups. Their breadcrumbs identify the edited item, for example **Settings > Printers > Core One +**, and link back to the relevant list. Direct links and browser history work for each editor. Save keeps the individual editor open and briefly shows **Saved ✓** on the button. New items become editable saved items in place, so another Save updates them rather than creating duplicates. Cancel returns to the parent list without saving further edits. New slicer-target credentials still remain visible after creation so they can be copied, as before.

The PrintWatcher logo and name link to `#/`, returning to the main dashboard from settings or an editor. The gear remains the settings entry point; no account dropdown or newer PrintSpy settings were added.

## Camera viewing while in settings

Dashboard LIVE streams and their reconnect timers are paused before settings requests begin. SNAP/PLATE refreshes also pause, including image requests from dashboard card rebuilds while settings is open. Returning through the breadcrumb, brand link, or browser history resumes viewing in each printer’s saved LIVE/SNAP/PLATE mode, with an immediate refresh. Printer polling, status updates, and alert sounds continue. This pause affects browser viewing only, not printer-side cameras or notification snapshots.

## Save confirmation

Settings forms that remain on screen show **Saved ✓** directly on the clicked Save button for about 1.6 seconds after the server accepts the change, then restore its normal label. There is no separate Saved text below the button. Rejected or failed saves do not show the check mark. MQTT Save and test confirms the save separately from the existing connection-test result.
