import { readPlannedBytes } from "./image.mjs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { catalog } from "./creator.mjs";
import { validateGameId } from "./atlas.mjs";
import { checkMarket, plugin } from "./resource.mjs";
import { allReviews, ownerReviews } from "./reviews.mjs";

const atlas = "https://atlashub.cn/v1/public";
const raw = "https://raw.githubusercontent.com/";
const github = "https://api.github.com/repos/";
const repo = "AstralSightStudios/AstroBox-Repo";

// Only read public listings. No access to the desktop application's accounts.
async function get(url, asJson = true) {
  const response = await fetch(url, {
    redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { "User-Agent": "AtlasHub-ABCC-CLI/read-only" },
  }).catch(error => { throw new Error(url + " " + (error.cause?.message ?? error.message)); });
  if (!response.ok) throw new Error(url + " HTTP " + response.status);
  return asJson ? response.json() : response.text();
}

export function validateOwner(owner) {
  if (typeof owner !== "string" || !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(owner)) throw new Error("GitHub 用户名无效");
  return owner;
}

export function readSnapshot(snapshot, owner) {
  validateOwner(owner);
  if (snapshot?.format !== 1 || snapshot.owner !== owner || !snapshot.fetchedAt ||
      !Array.isArray(snapshot.games) || !snapshot.games.length ||
      !Array.isArray(snapshot.pending) || !Array.isArray(snapshot.plugins)) {
    throw new Error("快照为空、格式无效或账号不匹配");
  }
  if (!["owner", "all"].includes(snapshot.pendingScope ?? "owner") ||
      snapshot.pending.some(p => !Number.isSafeInteger(p?.number) || p.number <= 0 ||
        ![p.itemId, p.originalId, p.path].some(value => typeof value === "string" && value.trim()) ||
        [p.itemId, p.originalId, p.path].some(value => value != null && typeof value !== "string"))) {
    throw new Error("在审快照不完整，请重新同步");
  }
  const ids = new Set();
  for (const game of snapshot.games) {
    const id = validateGameId(game.game_id);
    if (ids.has(id)) throw new Error("AtlasHub 游戏 ID 重复 " + id);
    ids.add(id);
  }
  const rows = snapshot.indexCsv?.trim().split(/\r?\n/).filter(s => s.trim());
  if (rows?.[0] !== catalog.CATALOG_CSV_HEADER ||
      rows.some(row => row.split(",").length !== catalog.CATALOG_CSV_COLUMNS.length)) {
    throw new Error("官方目录 CSV 格式发生变化，请检查上游");
  }
  const entries = catalog.parseCatalogCsv(snapshot.indexCsv);
  if (!entries.length) throw new Error("官方资源目录为空");
  const market = checkMarket(snapshot.plugins);
  return { ...snapshot, entries, market };
}

export async function publicSnapshot(owner, allPrs = false, catalogCommit = "main") {
  validateOwner(owner);
  if (catalogCommit !== "main" && !/^[a-f0-9]{40}$/.test(catalogCommit)) throw new Error("目录提交无效");
  const [indexCsv, listing, market, pending] = await Promise.all([
    get(raw + repo + "/" + catalogCommit + "/index_v2.csv", false),
    get(atlas + "/catalog"),
    get(raw + "AstralSightStudios/AstroBox-NG-Plugin-Repo/main/index.json"),
    allPrs ? allReviews() : ownerReviews(owner, get),
  ]);
  const plugins = market.plugins.filter(p => p.manifest?.name === plugin).map(({ manifest }) => ({
    manifest: { name: manifest.name, api_level: manifest.api_level, version: manifest.version },
  }));
  return { format: 1, owner, fetchedAt: new Date().toISOString(), indexCsv, catalogCommit, games: listing.items,
    plugins, pending, pendingScope: allPrs ? "all" : "owner" };
}

export async function completeDescription(game) {
  if ([...(game.description ?? "")].length < 512) return game;
  const detail = await get(atlas + "/games/" + validateGameId(game.game_id));
  if (detail.game_id !== game.game_id || game.release !== detail.release ||
      game.version_name !== detail.version_name || !detail.description?.startsWith(game.description)) {
    throw new Error("详情和目录版本或文案不一致，请重新同步 " + game.game_id);
  }
  return { ...game, description: detail.description };
}

// Compare the actual accepted commit without downloading any of its images.
export async function comparePublished(plan, entry) {
  const hash = entry.repo_commit_hash;
  const repository = validateOwner(entry.repo_owner) + "/" + entry.repo_name;
  if (!/^[\w.-]+$/.test(entry.repo_name) || !/^[0-9a-f]{7,40}$/i.test(hash)) {
    throw new Error("上架记录的仓库或提交格式无效");
  }
  const [manifest, tree] = await Promise.all([
    get(raw + repository + "/" + hash + "/manifest_v2.json"),
    get(github + repository + "/git/trees/" + hash + "?recursive=1"),
  ]);
  if (tree.truncated || !Array.isArray(tree.tree)) throw new Error("资源仓库文件树不完整");
  const blobs = new Map(tree.tree.filter(b => b.type === "blob").map(b => [b.path, b.sha]));
  const changedFiles = [];
  for (const ref of plan.files) {
    const data = await readPlannedBytes(ref);
    const sha = createHash("sha1").update("blob " + data.length + "\0").update(data).digest("hex");
    if (blobs.get(ref.target) !== sha) changedFiles.push(ref.target);
  }
  const differences = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter(key => !isDeepStrictEqual(a[key], b[key]));
  const manifestFields = differences(plan.manifest, manifest);
  const catalogFields = differences({ ...plan.entry, repo_commit_hash: hash }, entry);
  return {
    repository, commit: hash, checkedFiles: plan.files.length, changedFiles, manifestFields, catalogFields,
    matches: !changedFiles.length && !manifestFields.length && !catalogFields.length,
  };
}
