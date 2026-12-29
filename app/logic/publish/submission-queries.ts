export const OPEN_SUBMISSION_PULLS_QUERY = `
query OpenSubmissionPulls($owner: String!, $repo: String!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: OPEN, first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        headRefOid
        files(first: 100) { nodes { path } }
      }
    }
  }
}`;

export function buildSubmissionBlobQuery(
    owner: string,
    repo: string,
    items: Array<{ pull: { headRefOid: string }; path: string }>,
) {
    const fields = items
        .map((item, index) => {
            const expression = `${item.pull.headRefOid}:${item.path}`;
            return `    f${index}: object(expression: ${JSON.stringify(expression)}) { ... on Blob { text } }`;
        })
        .join("\n");
    return `query OpenSubmissionBlobs {\n  repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) {\n${fields}\n  }\n}`;
}
