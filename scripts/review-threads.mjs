// Reads a pull request's review threads, which only GitHub's GraphQL API has.
const THREADS = `query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(last: 100) {
        nodes {
          isResolved
          isOutdated
          path
          line
          comments(first: 50) {
            nodes {
              body
              author { __typename login }
              originalCommit { oid }
              userContentEdits(first: 20) { totalCount nodes { editor { login } } }
            }
          }
        }
      }
    }
  }
}`;

export function getThreads(gh, repo, number) {
  const [owner, name] = repo.split("/");
  const { data } = JSON.parse(
    gh(
      ...["api", "graphql", "-f", `query=${THREADS}`],
      ...["-f", `owner=${owner}`, "-f", `name=${name}`],
      ...["-F", `number=${number}`],
    ),
  );
  return data.repository.pullRequest.reviewThreads.nodes;
}
