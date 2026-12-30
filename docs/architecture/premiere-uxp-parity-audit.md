# Adobe Premiere Pro 25.6+ UXP API Parity Audit (Phase 0)

**Issue:** [#7 — PremiereUxpHostAdapter for Adobe Premiere Pro 2025+ (Parallel Runtime Alongside CEP 12)](https://github.com/wanngxuanji/Pulse/issues/7)  
**Scope:** All **23** `PREMIERE_METHODS` defined in [`packages/protocol/src/premiere.ts`](../../packages/protocol/src/premiere.ts)  
**Target UXP Host:** Adobe Premiere Pro `>= 25.6.0` (`require("premierepro")`, Manifest v5)  
**Fallback Runtime:** CEP 12 (`apps/pulse-premiere/cep-plugin`, default `--runtime cep`)

---

## 1. Parity Summary

| Status          | Count  | Methods                                                                                                                                                                                                                                                              |
| :-------------- | :----: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Supported**   | **14** | `health_check`, `get_project_state`, `get_timeline_state`, `get_live_context`, `get_edit_context`, `checkpoint_sequence`, `import_media`, `create_sequence`, `manage_tracks`, `place_clips`, `edit_clips`, `manage_markers`, `inspect_clip_effects`, `batch_execute` |
| **Partial**     | **6**  | `list_installed_assets`, `set_clip_motion`, `apply_effect_or_transition`, `razor_timeline`, `export_sequence`, `capture_frame`                                                                                                                                       |
| **Unsupported** | **3**  | `place_mogrt`, `create_caption_track`, `capture_clip`                                                                                                                                                                                                                |
| **Total**       | **23** | 100% of `PREMIERE_METHODS` mapped with explicit runtime semantics                                                                                                                                                                                                    |

**Zero silent stubs policy:** Whenever a method (or a specific sub-operation inside a partial method) is unavailable on Premiere Pro `25.6` UXP or absent on a specific host build, `PremiereUxpHostAdapter` throws `PulseError("ERR_UNSUPPORTED", ...)` explaining the exact UXP API gap and instructing the caller to switch to CEP 12 (`pulse setup --runtime cep`).

---

## 2. Atomic Undo & Locking Model (`supportsAtomicUndoGroup: true`)

Unlike CEP 12 / ExtendScript (where each host mutation appends its own undo step and QE DOM calls cannot be grouped), Premiere Pro `25.6+` UXP provides native transactional execution:

```ts
await project.lockedAccess(async () => {
  await project.executeTransaction((compoundAction) => {
    compoundAction.addAction(actionA);
    compoundAction.addAction(actionB);
  }, "Pulse: batch_execute");
});
```

- **Exclusive host lock:** `project.lockedAccess(...)` serializes mutations against UI edits and prevents race conditions with the Premiere main thread.
- **Single `Ctrl+Z` undo entry:** `project.executeTransaction(callback, undoLabel)` groups every `Action` added via `compoundAction.addAction(...)` into one atomic undo record.
- **Fail-closed rollback:** If any step inside `premiere.batch_execute` throws (validation failure, invalid `$steps[i].*` reference, or host rejection), the callback throws before commit so zero partial actions are applied.
- **Capability reporting:** `PremiereUxpHostAdapter.getCapabilities()` reports `adapterKind: "uxp"`, `supportsAtomicUndoGroup: true`, `supportsSequenceSnapshot: true`, and dynamically probes `canEnumerateInstalledEffects` and `canCaptureFrame` from the live `PremiereUxpApi` object.

---

## 3. Complete 23-Method Parity Matrix

### 3.1 Supported Methods (`14`)

|  #  | Method                          | Tier                     | Premiere Pro 25.6+ UXP API Surface                                                                                                                                                                                                                       | Transaction / Notes                                                                                                                                                 |
| :-: | :------------------------------ | :----------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
|  1  | `premiere.health_check`         | `read`                   | `Project.getActiveProject()`, `project.getActiveSequence()`, `appVersion` from UXP host metadata                                                                                                                                                         | Read-only. Reports `qeEnabled: false` (UXP does not use legacy QE DOM), active project/sequence status, and `ok: true`.                                             |
|  2  | `premiere.get_project_state`    | `read`                   | `Project.getActiveProject()`, `project.getRootItem()`, `project.getSequences()`, `ProjectItem` tree walk (`getItems()`, `getMediaPath()`)                                                                                                                | Read-only. Respects `maxItems` and `includeBins`.                                                                                                                   |
|  3  | `premiere.get_timeline_state`   | `read`                   | `Sequence` (`getVideoTracks()`, `getAudioTracks()`, `getPlayerPosition()`, `getFrameSize()`, `getTimebase()`), `TickTime`, `Track.getTrackItems()`, `Markers.getMarkers(sequence)`, `ComponentChain`                                                     | Read-only. Serializes ticks as non-negative integer strings (`TICKS_RE`).                                                                                           |
|  4  | `premiere.get_live_context`     | `read`                   | `Project.getActiveProject()`, `project.getActiveSequence()`, `sequence.getPlayerPosition()`, `sequence.getSelection()`, `TickTime`                                                                                                                       | Read-only. Used by `UxpPanelClient` adaptive polling to emit `pulse.live_context_updated` notifications through `PulseUxpBridge`.                                   |
|  5  | `premiere.get_edit_context`     | `read`                   | Combines `get_live_context` + playhead window clip scan (`windowSec`) + `ComponentChain` / `ComponentParam` inspection for up to `maxSelectedInspect` selected clips                                                                                     | Read-only. Single compound RPC reducing agent round trips.                                                                                                          |
|  6  | `premiere.checkpoint_sequence`  | `mutate`                 | `action: "create"`: `sequence.createCloneAction()` + optional `_Pulse_Backups` bin move & retention pruning inside `project.lockedAccess` + `project.executeTransaction`.<br>`action: "undo"`: guarded host undo verification (`expectedUndoStackIndex`) | Atomic transaction for checkpoint creation; fails closed when `expectedUndoStackIndex` mismatches.                                                                  |
|  7  | `premiere.import_media`         | `mutate`                 | `project.importFiles(files, suppressUI, targetBin, importAsNumberedStills)` inside `project.lockedAccess`                                                                                                                                                | Rejects `.ass`/`.ssa` at schema validation (same contract as CEP 12).                                                                                               |
|  8  | `premiere.create_sequence`      | `mutate`                 | `mode: "preset"`: `project.createSequenceFromPreset(...)`; `mode: "from_clips"`: `project.createSequenceFromMedia(...)`; `mode: "clone"`: `sequence.createCloneAction()` (+ optional clear clips)                                                        | Wrapped in `project.lockedAccess` + `project.executeTransaction`.                                                                                                   |
|  9  | `premiere.manage_tracks`        | `mutate` / `destructive` | `SequenceEditor.getEditor(sequence)` (`createAddTracksAction`, `createRemoveTracksAction`) and `Track.createSetMutedAction` / `createSetLockedAction`                                                                                                    | Wrapped in `project.lockedAccess` + `project.executeTransaction`. `action: "delete"` requires `destructive` tier.                                                   |
| 10  | `premiere.place_clips`          | `mutate`                 | `SequenceEditor.getEditor(sequence)` (`createOverwriteItemAction` / `createInsertProjectItemAction`), `TickTime.createWithSeconds(...)`, source in/out trimming, optional linked-audio cleanup                                                           | All up-to-100 clip placements grouped in one `executeTransaction`.                                                                                                  |
| 11  | `premiere.edit_clips`           | `mutate` / `destructive` | `TrackItem` actions (`createSetStartAction`, `createSetEndAction`, `createSetInPointAction`, `createSetOutPointAction`, `createSetDisabledAction`) and `SequenceEditor.createRemoveItemsAction`                                                          | Wrapped in `project.lockedAccess` + `project.executeTransaction`. `action: "remove"` requires `destructive` tier.                                                   |
| 12  | `premiere.manage_markers`       | `read` / `mutate`        | `Markers.getMarkers(sequence)` (`getMarkers()`, `createAddMarkerAction`, `createRemoveMarkerAction`, marker field update actions)                                                                                                                        | `list` is read-only; `add`/`update`/`delete` execute inside `project.lockedAccess` + `project.executeTransaction`.                                                  |
| 13  | `premiere.inspect_clip_effects` | `read`                   | `TrackItem.getComponentChain()` -> `Component` (`getDisplayName()`, `getMatchName()`, `getParamList()`) -> `ComponentParam` (`getValue()`, `isTimeVarying()`)                                                                                            | Read-only. Enumerates built-in (`Motion`, `Opacity`, `Volume`) and applied filter parameters.                                                                       |
| 14  | `premiere.batch_execute`        | `mutate` / `destructive` | Executes all mutating sub-steps inside **one** `project.lockedAccess` + `project.executeTransaction` block with `$steps[i].<path>` / `$<id>.<path>` resolution                                                                                           | Blocks `__proto__`/`prototype`/`constructor` traversal and `$...` indirection on `step.params.action`. Optional `autoCheckpoint` runs before the batch transaction. |

### 3.2 Partial Methods (`6`)

|  #  | Method                                | Tier                     | What Works on Premiere Pro 25.6+ UXP                                                                                                                                                                                                                                       | Gap & `ERR_UNSUPPORTED` / Fallback Behavior                                                                                                                                                                                                                                                |
| :-: | :------------------------------------ | :----------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 15  | `premiere.list_installed_assets`      | `read`                   | `VideoFilterFactory.getDisplayNames()` / match names + `TransitionFactory.getVideoTransitionDisplayNames()` merged in `PulseUxpBridge` with Node.js filesystem scans (`scanLocalPremiereAssets`) for `.mogrt`, `.cube`/`.look` LUTs, and `.epr` presets.                   | UXP `25.6` sandbox cannot traverse arbitrary OS folders directly and may omit legacy audio-only QE lists. Sidecar bridge supplies filesystem assets; if neither UXP factories nor filesystem scan are available, returns warnings or `ERR_UNSUPPORTED` for missing audio-only enumeration. |
| 16  | `premiere.set_clip_motion`            | `mutate`                 | `ComponentChain` + `ComponentParam` updates for `Motion` (`Position`, `Scale`, `Scale Width`, `Uniform Scale`, `Rotation`, `Anchor Point`), `Opacity`, and `Volume` via `createSetValueAction` / `createAddKeyframeAction` inside `executeTransaction`.                    | Host-dependent temporal interpolation curves (`bezier` handles on certain `25.6.x` builds) may fall back to linear keyframes with an explicit warning; if `createAddKeyframeAction` is absent on the host build, throws `PulseError("ERR_UNSUPPORTED", ...)` referencing `--runtime cep`.  |
| 17  | `premiere.apply_effect_or_transition` | `mutate` / `destructive` | Video effects via `VideoFilterFactory.createComponent(matchName)` + `ComponentChain.createAppendComponentAction` / `createRemoveComponentAction`; video transitions via `TransitionFactory.createVideoTransition(matchName)` + `TrackItem.createAddVideoTransitionAction`. | Audio effects/transitions and Lumetri custom `.cube` LUT path injection that rely on undocumented QE DOM hooks are not universally exposed in UXP `25.6`. Unsupported sub-operations fail fast with `PulseError("ERR_UNSUPPORTED", ...)` recommending `--runtime cep`.                     |
| 18  | `premiere.razor_timeline`             | `mutate`                 | Splits clips intersecting `timeSec` via `SequenceEditor` split/razor action (or atomic trim-and-clone clip transaction when exposed by the adapter) inside `executeTransaction`.                                                                                           | If the running `25.6.x` build does not expose programmatic timeline razor/split actions for the requested track type, throws `PulseError("ERR_UNSUPPORTED", ...)` recommending `--runtime cep`.                                                                                            |
| 19  | `premiere.export_sequence`            | `mutate`                 | Queues or runs `.epr` exports via `EncoderManager.getManager().exportSequence(...)` or `Exporter.exportSequence(...)` when exposed on the host build.                                                                                                                      | Direct synchronous export and AME batch-start controls vary across `25.6.x` builds. If neither `EncoderManager` nor `Exporter` is available, throws `PulseError("ERR_UNSUPPORTED", ...)` recommending `--runtime cep`.                                                                     |
| 20  | `premiere.capture_frame`              | `read`                   | Captures a PNG frame at the target time via `Exporter.exportFramePNG(...)` (or `EncoderManager` still-frame export), returning inline `base64` or routing through `PulseUxpBridge`'s `writeVisionHandoffFile` (`transferMode: "file"` + `sha256`).                         | If the host build lacks programmatic PNG frame export in UXP, throws `PulseError("ERR_UNSUPPORTED", ...)` with `--runtime cep` guidance instead of returning blank or placeholder bytes.                                                                                                   |

### 3.3 Unsupported Methods (`3`)

|  #  | Method                          | Tier     | Why Unsupported on Premiere Pro 25.6 UXP                                                                                                                                           | Exact Error & Fallback Contract                                                                                                                                                                                                              |
| :-: | :------------------------------ | :------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 21  | `premiere.place_mogrt`          | `mutate` | Premiere Pro `25.6` UXP does not expose `importMGT`-equivalent MOGRT placement combined with programmatic Essential Graphics text/control property mutation.                       | Throws `PulseError("ERR_UNSUPPORTED", "premiere.place_mogrt is not supported by Premiere Pro 25.6 UXP APIs. Switch to CEP 12 (pulse setup --runtime cep) for MOGRT placement and text control editing.")`.                                   |
| 22  | `premiere.create_caption_track` | `mutate` | Premiere Pro `25.6` UXP does not expose native `.srt` caption-stream creation (`Sequence.createCaptionTrack` equivalent).                                                          | Throws `PulseError("ERR_UNSUPPORTED", "premiere.create_caption_track is not supported by Premiere Pro 25.6 UXP APIs. Switch to CEP 12 (pulse setup --runtime cep) for native caption track creation.")`.                                     |
| 23  | `premiere.capture_clip`         | `read`   | Premiere Pro `25.6` UXP cannot reliably drive synchronous short-range H.264 `.epr` clip exports with work-area/in-out isolation and local FFmpeg QA directly from the UXP sandbox. | Throws `PulseError("ERR_UNSUPPORTED", "premiere.capture_clip is not supported by Premiere Pro 25.6 UXP APIs when direct H.264 preset export is unavailable. Switch to CEP 12 (pulse setup --runtime cep) for clip capture and motion QA.")`. |

---

## 4. UXP Sandbox Constraints & Sidecar Bridge Architecture

Premiere Pro's UXP V8 sandbox enforces restrictions that make a local Node.js sidecar bridge (`PulseUxpBridge`) mandatory:

1. **No inbound server sockets:** UXP cannot bind `ws.Server` on `127.0.0.1:19421`; it only opens outbound browser-standard `WebSocket` connections allowlisted in `manifest.json` (`ws://127.0.0.1`).
2. **No OS subprocesses:** UXP cannot invoke `powershell.exe` (Windows DPAPI), `/usr/bin/security` (macOS Keychain), `ffmpeg`, or `ffprobe`.
3. **Restricted filesystem access:** UXP cannot scan system-wide Premiere directories (`Motion Graphics Templates`, `Lumetri LUTs`, `.epr` presets) without interactive pickers.

`PulseUxpBridge` (`pulse uxp-bridge`) runs locally in Node.js, reuses `PulsePanelServer` on `127.0.0.1:19421` (DPAPI/Keychain `SecretStore`, HKDF-SHA256 + AES-256-GCM, `ReplayGuard`, Approval Gate, Action Log, `vision-handoff`, and `scanLocalPremiereAssets`), and accepts **one** mutually authenticated HMAC-SHA256 UXP panel WebSocket on `127.0.0.1:19423` using a per-run `0o600` session file (`uxp-bridge-session.json`).

---

## 5. Host Prerequisites

| Requirement                      | Minimum Version        | Notes                                                                                                                           |
| :------------------------------- | :--------------------- | :------------------------------------------------------------------------------------------------------------------------------ |
| Adobe Premiere Pro               | `>= 25.6.0`            | UXP GA (`require("premierepro")`, Manifest v5). Older `25.0–25.5` builds remain supported via default CEP 12 (`--runtime cep`). |
| Adobe UXP Developer Tool (`UDT`) | `>= 2.2.1`             | Required for loading/debugging `com.pulse.premiere.uxp` before `.ccx` packaging.                                                |
| Node.js                          | `>= 20.0.0`            | Runs `pulse uxp-bridge` and `@pulse/premiere-mcp`.                                                                              |
| OS                               | Windows 11 / macOS 13+ | DPAPI on Windows, Keychain on macOS.                                                                                            |

---

## 6. UDT Live Smoke-Test Checklist (Release Gate: `v2.0.0-alpha.1` -> `v2.0.0`)

Execute on a machine with Adobe Premiere Pro `>= 25.6.0` and Adobe UXP Developer Tool `>= 2.2.1`:

- [ ] **1. Stage UXP bundle & inspect diagnostics**
  - Run `pulse setup --runtime uxp --apps premiere` and verify `<homeDir>/.pulse/uxp/com.pulse.premiere.uxp/{manifest.json,index.html,panel.css,panel.js}` exist.
  - Run `pulse doctor` and confirm `premiere-uxp-version`, `adobe-udt`, and `premiere-uxp-bundle` report `pass`.
- [ ] **2. Start sidecar bridge & load panel in UDT**
  - Run `pulse uxp-bridge` and verify `127.0.0.1:19421` (MCP panel server) and `127.0.0.1:19423` (UXP bridge) bind cleanly and `uxp-bridge-session.json` is created (`0o600` on macOS).
  - In UDT, click **Add Plugin**, select `<homeDir>/.pulse/uxp/com.pulse.premiere.uxp/manifest.json`, click **Load**, and open **Pulse — Premiere Pro (UXP)** inside Premiere Pro `25.6+`.
  - Verify the panel authenticates via HMAC-SHA256 (`uxp_ready`) and transitions to **Listening** on the Dark Studio canvas with zero UXP console errors.
- [ ] **3. Pair MCP client & verify read/context parity**
  - Pair a client (e.g., `claude-code`) from the UXP panel Security controls.
  - Call `premiere.health_check`, `premiere.get_project_state`, `premiere.get_timeline_state`, `premiere.get_live_context`, and `premiere.get_edit_context`; verify `adapterKind === "uxp"` and `supportsAtomicUndoGroup === true`.
  - Scrub playhead / change clip selection in Premiere and confirm `pulse.live_context_updated` arrives at the MCP client.
- [ ] **4. Verify atomic `batch_execute` undo & approval gate**
  - Enable **Confirm Mutations** in the UXP panel, trigger a multi-step `premiere.batch_execute` (place clip + add marker + set clip motion), approve in the panel, verify all edits apply, then press **`Ctrl+Z` / `Cmd+Z` once** and confirm the entire batch reverts in a single undo step.
- [ ] **5. Verify partial & unsupported error contracts**
  - Call `premiere.list_installed_assets` and confirm UXP video filters/transitions merge with filesystem `.mogrt`/LUT entries.
  - Call `premiere.capture_frame` (`transferMode: "file"`) and verify valid PNG + matching `sha256` in `pulse-vision-handoff`.
  - Call `premiere.place_mogrt` and `premiere.create_caption_track` and confirm both return `ERR_UNSUPPORTED` mentioning `--runtime cep` without crashing or mutating the timeline.
- [ ] **6. Verify clean shutdown**
  - Stop `pulse uxp-bridge` (`Ctrl+C`) and confirm `uxp-bridge-session.json` is deleted and the panel transitions cleanly to **Offline**.
