// Resolve resources from the accepted catalog commit, never from a moving branch.
// Discovery reads manifests only. Editing also verifies the Git tree and every reused blob.
import { config, protocol, schema } from "./creator.mjs";
import { selectDevices, validateGameId } from "./atlas.mjs";
import { blob, oid, readTree } from "./github.mjs";

export function pendingFor(pending, owner, entry) {
  const path = protocol.buildSubmissionPath(owner, entry.repo_name);
  const same = (a, b) => a?.toLowerCase() === b.toLowerCase();
  return pending.find(p => same(p.itemId, entry.id) || same(p.originalId, entry.id) || same(p.path, path));
}

export function verifiedBytes(file, sha, limit) {
  if (file?.encoding !== "base64" || file.sha !== oid(sha) || typeof file.content !== "string" ||
      !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > limit) {
    throw new Error("上架文件读取不完整或超出大小限制");
  }
  const bytes = Buffer.from(file.content, "base64");
  if (bytes.length !== file.size || blob("", bytes).sha !== sha) throw new Error("上架文件与 Git 哈希不符");
  return bytes;
}

export async function publishedResource(api, owner, entry, { withTree = false } = {}) {
  const { repo_owner, repo_name, repo_commit_hash: ref } = entry;
  if (repo_owner.toLowerCase() !== owner.toLowerCase() || entry.restype !== "other" ||
      !/^[\w.-]+$/.test(repo_name) || repo_name !== config.buildRepoName(entry.id) || !/^[a-f0-9]{7,40}$/.test(ref)) {
    throw new Error("上架目录中的账号、资源类型、仓库或提交号异常");
  }
  const repo = repo_owner + "/" + repo_name;
  const root = "repos/" + repo;
  const commit = withTree && ref.length < 40
    ? oid((await api.get(root + "/commits/" + ref + "?per_page=1")).sha) : ref;
  if (!commit.startsWith(ref)) throw new Error("上架提交与目录不匹配");
  const path = config.STATIC_CONFIG.manifestFileName;
  const file = await api.get(root + "/contents/" + path + "?ref=" + commit);
  if (file.type !== "file" || file.path !== path) throw new Error("上架清单路径不符");
  const manifest = JSON.parse(verifiedBytes(file, file.sha, 1024 * 1024).toString("utf8"));
  const { item, ext, downloads } = manifest;
  if (item?.id !== entry.id || item.restype !== "other" || item.name !== entry.name) {
    throw new Error("上架清单与目录中的资源 ID、类型或名称不一致");
  }
  if (ext?.pluginInstall?.plugin !== "AtlasHub") {
    if (!withTree && !entry.id.startsWith("com.hachimi.atlas.")) return null;
    throw new Error("上架资源未由 AtlasHub 接管安装");
  }
  const gameId = validateGameId(ext.pluginInstall.data?.game_id);
  const errors = [...schema.inspectManifestStructure(manifest), ...schema.inspectDownloadsStructure(manifest)]
    .filter(issue => issue.severity === "error");
  if (errors.length) throw new Error(errors.map(e => e.path + " " + e.reason).join("；"));
  if (!downloads || !Object.keys(downloads).length ||
      Object.keys(downloads).sort().join(";") !== entry.devices.split(";").sort().join(";")) {
    throw new Error("上架清单与目录机型不一致");
  }
  const result = { gameId, repo, commit, manifest, entry };
  if (withTree) {
    const tree = await readTree(api, repo, commit);
    const listed = tree.entries.get(path);
    if (listed?.type !== "blob" || listed.mode !== "100644" || listed.sha !== file.sha) {
      throw new Error("已上架提交的文件树与清单不一致");
    }
    result.tree = tree;
  }
  return result;
}

