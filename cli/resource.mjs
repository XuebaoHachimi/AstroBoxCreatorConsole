import { isDeepStrictEqual } from "node:util";
import { buildManifest, catalog, config, install, limits, nsfw, schema, validatePublish } from "./creator.mjs";
import { inspectContent, checkReview } from "./content-check.mjs";
import { inMemory, readArtwork } from "./image.mjs";

export const plugin = "AtlasHub";

export function checkMarket(plugins) {
  const status = install.checkPluginInstallMarket(plugin, plugins);
  if (status.state !== "ok") {
    throw new Error(install.describePluginInstallMarketIssue(plugin, status) || "插件市场未核实");
  }
  return status;
}

function verifyManifest(manifest, gameId, warnings, reason) {
  const findings = [
    ...schema.inspectManifestStructure(manifest),
    ...schema.inspectDownloadsStructure(manifest),
    ...schema.inspectBundledResourcesStructure(manifest.ext),
    ...schema.inspectRuntimeConstraints(manifest),
  ];
  const errors = [];
  for (const issue of findings) {
    (issue.severity === "error" ? errors : warnings).push(issue.path + " " + issue.reason);
  }
  const ext = manifest.ext;
  const expected = { pluginInstall: { plugin, data: { game_id: gameId } } };
  if (reason) expected.nsfw = { reason };
  if (manifest.item.restype !== "other" || !isDeepStrictEqual(ext, expected) ||
      !install.canOmitDownloadPackage(ext) ||
      Object.values(manifest.downloads).some(d => d.file_name || !Number.isSafeInteger(d.versionCode) || d.versionCode < 1)) {
    errors.push("只允许 AtlasHub 按游戏 ID 接管安装，请检查扩展字段和无包体设备配置");
  }
  if (errors.length) throw new Error(errors.join("；"));
}

export async function compileResource(metadata, media, owner, onInspection) {
  const { gameId, itemId, itemName, paidType, tags: labels, authors, links, description, downloads } = metadata;
  const warnings = [...metadata.warnings, ...media.warnings];
  // Only the install handler and an explicitly reviewed NSFW reason may enter ext.
  let ext = JSON.parse(install.writePluginInstall("", {
    plugin, fallback: "block", dataText: JSON.stringify({ game_id: gameId }),
  }));
  const icon = await readArtwork(media.icon);
  const check = inspectContent(metadata, media, icon.file.size);
  onInspection?.(check);
  checkReview(check);
  if (nsfw.hasNsfwTag(labels)) throw new Error("请使用 contentReview 复核 NSFW，不能直接写入系统标记");
  let tags = labels;
  let reason;
  if (check.status === "sensitive") {
    reason = metadata.contentReview.reason.trim();
    tags = nsfw.setNsfwTag(labels, true, metadata.contentReview.clearCover === true);
    ext = JSON.parse(nsfw.writeNsfwReason(JSON.stringify(ext), reason));
  }
  const cover = media.cover ? await readArtwork(media.cover) : null;
  const previews = [];
  let total = 0;
  for (const ref of media.previews) {
    const art = await readArtwork(ref);
    total += art.file.size;
    const issue = art.imageMeta.animated
      ? limits.checkAnimatedPreview(art.imageMeta, art.file.size)
      : limits.checkStaticPreviewSize(art.file.size);
    if (issue?.level === "warn") warnings.push(art.name + " " + issue.message);
    if (media.cover && [ref.sha256, ref.rotation?.original.sha256].includes(media.cover.sha256)) {
      throw new Error("预览图与封面内容相同 " + ref.name);
    }
    if (total > limits.PREVIEW_TOTAL_MAX_BYTES) throw new Error(limits.checkPreviewTotalSize(total).message);
    previews.push(art);
  }
  const totalIssue = limits.checkPreviewTotalSize(total);
  if (totalIssue?.level === "warn") warnings.push(totalIssue.message);
  const form = {
    itemId, itemName, description, resourceType: "other", tags, authors, links,
    icon, cover, previews, usePreviewAsCover: false, coverPreviewId: null,
    downloads, trialDownloads: [], enableAstroBoxCreatorFeatures: false, ext,
  };
  const { issues } = validatePublish(form);
  const missing = media.missingArtwork ?? [];
  const errors = issues.filter(issue => cover || !missing.length || issue.field !== "cover")
    .map(issue => issue.message);
  if (missing.length || errors.length) throw new Error([...missing, ...errors].join("；"));
  const result = buildManifest(form);
  const manifest = JSON.parse(result.manifestJson);
  verifyManifest(manifest, gameId, warnings, reason);
  const artwork = [icon, cover, ...previews];
  const refs = [media.icon, media.cover, ...media.previews];
  const targets = [result.iconPath, result.coverPath, ...result.previewPaths];
  if (new Set(targets).size !== refs.length || result.downloadAssets.length || result.trialDownloadAssets.length) {
    throw new Error("清单与素材数量不符或意外包含下载包");
  }
  const files = artwork.map(({ width, height, file }, i) => ({
    source: refs[i].path, target: targets[i], sha256: refs[i].sha256, bytes: file.size, width, height,
    ...(refs[i].rotation && { rotation: refs[i].rotation }),
    ...(refs[i][inMemory] && { [inMemory]: refs[i][inMemory] }),
  }));
  // The resource commit only exists after upload. Never invent a SHA or a client identity.
  const entry = catalog.buildSubmissionEntry({
    itemId, itemName, tags, paidType, restype: form.resourceType,
    devices: downloads.map(({ platformId }) => ({ id: platformId, vendor: "xiaomi" })),
    repoInfo: { owner, name: config.buildRepoName(itemId), commitSha: "" },
    iconPath: result.iconPath, coverPath: result.coverPath,
  });
  const inspection = nsfw.inspectNsfw(entry.tags.split(";"), manifest.ext);
  if (inspection.problems.length || inspection.tagged !== !!reason) throw new Error("NSFW 标记与原因不一致");
  const csv = catalog.buildSubmissionCsv(entry);
  if (!isDeepStrictEqual(catalog.parseSubmissionCsv(csv), entry)) throw new Error("目录 CSV 回读不一致");
  return { manifest, manifestJson: result.manifestJson, csv, entry, files, warnings };
}
