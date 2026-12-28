export {
  CEP_BUNDLE_IDS,
  CEP_HOST_JSX_FILES,
  MACOS_ADOBE_APP_BUNDLES,
  MACOS_ADOBE_APP_DIRS,
  resolveCepExtensionsDir,
  resolveDefaultRepoRoot,
  resolveMcpConfigPath,
  resolvePulseDataDir,
  resolvePulsePaths,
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
  defaultExecFile,
  deployCepExtension,
  enableMacOsCsxsDebugMode,
  enableWindowsCsxsDebugMode,
  inspectCepBundle,
  type CepBundleValidationResult,
  type DeployCepExtensionOptions,
  type DeployCepExtensionResult,
  type EnableCsxsDebugModeOptions,
  type EnableCsxsDebugModeResult,
  type ExecFileFn,
  type ExecFileOptions,
} from "./cep-deploy.js";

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
  formatDoctorReport,
  runDoctor,
  type DoctorCheck,
  type DoctorCheckStatus,
  type DoctorOptions,
  type DoctorReport,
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
