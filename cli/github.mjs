import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export const upstream = "AstralSightStudios/AstroBox-Repo";

function invoke(args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile("gh", args, {
      encoding: "utf8", timeout: 90_000, maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    }, (error, stdout) => {
      const header = stdout.match(/^HTTP\/[\d.]+ (\d{3})[^\n]*\r?\n(?:[^\n]+\n)*?\r?\n/);
      const status = Number(header?.[1]);
      if (error || !header || status < 200 || status >= 300) {
        const reason = status ? "HTTP " + status : "请检查 gh 登录、网络和超时";
        const err = new Error("GitHub " + args.at(-1).split("?")[0] + " " + reason);
        err.status = status;
        return reject(err);
      }
      const body = stdout.slice(header[0].length).trim();
      try { resolve(body ? JSON.parse(body) : null); }
      catch { reject(new Error("GitHub 返回了非 JSON 响应")); }
    });
    // Request bodies (including binary content) are never sent as command arguments.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

// The public read-only commands do not use this write adapter. The GH session
// stays in gh; neither a token nor a desktop login is exported or persisted.
export function githubClient(apply = false, run = invoke) {
  const request = async (method, path, body) => {
    if (!/^user(?:\/repos)?$|^repos\/[\w.-]+\/[\w.-]+(?:[/?][^\s#]*)?$/.test(path)) {
      throw new Error("GitHub 路径无效");
    }
    if (method !== "GET" && (apply !== true || !["POST", "PATCH", "PUT"].includes(method))) {
      throw new Error("预演禁止写入 GitHub");
    }
    const args = ["api", "--hostname", "github.com", "--include", "--method", method];
    if (body !== undefined) args.push("-H", "Content-Type: application/json", "--input", "-");
    return run([...args, path], JSON.stringify(body));
  };
  const get = path => request("GET", path);
  async function optional(path) {
    try { return await get(path); }
    catch (e) { if (e.status !== 404) throw e; }
  }
  return {
    get, optional,
    post: (path, data) => request("POST", path, data),
    patch: (path, data) => request("PATCH", path, data),
    put: (path, data) => request("PUT", path, data),
  };
}

export function oid(value, label = "Git SHA") {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) throw new Error(label + " 无效");
  return value;
}

export function blob(path, data) {
  const bytes = Buffer.from(data);
  const sha = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
  return { path, bytes, sha };
}

export async function head(api, repo, branch = "main") {
  const ref = await api.get("repos/" + repo + "/git/ref/heads/" + branch);
  return oid(ref.object?.sha, "远端分支 " + repo + "/" + branch);
}

export async function waitFor(read, ready) {
  let last;
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await sleep(300 * attempt);
    try {
      last = await read();
      if (ready(last)) return last;
    } catch (error) {
      if (![404, 409].includes(error.status)) throw error;
    }
  }
  throw new Error("远端分支尚未就绪或已变化，请稍后重试");
}

export async function readTree(api, repo, commit) {
  const data = await api.get("repos/" + repo + "/git/trees/" + oid(commit) + "?recursive=1");
  if (data.truncated || !Array.isArray(data.tree)) throw new Error("远端文件树不完整 " + repo);
  return {
    sha: oid(data.sha),
    entries: new Map(data.tree.map(file => [file.path, file])),
  };
}

export function changedBlobs(tree, files) {
  return files.filter(file => {
    const actual = tree.entries.get(file.path);
    return actual?.type !== "blob" || actual.mode !== "100644" || actual.sha !== file.sha;
  });
}

// A non-force ref write publishes a complete tree in one step. No file outside
// the explicit list is removed. Never blindly retry a mutating request.
export async function writeCommit(api, repo, parent, baseTree, files, message) {
  const base = "repos/" + repo + "/git/";
  const uploaded = new Set(), tree = [];
  for (const { path, bytes, sha } of files) {
    if (!uploaded.has(sha)) {
      const sent = await api.post(base + "blobs", { content: bytes.toString("base64"), encoding: "base64" });
      if (sent.sha !== sha) throw new Error("上传后 Git 文件哈希不一致 " + path);
      uploaded.add(sha);
    }
    tree.push({ path, mode: "100644", type: "blob", sha });
  }
  const created = await api.post(base + "trees", { base_tree: oid(baseTree), tree });
  const commit = await api.post(base + "commits", { tree: oid(created.sha), message, parents: [oid(parent)] });
  return oid(commit.sha);
}
