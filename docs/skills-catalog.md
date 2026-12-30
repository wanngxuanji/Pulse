# Pulse — Local Video Editing & Motion Skills Catalog

> **Active Local Skills (70 skills — 5 Pulse-Native MIT + 65 Craft Skills MIT / Apache-2.0):** nằm cục bộ trong `.agents/skills/` của dự án **Pulse** (không cài global). Hoàn toàn không xung đột tool với Pulse MCP.
> **Reference Adobe-Bridge Skills (13 skills):** tách riêng vào `docs/reference-skills/` chỉ để đội ngũ tham khảo kiến trúc/kỹ thuật Adobe (không phát hành trong gói skill cài cho người dùng).

## 1. Active Local Skills (70)

| Nhóm                           | Số lượng | Repo nguồn                                                                                                                                                                 |
| :----------------------------- | :------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Pulse-Native**               |    5     | Pulse first-party (`.agents/skills/pulse-*`)                                                                                                                               |
| **Color Grading**              |    1     | [`kajisho5/color-grading-skill`](https://github.com/kajisho5/color-grading-skill)                                                                                          |
| **Motion & Sound**             |    4     | [`whaleyxbt/claude-motion`](https://github.com/whaleyxbt/claude-motion)                                                                                                    |
| **Motion Craft (HyperFrames)** |    6     | [`heygen-com/hyperframes`](https://github.com/heygen-com/hyperframes)                                                                                                      |
| **Motion Design**              |    10    | [`iart-ai/motion-design-skills`](https://github.com/iart-ai/motion-design-skills), [`LottieFiles/motion-design-skill`](https://github.com/LottieFiles/motion-design-skill) |
| **Motion Graphics**            |    7     | [`iart-ai/motion-skills`](https://github.com/iart-ai/motion-skills)                                                                                                        |
| **Reference Video Analysis**   |    1     | [`JuneYaooo/rea-video`](https://github.com/JuneYaooo/rea-video)                                                                                                            |
| **Short-form & Clipping**      |    1     | [`AgriciDaniel/claude-shorts`](https://github.com/AgriciDaniel/claude-shorts)                                                                                              |
| **Shot Craft & Pacing**        |    1     | [`Vincentwei1021/video-shotcraft`](https://github.com/Vincentwei1021/video-shotcraft)                                                                                      |
| **Video Editing & FFmpeg**     |    1     | [`kajisho5/ffmpeg-skill`](https://github.com/kajisho5/ffmpeg-skill)                                                                                                        |
| **Video Editing Pipeline**     |    7     | [`EditAtlas/skills`](https://github.com/EditAtlas/skills)                                                                                                                  |
| **Video Editing Toolkit**      |    26    | [`iamaanahmad/agents-video-editing-skills`](https://github.com/iamaanahmad/agents-video-editing-skills)                                                                    |

### Pulse-Native (5)

| Skill                      | Đường dẫn                                          | Nguồn             | Commit | License |
| :------------------------- | :------------------------------------------------- | :---------------- | :----: | :------ |
| `pulse-ae-motion-craft`    | `.agents/skills/pulse-ae-motion-craft/SKILL.md`    | Pulse first-party | local  | MIT     |
| `pulse-learn-from-project` | `.agents/skills/pulse-learn-from-project/SKILL.md` | Pulse first-party | local  | MIT     |
| `pulse-learn-from-video`   | `.agents/skills/pulse-learn-from-video/SKILL.md`   | Pulse first-party | local  | MIT     |
| `pulse-pr-ae-roundtrip`    | `.agents/skills/pulse-pr-ae-roundtrip/SKILL.md`    | Pulse first-party | local  | MIT     |
| `pulse-premiere-coeditor`  | `.agents/skills/pulse-premiere-coeditor/SKILL.md`  | Pulse first-party | local  | MIT     |

### Color Grading (1)

| Skill                 | Đường dẫn                                     | Nguồn                                                                           |  Commit   | License |
| :-------------------- | :-------------------------------------------- | :------------------------------------------------------------------------------ | :-------: | :------ |
| `color-grading-skill` | `.agents/skills/color-grading-skill/SKILL.md` | [kajisho5/color-grading-skill](https://github.com/kajisho5/color-grading-skill) | `07e40a4` | MIT     |

### Motion & Sound (4)

| Skill                  | Đường dẫn                                      | Nguồn                                                                 |  Commit   | License |
| :--------------------- | :--------------------------------------------- | :-------------------------------------------------------------------- | :-------: | :------ |
| `claude-motion-design` | `.agents/skills/claude-motion-design/SKILL.md` | [whaleyxbt/claude-motion](https://github.com/whaleyxbt/claude-motion) | `6f80380` | MIT     |
| `motion-review-loop`   | `.agents/skills/motion-review-loop/SKILL.md`   | [whaleyxbt/claude-motion](https://github.com/whaleyxbt/claude-motion) | `6f80380` | MIT     |
| `motion-sound-design`  | `.agents/skills/motion-sound-design/SKILL.md`  | [whaleyxbt/claude-motion](https://github.com/whaleyxbt/claude-motion) | `6f80380` | MIT     |
| `motion-web-sims`      | `.agents/skills/motion-web-sims/SKILL.md`      | [whaleyxbt/claude-motion](https://github.com/whaleyxbt/claude-motion) | `6f80380` | MIT     |

### Motion Craft (HyperFrames) (6)

| Skill              | Đường dẫn                                  | Nguồn                                                               |  Commit   | License    |
| :----------------- | :----------------------------------------- | :------------------------------------------------------------------ | :-------: | :--------- |
| `captions-overlay` | `.agents/skills/captions-overlay/SKILL.md` | [heygen-com/hyperframes](https://github.com/heygen-com/hyperframes) | `29f5e2c` | Apache-2.0 |
| `changelog-video`  | `.agents/skills/changelog-video/SKILL.md`  | [heygen-com/hyperframes](https://github.com/heygen-com/hyperframes) | `29f5e2c` | Apache-2.0 |
| `cut-the-curve`    | `.agents/skills/cut-the-curve/SKILL.md`    | [heygen-com/hyperframes](https://github.com/heygen-com/hyperframes) | `29f5e2c` | Apache-2.0 |
| `motion-doctrine`  | `.agents/skills/motion-doctrine/SKILL.md`  | [heygen-com/hyperframes](https://github.com/heygen-com/hyperframes) | `29f5e2c` | Apache-2.0 |
| `oversized-cursor` | `.agents/skills/oversized-cursor/SKILL.md` | [heygen-com/hyperframes](https://github.com/heygen-com/hyperframes) | `29f5e2c` | Apache-2.0 |
| `seam-craft`       | `.agents/skills/seam-craft/SKILL.md`       | [heygen-com/hyperframes](https://github.com/heygen-com/hyperframes) | `29f5e2c` | Apache-2.0 |

### Motion Design (10)

| Skill                         | Đường dẫn                                             | Nguồn                                                                                 |  Commit   | License |
| :---------------------------- | :---------------------------------------------------- | :------------------------------------------------------------------------------------ | :-------: | :------ |
| `after-effects-motion-design` | `.agents/skills/after-effects-motion-design/SKILL.md` | [iart-ai/motion-design-skills](https://github.com/iart-ai/motion-design-skills)       | `1af5229` | MIT     |
| `animation-principles`        | `.agents/skills/animation-principles/SKILL.md`        | [iart-ai/motion-design-skills](https://github.com/iart-ai/motion-design-skills)       | `1af5229` | MIT     |
| `beat-sync-editing`           | `.agents/skills/beat-sync-editing/SKILL.md`           | [iart-ai/motion-design-skills](https://github.com/iart-ai/motion-design-skills)       | `1af5229` | MIT     |
| `color-motion`                | `.agents/skills/color-motion/SKILL.md`                | [iart-ai/motion-design-skills](https://github.com/iart-ai/motion-design-skills)       | `1af5229` | MIT     |
| `logo-animation`              | `.agents/skills/logo-animation/SKILL.md`              | [iart-ai/motion-design-skills](https://github.com/iart-ai/motion-design-skills)       | `1af5229` | MIT     |
| `lottie-motion-design`        | `.agents/skills/lottie-motion-design/SKILL.md`        | [LottieFiles/motion-design-skill](https://github.com/LottieFiles/motion-design-skill) | `d77a9fc` | MIT     |
| `motion-art-direction`        | `.agents/skills/motion-art-direction/SKILL.md`        | [iart-ai/motion-design-skills](https://github.com/iart-ai/motion-design-skills)       | `1af5229` | MIT     |
| `motion-background`           | `.agents/skills/motion-background/SKILL.md`           | [iart-ai/motion-design-skills](https://github.com/iart-ai/motion-design-skills)       | `1af5229` | MIT     |
| `remotion-video`              | `.agents/skills/remotion-video/SKILL.md`              | [iart-ai/motion-design-skills](https://github.com/iart-ai/motion-design-skills)       | `1af5229` | MIT     |
| `shot-composition`            | `.agents/skills/shot-composition/SKILL.md`            | [iart-ai/motion-design-skills](https://github.com/iart-ai/motion-design-skills)       | `1af5229` | MIT     |

### Motion Graphics (7)

| Skill                  | Đường dẫn                                      | Nguồn                                                             |  Commit   | License |
| :--------------------- | :--------------------------------------------- | :---------------------------------------------------------------- | :-------: | :------ |
| `animated-infographic` | `.agents/skills/animated-infographic/SKILL.md` | [iart-ai/motion-skills](https://github.com/iart-ai/motion-skills) | `eaa7341` | MIT     |
| `chart-animation`      | `.agents/skills/chart-animation/SKILL.md`      | [iart-ai/motion-skills](https://github.com/iart-ai/motion-skills) | `eaa7341` | MIT     |
| `explainer-video`      | `.agents/skills/explainer-video/SKILL.md`      | [iart-ai/motion-skills](https://github.com/iart-ai/motion-skills) | `eaa7341` | MIT     |
| `javascript-animation` | `.agents/skills/javascript-animation/SKILL.md` | [iart-ai/motion-skills](https://github.com/iart-ai/motion-skills) | `eaa7341` | MIT     |
| `lower-thirds`         | `.agents/skills/lower-thirds/SKILL.md`         | [iart-ai/motion-skills](https://github.com/iart-ai/motion-skills) | `eaa7341` | MIT     |
| `repo-launch-video`    | `.agents/skills/repo-launch-video/SKILL.md`    | [iart-ai/motion-skills](https://github.com/iart-ai/motion-skills) | `eaa7341` | MIT     |
| `talking-head-b-roll`  | `.agents/skills/talking-head-b-roll/SKILL.md`  | [iart-ai/motion-skills](https://github.com/iart-ai/motion-skills) | `eaa7341` | MIT     |

### Reference Video Analysis (1)

| Skill       | Đường dẫn                           | Nguồn                                                         |  Commit   | License    |
| :---------- | :---------------------------------- | :------------------------------------------------------------ | :-------: | :--------- |
| `rea-video` | `.agents/skills/rea-video/SKILL.md` | [JuneYaooo/rea-video](https://github.com/JuneYaooo/rea-video) | `eff2aba` | Apache-2.0 |

### Short-form & Clipping (1)

| Skill           | Đường dẫn                               | Nguồn                                                                       |  Commit   | License |
| :-------------- | :-------------------------------------- | :-------------------------------------------------------------------------- | :-------: | :------ |
| `claude-shorts` | `.agents/skills/claude-shorts/SKILL.md` | [AgriciDaniel/claude-shorts](https://github.com/AgriciDaniel/claude-shorts) | `a369fad` | MIT     |

### Shot Craft & Pacing (1)

| Skill             | Đường dẫn                                 | Nguồn                                                                               |  Commit   | License    |
| :---------------- | :---------------------------------------- | :---------------------------------------------------------------------------------- | :-------: | :--------- |
| `video-shotcraft` | `.agents/skills/video-shotcraft/SKILL.md` | [Vincentwei1021/video-shotcraft](https://github.com/Vincentwei1021/video-shotcraft) | `ab34074` | Apache-2.0 |

### Video Editing & FFmpeg (1)

| Skill          | Đường dẫn                              | Nguồn                                                             |  Commit   | License |
| :------------- | :------------------------------------- | :---------------------------------------------------------------- | :-------: | :------ |
| `ffmpeg-skill` | `.agents/skills/ffmpeg-skill/SKILL.md` | [kajisho5/ffmpeg-skill](https://github.com/kajisho5/ffmpeg-skill) | `026e682` | MIT     |

### Video Editing Pipeline (7)

| Skill                    | Đường dẫn                                        | Nguồn                                                   |  Commit   | License    |
| :----------------------- | :----------------------------------------------- | :------------------------------------------------------ | :-------: | :--------- |
| `editable-export`        | `.agents/skills/editable-export/SKILL.md`        | [EditAtlas/skills](https://github.com/EditAtlas/skills) | `e14eb35` | Apache-2.0 |
| `editatlas-sound-design` | `.agents/skills/editatlas-sound-design/SKILL.md` | [EditAtlas/skills](https://github.com/EditAtlas/skills) | `e14eb35` | Apache-2.0 |
| `media-picker`           | `.agents/skills/media-picker/SKILL.md`           | [EditAtlas/skills](https://github.com/EditAtlas/skills) | `e14eb35` | Apache-2.0 |
| `talking-head-cut`       | `.agents/skills/talking-head-cut/SKILL.md`       | [EditAtlas/skills](https://github.com/EditAtlas/skills) | `e14eb35` | Apache-2.0 |
| `transcribe`             | `.agents/skills/transcribe/SKILL.md`             | [EditAtlas/skills](https://github.com/EditAtlas/skills) | `e14eb35` | Apache-2.0 |
| `video-breakdown`        | `.agents/skills/video-breakdown/SKILL.md`        | [EditAtlas/skills](https://github.com/EditAtlas/skills) | `e14eb35` | Apache-2.0 |
| `video-check`            | `.agents/skills/video-check/SKILL.md`            | [EditAtlas/skills](https://github.com/EditAtlas/skills) | `e14eb35` | Apache-2.0 |

### Video Editing Toolkit (26)

| Skill                         | Đường dẫn                                             | Nguồn                                                                                                 |  Commit   | License |
| :---------------------------- | :---------------------------------------------------- | :---------------------------------------------------------------------------------------------------- | :-------: | :------ |
| `audiocraft-audio-generation` | `.agents/skills/audiocraft-audio-generation/SKILL.md` | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `audio-mixing`                | `.agents/skills/audio-mixing/SKILL.md`                | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `blender-video-production`    | `.agents/skills/blender-video-production/SKILL.md`    | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `captions-subtitles`          | `.agents/skills/captions-subtitles/SKILL.md`          | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `comfyui-ai-video`            | `.agents/skills/comfyui-ai-video/SKILL.md`            | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `demucs-stem-separation`      | `.agents/skills/demucs-stem-separation/SKILL.md`      | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `desktop-video-editing`       | `.agents/skills/desktop-video-editing/SKILL.md`       | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `ffmpeg-essentials`           | `.agents/skills/ffmpeg-essentials/SKILL.md`           | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `hyperframes-html-video`      | `.agents/skills/hyperframes-html-video/SKILL.md`      | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `manim-technical-animation`   | `.agents/skills/manim-technical-animation/SKILL.md`   | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `motion-canvas-video`         | `.agents/skills/motion-canvas-video/SKILL.md`         | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `motion-design-craft`         | `.agents/skills/motion-design-craft/SKILL.md`         | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `moviepy-python-video`        | `.agents/skills/moviepy-python-video/SKILL.md`        | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `platform-export`             | `.agents/skills/platform-export/SKILL.md`             | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `rembg-background-cutouts`    | `.agents/skills/rembg-background-cutouts/SKILL.md`    | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `remotion-programmatic-video` | `.agents/skills/remotion-programmatic-video/SKILL.md` | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `screen-recording-demos`      | `.agents/skills/screen-recording-demos/SKILL.md`      | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `threejs-video-scenes`        | `.agents/skills/threejs-video-scenes/SKILL.md`        | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `thumbnails`                  | `.agents/skills/thumbnails/SKILL.md`                  | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `tonejs-programmatic-audio`   | `.agents/skills/tonejs-programmatic-audio/SKILL.md`   | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `vertical-shorts`             | `.agents/skills/vertical-shorts/SKILL.md`             | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `video-editing-router`        | `.agents/skills/video-editing-router/SKILL.md`        | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `video-footage-sourcing`      | `.agents/skills/video-footage-sourcing/SKILL.md`      | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `video-planning`              | `.agents/skills/video-planning/SKILL.md`              | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `video-qa`                    | `.agents/skills/video-qa/SKILL.md`                    | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |
| `voiceover-tts`               | `.agents/skills/voiceover-tts/SKILL.md`               | [iamaanahmad/agents-video-editing-skills](https://github.com/iamaanahmad/agents-video-editing-skills) | `263d96d` | MIT     |

## 2. Reference Adobe-Bridge Skills (13 — Engineering Study Only)

| Skill                           | Đường dẫn                                                      | Nguồn                                                                                                             |  Commit   | License      |
| :------------------------------ | :------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- | :-------: | :----------- |
| `after-effects-automation`      | `docs/reference-skills/after-effects-automation/SKILL.md`      | [aedev-tools/adobe-agent-skills](https://github.com/aedev-tools/adobe-agent-skills)                               | `f47a682` | Apache-2.0   |
| `auto-match-loudness`           | `docs/reference-skills/auto-match-loudness/SKILL.md`           | [stefanwebb/premiere-ai-skills](https://github.com/stefanwebb/premiere-ai-skills)                                 | `c3d4cfa` | CC-BY-SA-4.0 |
| `calibrate-lut`                 | `docs/reference-skills/calibrate-lut/SKILL.md`                 | [stefanwebb/premiere-ai-skills](https://github.com/stefanwebb/premiere-ai-skills)                                 | `c3d4cfa` | CC-BY-SA-4.0 |
| `check-sequence-sync`           | `docs/reference-skills/check-sequence-sync/SKILL.md`           | [stefanwebb/premiere-ai-skills](https://github.com/stefanwebb/premiere-ai-skills)                                 | `c3d4cfa` | CC-BY-SA-4.0 |
| `correct-color`                 | `docs/reference-skills/correct-color/SKILL.md`                 | [stefanwebb/premiere-ai-skills](https://github.com/stefanwebb/premiere-ai-skills)                                 | `c3d4cfa` | CC-BY-SA-4.0 |
| `create-empty-premiere-project` | `docs/reference-skills/create-empty-premiere-project/SKILL.md` | [stefanwebb/premiere-ai-skills](https://github.com/stefanwebb/premiere-ai-skills)                                 | `c3d4cfa` | CC-BY-SA-4.0 |
| `edit-premiere-project`         | `docs/reference-skills/edit-premiere-project/SKILL.md`         | [hetpatel-11/Adobe_Premiere_Pro_MCP](https://github.com/hetpatel-11/Adobe_Premiere_Pro_MCP)                       | `66931f5` | MIT          |
| `premiere-cli`                  | `docs/reference-skills/premiere-cli/SKILL.md`                  | [stefanwebb/premiere-ai-skills](https://github.com/stefanwebb/premiere-ai-skills)                                 | `c3d4cfa` | CC-BY-SA-4.0 |
| `premiere-log`                  | `docs/reference-skills/premiere-log/SKILL.md`                  | [stefanwebb/premiere-ai-skills](https://github.com/stefanwebb/premiere-ai-skills)                                 | `c3d4cfa` | CC-BY-SA-4.0 |
| `premiere-pro-mcp`              | `docs/reference-skills/premiere-pro-mcp/SKILL.md`              | [hetpatel-11/Adobe_Premiere_Pro_MCP](https://github.com/hetpatel-11/Adobe_Premiere_Pro_MCP)                       | `66931f5` | MIT          |
| `premiere-vision-mcp`           | `docs/reference-skills/premiere-vision-mcp/SKILL.md`           | [Immersive-Media-Technologies/premiere-mcp-imt](https://github.com/Immersive-Media-Technologies/premiere-mcp-imt) | `ce661b3` | Apache-2.0   |
| `remove-pauses-from-track`      | `docs/reference-skills/remove-pauses-from-track/SKILL.md`      | [stefanwebb/premiere-ai-skills](https://github.com/stefanwebb/premiere-ai-skills)                                 | `c3d4cfa` | CC-BY-SA-4.0 |
| `synchronize-clips`             | `docs/reference-skills/synchronize-clips/SKILL.md`             | [stefanwebb/premiere-ai-skills](https://github.com/stefanwebb/premiere-ai-skills)                                 | `c3d4cfa` | CC-BY-SA-4.0 |
