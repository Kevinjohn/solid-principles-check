import { dipRules } from './dip.mjs';
import { lspRules } from './lsp.mjs';
import { srpRules } from './srp.mjs';

export const DEFAULT_RULES = Object.freeze([
  ...srpRules,
  ...lspRules,
  ...dipRules,
]);
