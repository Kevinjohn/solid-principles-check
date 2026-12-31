// Static defaults for the published CLI, configuration and rule reference.
// Loading these must not initialise a compiler or the analysis pipeline.
export {
  dependencyDirectory, diagnosticLabel, exampleLanguage, ignorePatterns, missingFileDiagnostic,
  overrideDescription, overrideReason, ruleExamples,
} from './ts-js.mjs';
