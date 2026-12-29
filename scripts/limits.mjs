// How often each step may run on one pull request. Together here, because every fix
// needs its own review and test. When a limit is reached, the owner decides.

/** Fixes the fix loop may ask for. */
export const MAX_ROUNDS = 3;

/** Fixes the owner may ask for with "/fix". */
export const MAX_FIXES = 2;

/** The first version, and one after each fix. */
const VERSIONS = 1 + MAX_ROUNDS + MAX_FIXES;
export const MAX_REVIEWS = VERSIONS;
export const MAX_TESTS = VERSIONS;
