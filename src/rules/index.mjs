import { dipRules } from './dip.mjs';
import { ispRules } from './isp.mjs';
import { lspRules } from './lsp.mjs';
import { ocpRules } from './ocp.mjs';
import { srpRules } from './srp.mjs';

export const DEFAULT_RULES = Object.freeze([
  ...srpRules,
  ...ocpRules,
  ...lspRules,
  ...ispRules,
  ...dipRules,
]);
