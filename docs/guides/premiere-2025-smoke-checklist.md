# Windows 11 + Premiere Pro 2025 Smoke Checklist

Concise 6-step manual verification checklist for the M2 `Pulse — Premiere Pro` CEP 12 panel and bridge on Windows 11 with Adobe Premiere Pro 2025 (v25.x).

## 1. Build and deploy the CEP bundle

From the repository root in PowerShell:

```powershell
pnpm build
powershell -ExecutionPolicy Bypass -File .\apps\pulse-premiere\scripts\dev-deploy-win.ps1 -EnableDebugMode -SkipBuild
```

- Omit `-SkipBuild` if you want the script to build `@pulse/premiere-cep-plugin` automatically before deploying.
- Pass `-Symlink` instead of copying if Windows Developer Mode is enabled (or running elevated).
- Confirm `%APPDATA%\Adobe\CEP\extensions\com.pulse.premiere\CSXS\manifest.xml`, `panel-runtime.cjs`, and `host\pulse-premiere-host.jsx` all exist.
- `-EnableDebugMode` only writes `PlayerDebugMode = "1"` (`REG_SZ`) under `HKCU:\Software\Adobe\CSXS.11` and `HKCU:\Software\Adobe\CSXS.12`.

## 2. Open Premiere Pro 2025 and launch the panel

- Restart Adobe Premiere Pro 2025 if it was already open.
- Open a project with an active sequence (for example 1920×1080, 30 fps).
- Open **Window → Extensions → Pulse — Premiere Pro**.
- Confirm the panel loads cleanly on the `#0f0f10` graphite canvas, listens on `127.0.0.1:19421` (`:19421 · 0 live`), and reports no startup errors.

## 3. Pair an MCP client once

- In the Pulse panel's **Security** tab (**Pair New Client**), enter a client ID (for example `claude-code`) and click **Start Pairing**.
- Verify the UI displays the 6-digit **Pairing PIN**, the `pulse-pair-v1.*` pairing key (with **Copy**), and the live expiration TTL countdown.
- On a single Windows 11 user account, both the Premiere Pro CEP panel and `@pulse/premiere-mcp` share `%LOCALAPPDATA%\Pulse\secrets` via `WindowsDpapiSecretStore`, so clicking **Start Pairing** immediately persists the DPAPI-encrypted secret for `claude-code`.
- Confirm `premiere.health_check` succeeds with `ok: true`, `qeEnabled: true`, `hasActiveProject: true`, and a non-null `activeSequenceId`.

## 4. Run a read → checkpoint → timeline edit → frame capture pass

From the paired client, exercise the core timeline pipeline:

1. `premiere.get_project_state` and `premiere.get_timeline_state` (record `undoStackIndex`).
2. `premiere.checkpoint_sequence` (`action: "create"`, `label: "pre-smoke"`).
3. `premiere.place_clips` or `premiere.edit_clips` (trim / move a clip on `V1`).
4. `premiere.set_clip_motion` (set Position, Scale, or Opacity).
5. `premiere.capture_frame` (capture a PNG preview at the active playhead or a target timestamp).

- Confirm `premiere.capture_frame` returns a visible rendered opaque PNG matching the active sequence and that no stray `pulseframe_*.png` files remain in `%TEMP%`.
- Confirm the panel **Activity Log** records a `success` entry for each call attributed to `claude-code`.

## 5. Verify Confirm Mode and guarded Undo

- Toggle **Confirm Mode** on in the **Security** tab and dispatch a mutating RPC (`premiere.manage_markers` with `action: "add"`).
- Verify the panel displays the approval banner and supports **Approve**, **Approve All (5m)**, and **Reject**.
- Click **Undo** inside an expanded mutation entry in the **Activity Log** (or call `premiere.checkpoint_sequence` with `action: "undo"`, `steps: 1`, and the current `expectedUndoStackIndex`) and verify the last edit reverts safely.

## 6. Verify captions and Adobe Media Encoder export queue

- Run `premiere.create_caption_track` with a valid `.srt` file and confirm the caption track appears on the active sequence.
- Run `premiere.export_sequence` with an absolute `.epr` preset path and confirm the render job queues cleanly in Adobe Media Encoder.
