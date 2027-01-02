import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = path.resolve(currentDir, "..", "uxp-bundle", "manifest.json");

interface UxpManifest {
  manifestVersion: number;
  id: string;
  name: string;
  version: string;
  main: string;
  host: {
    app: string;
    minVersion: string;
  };
  entrypoints: Array<{
    type: string;
    id: string;
    label: { default: string };
    minimumSize: { width: number; height: number };
    preferredDockedSize: { width: number; height: number };
    preferredFloatingSize: { width: number; height: number };
  }>;
  requiredPermissions: {
    localFileSystem: string;
    network: {
      domains: string[];
    };
  };
}

describe("UXP bundle manifest.json (Manifest v5)", () => {
  it("declares manifestVersion 5 targeting Premiere Pro >= 25.6.0", async () => {
    const raw = await fs.readFile(manifestPath, "utf8");
    const manifest = JSON.parse(raw) as UxpManifest;

    expect(manifest.manifestVersion).toBe(5);
    expect(manifest.id).toBe("com.pulse.premiere.uxp");
    expect(manifest.name).toBe("Pulse — Premiere Pro (UXP)");
    expect(manifest.version).toBe("1.4.0");
    expect(manifest.main).toBe("index.html");
    expect(manifest.host).toEqual({
      app: "premierepro",
      minVersion: "25.6.0",
    });
  });

  it("defines the mainPanel entrypoint with expected geometry", async () => {
    const raw = await fs.readFile(manifestPath, "utf8");
    const manifest = JSON.parse(raw) as UxpManifest;

    expect(manifest.entrypoints).toHaveLength(1);
    expect(manifest.entrypoints[0]).toEqual({
      type: "panel",
      id: "mainPanel",
      label: { default: "Pulse — Premiere Pro" },
      minimumSize: { width: 280, height: 360 },
      preferredDockedSize: { width: 340, height: 540 },
      preferredFloatingSize: { width: 360, height: 580 },
    });
  });

  it("restricts network permissions strictly to loopback 127.0.0.1 domains", async () => {
    const raw = await fs.readFile(manifestPath, "utf8");
    const manifest = JSON.parse(raw) as UxpManifest;

    expect(manifest.requiredPermissions.localFileSystem).toBe("request");
    const domains = manifest.requiredPermissions.network.domains;
    expect(domains).toEqual(["ws://127.0.0.1", "http://127.0.0.1"]);

    for (const domain of domains) {
      expect(domain).not.toBe("all");
      const parsed = new URL(domain);
      expect(parsed.hostname).toBe("127.0.0.1");
      expect(["ws:", "http:"]).toContain(parsed.protocol);
    }
  });
});
