#!/usr/bin/env node
import { parseArgs } from "node:util";
import { join, resolve } from "node:path";
import { readJson, readProfile, saveJson, validateJob } from "./jobs.mjs";
import { openCache } from "./cache.mjs";
import { resolveMedia } from "./media.mjs";
import { publicSnapshot, readSnapshot, completeDescription, validateOwner } from "./sources.mjs";
import { runBatch, selectGames } from "./queue.mjs";
import { githubClient, head, upstream } from "./github.mjs";
import { discoverUpdates, printUpdates } from "./published.mjs";
import { labels } from "./report.mjs";
import { reviewSummary } from "./content-check.mjs";
import { printDelivery, runDelivery } from "./delivery.mjs";

const usage = [
  "CreatorConsole CLI · AtlasHub 轻量版（默认只读线上数据）",
  "",
  "  ./abcc atlas list                       查看本人目录、已上架和在审资源",
  "  ./abcc atlas updates                    查找本人已上架的 AtlasHub 游戏更新（只读）",
  "  ./abcc atlas sync [--media]             保存公开目录快照，可选补齐缺失的图标和截图",
  "  ./abcc atlas check <游戏 ID...> | --all  校验资料，不写文件",
  "  ./abcc atlas prepare <ID...> | --all     生成本地清单、素材映射和队列",
  "  ./abcc atlas compare <ID>                对照已上架提交核验清单、目录和图片",
  "  ./abcc atlas status                     读取上次保存的本地队列",
  "  ./abcc atlas upload <ID...> | --all      预演资源仓库上传，不创建审核 PR",
  "  ./abcc atlas stage <ID...> | --all       预演向个人 Fork 写提审分支，不创建 PR",
  "  ./abcc atlas submit <ID...> | --all      预演暂存并创建审核 PR，需已有上传回执",
  "  ./abcc validate <任务目录>               离线核对清单、原图和投稿副本",
  "",
  "  --release-dir <目录>   本地发行资料，默认 ../release-upload（相对本仓库）",
  "  --assets <目录>        独立投稿素材及配置，默认 <发行资料>/astrobox",
  "  --out <目录>           本地输出，默认本仓库 .abcc/",
  "  --owner <账号>         GitHub 资源归属，默认 XuebaoHachimi",
  "  --offline              使用上次 sync 的快照，不访问网络",
  "  --all-prs              用 gh 查询所有人的在审 PR，默认仅本人",
  "  --dry-run              prepare 只检查，上传、暂存及提审默认预演",
  "  --apply                执行所选远端动作，未指定时不写入 GitHub",
  "  --edit                 对指定 ID 继承上架资料，检查、准备或更新本人资源",
  "  --use-profile          配合 --edit 显式使用本地投稿字段和素材覆盖上架资料",
  "  --limit <数量>         本批次最多执行的资源数",
  "  --json                 返回结构化报告",
  "",
  "  --all 仅选 hachimi.*，跳过已上架和在审项。指定已上架 ID 只生成对照资料。",
  "  上传 --all 只取上次 prepare 队列中已就绪、且资料未变的条目。",
  "  预览图按 AtlasHub 的 Pro 和窄屏方向自动无损旋转，原图保持不变。",
].join("\n");

