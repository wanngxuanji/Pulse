import { createHash } from "node:crypto";
import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  PulseError,
  SfxItemSchema,
  SfxLicenseSchema,
  SfxSearchParamsSchema,
  SfxSearchResultSchema,
  type SfxItem,
  type SfxLicense,
  type SfxSearchParams,
  type SfxSearchResult,
} from "@pulse/protocol";
import { stageAndPublishFile } from "./atomic-publish.js";
import { computePartialSha256 } from "./probe.js";

const DEFAULT_MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB
const DEFAULT_ALLOWED_LICENSES: readonly SfxLicense[] = ["LOCAL", "CC0", "CC-BY"];
const AUDIO_EXTENSIONS = new Set([".wav", ".mp3", ".flac", ".ogg", ".aiff"]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export interface SfxCatalogOptions {
  localDirs?: string[];
  manifestPaths?: string[];
  freesoundApiKey?: string;
  fetchImpl?: typeof fetch;
  maxDownloadBytes?: number;
  allowLoopbackHttp?: boolean;
}

export type SfxSearchInput = Omit<SfxSearchParams, "allowedLicenses" | "limit"> & {
  allowedLicenses?: SfxLicense[];
  limit?: number;
};

export interface SfxDownloadOptions {
  allowedLicenses?: SfxLicense[];
  overwrite?: boolean;
  allowLoopbackHttp?: boolean;
}

interface FreesoundResultItem {
  id?: number | string;
  name?: string;
  tags?: unknown[];
  duration?: number;
  license?: string;
  username?: string;
  previews?: Record<string, unknown>;
  download?: string;
}

interface FreesoundSearchResponse {
  results?: unknown[];
}

function redactSecret(message: string, secret?: string): string {
  if (!secret || secret.length === 0) {
    return message;
  }
  return message.split(secret).join("[REDACTED]");
}

function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[\s,;_/-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

function matchesAllTokens(haystack: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) {
    return true;
  }
  const lower = haystack.toLowerCase();
  return tokens.every((token) => lower.includes(token));
}

/**
 * Maps a Freesound Creative Commons license URL to an allowlisted `SfxLicense`.
 * Only exact CC0 1.0 and exact CC-BY (excluding NC, ND, SA, Sampling+, etc.) are accepted.
 */
export function mapFreesoundLicense(licenseUrl: string): SfxLicense | null {
  if (typeof licenseUrl !== "string" || licenseUrl.trim().length === 0) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(licenseUrl.trim());
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== "creativecommons.org" && host !== "www.creativecommons.org") {
    return null;
  }

  const pathname = parsed.pathname.toLowerCase();
  if (/^\/publicdomain\/zero\/1\.0\/?$/.test(pathname)) {
    return "CC0";
  }
  if (/^\/licenses\/by\/(?:\d+\.\d+\/?)?$/.test(pathname)) {
    return "CC-BY";
  }
  return null;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return lower === "127.0.0.1" || lower === "::1";
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower === "local" ||
    lower.endsWith(".local") ||
    lower === "internal" ||
    lower.endsWith(".internal") ||
    lower === "::1" ||
    lower === "0.0.0.0"
  ) {
    return true;
  }

  // IPv4 literal checks
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4Match !== null) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }

  // IPv6 private / link-local / unspecified / IPv4-embedded (mapped, compatible, NAT64) literals
  if (lower.includes(":")) {
    if (
      lower === "::" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb") ||
      lower.startsWith("::ffff:") ||
      /^::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})?$/.test(lower) ||
      lower.startsWith("64:ff9b::") ||
      lower.startsWith("64:ff9b:1:")
    ) {
      return true;
    }
  }

  return false;
}

function assertSafeDownloadUrl(rawUrl: string, allowLoopbackHttp: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PulseError("ERR_INVALID_PARAMS", `Invalid downloadUrl: ${rawUrl}`);
  }

  if (parsed.protocol === "https:") {
    if (isPrivateOrLoopbackHost(parsed.hostname)) {
      if (!(allowLoopbackHttp && isLoopbackHost(parsed.hostname))) {
        throw new PulseError(
          "ERR_PERMISSION_DENIED",
          `Refusing to download from private or loopback host: ${parsed.hostname}`,
        );
      }
    }
    return parsed;
  }

  if (parsed.protocol === "http:" && allowLoopbackHttp && isLoopbackHost(parsed.hostname)) {
    return parsed;
  }

  throw new PulseError(
    "ERR_PERMISSION_DENIED",
    `Refusing non-HTTPS download URL protocol "${parsed.protocol}"`,
  );
}

