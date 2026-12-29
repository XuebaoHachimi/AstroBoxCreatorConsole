import { join } from "node:path";
import { open, mkdir, rm } from "node:fs/promises";
import { openCache } from "./cache.mjs";
import { validateGameId } from "./atlas.mjs";
import { readJson, saveJson } from "./jobs.mjs";
import { githubClient, head, upstream } from "./github.mjs";
import { publicSnapshot, readSnapshot, validateOwner } from "./sources.mjs";
import { runBatch } from "./queue.mjs";
import { fingerprint, releaseBlobs, upload, uploadInfo } from "./upload.mjs";

async function locked(dir, run) {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "delivery.lock");
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    throw new Error("已有任务运行，确认其已结束后再清理锁文件 " + path);
  }
  try {
    await handle.writeFile(String(process.pid));
    return await run();
  } finally {
    await handle.close();
    await rm(path, { force: true });
  }
}

async function latest(api, owner) {
  const login = validateOwner((await api.get("user")).login);
  if (login !== owner) throw new Error("当前 gh 登录账号与 --owner 不一致，已停止");
  const commit = await head(api, upstream);
  const snapshot = readSnapshot(await publicSnapshot(owner, true, commit), owner);
  return snapshot;
}

async function scope(options) {
  if (options.ids.length) return { ids: options.ids.map(validateGameId) };
  if (!options.all || options.edit) throw new Error("必须指定游戏 ID，批量新建可用 --all");
  const queue = await readJson(join(options.out, "queue.json"));
  if (queue.owner !== options.owner || !Array.isArray(queue.rows)) throw new Error("批量队列与账号不符");
  const expected = new Map();
  for (const row of queue.rows) {
    if (row.state !== "ready" || !row.gameId.startsWith("hachimi.")) continue;
    if (!row.fingerprint) throw new Error("上次队列没有资料摘要，请重新运行 atlas prepare --all");
    expected.set(validateGameId(row.gameId), row.fingerprint);
  }
  return { ids: [...expected.keys()], expected, skipped: queue.rows.length - expected.size };
}

async function deliverOne({ task, api, options, dir, snapshot, expected, perform, row }) {
  const { plan, registered } = task;
  const { command, owner, apply, edit } = options;
  const info = uploadInfo(plan);
  const digest = fingerprint(plan);
  if (expected && expected.get(row.gameId) !== digest) throw new Error("资料与预审内容不一致，请重新准备");
  if (registered && !edit) throw new Error("已上架资源只允许显式 --edit，已跳过");
  if (edit && !registered) throw new Error("--edit 要求本人已上架的 other 资源");
  if (registered && !/^[0-9a-f]{7,40}$/.test(registered.repo_commit_hash)) throw new Error("已上架的版本记录无效");
  const mode = registered ? "edit" : "create";
  const path = join(dir, row.gameId + ".json");
  const previous = await readJson(path).catch(e => { if (e.code !== "ENOENT") throw e; });
  const identity = { format: 1, owner, gameId: row.gameId, itemId: plan.entry.id, repo: info.repo };
  if (previous && Object.keys(identity).some(k => previous[k] !== identity[k])) {
    throw new Error("上传回执的账号、资源或仓库与当前资料不符");
  }
  const same = previous?.fingerprint === digest && previous.mode === mode;
  const receipt = same ? previous : { ...identity, mode, fingerprint: digest,
    repoId: previous?.repoId, start: previous?.commit ?? previous?.start };
  const save = async () => {
    if (!apply) throw new Error("预演禁止保存上传回执");
    await saveJson(path, receipt);
  };
  const files = await releaseBlobs(plan);
  if (apply && await head(api, upstream) !== snapshot.catalogCommit) {
    throw new Error("批次执行期间上游目录已变化，请重新运行");
  }
  const result = await perform({
    api, info, plan, files, registered, receipt, save, command, apply, snapshot,
    warnings: row.warnings, owner, mode, options,
  });
  if (apply && receipt.commit) result.receipt = path;
  return result;
}

export async function runDelivery(options, { api = githubClient(options.apply), load = latest, perform = upload } = {}) {
  const { command, out, owner, apply, limit } = options;
  validateOwner(owner);
  const dir = join(out, "delivery", owner);
  async function run() {
    const { ids, expected, skipped } = await scope(options);
    const report = { owner, command, apply, skipped, rows: [] };
    if (!ids.length) return report;
    const snapshot = await load(api, owner);
    report.fetchedAt = snapshot.fetchedAt;
    report.catalogCommit = snapshot.catalogCommit;
    const tasks = new Map();
    const checked = await runBatch(snapshot, {
      ...options, command: "check", ids, offline: false, cache: await openCache(out),
      onPlan: task => tasks.set(task.row.gameId, task),
    });
    let count = 0;
    for (const { gameId, title, itemId, state, reason, warnings, pr } of checked.rows) {
      const row = { gameId, title, itemId, state, reason, warnings, pr };
      report.rows.push(row);
      if (!tasks.has(gameId)) continue;
      if (count >= limit) {
        row.state = "deferred";
        continue;
      }
      try {
        const result = await deliverOne({ task: tasks.get(gameId), api, options, dir, snapshot, expected, perform, row });
        Object.assign(row, result);
        if (!["unchanged", "reused", "pending", "not_uploaded", "already_staged"].includes(row.state)) count++;
      } catch (error) {
        if (error.code === "ENOSPC") throw error;
        row.state = "blocked";
        row.reason = error.message;
      }
    }
    return report;
  }
  return apply ? locked(dir, run) : run();
}

export function printDelivery(report, json) {
  if (json) return console.log(JSON.stringify(report, null, 2));
  const labels = {
    blocked: "已阻止", pending: "已在审", deferred: "留待下批", unchanged: "上架内容一致",
    would_create: "将建仓上传", would_upload: "将更新仓库", would_reuse: "可复用现有提交",
    uploaded: "已上传并回读", reused: "已复核现有提交",
  };
  console.log([report.apply ? "执行" : "预演 · 无远端写入", report.owner, report.command,
    report.catalogCommit?.slice(0, 7)].filter(Boolean).join(" · "));
  if (report.skipped) console.log("预审队列跳过 " + report.skipped + " 项");
  if (!report.rows.length) console.log("没有可处理的就绪条目");
  for (const row of report.rows) {
    console.log([labels[row.state] ?? row.state, row.gameId, row.title, row.repository, row.commit,
      row.pr && "#" + row.pr, row.reason].filter(Boolean).join("  "));
    if (row.files) console.log("  共 " + row.files + " 个文件 · " + row.changed + " 个待写或已写");
    for (const warning of row.warnings) console.log("  提示 " + warning);
  }
}