function print(report, json) {
  if (json) return console.log(JSON.stringify(report, null, 2));
  if (!report.rows) return console.log(report.message);
  const count = {};
  console.log([report.owner, report.offline ? "离线快照" : "目录快照", report.fetchedAt,
    report.pendingScope === "all" ? "全部公开在审 PR" : "仅本人在审 PR"].join(" · "));
  for (const row of report.rows) {
    count[row.state] = (count[row.state] ?? 0) + 1;
    console.log([labels[row.state], row.gameId, row.title, "AtlasHub v" + row.version,
      row.commit, row.pr && "#" + row.pr, row.reason].filter(Boolean).join("  "));
    if (row.update) console.log("  版本 " + row.update.from.join(" / ") + " → " + row.update.to);
    if (row.contentCheck) console.log("  " + reviewSummary(row.contentCheck) + " · " + row.contentCheck.digest);
    if (row.job) console.log("  " + row.job);
    if (row.gallery?.derived?.length) {
      const { wide, narrow } = row.gallery.rotations;
      console.log("  投稿图旋转 " + row.gallery.derived.length + " 张 · Pro " + wide + "° · 窄屏 " + narrow + "°");
    }
    if (row.comparison) {
      const { repository, checkedFiles, changedFiles, manifestFields, catalogFields } = row.comparison;
      console.log("  " + repository + " · 核验 " + checkedFiles + " 份媒体");
      if (!row.comparison.matches) console.log("  差异 " + [...manifestFields, ...catalogFields, ...changedFiles].join(", "));
    }
    for (const message of row.warnings) {
      if (report.rows.length === 1 || /同名资源|自定义资源|零标价|内容重复|显示角度/.test(message)) console.log("  提示 " + message);
    }
  }
  console.log(Object.entries(count).map(([k, v]) => labels[k] + " " + v).join(" · "));
  if (report.rows.length > 1 && report.rows.some(r => r.warnings.some(w => w.includes("按目录正价")))) {
    console.log("正价游戏暂列为强制付费，需复核特殊授权和可选付费。");
  }
  if (report.rows.length > 1 && report.rows.some(r => r.warnings.length)) console.log("用 --json 查看每款游戏的全部提示。");
  if (report.review) console.log("本地预审 " + report.review);
}

