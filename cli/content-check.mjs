import { createHash } from "node:crypto";
import { limits, nsfw } from "./creator.mjs";

// The GUI aims for 100 KiB. Use decimal KB for the reviewer's 100 KB ceiling.
export const iconLimit = Math.min(100_000, limits.ICON_COMPRESS_TARGET_BYTES);
export function checkIcon(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > iconLimit) {
    throw new Error("图标 " + bytes + " 字节，需在 100 KB（" + iconLimit + " 字节）以内。请压缩投稿副本并在 resource.json 指定 icon。");
  }
}

const rules = [
  ["恐怖或惊吓", /恐怖|惊悚|惊吓|吓人|突脸|贴脸杀|鬼脸|恐吓|玩具熊的五夜后宫|\b(?:fnaf|horror|jump[ -]?scares?)\b/iu],
  ["频闪", /频闪|闪烁|爆闪|强闪|闪光警告|光敏性|癫痫|\b(?:strobe|flashing lights?|photosensitive)\b/iu],
  ["血腥暴力", /血腥|喷血|溅血|血浆|鲜血|断肢|肢解|碎尸|斩首|虐杀|开膛|血肉模糊|\b(?:gore|gory|dismemberment|bloodshed)\b/iu],
  ["成人或裸露", /色情|情色|裸露|裸体|全裸|性暗示|性行为|成人内容|成人向|十八禁|18\+|r-?18\b|\b(?:nsfw|porn|nudity|sexual)\b/iu],
  ["自伤", /自残|自杀|割腕|轻生|\b(?:suicide|self[ -]?harm)\b/iu],
];

// Text triage only. The reviewer inspects gameplay and the actual artwork locally.
// Bind that decision to the reviewed text, versions and ordered submission bytes.
export function inspectContent(meta, media, iconBytes) {
  const fields = [
    ["游戏 ID", meta.gameId], ["标题", meta.itemName], ["标签", meta.tags.join(" ")],
    ["简介", meta.description], ...meta.downloads.flatMap(d => d.updatelogs.map(l => ["更新日志", l.content])),
    ...meta.links.map(link => ["外链标题", link.title]),
  ];
  const scan = [...fields, ...(meta.sourceSignals ?? [])];
  const hits = [];
  for (const [category, pattern] of rules) {
    for (const [field, value] of scan) {
      const match = String(value).normalize("NFKC").replace(/[\u200b-\u200d\ufeff]/g, "").match(pattern);
      if (match) { hits.push({ category, field, term: match[0] }); break; }
    }
  }
  const images = [media.icon, media.cover, ...media.previews].map(ref => ref?.sha256 ?? null);
  const versions = meta.downloads.map(d => [d.platformId, d.version, d.versionCode]);
  // Catalog excerpts in offline snapshots can be shorter than the online detail.
  // Bind their findings, and always bind the full submitted text and artwork.
  const digest = createHash("sha256").update(JSON.stringify([fields, versions, images, hits])).digest("hex");
  const review = meta.contentReview;
  const result = { iconBytes, iconLimit, images: images.filter(Boolean).length, digest, hits, status: "unreviewed" };
  if (review === undefined) {
    if (hits.length) result.status = "needs_review";
  } else if (review?.digest !== digest) {
    result.status = "stale";
  } else if (review.verdict === "clear" && review.reason === undefined && review.clearCover === undefined) {
    result.status = "clear";
  } else if (review.verdict === "sensitive" && typeof review.reason === "string" && review.reason.trim() &&
    [...review.reason.trim()].length <= nsfw.NSFW_REASON_MAX && [true, false, undefined].includes(review.clearCover)) {
    result.status = "sensitive";
  } else {
    result.status = "invalid";
  }
  return result;
}

export function reviewSummary(check) {
  const status = {
    unreviewed: "文案未命中，图片及玩法待目视核对", needs_review: "疑似敏感，须复核",
    stale: "资料已变，须重新复核", clear: "已复核，无需标记", sensitive: "已复核，标记敏感",
    invalid: "contentReview 无效，请检查结论、原因和封面设置",
  };
  const hits = check.hits.map(h => h.field + "含「" + h.term + "」").join("、");
  return "图标 " + check.iconBytes + "/" + check.iconLimit + " 字节 · " + check.images + " 张图 · NSFW " +
    status[check.status] + (hits ? "（" + hits + "）" : "");
}

export function checkReview(check) {
  checkIcon(check.iconBytes);
  if (!["clear", "sensitive", "unreviewed"].includes(check.status)) {
    throw new Error(reviewSummary(check) + "。请核对游戏和投稿图片，再填写 contentReview。");
  }
}
