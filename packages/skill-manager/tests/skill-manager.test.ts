import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ProjectStyleTelemetrySchema,
  PulseError,
  ReferenceBreakdownTelemetrySchema,
  SkillCatalogEntrySchema,
  SkillInstallResultSchema,
  type AeCompDetailResult,
  type AeLayerPropertiesResult,
  type AeProjectState,
  type BeatGridAnalysis,
  type LoudnessReport,
  type MediaProbeResult,
  type MediaProvenance,
  type PremiereGetProjectStateResult,
  type PremiereGetTimelineStateResult,
  type PremiereInspectClipEffectsResult,
  type SceneAnalysis,
} from "@pulse/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractAeProjectStyle,
  extractPremiereProjectStyle,
  extractReferenceBreakdown,
  installSkills,
  listAvailableSkills,
  type ReferenceBreakdownMediaServices,
} from "../src/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const REPO_SKILLS_ROOT = path.join(REPO_ROOT, ".agents", "skills");
const REPO_REFERENCE_SKILLS_ROOT = path.join(REPO_ROOT, "docs", "reference-skills");

const PULSE_NATIVE_SKILLS = [
  "pulse-ae-motion-craft",
  "pulse-learn-from-project",
  "pulse-learn-from-video",
  "pulse-pr-ae-roundtrip",
  "pulse-premiere-coeditor",
] as const;

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createSampleSkill(
  skillsRoot: string,
  dirName: string,
  frontmatter: { name?: string; description: string; license?: string; tags?: string[] },
  body = "# Sample Skill\n",
): Promise<string> {
  const skillDir = path.join(skillsRoot, dirName);
  await fs.mkdir(skillDir, { recursive: true });
  const lines = ["---"];
  if (frontmatter.name !== undefined) {
    lines.push(`name: ${frontmatter.name}`);
  }
  lines.push(`description: ${frontmatter.description}`);
  if (frontmatter.license !== undefined) {
    lines.push(`license: ${frontmatter.license}`);
  }
  if (frontmatter.tags !== undefined && frontmatter.tags.length > 0) {
    lines.push(`tags: [${frontmatter.tags.join(", ")}]`);
  }
  lines.push("---", "", body);
  const skillFile = path.join(skillDir, "SKILL.md");
  await fs.writeFile(skillFile, lines.join("\n"), "utf8");
  return skillDir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("@pulse/skill-manager catalog", () => {
  it("lists all skills in .agents/skills/ including all 5 Pulse-native skills and excludes docs/reference-skills/", async () => {
    const skills = await listAvailableSkills(REPO_SKILLS_ROOT);

    expect(skills.length).toBeGreaterThanOrEqual(5);

    for (const entry of skills) {
      expect(() => SkillCatalogEntrySchema.parse(entry)).not.toThrow();
      expect(entry.sourceDir.replace(/\\/g, "/")).not.toContain("docs/reference-skills");
      expect(entry.skillFilePath.replace(/\\/g, "/")).not.toContain("docs/reference-skills");
    }

    // Verify deterministic sort by name (with sourceDir tie-breaker)
    const sorted = [...skills].sort((a, b) => {
      if (a.name < b.name) return -1;
      if (a.name > b.name) return 1;
      return a.sourceDir < b.sourceDir ? -1 : a.sourceDir > b.sourceDir ? 1 : 0;
    });
    expect(skills).toEqual(sorted);

    // Verify all 5 Pulse-native skills exist with the repository Source-Available license
    const pulseNative = skills.filter((s) => s.isPulseNative);
    expect(pulseNative.map((s) => s.name).sort()).toEqual([...PULSE_NATIVE_SKILLS]);
    for (const nativeSkill of pulseNative) {
      expect(nativeSkill.license).toBe("SEE LICENSE IN LICENSE");
      expect(nativeSkill.description.trim().length).toBeGreaterThan(20);
    }

    const roundtripSkill = pulseNative.find((s) => s.name === "pulse-pr-ae-roundtrip");
    expect(roundtripSkill).toBeDefined();
    expect(roundtripSkill?.license).toBe("SEE LICENSE IN LICENSE");
    expect(roundtripSkill?.description).toContain("ae_render_overlay");
    expect(roundtripSkill?.tags).toEqual([
      "pulse",
      "premiere-pro",
      "after-effects",
      "roundtrip",
      "alpha-overlay",
      "mogrt",
      "prores-4444",
    ]);
  });

  it("installs pulse-pr-ae-roundtrip from the repo catalog cleanly into project scope", async () => {
    const tempProj = await makeTempDir("pulse-roundtrip-proj-");
    const fakeHome = await makeTempDir("pulse-roundtrip-home-");

    const result = await installSkills({
      skillsRoot: REPO_SKILLS_ROOT,
      targets: ["claude", "antigravity"],
      projectRoot: tempProj,
      userHomeDir: fakeHome,
      skillNames: ["pulse-pr-ae-roundtrip"],
    });

    expect(() => SkillInstallResultSchema.parse(result)).not.toThrow();
    expect(result.scope).toBe("project");

    const claudeSkill = await fs.readFile(
      path.join(tempProj, ".claude", "skills", "pulse-pr-ae-roundtrip", "SKILL.md"),
      "utf8",
    );
    expect(claudeSkill).toContain("name: pulse-pr-ae-roundtrip");
    expect(claudeSkill).toContain("ae_render_overlay");

    const agentsSkill = await fs.readFile(
      path.join(tempProj, ".agents", "skills", "pulse-pr-ae-roundtrip", "SKILL.md"),
      "utf8",
    );
    expect(agentsSkill).toContain("name: pulse-pr-ae-roundtrip");
    expect(await fs.readdir(fakeHome)).toEqual([]);
  });

  it("skips directories lacking SKILL.md and rejects docs/reference-skills/ as skillsRoot", async () => {
    const tempRoot = await makeTempDir("pulse-catalog-");
    await createSampleSkill(tempRoot, "beta-skill", {
      name: "beta-skill",
      description: "Second alphabetically",
      license: "MIT",
    });
    await createSampleSkill(tempRoot, "alpha-skill", {
      name: "alpha-skill",
      description: "First alphabetically",
      license: "MIT",
    });
    await fs.mkdir(path.join(tempRoot, "not-a-skill"), { recursive: true });
    await fs.writeFile(path.join(tempRoot, "not-a-skill", "README.md"), "No skill file", "utf8");
    await fs.writeFile(path.join(tempRoot, "stray-file.txt"), "ignore", "utf8");

    const catalog = await listAvailableSkills(tempRoot);
    expect(catalog.map((s) => s.name)).toEqual(["alpha-skill", "beta-skill"]);

    await expect(listAvailableSkills(REPO_REFERENCE_SKILLS_ROOT)).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });
  });
});