async function main() {
  const flag = { type: "boolean" }, path = { type: "string" };
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      all: flag, offline: flag, media: flag, "all-prs": flag, "dry-run": flag, json: flag, help: { ...flag, short: "h" },
      "release-dir": path, assets: path, out: path, owner: path, apply: flag, edit: flag, "use-profile": flag, limit: path,
    },
  });
  if (!positionals.length || values.help) return console.log(usage);
  const [group, command, ...ids] = positionals;
  const delivery = group === "atlas" && ["upload", "stage", "submit"].includes(command);
  if (values["use-profile"] && !values.edit) throw new Error("--use-profile 需要 --edit");
  if (values.edit && (!delivery && !["check", "prepare", "compare"].includes(command) ||
      group !== "atlas" || values.offline || values.all || !ids.length)) {
    throw new Error("--edit 需要联网并明确指定游戏 ID，仅适用于检查、准备、比对和远端动作");
  }
  if (!delivery && (values.apply || values.limit !== undefined)) {
    throw new Error("--apply 和 --limit 只适用于远端动作");
  }
  if (group === "validate" && command && !ids.length) {
    const result = await validateJob(resolve(command));
    return print({ ...result, message: "本地复核通过 " + result.itemId + " · " + result.files + " 份媒体" }, values.json);
  }
  if (!delivery && (group !== "atlas" || !["list", "updates", "sync", "prepare", "check", "compare", "status"].includes(command))) {
    throw new Error("命令不支持，运行 ./abcc --help 查看用法");
  }
  const executeBatch = delivery || ["check", "prepare"].includes(command);
  if (values.all && ids.length) throw new Error("游戏 ID 与 --all 不能同时使用");
  if (executeBatch && !(values.all || ids.length)) throw new Error("请指定游戏 ID 或 --all");
  if (command === "compare" && ids.length !== 1) throw new Error("compare 需要一个已上架游戏 ID");
  if (["status", "sync", "updates"].includes(command) && (ids.length || values.all)) throw new Error(command + " 无需指定游戏");
  if (values.offline && ["compare", "sync", "updates"].includes(command)) throw new Error(command + " 需要访问公开数据");
  if (values["dry-run"] && !delivery && command !== "prepare") throw new Error("--dry-run 仅适用于准备或远端动作");
  if (values.media && command !== "sync") throw new Error("--media 仅适用于 sync");
  const owner = validateOwner(values.owner ?? "XuebaoHachimi");
  const root = resolve(import.meta.dirname, "..");
  const out = resolve(values.out ?? join(root, ".abcc"));
  const releaseDir = resolve(values["release-dir"] ?? join(root, "../release-upload"));
  const assetsDir = resolve(values.assets ?? join(releaseDir, "astrobox"));
  const snapshotFile = join(out, "snapshot.json");
  if (delivery) {
    if (values.offline) throw new Error("远端动作需要在线核对账号、目录和在审状态");
    if (values.apply && values["dry-run"]) throw new Error("--apply 与 --dry-run 不能同时使用");
    const limit = values.limit === undefined ? Infinity : Number(values.limit);
    if (values.limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("--limit 需要正整数");
    const report = await runDelivery({
      owner, command, ids, out, assetsDir, releaseDir, limit,
      all: !!values.all, apply: !!values.apply, edit: !!values.edit, useProfile: !!values["use-profile"],
    });
    printDelivery(report, values.json);
    if (report.rows.some(row => row.state === "blocked" || (row.state === "not_uploaded" && !values.all))) process.exitCode = 2;
    return;
  }
  if (command === "status") {
    const report = await readJson(join(out, "queue.json"));
    if (report.owner !== owner) throw new Error("上次队列与当前账号不同");
    return print(report, values.json);
  }
  const api = command === "updates" || values.edit ? githubClient() : undefined;
  const raw = values.offline ? await readJson(snapshotFile) :
    await publicSnapshot(owner, !!api || values["all-prs"], api ? await head(api, upstream) : "main");
  const snapshot = readSnapshot(raw, owner);
  if (command === "updates") {
    const report = await discoverUpdates(snapshot, api);
    printUpdates(report, values.json);
    if (report.rows.some(row => row.state === "blocked")) process.exitCode = 2;
    return;
  }
  if (values["all-prs"] && snapshot.pendingScope !== "all") throw new Error("当前快照未查询全部在审 PR，请先 atlas sync --all-prs");
  const cache = await openCache(out, !!values.media);
  if (command === "sync") {
    const mine = selectGames(raw.games, []);
    for (const game of mine) Object.assign(game, await completeDescription(game));
    await saveJson(snapshotFile, raw);
    const failures = [];
    if (values.media) {
      for (const game of mine) {
        try {
          const overrides = await readProfile(assetsDir, game.game_id);
          await resolveMedia(game, { releaseDir, assetsDir, overrides, cache, galleryOnly: true });
        } catch (e) {
          if (e.code === "ENOSPC") throw e;
          failures.push(game.game_id + " " + e.message);
        }
      }
    }
    if (failures.length) process.exitCode = 2;
    const message = ["已保存目录快照 " + snapshotFile];
    if (values.media) message.push("补齐 " + cache.stats.downloaded + " 份原图，共 " + cache.stats.newBytes + " 字节");
    return print({ message: [...message, ...failures].join("\n"), path: snapshotFile, fetchedAt: raw.fetchedAt,
      cache: values.media ? cache.stats : undefined, failures,
      games: raw.games.length, selected: mine.length, listed: snapshot.entries.length, market: snapshot.market,
      pendingScope: raw.pendingScope, pending: raw.pending.length }, values.json);
  }
  const report = await runBatch(snapshot, {
    command, owner, out, releaseDir, assetsDir, ids, cache, api, edit: values.edit, useProfile: values["use-profile"],
    offline: values.offline, dryRun: values["dry-run"],
  });
  print(report, values.json);
  if (report.rows.some(row => ["blocked", "different"].includes(row.state))) process.exitCode = 2;
}

main().catch(error => {
  if (process.argv.includes("--json")) console.log(JSON.stringify({ error: error.message }));
  else console.error("abcc · " + error.message);
  process.exitCode = 1;
});