async function computeFullSha256(filePath: string): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(65_536);
    let position = 0;

    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }

    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

function buildSafeFilename(item: SfxItem, parsedUrl: URL): string {
  const urlExt = path.extname(parsedUrl.pathname).toLowerCase();
  const ext = AUDIO_EXTENSIONS.has(urlExt) ? urlExt : ".sfx";

  const baseNameWithoutExt = item.name.replace(/\.[a-z0-9]{1,5}$/i, "");
  const sanitizedBase = baseNameWithoutExt
    .replace(/[<>:"/\\|?*\0]/g, " ")
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._-]/g, "")
    .replace(/^\.+/, "")
    .replace(/\.+$/, "")
    .slice(0, 80);

  const safeStem = sanitizedBase.length > 0 ? sanitizedBase : "sfx";
  return `${safeStem}${ext}`;
}

async function walkLocalAudioFiles(
  rootDir: string,
  currentDir: string,
  results: { fullPath: string; relPath: string }[],
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await walkLocalAudioFiles(rootDir, fullPath, results);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (AUDIO_EXTENSIONS.has(ext)) {
        const relPath = path.relative(rootDir, fullPath).replace(/\\/g, "/");
        results.push({ fullPath, relPath });
      }
    }
  }
}

export class SfxCatalog {
  private readonly localDirs: readonly string[];
  private readonly manifestPaths: readonly string[];
  private readonly freesoundApiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly maxDownloadBytes: number;
  private readonly allowLoopbackHttp: boolean;

