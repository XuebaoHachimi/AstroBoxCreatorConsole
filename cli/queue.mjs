import { join } from "node:path";
import { atlasMetadata, resourceId, validateGameId } from "./atlas.mjs";
import { config, nsfw } from "./creator.mjs";
import { updateSources } from "./cache.mjs";
import { inheritedArt, retainPreviewNames } from "./inherited-media.mjs";
import { updateMetadata, updateSummary } from "./update.mjs";
import { pendingFor, publishedResource, versionChanges } from "./published.mjs";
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
      const profile = await readProfile(options.assetsDir, game.game_id, { inherit: options.edit && !options.useProfile });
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
      const review = pendingFor(pending, owner, { id: row.itemId, repo_name: repoName });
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
  if (options.edit && !registered) throw new Error("--edit 要求本人已上架的 other 资源");
  const persistCopies = !dryRun && (command === "prepare" || !!options.apply);
  if (options.edit) await options.beforeEdit?.(row.gameId, registered);
  const published = options.edit
    ? await publishedResource(options.api, snapshot.owner, registered, { withTree: true }) : undefined;
  if (published) row.update = versionChanges(job.game, published);

  // Even if a profile needs clarification, report missing artwork in the same run.
  const errors = [];
  let metadata, media;
  try {
    const game = offline ? job.game : await completeDescription(job.game);
    metadata = published ? updateMetadata(game, published, row.update, profile, options.useProfile)
      : atlasMetadata(game, profile);
    if (registered && nsfw.hasNsfwTag(registered.tags.split(";"))) {
      metadata.sourceSignals.push(["线上已有标记", "NSFW"]);
    }
    row.warnings.push(...metadata.warnings);
    row.devices = metadata.downloads.map(d => d.platformId);
    row.paidType = metadata.paidType;
    row.tags = metadata.tags;
  } catch (e) { errors.push(e.message); }
  try {
    const inherited = published ? await inheritedArt(options.api, published, options, profile, persistCopies) : undefined;
    const overrides = published && !options.useProfile ? {} : profile;
    const cache = published ? updateSources(out, options.cache, persistCopies) : options.cache;
    media = await resolveMedia(job.game, { ...options, cache, overrides, inherited, partial: true, persistCopies });
    if (published && !media.missingArtwork.length) {
      const { wide, narrow } = job.game.screenshots_by_family;
      await retainPreviewNames(published, inherited.screenshots, media, wide.length, narrow.length);
    }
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
    const active = metadata.downloads.find(d => d.versionCode === job.game.release);
    row.draft = {
      description: metadata.description, author: metadata.authors[0].name,
      links: metadata.links, changelog: active?.updatelogs.find(log => log.version === active.version)?.content,
    };
  }
  if (errors.length) throw new Error([...errors, ...(media?.missingArtwork ?? [])].join("；"));

  const plan = await compileResource(metadata, media, snapshot.owner, check => { row.contentCheck = check; });
  if (published) {
    row.update = await updateSummary(published, row.update, plan, profile, options.useProfile);
    if (row.draft) row.draft.logs = metadata.downloads.map(d => ({ platform: d.platformId, logs: d.updatelogs }));
  }
  row.tags = plan.entry.tags.split(";");
  row.fingerprint = fingerprint(plan);
  options.onPlan?.({ row, plan, metadata, registered });
  row.warnings = [...new Set([...row.warnings, ...plan.warnings])];
  if (command === "compare") {
    if (published) {
      const { manifestFields, catalogFields, changedFiles, commit } = row.update;
      row.comparison = { repository: published.repo, commit, checkedFiles: plan.files.length, manifestFields,
        catalogFields, changedFiles, matches: !changedFiles.length && !catalogFields.length };
    } else {
      row.comparison = await comparePublished(plan, registered);
    }
    row.state = row.comparison.matches ? "matched" : "different";
  } else {
    row.state = registered ? "reference" : "ready";
    if (command === "prepare" && !dryRun) row.job = await saveJob(out, metadata, plan, snapshot.plugins);
  }
}

export async function runBatch(snapshot, options) {
  if (options.edit && (options.offline || !options.ids.length || options.all)) {
    throw new Error("--edit 需要联网并明确指定游戏 ID");
  }
  const jobs = await planBatch(snapshot, options);
  if (!jobs.length) throw new Error("没有符合范围的游戏");
  const report = {
    ...(options.edit && { edit: true, catalogCommit: snapshot.catalogCommit }),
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