describe("@pulse/skill-manager installer [Review Focus #2]", () => {
  it("defaults to project scope, deduplicates antigravity+codex targets, and leaves fakeHome untouched", async () => {
    const tempSkills = await makeTempDir("pulse-src-skills-");
    const tempProj = await makeTempDir("pulse-proj-");
    const fakeHome = await makeTempDir("pulse-home-");

    await createSampleSkill(tempSkills, "pulse-premiere-coeditor", {
      name: "pulse-premiere-coeditor",
      description: "Premiere co-editor workflow",
      license: "MIT",
    });
    await createSampleSkill(tempSkills, "pulse-ae-motion-craft", {
      name: "pulse-ae-motion-craft",
      description: "AE motion craft workflow",
      license: "MIT",
    });

    const result = await installSkills({
      skillsRoot: tempSkills,
      targets: ["claude", "antigravity", "codex"],
      projectRoot: tempProj,
      userHomeDir: fakeHome,
    });

    expect(() => SkillInstallResultSchema.parse(result)).not.toThrow();
    expect(result.scope).toBe("project");
    expect(result.dryRun).toBe(false);

    // Installed inside tempProj/.claude/skills and tempProj/.agents/skills
    const claudeFile = await fs.readFile(
      path.join(tempProj, ".claude", "skills", "pulse-premiere-coeditor", "SKILL.md"),
      "utf8",
    );
    expect(claudeFile).toContain("Premiere co-editor workflow");

    const agentsFile = await fs.readFile(
      path.join(tempProj, ".agents", "skills", "pulse-ae-motion-craft", "SKILL.md"),
      "utf8",
    );
    expect(agentsFile).toContain("AE motion craft workflow");

    // Deduplicated shared destinationDir between antigravity and codex
    const agentsReceipts = result.results.filter(
      (r) =>
        path.resolve(r.destinationDir) === path.resolve(path.join(tempProj, ".agents", "skills")),
    );
    expect(agentsReceipts.length).toBeGreaterThanOrEqual(1);
    const totalInstalledIntoAgents = agentsReceipts.reduce(
      (sum, r) => sum + r.installedSkills.length,
      0,
    );
    expect(totalInstalledIntoAgents).toBe(2);

    // fakeHome MUST remain completely untouched
    const homeEntries = await fs.readdir(fakeHome);
    expect(homeEntries).toEqual([]);
  });

  it("throws ERR_PERMISSION_DENIED when scope === 'user' without allowUserScope: true", async () => {
    const tempSkills = await makeTempDir("pulse-src-user-");
    const tempProj = await makeTempDir("pulse-proj-user-");
    const fakeHome = await makeTempDir("pulse-home-user-");

    await createSampleSkill(tempSkills, "pulse-premiere-coeditor", {
      name: "pulse-premiere-coeditor",
      description: "Premiere co-editor",
      license: "MIT",
    });

    await expect(
      installSkills({
        skillsRoot: tempSkills,
        targets: ["claude", "antigravity", "codex"],
        scope: "user",
        projectRoot: tempProj,
        userHomeDir: fakeHome,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );

    expect(await fs.readdir(fakeHome)).toEqual([]);
    expect(await fs.readdir(tempProj)).toEqual([]);
  });

  it("allows user scope ONLY when allowUserScope: true and installs strictly inside injected userHomeDir", async () => {
    const tempSkills = await makeTempDir("pulse-src-user-ok-");
    const tempProj = await makeTempDir("pulse-proj-user-ok-");
    const fakeHome = await makeTempDir("pulse-home-user-ok-");

    await createSampleSkill(tempSkills, "pulse-learn-from-project", {
      name: "pulse-learn-from-project",
      description: "Learn from project",
      license: "MIT",
    });

    const result = await installSkills({
      skillsRoot: tempSkills,
      targets: ["claude", "antigravity", "codex"],
      scope: "user",
      allowUserScope: true,
      projectRoot: tempProj,
      userHomeDir: fakeHome,
    });

    expect(result.scope).toBe("user");
    await expect(
      fs.access(path.join(fakeHome, ".claude", "skills", "pulse-learn-from-project", "SKILL.md")),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(
        path.join(fakeHome, ".gemini", "config", "skills", "pulse-learn-from-project", "SKILL.md"),
      ),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(fakeHome, ".codex", "skills", "pulse-learn-from-project", "SKILL.md")),
    ).resolves.toBeUndefined();
    expect(await fs.readdir(tempProj)).toEqual([]);
  });

  it("rejects path-traversal skill names and symlink escapes outside projectRoot", async () => {
    const tempSkills = await makeTempDir("pulse-src-sec-");
    const tempProj = await makeTempDir("pulse-proj-sec-");
    const outsideDir = await makeTempDir("pulse-outside-sec-");

    await createSampleSkill(tempSkills, "pulse-premiere-coeditor", {
      name: "pulse-premiere-coeditor",
      description: "Premiere co-editor",
      license: "MIT",
    });

    for (const badName of ["../evil", "a/b", "a\\b", "bad\0name", ".."]) {
      await expect(
        installSkills({
          skillsRoot: tempSkills,
          targets: ["claude"],
          projectRoot: tempProj,
          skillNames: [badName],
        }),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PulseError && err.code === "ERR_INVALID_PARAMS",
      );
    }

    // Create a symlink escape at <tempProj>/.claude/skills -> outsideDir
    await fs.mkdir(path.join(tempProj, ".claude"), { recursive: true });
    const symlinkTarget = path.join(tempProj, ".claude", "skills");
    await fs.symlink(outsideDir, symlinkTarget, process.platform === "win32" ? "junction" : "dir");

    await expect(
      installSkills({
        skillsRoot: tempSkills,
        targets: ["claude"],
        projectRoot: tempProj,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );

    expect(await fs.readdir(outsideDir)).toEqual([]);
  });

  it("avoids self-copying when skillsRoot is already <projectRoot>/.agents/skills without deleting source", async () => {
    const tempProj = await makeTempDir("pulse-selfcopy-");
    const projectSkillsDir = path.join(tempProj, ".agents", "skills");
    await createSampleSkill(
      projectSkillsDir,
      "pulse-premiere-coeditor",
      {
        name: "pulse-premiere-coeditor",
        description: "Preserved source skill",
        license: "MIT",
      },
      "# Original Intact Content\n",
    );

    const result = await installSkills({
      skillsRoot: projectSkillsDir,
      targets: ["antigravity", "claude"],
      projectRoot: tempProj,
      overwrite: true,
    });

    // Source file must remain completely intact!
    const sourceContent = await fs.readFile(
      path.join(projectSkillsDir, "pulse-premiere-coeditor", "SKILL.md"),
      "utf8",
    );
    expect(sourceContent).toContain("# Original Intact Content");

    const agyReceipt = result.results.find((r) => r.target === "antigravity");
    expect(agyReceipt?.installedSkills).toEqual([]);
    expect(agyReceipt?.skippedSkills).toEqual(["pulse-premiere-coeditor"]);

    // Claude target still receives its copy
    const claudeReceipt = result.results.find((r) => r.target === "claude");
    expect(claudeReceipt?.installedSkills).toEqual(["pulse-premiere-coeditor"]);
  });

  it("supports dryRun without mutating the filesystem", async () => {
    const tempSkills = await makeTempDir("pulse-dry-src-");
    const tempProj = await makeTempDir("pulse-dry-proj-");

    await createSampleSkill(tempSkills, "pulse-learn-from-video", {
      name: "pulse-learn-from-video",
      description: "Learn from video",
      license: "MIT",
    });

    const result = await installSkills({
      skillsRoot: tempSkills,
      targets: ["claude"],
      projectRoot: tempProj,
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.results[0]?.installedSkills).toEqual(["pulse-learn-from-video"]);
    expect(await fs.readdir(tempProj)).toEqual([]);
  });

  it("respects overwrite: false (default) vs overwrite: true on existing non-identical targets", async () => {
    const tempSkills = await makeTempDir("pulse-ow-src-");
    const tempProj = await makeTempDir("pulse-ow-proj-");

    await createSampleSkill(
      tempSkills,
      "pulse-premiere-coeditor",
      {
        name: "pulse-premiere-coeditor",
        description: "Updated content v2",
        license: "MIT",
      },
      "# Version 2\n",
    );

    const existingDir = path.join(tempProj, ".claude", "skills", "pulse-premiere-coeditor");
    await fs.mkdir(existingDir, { recursive: true });
    await fs.writeFile(path.join(existingDir, "SKILL.md"), "# Version 1\n", "utf8");

    const skipRes = await installSkills({
      skillsRoot: tempSkills,
      targets: ["claude"],
      projectRoot: tempProj,
    });
    expect(skipRes.results[0]?.installedSkills).toEqual([]);
    expect(skipRes.results[0]?.skippedSkills).toEqual(["pulse-premiere-coeditor"]);
    expect(await fs.readFile(path.join(existingDir, "SKILL.md"), "utf8")).toContain("# Version 1");

    const owRes = await installSkills({
      skillsRoot: tempSkills,
      targets: ["claude"],
      projectRoot: tempProj,
      overwrite: true,
    });
    expect(owRes.results[0]?.installedSkills).toEqual(["pulse-premiere-coeditor"]);
    expect(await fs.readFile(path.join(existingDir, "SKILL.md"), "utf8")).toContain("# Version 2");
  });

  it("rejects empty or whitespace userHomeDir with ERR_INVALID_PARAMS instead of resolving to cwd", async () => {
    const tempSkills = await makeTempDir("pulse-blank-home-src-");
    const tempProj = await makeTempDir("pulse-blank-home-proj-");

    await createSampleSkill(tempSkills, "pulse-premiere-coeditor", {
      name: "pulse-premiere-coeditor",
      description: "Premiere co-editor",
      license: "MIT",
    });

    for (const blankHome of ["", "   ", "\t\n"]) {
      await expect(
        installSkills({
          skillsRoot: tempSkills,
          targets: ["claude"],
          scope: "user",
          allowUserScope: true,
          projectRoot: tempProj,
          userHomeDir: blankHome,
        }),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PulseError && err.code === "ERR_INVALID_PARAMS",
      );
    }
  });

  it("rejects cyclic symlinks and cross-skill symlinks inside a skill directory (including during dryRun)", async () => {
    const tempSkills = await makeTempDir("pulse-symlink-src-");
    const tempProj = await makeTempDir("pulse-symlink-proj-");

    const skillA = await createSampleSkill(tempSkills, "skill-a", {
      name: "skill-a",
      description: "Skill A with cyclic link",
      license: "MIT",
    });
    const skillB = await createSampleSkill(tempSkills, "skill-b", {
      name: "skill-b",
      description: "Skill B sibling",
      license: "MIT",
    });
    const skillC = await createSampleSkill(tempSkills, "skill-c", {
      name: "skill-c",
      description: "Skill C with cross-skill link",
      license: "MIT",
    });

    const linkType = process.platform === "win32" ? "junction" : "dir";

    // Cyclic symlink: skill-a/loop -> skill-a
    await fs.symlink(skillA, path.join(skillA, "loop"), linkType);

    // Must fail both in normal mode and dryRun mode with ERR_PERMISSION_DENIED
    await expect(
      installSkills({
        skillsRoot: tempSkills,
        targets: ["claude"],
        projectRoot: tempProj,
        skillNames: ["skill-a"],
        dryRun: true,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );

    await expect(
      installSkills({
        skillsRoot: tempSkills,
        targets: ["claude"],
        projectRoot: tempProj,
        skillNames: ["skill-a"],
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );

    // Cross-skill symlink: skill-c/sibling -> ../skill-b
    await fs.symlink(skillB, path.join(skillC, "sibling"), linkType);

    await expect(
      installSkills({
        skillsRoot: tempSkills,
        targets: ["claude"],
        projectRoot: tempProj,
        skillNames: ["skill-c"],
        dryRun: true,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );

    await expect(
      installSkills({
        skillsRoot: tempSkills,
        targets: ["claude"],
        projectRoot: tempProj,
        skillNames: ["skill-c"],
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );

    // Project root must remain clean (no partial writes)
    expect(await fs.readdir(tempProj)).toEqual([]);
  });
});

describe("@pulse/skill-manager deterministic learning extractors", () => {
  it("extractPremiereProjectStyle computes deterministic pacing, track counts, and effect frequencies", () => {
    const projectState: PremiereGetProjectStateResult = {
      projectName: "LaunchEdit.prproj",
      projectPath: "C:\\Projects\\LaunchEdit.prproj",
      activeSequence: {
        sequenceId: "seq-1",
        name: "Main Cut",
        width: 1920,
        height: 1080,
        frameRate: 30,
        timebaseTicks: "8467200000",
        durationSec: 12,
        videoTrackCount: 2,
        audioTrackCount: 2,
      },
      sequences: [],
      items: [],
      totalItems: 0,
    };

    const timelineState: PremiereGetTimelineStateResult = {
      sequence: projectState.activeSequence!,
      playheadSec: 4,
      playheadTicks: "1016064000000",
      videoTracks: [
        {
          index: 0,
          mediaType: "video",
          name: "V1",
          muted: false,
          locked: false,
          clips: [
            {
              clipIndex: 0,
              name: "Shot1.mp4",
              startSec: 0,
              endSec: 2,
              startTicks: "0",
              endTicks: "508032000000",
              inPointSec: 0,
              outPointSec: 2,
              disabled: false,
              effects: ["Lumetri Color", "Gaussian Blur"],
            },
            {
              clipIndex: 1,
              name: "Shot2.mp4",
              startSec: 2,
              endSec: 6,
              startTicks: "508032000000",
              endTicks: "1524096000000",
              inPointSec: 0,
              outPointSec: 4,
              disabled: false,
              effects: ["Lumetri Color"],
            },
            {
              clipIndex: 2,
              name: "Shot3.mp4",
              startSec: 6,
              endSec: 12,
              startTicks: "1524096000000",
              endTicks: "3048192000000",
              inPointSec: 0,
              outPointSec: 6,
              disabled: false,
              effects: ["Sharpen"],
            },
          ],
        },
      ],
      audioTracks: [
        {
          index: 0,
          mediaType: "audio",
          name: "A1",
          muted: false,
          locked: false,
          clips: [],
        },
        {
          index: 1,
          mediaType: "audio",
          name: "A2",
          muted: false,
          locked: false,
          clips: [],
        },
      ],
      markers: [
        { guid: "m1", timeSec: 2, durationSec: 0, name: "Beat 1", comments: "" },
        { guid: "m2", timeSec: 6, durationSec: 0, name: "Beat 2", comments: "" },
      ],
      undoStackIndex: 10,
    };

    const clipEffects: PremiereInspectClipEffectsResult[] = [
      {
        sequenceId: "seq-1",
        clipName: "Shot1.mp4",
        mediaType: "video",
        trackIndex: 0,
        clipIndex: 0,
        components: [
          {
            index: 0,
            displayName: "Lumetri Color",
            matchName: "AE.ADBE Lumetri",
            properties: [],
          },
          {
            index: 1,
            displayName: "Gaussian Blur",
            matchName: "AE.ADBE Gaussian Blur 2",
            properties: [],
          },
        ],
        warnings: [],
      },
    ];

    const telemetry = extractPremiereProjectStyle({
      projectState,
      timelineState,
      clipEffects,
    });

    expect(() => ProjectStyleTelemetrySchema.parse(telemetry)).not.toThrow();
    expect(telemetry.app).toBe("premiere");
    expect(telemetry.projectName).toBe("LaunchEdit.prproj");
    expect(telemetry.resolution).toEqual({ width: 1920, height: 1080, frameRate: 30 });
    expect(telemetry.durationSec).toBe(12);
    expect(telemetry.pacing).toMatchObject({
      clipCount: 3,
      averageShotLengthSec: 4,
      medianShotLengthSec: 4,
      minShotLengthSec: 2,
      maxShotLengthSec: 6,
      cutsPerMinute: 10,
      markerCount: 2,
      markersPerMinute: 10,
    });
    expect(telemetry.tracks).toEqual({ videoTrackCount: 2, audioTrackCount: 2 });
    // Lumetri Color appears on Shot1 (via clipEffects, NOT double counted) and Shot2 (via clip.effects) => count 2
    expect(telemetry.effectFrequencies[0]).toMatchObject({
      name: "Lumetri Color",
      count: 2,
    });
  });

  it("extractAeProjectStyle computes deterministic composition stats, expressions, keyframes, and effect frequencies", () => {
    const compSummary = {
      id: 1,
      name: "Hero Title",
      width: 1920,
      height: 1080,
      frameRate: 60,
      duration: 5,
      numLayers: 2,
    };

    const projectState: AeProjectState = {
      projectName: "MotionKit.aep",
      projectPath: "C:\\Projects\\MotionKit.aep",
      numItems: 3,
      activeComp: compSummary,
      comps: [compSummary],
    };

    const compDetail: AeCompDetailResult = {
      comp: compSummary,
      layers: [
        {
          index: 1,
          name: "Headline",
          layerType: "TextLayer",
          enabled: true,
          inPoint: 0,
          outPoint: 5,
          startTime: 0,
          parentIndex: null,
          effectMatchNames: ["ADBE Glo2", "ADBE Drop Shadow"],
        },
        {
          index: 2,
          name: "Card",
          layerType: "ShapeLayer",
          enabled: true,
          inPoint: 0,
          outPoint: 5,
          startTime: 0,
          parentIndex: null,
          effectMatchNames: ["ADBE Glo2"],
        },
      ],
      totalLayers: 2,
      nextOffset: null,
    };

    const layerProperties: AeLayerPropertiesResult[] = [
      {
        compName: "Hero Title",
        layerIndex: 1,
        layerName: "Headline",
        properties: [
          {
            name: "Transform",
            matchName: "ADBE Transform Group",
            propertyValueType: "NO_VALUE",
            numKeys: 0,
            expressionEnabled: false,
            children: [
              {
                name: "Position",
                matchName: "ADBE Position",
                propertyValueType: "ThreeD_SPATIAL",
                value: [960, 540, 0],
                numKeys: 2,
                expressionEnabled: true,
                expression: "// spring overshoot",
              },
              {
                name: "Opacity",
                matchName: "ADBE Opacity",
                propertyValueType: "OneD",
                value: 100,
                numKeys: 2,
                expressionEnabled: false,
              },
            ],
          },
        ],
      },
    ];

    const telemetry = extractAeProjectStyle({
      projectState,
      compDetail,
      layerProperties,
    });

    expect(() => ProjectStyleTelemetrySchema.parse(telemetry)).not.toThrow();
    expect(telemetry.app).toBe("ae");
    expect(telemetry.projectName).toBe("MotionKit.aep");
    expect(telemetry.resolution).toEqual({ width: 1920, height: 1080, frameRate: 60 });
    expect(telemetry.durationSec).toBe(5);
    expect(telemetry.composition).toEqual({
      compCount: 1,
      layerCount: 2,
      layerTypes: { ShapeLayer: 1, TextLayer: 1 },
      expressionCount: 1,
      keyframedPropertyCount: 2,
    });
    expect(telemetry.effectFrequencies[0]).toMatchObject({
      matchName: "ADBE Glo2",
      count: 2,
    });
  });

  it("extractReferenceBreakdown aggregates probe, scene, beat, and loudness telemetry hermetically", async () => {
    const provenance: MediaProvenance = {
      schemaVersion: 1,
      path: "C:\\Ref\\commercial.mp4",
      fingerprintSha256_64k: "c".repeat(64),
      sizeBytes: 2_097_152,
      mtimeMs: 1_735_300_000_000,
      durationSec: 15,
      fps: 30,
      timebase: { numerator: 30, denominator: 1 },
    };

    const probeResult: MediaProbeResult = {
      provenance,
      formatName: "mov,mp4,m4a,3gp,3g2,mj2",
      width: 1920,
      height: 1080,
      videoCodec: "h264",
      audioCodec: "aac",
      audioSampleRate: 48_000,
      audioChannels: 2,
      hasVideo: true,
      hasAudio: true,
      warnings: [],
    };
    const sceneResult: SceneAnalysis = {
      provenance,
      method: "ffmpeg-select-scene",
      threshold: 0.35,
      cuts: [
        { timestampSec: 5, frame: 150, confidence: 0.9 },
        { timestampSec: 10, frame: 300, confidence: 0.8 },
      ],
      shots: [
        { index: 0, startSec: 0, endSec: 5, startFrame: 0, endFrame: 150 },
        { index: 1, startSec: 5, endSec: 10, startFrame: 150, endFrame: 300 },
        { index: 2, startSec: 10, endSec: 15, startFrame: 300, endFrame: 450 },
      ],
      warnings: [],
    };
    const beatResult: BeatGridAnalysis = {
      provenance,
      bpm: 124,
      fps: 30,
      offsetSec: 0.1,
      beatsPerBar: 4,
      beats: [
        {
          index: 0,
          bar: 1,
          beat: 1,
          nominalSec: 0.1,
          snappedSec: 0.1,
          frame: 3,
          residualMs: 0,
          strength: 1,
          isDownbeat: true,
        },
        {
          index: 1,
          bar: 1,
          beat: 2,
          nominalSec: 0.583,
          snappedSec: 0.6,
          frame: 18,
          residualMs: 17,
          strength: 0.7,
          isDownbeat: false,
        },
      ],
      warnings: [],
    };
    const loudnessResult: LoudnessReport = {
      provenance,
      integratedLufs: -14.2,
      truePeakDbtp: -1.1,
      loudnessRangeLu: 5.4,
      isClipping: false,
      blackLeadSec: 0,
      warnings: [],
    };

    const mediaServices: ReferenceBreakdownMediaServices = {
      probe: vi.fn(async () => probeResult),
      detectScenes: vi.fn(async () => sceneResult),
      detectBeats: vi.fn(async () => beatResult),
      analyzeLoudness: vi.fn(async () => loudnessResult),
    };

    const breakdown = await extractReferenceBreakdown({
      mediaPath: "C:\\Ref\\commercial.mp4",
      mediaServices,
    });

    expect(() => ReferenceBreakdownTelemetrySchema.parse(breakdown)).not.toThrow();
    expect(breakdown.width).toBe(1920);
    expect(breakdown.height).toBe(1080);
    expect(breakdown.scenes).toEqual({
      cutCount: 2,
      shotCount: 3,
      averageShotLengthSec: 5,
      cutsPerMinute: 8,
      cutTimestampsSec: [5, 10],
    });
    expect(breakdown.rhythm).toEqual({
      bpm: 124,
      beatsPerBar: 4,
      beatCount: 2,
      offsetSec: 0.1,
    });
    expect(breakdown.loudness).toEqual({
      integratedLufs: -14.2,
      truePeakDbtp: -1.1,
      loudnessRangeLu: 5.4,
      isClipping: false,
      blackLeadSec: 0,
    });
  });

  it("extractReferenceBreakdown handles video-only media gracefully without invoking audio analyzers", async () => {
    const provenance: MediaProvenance = {
      schemaVersion: 1,
      path: "C:\\Ref\\silent-broll.mp4",
      fingerprintSha256_64k: "d".repeat(64),
      sizeBytes: 512_000,
      mtimeMs: 1_735_300_000_000,
      durationSec: 10,
      fps: 24,
      timebase: { numerator: 24, denominator: 1 },
    };

    const mediaServices: ReferenceBreakdownMediaServices = {
      probe: vi.fn(async () => ({
        provenance,
        formatName: "mp4",
        width: 1920,
        height: 1080,
        videoCodec: "h264",
        hasVideo: true,
        hasAudio: false,
        warnings: [],
      })),
      detectScenes: vi.fn(async () => ({
        provenance,
        method: "ffmpeg-select-scene",
        threshold: 0.35,
        cuts: [],
        shots: [{ index: 0, startSec: 0, endSec: 10, startFrame: 0, endFrame: 240 }],
        warnings: [],
      })),
      detectBeats: vi.fn(),
      analyzeLoudness: vi.fn(),
    };

    const breakdown = await extractReferenceBreakdown({
      mediaPath: "C:\\Ref\\silent-broll.mp4",
      mediaServices,
    });

    expect(() => ReferenceBreakdownTelemetrySchema.parse(breakdown)).not.toThrow();
    expect(breakdown.hasVideo).toBe(true);
    expect(breakdown.hasAudio).toBe(false);
    expect(breakdown.scenes?.shotCount).toBe(1);
    expect(breakdown.rhythm).toBeUndefined();
    expect(breakdown.loudness).toBeUndefined();
    expect(mediaServices.detectBeats).not.toHaveBeenCalled();
    expect(mediaServices.analyzeLoudness).not.toHaveBeenCalled();
    expect(breakdown.warnings.some((w) => w.includes("No audio stream"))).toBe(true);
  });
});
