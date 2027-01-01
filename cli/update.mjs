import { isDeepStrictEqual } from "node:util";
import { atlasMetadata } from "./atlas.mjs";
import { changedBlobs } from "./github.mjs";
import { releaseBlobs } from "./upload.mjs";
import { nsfw } from "./creator.mjs";

// Only prepend an entry to the platforms receiving this release. Keep each
// platform's old order and its own text; do not copy one device's history to all.
export function mergeLogs(latest, history = []) {
  const logs = [];
  const seen = new Set();
  for (const row of [...latest, ...history]) {
    const version = row.version.trim(), content = row.content.trim();
    if (!version && !content) continue;
    const key = JSON.stringify([version, content]);
    if (!seen.has(key)) logs.push({ version, content });
    seen.add(key);
  }
  return logs;
}

export function updateMetadata(game, published, update, profile, useProfile = false) {
  const { entry, manifest } = published;
  const { item, downloads, ext } = manifest;
  const labels = entry.tags.split(";");
  const flags = nsfw.inspectNsfw(labels, ext);
  if (flags.problems.length) throw new Error(flags.problems.join("；"));
  const expected = { pluginInstall: { plugin: "AtlasHub", data: { game_id: game.game_id } } };
  if (flags.tagged) expected.nsfw = { reason: flags.reason };
  if (!isDeepStrictEqual(ext, expected)) throw new Error("无法原样继承上架字段 ext，请检查安装路由及额外扩展");
  const inherited = {
    itemId: entry.id, author: item.author[0]?.name, description: item.description,
    tags: nsfw.setNsfwTag(labels, false), links: manifest.links ?? [], paidType: entry.paid_type,
    contentReview: profile.contentReview,
  };
  // An inline edit of the current description is supported for existing callers.
  // A descriptionFile or launch changelog often belongs to a previous release.
  if (!update.changes.length && profile.description !== undefined && !profile.descriptionFile) {
    inherited.description = profile.description;
  }
  const meta = atlasMetadata(game, useProfile ? { ...inherited, ...profile } : inherited);
  meta.itemName = item.name;
  if (!useProfile || profile.author === undefined) meta.authors = item.author;
  const next = new Map(meta.downloads.map(d => [d.platformId, d]));
  const advancing = new Set(update.changes.map(d => d.platformId));
  const platforms = useProfile && profile.devices ? profile.devices : Object.keys(downloads);
  meta.downloads = platforms.map(platformId => {
    const prev = downloads[platformId], target = next.get(platformId);
    if (!prev) {
      if (!target) throw new Error("无可用机型 " + platformId);
      return target;
    }
    if (Object.keys(prev).some(k => !["file_name", "version", "versionCode", "updatelogs"].includes(k))) {
      throw new Error("上架机型包含未支持的额外字段，请核对 " + platformId);
    }
    const history = prev.updatelogs ?? [];
    if (history.some(log => Object.keys(log).some(k => k !== "version" && k !== "content"))) {
      throw new Error("历史日志包含未支持的额外字段，请核对 " + platformId);
    }
    if (!advancing.has(platformId) && !(useProfile && profile.changelog && target)) {
      return { platformId, file: null, version: prev.version, versionCode: prev.versionCode, updatelogs: history };
    }
    if (!target || target.versionCode < prev.versionCode) throw new Error("未找到安全的更新目标 " + platformId);
    return { ...target, updatelogs: mergeLogs(target.updatelogs, history) };
  });
  if (update.retained.length) meta.warnings.push("保留原机型的兼容版本 " + update.retained.map(d => d.platformId).join("、"));
  return meta;
}

export async function updateSummary(published, update, plan, profile, useProfile) {
  const { manifest: old, entry, commit } = published;
  const { manifest, files } = plan;
  const fields = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter(k => !isDeepStrictEqual(a[k], b[k]));
  const itemFields = fields(old.item, manifest.item);
  const manifestFields = fields(old, manifest).flatMap(k => k === "item" ? itemFields.map(f => "item." + f) : k);
  const catalogFields = fields(entry, plan.entry).filter(k => k !== "repo_commit_hash");
  // Fail closed when the source contains metadata this CLI cannot round-trip.
  const allowed = new Set(["downloads", "item.preview"]);
  if (profile.contentReview) allowed.add("ext");
  if (useProfile || (!update.changes.length && profile.description !== undefined)) allowed.add("item.description");
  if (useProfile) {
    for (const field of ["item.icon", "item.cover", "item.author", "links"]) allowed.add(field);
  }
  const unexpected = manifestFields.filter(field => !allowed.has(field));
  if (!useProfile) {
    const tags = row => nsfw.setNsfwTag(row.tags.split(";"), false);
    const reviewedFlags = profile.contentReview && isDeepStrictEqual(tags(entry), tags(plan.entry));
    for (const key of catalogFields) {
      if (key !== "tags" || !reviewedFlags) unexpected.push("catalog." + key);
    }
  }
  if (unexpected.length) throw new Error("无法原样继承上架字段，已停止 " + unexpected.join("、"));
  const changedFiles = changedBlobs(published.tree, await releaseBlobs(plan)).map(f => f.path);
  const histories = Object.entries(manifest.downloads).map(([platformId, d]) => ({
    platformId, version: d.version, versionCode: d.versionCode,
    logs: (d.updatelogs ?? []).map(l => l.version),
  }));
  return { ...update, commit, manifestFields, catalogFields, histories, changedFiles, mediaCount: files.length,
    reusedMedia: files.filter(file => !changedFiles.includes(file.target)).length };
}