  constructor(opts: SfxCatalogOptions = {}) {
    this.localDirs = opts.localDirs ?? [];
    this.manifestPaths = opts.manifestPaths ?? [];
    this.freesoundApiKey =
      typeof opts.freesoundApiKey === "string" && opts.freesoundApiKey.trim().length > 0
        ? opts.freesoundApiKey.trim()
        : undefined;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;

    const maxBytes = opts.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        "maxDownloadBytes must be a positive safe integer",
      );
    }
    this.maxDownloadBytes = maxBytes;
    this.allowLoopbackHttp = opts.allowLoopbackHttp === true;
  }

  async search(rawParams: SfxSearchInput): Promise<SfxSearchResult> {
    const parsedParams = SfxSearchParamsSchema.safeParse(rawParams);
    if (!parsedParams.success) {
      throw new PulseError("ERR_INVALID_PARAMS", "Invalid SFX search parameters", {
        issues: parsedParams.error.issues,
      });
    }

    const params = parsedParams.data;
    const allowedSet = new Set<SfxLicense>(params.allowedLicenses);
    const queryTokens = tokenizeQuery(params.query);
    const warnings: string[] = [];

    const localItems = allowedSet.has("LOCAL")
      ? await this.searchLocalDirs(queryTokens, warnings)
      : [];
    const manifestItems = await this.searchManifests(queryTokens, allowedSet, warnings);
    const freesoundItems =
      this.freesoundApiKey !== undefined && (allowedSet.has("CC0") || allowedSet.has("CC-BY"))
        ? await this.searchFreesound(params, allowedSet, warnings)
        : [];

    // Combine in priority order: local > cc0-manifest > freesound
    const combined: SfxItem[] = [...localItems, ...manifestItems, ...freesoundItems];

    const filtered = combined.filter((item) => {
      if (!allowedSet.has(item.license)) {
        return false;
      }
      if (params.minDurationSec !== undefined) {
        if (item.durationSec === undefined || item.durationSec < params.minDurationSec) {
          return false;
        }
      }
      if (params.maxDurationSec !== undefined) {
        if (item.durationSec === undefined || item.durationSec > params.maxDurationSec) {
          return false;
        }
      }
      return true;
    });

    // Deduplicate by sha256 (preferring local over remote) and by id
    const seenHashes = new Set<string>();
    const seenIds = new Set<string>();
    const deduped: SfxItem[] = [];

    for (const item of filtered) {
      if (seenIds.has(item.id)) {
        continue;
      }
      if (item.sha256 !== undefined) {
        const normHash = item.sha256.toLowerCase();
        if (seenHashes.has(normHash)) {
          continue;
        }
        seenHashes.add(normHash);
      }
      seenIds.add(item.id);
      deduped.push(item);
    }

    return SfxSearchResultSchema.parse({
      items: deduped.slice(0, params.limit),
      totalMatches: deduped.length,
      warnings,
    });
  }

  async download(
    item: SfxItem,
    targetDir: string,
    opts?: SfxDownloadOptions,
  ): Promise<{ localPath: string; attributionPath?: string }> {
    const parsedItem = SfxItemSchema.safeParse(item);
    if (!parsedItem.success) {
      throw new PulseError("ERR_INVALID_PARAMS", "Invalid SFX item", {
        issues: parsedItem.error.issues,
      });
    }
    const validItem = parsedItem.data;

    if (
      typeof targetDir !== "string" ||
      targetDir.trim().length === 0 ||
      targetDir.includes("\0")
    ) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        "targetDir must be a non-empty string without NUL bytes",
      );
    }

    const allowedList = opts?.allowedLicenses ?? [...DEFAULT_ALLOWED_LICENSES];
    const allowedSet = new Set<SfxLicense>();
    for (const lic of allowedList) {
      const checked = SfxLicenseSchema.safeParse(lic);
      if (!checked.success) {
        throw new PulseError("ERR_INVALID_PARAMS", `Invalid allowed license: ${String(lic)}`);
      }
      allowedSet.add(checked.data);
    }

    if (!allowedSet.has(validItem.license)) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        `SFX item license "${validItem.license}" is not permitted by allowedLicenses`,
        { itemId: validItem.id, license: validItem.license },
      );
    }

    // Reuse existing localPath when available and valid
    if (validItem.localPath !== undefined) {
      if (validItem.localPath.includes("\0")) {
        throw new PulseError("ERR_INVALID_PARAMS", "item.localPath contains NUL bytes");
      }
      const resolvedLocal = path.resolve(validItem.localPath);
      let existingStat: Awaited<ReturnType<typeof stat>> | null = null;
      try {
        existingStat = await stat(resolvedLocal);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }

      if (existingStat !== null && existingStat.isFile()) {
        if (validItem.sha256 !== undefined) {
          const expected = validItem.sha256.toLowerCase();
          const fullDigest = (await computeFullSha256(resolvedLocal)).toLowerCase();
          if (fullDigest !== expected) {
            const partialDigest =
              validItem.source === "local"
                ? (await computePartialSha256(resolvedLocal)).toLowerCase()
                : null;
            if (partialDigest !== expected) {
              throw new PulseError("ERR_HOST_EXECUTION", "SHA-256 mismatch for local SFX file", {
                localPath: resolvedLocal,
                expected,
                actual: fullDigest,
              });
            }
          }
        }
        return { localPath: resolvedLocal };
      }
    }

    if (validItem.downloadUrl === undefined) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `SFX item "${validItem.id}" has neither an existing localPath nor a downloadUrl`,
      );
    }

    const allowLoopback = opts?.allowLoopbackHttp ?? this.allowLoopbackHttp;
    const parsedUrl = assertSafeDownloadUrl(validItem.downloadUrl, allowLoopback);

    const resolvedTargetDir = path.resolve(targetDir);
    const filename = buildSafeFilename(validItem, parsedUrl);
    const destinationPath = path.resolve(resolvedTargetDir, filename);

    // Ensure generated filename stays strictly within targetDir
    const relCheck = path.relative(resolvedTargetDir, destinationPath);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      throw new PulseError("ERR_PERMISSION_DENIED", "Refusing path traversal outside targetDir");
    }

    let computedSha256 = "";

    const { publishedPath } = await stageAndPublishFile({
      destinationPath,
      overwrite: opts?.overwrite ?? false,
      writeTemp: async (tempPath) => {
        const MAX_REDIRECTS = 3;
        let currentUrl = parsedUrl;
        let response: Response | null = null;

        for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
          const headers: Record<string, string> = {};
          if (
            this.freesoundApiKey !== undefined &&
            currentUrl.hostname.toLowerCase() === "freesound.org"
          ) {
            headers["Authorization"] = `Token ${this.freesoundApiKey}`;
          }

          let res: Response;
          try {
            res = await this.fetchImpl(currentUrl.toString(), {
              headers,
              redirect: "manual",
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new PulseError(
              "ERR_HOST_EXECUTION",
              `SFX download failed: ${redactSecret(msg, this.freesoundApiKey)}`,
            );
          }

          if (res.url && res.url.trim().length > 0) {
            assertSafeDownloadUrl(res.url, allowLoopback);
          }

          if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get("location");
            await res.body?.cancel().catch(() => {});
            if (!location) {
              throw new PulseError(
                "ERR_HOST_EXECUTION",
                `SFX download received HTTP ${res.status} without Location header`,
              );
            }
            if (redirectCount === MAX_REDIRECTS) {
              throw new PulseError("ERR_HOST_EXECUTION", "SFX download exceeded maximum redirects");
            }
            const nextUrl = new URL(location, currentUrl);
            currentUrl = assertSafeDownloadUrl(nextUrl.toString(), allowLoopback);
            continue;
          }

          response = res;
          break;
        }

        if (response === null) {
          throw new PulseError("ERR_HOST_EXECUTION", "SFX download failed to obtain response");
        }

        if (!response.ok) {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            `SFX download failed with HTTP ${response.status}`,
            { status: response.status },
          );
        }

        const contentLengthHeader = response.headers.get("content-length");
        if (contentLengthHeader !== null) {
          const declaredBytes = Number(contentLengthHeader);
          if (Number.isFinite(declaredBytes) && declaredBytes > this.maxDownloadBytes) {
            await response.body?.cancel().catch(() => {});
            throw new PulseError(
              "ERR_PERMISSION_DENIED",
              `SFX download exceeds maxDownloadBytes (${this.maxDownloadBytes})`,
              { maxDownloadBytes: this.maxDownloadBytes, contentLength: declaredBytes },
            );
          }
        }

        const hash = createHash("sha256");
        const handle = await open(tempPath, "w");
        let totalBytes = 0;

        try {
          if (response.body !== null) {
            const reader = response.body.getReader();
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) {
                  break;
                }
                totalBytes += value.byteLength;
                if (totalBytes > this.maxDownloadBytes) {
                  await reader.cancel().catch(() => {});
                  throw new PulseError(
                    "ERR_PERMISSION_DENIED",
                    `SFX download exceeds maxDownloadBytes (${this.maxDownloadBytes})`,
                    { maxDownloadBytes: this.maxDownloadBytes },
                  );
                }
                hash.update(value);
                await handle.write(value);
              }
            } finally {
              reader.releaseLock();
            }
          } else {
            const buf = Buffer.from(await response.arrayBuffer());
            if (buf.byteLength > this.maxDownloadBytes) {
              throw new PulseError(
                "ERR_PERMISSION_DENIED",
                `SFX download exceeds maxDownloadBytes (${this.maxDownloadBytes})`,
                { maxDownloadBytes: this.maxDownloadBytes },
              );
            }
            hash.update(buf);
            await handle.write(buf);
          }
        } finally {
          await handle.close();
        }

        computedSha256 = hash.digest("hex");
      },
      verifyTemp: async () => {
        if (validItem.sha256 !== undefined) {
          const expected = validItem.sha256.toLowerCase();
          if (computedSha256.toLowerCase() !== expected) {
            throw new PulseError("ERR_HOST_EXECUTION", "SHA-256 mismatch on downloaded SFX", {
              expected,
              actual: computedSha256.toLowerCase(),
            });
          }
        }
      },
    });

    if (validItem.license === "CC-BY") {
      const attributionFilePath = path.join(
        path.dirname(publishedPath),
        `${path.basename(publishedPath)}.attribution.json`,
      );
      const attributionPayload = {
        name: validItem.name,
        license: validItem.license,
        attribution: validItem.attribution ?? `${validItem.name} (${validItem.source})`,
        source: validItem.source,
        downloadedAt: new Date().toISOString(),
      };

      const attrResult = await stageAndPublishFile({
        destinationPath: attributionFilePath,
        immutableInputPaths: [publishedPath],
        overwrite: true,
        writeTemp: async (tempPath) => {
          const handle = await open(tempPath, "w");
          try {
            await handle.writeFile(JSON.stringify(attributionPayload, null, 2) + "\n", "utf8");
          } finally {
            await handle.close();
          }
        },
      });

      return {
        localPath: publishedPath,
        attributionPath: attrResult.publishedPath,
      };
    }

    return { localPath: publishedPath };
  }

  private async searchLocalDirs(
    queryTokens: readonly string[],
    warnings: string[],
  ): Promise<SfxItem[]> {
    const items: SfxItem[] = [];

    for (const rawDir of this.localDirs) {
      const resolvedDir = path.resolve(rawDir);
      const discovered: { fullPath: string; relPath: string }[] = [];
      try {
        await walkLocalAudioFiles(resolvedDir, resolvedDir, discovered);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Failed to scan local SFX directory "${resolvedDir}": ${msg}`);
        continue;
      }

      for (const file of discovered) {
        const fileName = path.basename(file.fullPath, path.extname(file.fullPath));
        const searchable = `${fileName} ${file.relPath}`;
        if (!matchesAllTokens(searchable, queryTokens)) {
          continue;
        }

        let sha256: string;
        try {
          sha256 = await computePartialSha256(file.fullPath);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          warnings.push(`Failed to hash local SFX "${file.fullPath}": ${msg}`);
          continue;
        }

        const derivedTags = Array.from(
          new Set(tokenizeQuery(file.relPath.replace(/\.[^.]+$/, ""))),
        );
        const candidate = SfxItemSchema.safeParse({
          id: `local:${sha256.slice(0, 12)}:${file.relPath}`,
          source: "local",
          name: fileName,
          tags: derivedTags,
          license: "LOCAL",
          localPath: file.fullPath,
          sha256,
        });
        if (candidate.success) {
          items.push(candidate.data);
        }
      }
    }

    return items;
  }

  private async searchManifests(
    queryTokens: readonly string[],
    allowedSet: ReadonlySet<SfxLicense>,
    warnings: string[],
  ): Promise<SfxItem[]> {
    const items: SfxItem[] = [];

    for (const rawManifestPath of this.manifestPaths) {
      const resolvedManifest = path.resolve(rawManifestPath);
      let rawJson: unknown;
      try {
        const text = await readFile(resolvedManifest, "utf8");
        rawJson = JSON.parse(text) as unknown;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Failed to read SFX manifest "${resolvedManifest}": ${msg}`);
        continue;
      }

      if (!Array.isArray(rawJson)) {
        warnings.push(`SFX manifest "${resolvedManifest}" must contain a JSON array`);
        continue;
      }

      const manifestDir = path.dirname(resolvedManifest);
      for (let i = 0; i < rawJson.length; i += 1) {
        const entry = rawJson[i] as Record<string, unknown> | null;
        if (entry === null || typeof entry !== "object") {
          continue;
        }

        const parsedLicense = SfxLicenseSchema.safeParse(entry["license"]);
        if (!parsedLicense.success) {
          warnings.push(
            `Skipped manifest entry ${i} in "${resolvedManifest}" due to disallowed license "${String(entry["license"] ?? "unknown")}"`,
          );
          continue;
        }
        const license = parsedLicense.data;
        if (!allowedSet.has(license)) {
          continue;
        }

        const name = typeof entry["name"] === "string" ? entry["name"].trim() : "";
        if (name.length === 0) {
          continue;
        }
        const tags = Array.isArray(entry["tags"])
          ? entry["tags"].filter((t): t is string => typeof t === "string")
          : [];
        const attribution =
          typeof entry["attribution"] === "string" && entry["attribution"].trim().length > 0
            ? entry["attribution"].trim()
            : undefined;

        const searchable = [name, ...tags, attribution ?? ""].join(" ");
        if (!matchesAllTokens(searchable, queryTokens)) {
          continue;
        }

        const id =
          typeof entry["id"] === "string" && entry["id"].trim().length > 0
            ? entry["id"].trim()
            : `manifest:${i}:${name}`;
        const durationSec =
          typeof entry["durationSec"] === "number" &&
          Number.isFinite(entry["durationSec"]) &&
          entry["durationSec"] >= 0
            ? entry["durationSec"]
            : undefined;
        const downloadUrl =
          typeof entry["downloadUrl"] === "string" && entry["downloadUrl"].trim().length > 0
            ? entry["downloadUrl"].trim()
            : undefined;
        const localPath =
          typeof entry["localPath"] === "string" && entry["localPath"].trim().length > 0
            ? path.resolve(manifestDir, entry["localPath"].trim())
            : undefined;
        const sha256 =
          typeof entry["sha256"] === "string" && SHA256_HEX_RE.test(entry["sha256"].trim())
            ? entry["sha256"].trim().toLowerCase()
            : undefined;

        const parsedItem = SfxItemSchema.safeParse({
          id,
          source: "cc0-manifest",
          name,
          tags,
          license,
          ...(durationSec !== undefined ? { durationSec } : {}),
          ...(attribution !== undefined ? { attribution } : {}),
          ...(localPath !== undefined ? { localPath } : {}),
          ...(downloadUrl !== undefined ? { downloadUrl } : {}),
          ...(sha256 !== undefined ? { sha256 } : {}),
        });

        if (parsedItem.success) {
          items.push(parsedItem.data);
        } else {
          warnings.push(`Skipped invalid manifest entry "${id}" in "${resolvedManifest}"`);
        }
      }
    }

    return items;
  }

  private async searchFreesound(
    params: SfxSearchParams,
    allowedSet: ReadonlySet<SfxLicense>,
    warnings: string[],
  ): Promise<SfxItem[]> {
    const apiKey = this.freesoundApiKey;
    if (apiKey === undefined) {
      return [];
    }

    const url = new URL("https://freesound.org/apiv2/search/text/");
    url.searchParams.set("query", params.query);
    url.searchParams.set("fields", "id,name,tags,duration,license,username,previews,download");
    url.searchParams.set("page_size", String(Math.min(50, Math.max(params.limit * 2, 15))));

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        headers: {
          Authorization: `Token ${apiKey}`,
          Accept: "application/json",
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Freesound search failed: ${redactSecret(msg, apiKey)}`);
      return [];
    }

    if (!response.ok) {
      warnings.push(`Freesound search failed with HTTP ${response.status}`);
      return [];
    }

    let payload: FreesoundSearchResponse;
    try {
      payload = (await response.json()) as FreesoundSearchResponse;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Freesound search returned invalid JSON: ${redactSecret(msg, apiKey)}`);
      return [];
    }

    const rawResults = Array.isArray(payload.results) ? payload.results : [];
    const items: SfxItem[] = [];

    for (const rawEntry of rawResults) {
      const entry = rawEntry as FreesoundResultItem | null;
      if (entry === null || typeof entry !== "object") {
        continue;
      }

      const rawLicenseUrl = typeof entry.license === "string" ? entry.license.trim() : "";
      const mappedLicense = mapFreesoundLicense(rawLicenseUrl);
      if (mappedLicense === null || !allowedSet.has(mappedLicense)) {
        continue;
      }

      const name = typeof entry.name === "string" ? entry.name.trim() : "";
      if (name.length === 0 || entry.id === undefined) {
        continue;
      }

      const username =
        typeof entry.username === "string" && entry.username.trim().length > 0
          ? entry.username.trim()
          : "unknown";
      const attribution = `"${name}" by ${username} (${rawLicenseUrl})`;

      const previews =
        entry.previews !== null && typeof entry.previews === "object" ? entry.previews : undefined;
      const previewCandidates = [
        previews?.["preview-hq-mp3"],
        previews?.["preview-lq-mp3"],
        previews?.["preview-hq-ogg"],
        entry.download,
      ];
      const downloadUrl = previewCandidates.find(
        (candidate): candidate is string =>
          typeof candidate === "string" && candidate.trim().startsWith("https://"),
      );

      const durationSec =
        typeof entry.duration === "number" && Number.isFinite(entry.duration) && entry.duration >= 0
          ? entry.duration
          : undefined;
      const tags = Array.isArray(entry.tags)
        ? entry.tags.filter((t): t is string => typeof t === "string")
        : [];

      const parsedItem = SfxItemSchema.safeParse({
        id: `freesound:${String(entry.id)}`,
        source: "freesound",
        name,
        tags,
        license: mappedLicense,
        attribution,
        ...(durationSec !== undefined ? { durationSec } : {}),
        ...(downloadUrl !== undefined ? { downloadUrl } : {}),
      });

      if (parsedItem.success) {
        items.push(parsedItem.data);
      }
    }

    return items;
  }
}
