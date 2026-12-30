/**
 * The result of a commit's "checks" job, or undefined while it is missing or running.
 * "get" reads a path of the repository from GitHub's API.
 */
export function getChecks(get, head) {
  const { check_runs: runs } = get(
    `commits/${head}/check-runs?check_name=checks`,
  );
  if (runs.length === 0 || runs.some(({ status }) => status !== "completed")) {
    return undefined;
  }
  const failed = runs.filter(({ conclusion }) => conclusion !== "success");
  // Stopped by hand or by GitHub, so it says nothing about the code.
  if (failed.some(({ conclusion }) => conclusion !== "failure")) {
    return undefined;
  }
  const failedSteps = failed.flatMap(({ id }) =>
    get(`actions/jobs/${id}`)
      .steps.filter(({ conclusion }) => conclusion === "failure")
      .map(({ name }) => name),
  );
  return { passed: failed.length === 0, failedSteps };
}

/** The result of a commit's AI test, or undefined while there is none. */
export const getAiTest = (get, head) =>
  get(`commits/${head}/status?per_page=100`).statuses.find(
    ({ context }) => context === "AI test",
  );
