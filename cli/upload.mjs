import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { config, getRepoTopicsForResourceType, install, protocol } from "./creator.mjs";
import { blob, changedBlobs, head, oid, readTree, waitFor, writeCommit } from "./github.mjs";

export function uploadInfo(plan) {
  const { entry, manifest } = plan;
  const { repo_owner: owner, repo_name: name, id } = entry;
  if (name !== config.buildRepoName(id) || name.length > 100 || entry.restype !== "other" ||
      manifest.item.id !== id || manifest.item.restype !== "other" ||
      manifest.ext?.trialDownloads || install.inspectPluginInstall(manifest.ext, true).problems.length) {
    throw new Error("资源名称、类型或插件接管配置异常");
  }
  return {
    repo: owner + "/" + name, name, description: "AstroBox resource of " + entry.name,
    homepage: "https://abox.run/open?source=resv2&id=" + encodeURIComponent(id) + "&provider=OfficialV2",
    topics: getRepoTopicsForResourceType(entry.restype),
  };
}

// Materialize this game's validated files in memory only. The plan, local paths,
// host configuration and cached responses must never enter a resource tree.
export async function releaseBlobs(plan) {
  const files = [blob(config.STATIC_CONFIG.manifestFileName, plan.manifestJson)];
  for (const ref of plan.files) {
    const stat = await lstat(ref.source);
    if (!stat.isFile() || stat.size !== ref.bytes || !/^media\/[a-z0-9_-]+\.(?:png|webp|jpe?g)$/i.test(ref.target)) {
      throw new Error("媒体文件或目标路径异常 " + ref.target);
    }
    const bytes = await readFile(ref.source);
    if (createHash("sha256").update(bytes).digest("hex") !== ref.sha256) {
      throw new Error("原图已更改，请重新准备 " + ref.target);
    }
    files.push(blob(ref.target, bytes));
  }
  if (new Set(files.map(f => f.path)).size !== files.length) throw new Error("资源文件路径重复");
  return files;
}

export function fingerprint(plan) {
  const media = plan.files.map(({ target, sha256 }) => [target, sha256]);
  return createHash("sha256").update(JSON.stringify([plan.csv, plan.manifestJson, media])).digest("hex");
}

function checkRepo(data, info) {
  if (data?.full_name?.toLowerCase() !== info.repo.toLowerCase() || data.private !== false ||
      data.fork || data.archived || !data.permissions?.push || !Number.isSafeInteger(data.id)) {
    throw new Error("目标须为本人可写的公开资源仓库 " + info.repo);
  }
}

function conflicts(tree, files) {
  const media = tree.entries.get("media");
  if (media && media.type !== "tree") throw new Error("资源仓库的 media 目录被占用");
  for (const file of files) {
    const old = tree.entries.get(file.path);
    if (old && (old.type !== "blob" || old.mode !== "100644")) {
      throw new Error("资源仓库目标路径已被占用 " + file.path);
    }
  }
}

function isInitial(data, tree, info) {
  return data.description === info.description && tree.entries.size === 1 &&
    tree.entries.get("README.md")?.type === "blob";
}

async function ensureAbout(api, info, data, warnings) {
  const root = "repos/" + info.repo;
  if (!info.topics.every(topic => data.topics?.includes(topic))) {
    const names = [...new Set([...(data.topics ?? []), ...info.topics])];
    try { await api.put(root + "/topics", { names }); }
    catch (e) { warnings.push("仓库主题未更新 " + e.message); }
  }
  if (data.homepage !== info.homepage) {
    try { await api.patch(root, { homepage: info.homepage }); }
    catch (e) { warnings.push("仓库主页未更新 " + e.message); }
  }
}

export async function checkUploaded(api, info, files, uploaded) {
  if (!uploaded?.commit) throw new Error("尚无匹配的上传回执，请先执行 atlas upload");
  const data = await api.get("repos/" + info.repo);
  checkRepo(data, info);
  if (uploaded.repoId !== data.id || await head(api, info.repo) !== oid(uploaded.commit)) {
    throw new Error("资源仓库或 main 已变化，需重新核对上传");
  }
  const tree = await readTree(api, info.repo, uploaded.commit);
  const changed = changedBlobs(tree, files);
  if (changed.length) throw new Error("上传回读不一致 " + changed.map(f => f.path).join("、"));
  return uploaded.commit;
}

