import { join } from "node:path";
import { atlasMetadata, resourceId, validateGameId } from "./atlas.mjs";
import { config, nsfw, protocol } from "./creator.mjs";
import { resolveMedia } from "./media.mjs";
import { readProfile, saveJob, saveJson, saveText } from "./jobs.mjs";
import { renderQueue } from "./report.mjs";
import { compileResource } from "./resource.mjs";
import { fingerprint } from "./upload.mjs";
import { comparePublished, completeDescription } from "./sources.mjs";

export function selectGames(games, ids) {
  if (!ids.length) return games.filter(game => game.game_id.startsWith("hachimi."));
  const requested = new Set(ids.map(validateGameId));
  const byId = new Map(games.map(game => [game.game_id, game]));
  return [...requested].map(id => {
    if (!byId.has(id)) throw new Error("公开目录中找不到 " + id);
    return byId.get(id);
  });
}

const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const blocked = (row, message) => Object.assign(row, { state: "blocked", reason: message });

async function planBatch(snapshot, options) {
  const { games, entries, pending, owner } = snapshot;
  const queue = [];
  const seen = new Map();
  for (const game of selectGames(games, options.ids)) {
    const row = {
      gameId: game.game_id, title: game.title, version: game.version_name, release: game.release,
      state: "candidate", warnings: [],
    };
    const job = { game, row };
    queue.push(job);
    try {
      const profile = await readProfile(options.assetsDir, game.game_id);
      job.profile = profile;
      row.itemId = profile.itemId === undefined ? resourceId(game.game_id) : validateGameId(profile.itemId);
      const repoName = config.buildRepoName(row.itemId);
      // The upstream normalizer maps both periods and hyphens to '-'.
      const previous = seen.get(repoName);
      if (previous) {
        blocked(previous, "同一批次存在相同目标仓库 " + repoName);
        throw new Error(previous.reason);
      }
      seen.set(repoName, row);
      const collisions = entries.filter(e => same(e.id, row.itemId) ||
        (same(e.repo_owner, owner) && same(e.repo_name, repoName)));
      const registered = collisions[0];
      if (registered) {
        if (collisions.length !== 1 || registered.restype !== "other" ||
            !same(registered.repo_owner, owner) || registered.id !== row.itemId ||
            registered.repo_name !== repoName) throw new Error("资源 ID 或仓库已占用 " + registered.id);
        row.state = "published";
        row.commit = registered.repo_commit_hash;
        job.registered = registered;
      }
      const submissionPath = protocol.buildSubmissionPath(owner, repoName);
      const review = pending.find(p => [p.itemId, p.originalId].some(id => id && same(id, row.itemId)) ||
        (p.path && same(p.path, submissionPath)));
      if (review) {
        row.state = "pending";
        row.pr = review.number;
      }
      for (const e of entries) {
        if (e.name === game.title && e.id !== row.itemId && same(e.repo_owner, owner)) {
          row.warnings.push("同作者已有同名资源 " + e.id + " (" + e.restype + ")，请核对区别。");
        }
      }
    } catch (e) { blocked(row, e.message); }
  }
  return queue;
}

async function runOne(job, snapshot, options) {
  const { profile, registered, row } = job;
  const { command, ids, offline, dryRun, out } = options;
  if (command === "list" || row.state === "blocked") return;
  if (command === "compare" && !registered) throw new Error("没有同账号已上架的 other 资源可供比对");
  if (row.state === "pending" && command !== "compare") return;
  if (registered && !ids.length) return;

  // Even if a profile needs clarification, report missing artwork in the same run.
  const errors = [];
  let metadata, media;
  try {
    const game = offline ? job.game : await completeDescription(job.game);
    metadata = atlasMetadata(game, profile);
    if (registered && nsfw.hasNsfwTag(registered.tags.split(";"))) {
      metadata.sourceSignals.push(["线上已有标记", "NSFW"]);
    }
    row.warnings.push(...metadata.warnings);
    row.devices = metadata.downloads.map(d => d.platformId);
    row.paidType = metadata.paidType;
    row.tags = metadata.tags;
  } catch (e) { errors.push(e.message); }
  try {
    media = await resolveMedia(job.game, {
      ...options, overrides: profile, partial: true, persistCopies: !dryRun && (command === "prepare" || !!options.apply),
    });
    row.warnings.push(...media.warnings);
    row.previews = media.previews.length;
    if (media.missingArtwork.length) {
      row.missingArtwork = media.missingArtwork;
      row.assetsDir = join(options.assetsDir, row.gameId);
    }
    row.gallery = {
      icon: media.icon.path, cover: media.cover?.path,
      images: media.previews.map(ref => ref.path),
      rotations: media.rotations,
      derived: media.derived,
      wide: job.game.screenshots_by_family.wide.length,
      narrow: job.game.screenshots_by_family.narrow.length,
    };
  } catch (e) { errors.push(e.message); }
  if (metadata && command !== "compare") {
    row.draft = {
      description: metadata.description, author: metadata.authors[0].name,
      links: metadata.links, changelog: metadata.downloads[0].updatelogs[0]?.content,
    };
  }
  if (errors.length) throw new Error([...errors, ...(media?.missingArtwork ?? [])].join("；"));

  const plan = await compileResource(metadata, media, snapshot.owner, check => { row.contentCheck = check; });
  row.tags = plan.entry.tags.split(";");
  row.fingerprint = fingerprint(plan);
  options.onPlan?.({ row, plan, metadata, registered });
  row.warnings = [...new Set([...row.warnings, ...plan.warnings])];
  if (command === "compare") {
    row.comparison = await comparePublished(plan, registered);
    row.state = row.comparison.matches ? "matched" : "different";
  } else {
    row.state = registered ? "reference" : "ready";
    if (command === "prepare" && !dryRun) row.job = await saveJob(out, metadata, plan, snapshot.plugins);
  }
}

export async function runBatch(snapshot, options) {
  const jobs = await planBatch(snapshot, options);
  if (!jobs.length) throw new Error("没有符合范围的游戏");
  const report = {
    format: 1, owner: snapshot.owner, fetchedAt: snapshot.fetchedAt, offline: !!options.offline,
    market: snapshot.market, pendingScope: snapshot.pendingScope ?? "owner", rows: jobs.map(job => job.row),
  };
  const persist = options.command === "prepare" && !options.dryRun;
  for (const job of jobs) {
    try {
      await runOne(job, snapshot, options);
    } catch (e) {
      if (e.code === "ENOSPC") throw e;
      blocked(job.row, e.message);
    }
  }
  if (persist) {
    report.review = join(options.out, "queue.html");
    await saveText(report.review, renderQueue(report));
    await saveJson(join(options.out, "queue.json"), report);
  }
  return report;
}
