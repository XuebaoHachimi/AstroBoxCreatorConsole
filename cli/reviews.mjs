import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { catalog, protocol, queries, config } from "./creator.mjs";

const execute = promisify(execFile);
const base = "https://api.github.com/repos/AstralSightStudios/AstroBox-Repo";
const { submissionCsvFileName, submissionRequestFileName } = config.STATIC_CONFIG;
function submissionFile(path) {
  return protocol.isSubmissionFilePath(path) && path.split("/").length === 4 &&
    [submissionCsvFileName, submissionRequestFileName].includes(path.split("/").at(-1));
}

function record(index, number, path, text) {
  const dir = protocol.extractSubmissionPathFromFilePath(path);
  const key = number + "/" + dir;
  const row = index.get(key) ?? { number, path: dir };
  try {
    if (path.endsWith("/" + submissionCsvFileName)) {
      row.itemId = catalog.parseSubmissionCsv(text).id;
      if (!row.itemId) throw new Error("空 ID");
    } else {
      const request = protocol.parseSubmissionRequestJson(text);
      if (request.mode !== "create") row.originalId = request.original_id;
    }
  } catch (error) {
    throw new Error("无法解析在审 PR #" + number + " " + path + " " + error.message);
  }
  index.set(key, row);
}

// The unauthenticated path only reads this owner's PRs to stay within the public API limit.
export async function ownerReviews(owner, get) {
  const index = new Map();
  for (let page = 1; ; page++) {
    const pulls = await get(base + "/pulls?state=open&per_page=100&page=" + page);
    if (!Array.isArray(pulls)) throw new Error("无法读取在审 PR 列表");
    for (const pr of pulls) {
      if (pr.user?.login?.toLowerCase() !== owner.toLowerCase()) continue;
      if (!Number.isSafeInteger(pr.number)) throw new Error("在审 PR 编号无效");
      const files = await get(base + "/pulls/" + pr.number + "/files?per_page=100");
      if (!Array.isArray(files) || files.length >= 100) throw new Error("请核实在审 PR #" + pr.number);
      for (const file of files) {
        if (file.status === "removed" || !submissionFile(file.filename)) continue;
        if (!/^[a-f0-9]{40}$/i.test(file.sha)) throw new Error("在审文件缺少 SHA " + file.filename);
        const blob = await get(base + "/git/blobs/" + file.sha);
        if (!blob.content || blob.encoding !== "base64" || blob.sha !== file.sha) {
          throw new Error("无法核对在审文件 " + file.filename);
        }
        record(index, pr.number, file.filename, catalog.decodeCatalogContent(blob.content));
      }
    }
    if (pulls.length < 100) return [...index.values()];
  }
}

// Optional and read-only. gh handles authentication itself. No credential is read by the CLI.
async function graphql(query, variables = {}) {
  const args = ["api", "graphql", "--hostname", "github.com", "-f", "query=" + query];
  for (const [key, value] of Object.entries(variables)) args.push("-f", key + "=" + value);
  let result;
  try {
    const { stdout } = await execute("gh", args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
    result = JSON.parse(stdout);
  } catch {
    throw new Error("无法通过 gh 查询全部在审 PR，请检查 gh 登录状态和网络，或省略 --all-prs 只检查本人");
  }
  if (result.errors?.length || !result.data?.repository) throw new Error("GitHub GraphQL 在审查询不完整");
  return result.data.repository;
}

export async function allReviews(query = graphql) {
  const owner = "AstralSightStudios", repo = "AstroBox-Repo";
  const index = new Map(), files = [];
  const variables = { owner, repo };
  do {
    const { pullRequests } = await query(queries.OPEN_SUBMISSION_PULLS_QUERY, variables);
    if (!Array.isArray(pullRequests?.nodes) || !pullRequests.pageInfo) throw new Error("无法读取在审列表");
    for (const pull of pullRequests.nodes) {
      if (!Number.isSafeInteger(pull?.number) || !pull.headRefOid ||
          !Array.isArray(pull.files?.nodes) || pull.files.nodes.length >= 100) {
        throw new Error("在审 PR 缺少完整文件列表 #" + pull?.number);
      }
      for (const file of pull.files.nodes) {
        if (submissionFile(file?.path)) files.push({ pull, path: file.path });
      }
    }
    const { hasNextPage, endCursor } = pullRequests.pageInfo;
    if (!hasNextPage) break;
    if (!endCursor || endCursor === variables.cursor) throw new Error("在审 PR 分页异常");
    variables.cursor = endCursor;
  } while (true);
  for (let start = 0; start < files.length; start += 50) {
    const chunk = files.slice(start, start + 50);
    const data = await query(queries.buildSubmissionBlobQuery(owner, repo, chunk));
    chunk.forEach(({ pull, path }, i) => record(index, pull.number, path, data["f" + i]?.text));
  }
  return [...index.values()];
}