export async function upload(ctx) {
  const { api, info, plan, files, registered, receipt, save, apply, warnings } = ctx;
  const repo = "repos/" + info.repo;
  const data = await api.optional(repo);
  const summary = {
    repository: info.repo, files: files.length,
    bytes: files.reduce((n, f) => n + f.bytes.length, 0),
    message: (registered ? "update: " : "publish: ") + plan.entry.name,
  };
  if (!data && (registered || receipt.repoId)) throw new Error("原资源仓库不可见，已停止");
  if (!data && !apply) return { ...summary, state: "would_create", changed: files.length };
  let remote = data;
  if (!remote) {
    receipt.creating = new Date().toISOString();
    await save();
    remote = await api.post("user/repos", {
      name: info.name, description: info.description, private: false, auto_init: true,
    });
    checkRepo(remote, info);
    receipt.repoId = remote.id;
    await save();
  }
  checkRepo(remote, info);
  if (receipt.repoId && receipt.repoId !== remote.id) throw new Error("同名仓库的标识已变化");
  const starting = receipt.creating && !receipt.start && !receipt.commit;
  if (starting && remote.created_at && Date.parse(remote.created_at) < Date.parse(receipt.creating) - 60_000) {
    throw new Error("同名仓库的创建时间与本次任务不符");
  }
  if (starting && remote.default_branch !== "main" && !await api.optional(repo + "/git/ref/heads/main")) {
    const initial = await waitFor(() => head(api, info.repo, encodeURIComponent(remote.default_branch)), Boolean);
    if (!isInitial(remote, await readTree(api, info.repo, initial), info)) throw new Error("仓库初始化内容异常");
    if (!apply) return { ...summary, state: "would_upload", changed: files.length };
    await api.post(repo + "/git/refs", { ref: "refs/heads/main", sha: initial });
  }
  const parent = await waitFor(() => head(api, info.repo), Boolean);
  const tree = await readTree(api, info.repo, parent);
  conflicts(tree, files);
  const changed = changedBlobs(tree, files);
  summary.changed = changed.length;
  summary.base = parent;
  const registeredHead = registered && parent.startsWith(registered.repo_commit_hash);
  const knownHead = receipt.repoId === remote.id &&
    ((receipt.commit ?? receipt.start) === parent || receipt.expected === parent);
  const initial = starting && isInitial(remote, tree, info);
  if (!knownHead && !(registered ? registeredHead : initial)) {
    throw new Error("目标仓库含有未经核对的变更，已保留远端内容 " + info.repo);
  }
  if (registeredHead && !changed.length &&
      Object.keys(plan.entry).every(k => k === "repo_commit_hash" || plan.entry[k] === registered[k])) {
    return { ...summary, state: "unchanged", commit: parent };
  }
  const about = remote.homepage !== info.homepage || !info.topics.every(topic => remote.topics?.includes(topic));
  if (!apply) return { ...summary, state: changed.length ? "would_upload" : about ? "would_configure" : "would_reuse",
    commit: changed.length ? undefined : parent };
  receipt.repoId = remote.id;
  receipt.start = parent;
  await save();
  await ensureAbout(api, info, remote, warnings);
  let commit = parent;
  if (changed.length) {
    commit = await writeCommit(api, info.repo, parent, tree.sha, changed, summary.message);
    receipt.expected = commit;
    await save();
    await api.patch(repo + "/git/refs/heads/main", { sha: commit, force: false });
    await waitFor(() => head(api, info.repo), sha => sha === commit);
  }
  const uploaded = { repoId: remote.id, commit };
  await checkUploaded(api, info, files, uploaded);
  const baseline = registered ? await protocol.canonicalCatalogEntryDigest(registered) : null;
  if (receipt.commit !== commit || receipt.baseline !== baseline) delete receipt.stage;
  delete receipt.creating;
  delete receipt.expected;
  Object.assign(receipt, uploaded, { baseline, verifiedAt: new Date().toISOString() });
  await save();
  return { ...summary, state: changed.length ? "uploaded" : about ? "configured" : "reused", commit };
}