// Compare each currently supported platform. An older fallback for a model
// excluded from this release must not trigger a perpetual upgrade or disappear.
export function versionChanges(game, published) {
  if (game.game_id !== published.gameId) throw new Error("AtlasHub 安装目标与游戏 ID 不符");
  if (!Number.isSafeInteger(game.release) || game.release < 1 || !game.version_name?.trim()) {
    throw new Error("AtlasHub 版本或发行号无效");
  }
  const available = new Set(selectDevices(game.supported_models));
  const changes = [], retained = [], versions = new Set();
  for (const [platformId, old] of Object.entries(published.manifest.downloads)) {
    if (!old.version?.trim() || !Number.isSafeInteger(old.versionCode) || old.versionCode < 0 || old.file_name !== "") {
      throw new Error(platformId + " 的上架版本、发行号或无包体配置异常");
    }
    const previous = { platformId, version: old.version, versionCode: old.versionCode };
    if (!available.has(platformId)) {
      retained.push(previous);
      continue;
    }
    versions.add(old.version + " (#" + old.versionCode + ")");
    if (old.versionCode > game.release) throw new Error(platformId + " 上架发行号较新，禁止降级");
    if (old.versionCode === game.release && old.version !== game.version_name) {
      throw new Error(platformId + " 同一发行号对应不同版本名，请核对目录");
    }
    if (old.versionCode < game.release) changes.push(previous);
  }
  if (!versions.size) throw new Error("当前版本不支持任何已上架机型");
  return { from: [...versions], to: game.version_name + " (#" + game.release + ")", changes, retained };
}

export async function discoverUpdates(snapshot, api) {
  const { owner, pending, entries, games } = snapshot;
  const byGame = new Map(games.map(game => [game.game_id, game]));
  const listed = entries.filter(e => e.repo_owner.toLowerCase() === owner.toLowerCase() && e.restype === "other" &&
    (e.id.startsWith("com.hachimi.atlas.") || e.repo_name === config.buildRepoName(e.id)));
  const rows = [];
  // Bound concurrency while keeping the same order as the catalog.
  for (let i = 0; i < listed.length; i += 4) {
    const batch = await Promise.all(listed.slice(i, i + 4).map(async entry => {
      const row = { title: entry.name, itemId: entry.id, commit: entry.repo_commit_hash };
      try {
        const published = await publishedResource(api, owner, entry);
        if (!published) return;
        row.gameId = published.gameId;
        const game = byGame.get(row.gameId);
        if (!game) throw new Error("AtlasHub 公开目录没有对应游戏");
        row.update = versionChanges(game, published);
        const review = pendingFor(pending, owner, entry);
        if (review) return { ...row, state: "pending", pr: review.number };
        return { ...row, state: row.update.changes.length ? "update" : "current" };
      } catch (e) {
        return { ...row, state: "blocked", reason: e.message };
      }
    }));
    rows.push(...batch.filter(Boolean));
  }
  const duplicates = new Set();
  const seen = new Set();
  for (const { gameId } of rows) {
    if (gameId && seen.has(gameId)) duplicates.add(gameId);
    seen.add(gameId);
  }
  for (const row of rows) {
    if (duplicates.has(row.gameId)) Object.assign(row, { state: "blocked", reason: "多个资源绑定了同一游戏，请核对" });
  }
  return {
    owner, fetchedAt: snapshot.fetchedAt, catalogCommit: snapshot.catalogCommit, pendingScope: snapshot.pendingScope,
    updates: rows.filter(r => r.state === "update").map(r => r.gameId), rows,
  };
}

export function printUpdates(report, json) {
  if (json) return console.log(JSON.stringify(report, null, 2));
  const count = state => report.rows.filter(row => row.state === state).length;
  console.log(report.owner + " · 已核对 " + report.rows.length + " 款 · 可更新 " + count("update") +
    " · 已是最新 " + count("current") + " · 在审 " + count("pending") + " · 待核实 " + count("blocked"));
  for (const row of report.rows) {
    if (row.state === "current") continue;
    const u = row.update;
    console.log([row.title, row.gameId ?? row.itemId, u && u.from.join(" / ") + " → " + u.to,
      u?.changes.length && u.changes.length + " 个机型项", row.pr && "在审 #" + row.pr, row.reason].filter(Boolean).join("  "));
  }
  if (report.updates.length) console.log("更新预演　./abcc atlas upload " + report.updates.join(" ") + " --edit --dry-run");
}
