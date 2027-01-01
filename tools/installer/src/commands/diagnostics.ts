import { PULSE_CLI_VERSION } from "../version.js";
import { formatDoctorReport, runDoctor, type DoctorOptions, type DoctorReport } from "./doctor.js";

export const REDACTED_PLACEHOLDER = "[REDACTED]";

const SAFE_ENV_ALLOWLIST = ["PULSE_CLIENT_ID", "PULSE_PREMIERE_RUNTIME", "CI", "NODE_ENV"] as const;

const SENSITIVE_KEY_PATTERN =
  /(?:secret|token|password|passphrase|pairing[-_]?key|session[-_]?key|api[-_]?key|private[-_]?key|auth(?:orization)?|credential|cookie|hmac|cipher|dpapi|(?:^|[_-])pin(?:$|[_-])|pin[-_]?code|pairingPin|pinCode)/i;

const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const AUTH_HEADER_PATTERN =
  /((?<![A-Za-z0-9_.-])(?:["'])?(?:[A-Za-z0-9_.-]*[_.-])?authorization(?:["'])?\s*[:=]\s*)(?:(")[^"]*(")|(')[^']*(')|((?:Bearer|Basic|Token|ApiKey)[ \t]+)(?:\[REDACTED\]|[^\s,;}\]]+)|(Digest[ \t]+)(?:\[REDACTED\]|[^\r\n;}\]])+|(?:\[REDACTED\]|[^\r\n;}\]])+)/gi;

const BEARER_TOKEN_PATTERN = /\b(Bearer[ \t]+)(?:\[REDACTED\]|[^\s,;}"']+)/gi;

const KV_SECRET_PATTERN =
  /((?<![A-Za-z0-9_.-])(?:["'])?(?:(?:[A-Za-z0-9_.-]*[_.-])?(?:pairing[-_]?key|session[-_]?key|session[-_]?token|auth[-_]?token|api[-_]?key|access[-_]?token|refresh[-_]?token|private[-_]?key|secret[-_]?key|signing[-_]?key|encryption[-_]?key|master[-_]?key|credential|secret|token|password|passphrase|hmac|dpapi|pin(?:[-_]?code)?)|pairingPin|pinCode)(?:["'])?\s*[:=]\s*)(?:\[REDACTED\]|"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi;

const PAIRING_BUNDLE_PATTERN = /\bpulse-pair-v\d+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/gi;

const LONG_HEX_SECRET_PATTERN = /(?<![0-9a-fA-F])[0-9a-fA-F]{40,}(?![0-9a-fA-F])/g;

export interface DiagnosticsOptions extends DoctorOptions {
  cliVersion?: string;
  now?: () => Date;
}

export interface DiagnosticsEnvironment {
  cliVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  timestamp: string;
  safeEnv: Record<string, string>;
}

export interface DiagnosticsReport {
  ok: boolean;
  generatedAt: string;
  cliVersion: string;
  environment: DiagnosticsEnvironment;
  doctor: DoctorReport;
  redacted: true;
}

/** Fail-closed string sanitizer that strips Bearer tokens, secret assignments, pairing bundles, PEM keys, and 40+ hex secrets. */
export function redactDiagnosticsString(input: string): string {
  return input
    .replace(PEM_PRIVATE_KEY_PATTERN, REDACTED_PLACEHOLDER)
    .replace(
      AUTH_HEADER_PATTERN,
      (
        _match,
        prefix: string,
        dqOpen: string | undefined,
        dqClose: string | undefined,
        sqOpen: string | undefined,
        sqClose: string | undefined,
        singleTokenScheme: string | undefined,
        digestScheme: string | undefined,
      ) => {
        if (dqOpen && dqClose) {
          return `${prefix}"${REDACTED_PLACEHOLDER}"`;
        }
        if (sqOpen && sqClose) {
          return `${prefix}'${REDACTED_PLACEHOLDER}'`;
        }
        return `${prefix}${singleTokenScheme ?? digestScheme ?? ""}${REDACTED_PLACEHOLDER}`;
      },
    )
    .replace(BEARER_TOKEN_PATTERN, `$1${REDACTED_PLACEHOLDER}`)
    .replace(KV_SECRET_PATTERN, `$1${REDACTED_PLACEHOLDER}`)
    .replace(PAIRING_BUNDLE_PATTERN, REDACTED_PLACEHOLDER)
    .replace(LONG_HEX_SECRET_PATTERN, REDACTED_PLACEHOLDER);
}

function redactRecursive(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    return redactDiagnosticsString(value);
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return REDACTED_PLACEHOLDER;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (seen.has(value)) {
    return "[Circular]";
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactRecursive(item, seen));
    }
    if (value instanceof Error) {
      return {
        name: redactDiagnosticsString(value.name),
        message: redactDiagnosticsString(value.message),
      };
    }

    const source = value as Record<string, unknown>;
    const cloned: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(source)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        cloned[key] = REDACTED_PLACEHOLDER;
      } else {
        cloned[key] = redactRecursive(entry, seen);
      }
    }
    return cloned;
  } finally {
    seen.delete(value);
  }
}

/** Deep-clones any diagnostics payload while recursively redacting sensitive keys and embedded secrets. */
export function redactDiagnosticsValue<T>(value: T): T {
  return redactRecursive(value, new WeakSet<object>()) as T;
}

function collectSafeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const safeEnv: Record<string, string> = {};
  for (const key of SAFE_ENV_ALLOWLIST) {
    const val = env[key];
    if (typeof val === "string" && val.length > 0) {
      safeEnv[key] = val;
    }
  }
  return safeEnv;
}

/** Runs read-only doctor checks and returns a strictly redacted diagnostics bundle safe for sharing. */
export async function runDiagnostics(options: DiagnosticsOptions = {}): Promise<DiagnosticsReport> {
  const doctorReport = await runDoctor(options);
  const generatedAt = (options.now ? options.now() : new Date()).toISOString();
  const cliVersion = options.cliVersion ?? PULSE_CLI_VERSION;
  const platform = options.platform ?? process.platform;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const env = options.env ?? process.env;

  const rawReport: DiagnosticsReport = {
    ok: doctorReport.ok,
    generatedAt,
    cliVersion,
    environment: {
      cliVersion,
      platform,
      arch: process.arch,
      nodeVersion,
      timestamp: generatedAt,
      safeEnv: collectSafeEnv(env),
    },
    doctor: doctorReport,
    redacted: true,
  };

  return redactDiagnosticsValue(rawReport);
}

/** Formats a human-readable, defense-in-depth redacted report for `pulse diagnostics`. */
export function formatDiagnosticsReport(report: DiagnosticsReport): string {
  const safeReport = redactDiagnosticsValue(report);
  const envEntries = Object.entries(safeReport.environment.safeEnv);
  const envSummary =
    envEntries.length > 0
      ? envEntries.map(([key, value]) => `${key}=${value}`).join(", ")
      : "(none)";

  const lines = [
    `Pulse Diagnostics v${safeReport.cliVersion}: ${safeReport.ok ? "OK" : "ISSUES FOUND"}`,
    `Generated: ${safeReport.generatedAt}`,
    `Environment: ${safeReport.environment.platform}/${safeReport.environment.arch} | Node.js v${safeReport.environment.nodeVersion}`,
    `Safe Env: ${envSummary}`,
    "",
    formatDoctorReport(safeReport.doctor).trimEnd(),
    "",
    "[Redaction: enabled]",
  ];

  return `${redactDiagnosticsString(lines.join("\n"))}\n`;
}
