# Windows 11 + After Effects 2025 Smoke Checklist

Concise 6-step manual verification checklist for the M1 `Pulse — After Effects` vertical slice on Windows 11 with Adobe After Effects 2025 (v25.x).

## 1. Build and deploy the CEP bundle

From the repository root in PowerShell:

```powershell
pnpm build
powershell -ExecutionPolicy Bypass -File .\apps\pulse-ae\scripts\dev-deploy-win.ps1 -EnableDebugMode
```

- Pass `-Symlink` instead of copying if Windows Developer Mode is enabled (or running elevated).
- Confirm `%APPDATA%\Adobe\CEP\extensions\com.pulse.ae\CSXS\manifest.xml` exists.
- `-EnableDebugMode` only writes `PlayerDebugMode = "1"` (`REG_SZ`) under `HKCU:\Software\Adobe\CSXS.11` and `HKCU:\Software\Adobe\CSXS.12`.

## 2. Open After Effects 2025 and launch the panel

- Restart After Effects 2025 if it was already open.
- Verify **Edit → Preferences → Scripting & Expressions → Allow Scripts to Write Files and Access Network** is enabled.
- Open **Window → Extensions → Pulse — After Effects**.
- Confirm the panel loads cleanly, transitions to listening on loopback, and reports no startup errors.

## 3. Pair an MCP client once

- In the Pulse panel's **Security** tab (**Pair New Client**), enter a client ID (for example `claude-code`) and click **Start Pairing**.
- Verify the UI displays the 6-digit **Pairing PIN**, the `pulse-pair-v1.*` pairing key (with **Copy**), and the live expiration TTL countdown.
- On a single Windows 11 user account in M1, both the AE CEP panel and `@pulse/ae-mcp` share `%LOCALAPPDATA%\Pulse\secrets` via `WindowsDpapiSecretStore`, so clicking **Start Pairing** immediately persists the DPAPI-encrypted secret for `claude-code` (no separate redemption command is needed yet; the standalone `pulse pair` CLI for cross-account or automated setup lands in M3).
- Configure your MCP client to launch `pulse-ae-mcp` over stdio (for example `node apps/pulse-ae/mcp-server/dist/cli.js --client-id claude-code`) and confirm `ae_health_check` succeeds with `ok: true` and `scriptingWriteFilesEnabled: true`.

## 4. Rescan real installed plugins

- Click **Rescan** in the Effects list inside the Pulse panel (or call `ae_list_effects`).
- Confirm both built-in Adobe effects and any installed third-party plugins (such as Sapphire / `S_Glow`, Trapcode, etc.) appear with their real `matchName`, `displayName`, and `isThirdParty` flags.

## 5. Run AI comp creation and visual frame capture

From the paired MCP client, run a full read → mutate → vision pass:

1. `ae_create_comp` (for example `Pulse Smoke`, 1920×1080, 30 fps, 5 s).
2. `ae_add_layer` (add a text or solid layer).
3. `ae_apply_effect` (apply a discovered built-in or third-party effect by `matchName`).
4. `ae_set_property` (set a value, keyframes with easing, or an expression such as opacity fade).
5. `ae_capture_frame` (capture a PNG preview at `scale: 0.5`).

- Confirm `ae_capture_frame` returns a visible rendered PNG image block matching the active comp and that no stray `pulse-ae-frame-*.png` files remain in `%TEMP%`.
- Confirm the panel **Action Log** shows a `success` entry for each tool call attributed to the paired `clientId`.

## 6. Verify single `Ctrl+Z` atomic Undo

- Each mutating RPC call runs inside `app.beginUndoGroup("Pulse: <method>")` / `app.endUndoGroup()`.
- Focus After Effects 2025 after running a multi-value mutation such as `ae_set_property` (keyframes + expression) and press **`Ctrl+Z` once**.
- Confirm the entire RPC mutation reverts in a single atomic Undo step (and verify clicking **Undo** inside the expanded mutation entry in the **Activity Log** / calling `ae_undo_last` behaves identically).
