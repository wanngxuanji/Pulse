export {
  isInsideDirectory,
  isReferenceSkillsPath,
  listAvailableSkills,
  normalizeForComparison,
  parseSkillFrontmatter,
  type ParsedSkillFrontmatter,
} from "./catalog.js";

export { installSkills, type InstallSkillsOptions } from "./installer.js";

export {
  createDefaultReferenceBreakdownMediaServices,
  extractAeProjectStyle,
  extractPremiereProjectStyle,
  extractReferenceBreakdown,
  type ExtractAeProjectStyleInput,
  type ExtractPremiereProjectStyleInput,
  type ExtractReferenceBreakdownInput,
  type ReferenceBreakdownMediaServices,
} from "./learning.js";
