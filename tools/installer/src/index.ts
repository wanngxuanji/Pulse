export {
  ADOBE_DISCOVERY_YEARS,
  CEP_BUNDLE_IDS,
  CEP_HOST_JSX_FILES,
  MACOS_ADOBE_APP_BUNDLES,
  MACOS_ADOBE_APP_DIRS,
  UXP_BUNDLE_ID,
  discoverAdobeInstallPaths,
  resolveCepExtensionsDir,
  resolveDefaultRepoRoot,
  resolveMcpConfigPath,
  resolvePulseDataDir,
  resolvePulsePaths,
  type AdobeDiscoveryExecFn,
  type DiscoverAdobeInstallPathsOptions,
  type DiscoveredAdobeInstallPaths,
  type PulsePaths,
  type ResolvePulsePathsOptions,
} from "./paths.js";

export {
  buildPulseMcpServers,
  formatTomlBasicString,
  mergeCodexTomlMcpConfig,
  mergeJsonMcpConfig,
  type BuildPulseMcpServersOptions,
  type McpMergeOptions,
  type McpMergeResult,
  type McpServerDefinition,
} from "./mcp-config.js";

export {
  CSXS_MACOS_DOMAINS,
  CSXS_REGISTRY_KEYS,
  CSXS_VERSIONS,
  defaultExecFile,
  deployCepExtension,
  enableCsxsDebugMode,
  enableMacOsCsxsDebugMode,
  enableWindowsCsxsDebugMode,
  inspectCepBundle,
  stopCepHtmlEngine,
  type CepBundleValidationResult,
  type DeployCepExtensionOptions,
  type DeployCepExtensionResult,
  type EnableCsxsDebugModeOptions,
  type EnableCsxsDebugModeResult,
  type ExecFileFn,
  type ExecFileOptions,
  type StopCepHtmlEngineOptions,
  type StopCepHtmlEngineResult,
} from "./cep-deploy.js";

export {
  readInstalledCepHashStore,
  writeInstalledCepHashStore,
  type InstalledCepHashStore,
  type InstalledCepRecord,
} from "./cep-hash-store.js";

export {
  computeBundleContentHash,
  parseCepManifestVersion,
  verifyCepSignature,
  type CepSignatureVerificationOptions,
  type CepSignatureVerificationResult,
} from "./cep-signature.js";

export {
  DEFAULT_UPIA_SEARCH_PATHS,
  MIN_PREMIERE_UXP_VERSION,
  MIN_UDT_VERSION,
  UXP_REQUIRED_FILES,
  compareSemver,
  deployUxpBundle,
  detectPremiereVersion,
  detectUpiaBinary,
  detectUxpDeveloperTool,
  inspectUxpBundle,
  installUxpCcxWithUpia,
  type DeployUxpBundleOptions,
  type DeployUxpBundleResult,
  type DetectPremiereVersionOptions,
  type DetectUpiaBinaryOptions,
  type DetectUpiaBinaryResult,
  type DetectUxpDeveloperToolOptions,
  type DetectUxpDeveloperToolResult,
  type InspectUxpBundleResult,
  type InstallUxpCcxWithUpiaOptions,
  type InstallUxpCcxWithUpiaResult,
  type UxpManifestSummary,
} from "./uxp-deploy.js";

export {
  formatUxpBridgeStatus,
  runUxpBridge,
  type RunUxpBridgeOptions,
} from "./commands/uxp-bridge.js";

export {
  formatSetupResult,
  runSetup,
  type SetupMcpClientReceipt,
  type SetupOptions,
  type SetupResult,
} from "./commands/setup.js";

export {
  formatPairResult,
  runPair,
  type PairOptions,
  type PairResult,
  type PairVerificationClient,
  type PairVerificationClientOptions,
} from "./commands/pair.js";

export {
  REDACTED_PLACEHOLDER,
  formatDiagnosticsReport,
  redactDiagnosticsString,
  redactDiagnosticsValue,
  runDiagnostics,
  type DiagnosticsEnvironment,
  type DiagnosticsOptions,
  type DiagnosticsReport,
} from "./commands/diagnostics.js";

export {
  formatDoctorReport,
  runDoctor,
  scanCepSignatureFailureLogs,
  type CepSignatureFailureHit,
  type DoctorCheck,
  type DoctorCheckStatus,
  type DoctorOptions,
  type DoctorReport,
  type ScanCepSignatureFailureLogsOptions,
  type ScanCepSignatureFailureLogsResult,
} from "./commands/doctor.js";

export {
  formatSkillsInstall,
  formatSkillsList,
  runSkillsInstall,
  runSkillsList,
  type SkillsInstallCommandOptions,
  type SkillsListOptions,
  type SkillsListResult,
} from "./commands/skills.js";

export {
  PULSE_CLI_VERSION,
  getCliHelpText,
  parseCliCommand,
  runCli,
  type CliRuntimeDeps,
  type ParsedCliCommand,
} from "./cli.js";
