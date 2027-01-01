import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { blob } from "../../cli/github.mjs";
import { discoverUpdates, versionChanges } from "../../cli/published.mjs";
import { readSnapshot } from "../../cli/sources.mjs";
import { catalog } from "../../cli/creator.mjs";
import { runDelivery } from "../../cli/delivery.mjs";
import { validateJob } from "../../cli/jobs.mjs";
import { runBatch } from "../../cli/queue.mjs";
import { mediaPath } from "../../cli/image.mjs";
import { mergeLogs, updateMetadata } from "../../cli/update.mjs";
import { sandbox } from "./github-sandbox.mjs";
import { cdn, game, id, itemId, listed, owner, indexCsv, png, setup, snapshot, wide, narrow } from "./fixture.mjs";

async function catalogFixture(t) {
  const { cli } = await setup(t);
  const { job } = cli("atlas", "prepare", id, "--offline").rows[0];
  const manifest = JSON.parse(await readFile(join(job, "manifest_v2.json"), "utf8"));
  const state = readSnapshot(snapshot({ indexCsv: indexCsv + "\n" + listed }), owner);
  const entry = state.entries.at(-1);
  const file = () => {
    const path = "manifest_v2.json";
    const { sha, bytes } = blob(path, JSON.stringify(manifest));
    return { type: "file", path, encoding: "base64", size: bytes.length, sha, content: bytes.toString("base64") };
  };
  const api = { get: async path => {
    assert.equal(path, "repos/" + owner + "/" + entry.repo_name + "/contents/manifest_v2.json?ref=1234abc");
    return file();
  } };
  return { cli, manifest, state, entry, file, api };
}

test("更新发现只读本人的 other 上架版本，按插件路由识别自定义游戏 ID，跳过在审", async t => {
  const { state, manifest, api, entry } = await catalogFixture(t);
  state.entries.push({ ...entry, restype: "quick_app" }, { ...entry, repo_owner: "SomeoneElse" });
  assert.equal((await discoverUpdates(state, api)).rows.length, 1);
  const custom = "atlas.sample";
  manifest.ext.pluginInstall.data.game_id = custom;
  state.games = [{ ...game, game_id: custom, version_name: "1.2.4", release: 5 }];
  const report = await discoverUpdates(state, api);
  assert.deepEqual(report.updates, [custom]);
  assert.equal(report.rows[0].update.changes.length, 3);
  for (const key of ["itemId", "originalId", "path"]) {
    state.pending = [{ number: 97, [key]: key === "path" ? "tmp/example/" + entry.repo_name : itemId }];
    const pending = await discoverUpdates(state, api);
    assert.equal(pending.rows[0].pr, 97, key);
    assert.deepEqual(pending.updates, []);
  }
});

test("逐平台核对发行号，保留不适用的兼容旧版并阻止降级和同号改名", async t => {
  const { manifest } = await catalogFixture(t);
  const published = { gameId: id, manifest };
  manifest.downloads.xmb9p.versionCode = 2;
  manifest.downloads.xmb9p.version = "1.0";
  const compatible = versionChanges({ ...game, supported_models: ["o66"] }, published);
  assert.deepEqual(compatible.changes, []);
  assert.equal(compatible.retained[0].platformId, "xmb9p");
  assert.deepEqual(versionChanges(game, published).changes, compatible.retained);
  assert.throws(() => versionChanges({ ...game, release: 3 }, published), /降级/);
  assert.throws(() => versionChanges({ ...game, version_name: "1.9" }, published), /不同版本名/);
  assert.throws(() => versionChanges({ ...game, game_id: "other.game" }, published), /安装目标/);
});

test("目录或清单不完整不误判为最新，发现命令不接受写入选项", async t => {
  const { state, file, cli, entry, manifest } = await catalogFixture(t);
  async function check(api, pattern) {
    const report = await discoverUpdates(state, api);
    assert.equal(report.rows[0].state, "blocked");
    assert.match(report.rows[0].reason, pattern);
    assert.deepEqual(report.updates, []);
  }
  await check({ get: () => ({ ...file(), sha: "0".repeat(40) }) }, /哈希/);
  await check({ get: () => { throw new Error("网络中断"); } }, /网络中断/);
  manifest.item.id = "com.other.demo";
  await check({ get: file }, /ID/);
  entry.repo_commit_hash = "main";
  await check({ get: file }, /提交号/);
  for (const flag of ["--apply", "--edit", "--offline"]) {
    assert.equal(cli("atlas", "updates", flag).status, 1);
  }
  for (const args of [["--edit", "--all"], ["--edit", "--offline", id], ["--use-profile", id]]) {
    assert.equal(cli("atlas", "prepare", ...args).status, 1);
  }
});

async function publishedFixture(t) {
  const local = await setup(t);
  const gh = sandbox(owner);
  const state = readSnapshot(snapshot({ catalogCommit: gh.base, pendingScope: "all" }), owner);
  const options = { ...local.options, owner, ids: [id], offline: false, edit: true, limit: Infinity };
  const deliver = async (overrides = {}) => {
    const result = await runDelivery({ ...options, command: "upload", apply: false, ...overrides }, {
      api: gh.api, load: async () => state, reviews: async () => [],
      client: async () => ({ version: "0.6.0+atlashub.cli", build_user: owner, git_commit_hash: "1234abc",
        build_time: "2027-01-01T00:00:00.000Z" }),
    });
    return result.rows[0];
  };
  const create = await deliver({ edit: false, apply: true });
  const stage = await deliver({ command: "stage", edit: false });
  const entry = catalog.parseSubmissionCsv(stage.csv);
  state.entries.push(entry);
  const files = gh.trees.get(gh.commits.get(create.commit).tree.sha);
  const file = path => files.find(f => f.path === path);
  const current = () => JSON.parse(gh.objects.get(file("manifest_v2.json").sha));
  const patch = fn => {
    const m = current();
    fn(m);
    const { sha, bytes } = blob("", JSON.stringify(m, null, 2));
    gh.objects.set(sha, bytes);
    file("manifest_v2.json").sha = sha;
  };
  state.games = [{ ...game, version_name: "1.4.0", release: 5, changelog: "1. 最新说明" }];
  const prepare = async (overrides = {}) =>
    (await runBatch(state, { ...options, api: gh.api, ...overrides })).rows[0];
  gh.writes.length = 0;
  return { ...local, ...gh, state, deliver, prepare, entry, file, current, patch };
}

test("编辑预演继承中文头图、专用图标、简介、付费和外链，旧稿失效不影响编辑", async t => {
  const { deliver, prepare, dir, out, file, patch, entry, current, writes } = await publishedFixture(t);
  const cover = "media/土豆兄弟-窄白边版.png";
  file(entry.cover).path = entry.cover = cover;
  patch(m => {
    m.item.cover = cover;
    m.item.description = "这是最终通过审核的介绍";
    m.item.author = [{ name: "NewAuthor", bindABAccount: true }];
    m.links[0].title = "我的主页";
  });
  entry.paid_type = "paid";
  await writeFile(join(dir, "resource.json"), JSON.stringify({
    descriptionFile: "已经移走的原始简介.md", paidType: "force_paid", tags: ["旧版", "三个", "标签"],
    cover: "不存在.png", links: [], changelog: "首次上架", disclaimer: false,
  }));
  for (const name of ["icon.png", "cover.png", "disclaimer.png"]) await rm(join(dir, name));
  const before = await readdir(out);
  const preview = await deliver();
  assert.equal(preview.state, "would_upload", preview.reason);
  assert.deepEqual(preview.changedFiles, ["manifest_v2.json"]);
  assert.deepEqual(preview.update.manifestFields, ["downloads"]);
  assert.deepEqual(preview.update.catalogFields, []);
  assert.equal(preview.update.reusedMedia, 5);
  assert.deepEqual(await readdir(out), before);
  const diff = await prepare({ command: "compare" });
  assert.equal(diff.state, "different");
  assert.deepEqual(diff.comparison.changedFiles, preview.changedFiles);
  assert.deepEqual(diff.comparison.manifestFields, ["downloads"]);
  assert.deepEqual(await readdir(out), before);
  const row = await prepare();
  assert.equal(row.state, "reference", row.reason);
  const plan = JSON.parse(await readFile(join(row.job, "manifest_v2.json"), "utf8"));
  const old = current();
  assert.deepEqual({ ...plan, downloads: old.downloads }, old);
  assert.equal(row.paidType, "paid");
  for (const download of Object.values(plan.downloads)) {
    assert.deepEqual(download.updatelogs, [{ version: "1.4.0", content: "最新说明" },
      { version: "1.2.3", content: "新增项目" }]);
  }
  assert.equal((await validateJob(row.job)).files, 5);
  assert.equal((await prepare()).job, row.job);
  const page = await readFile(join(out, "queue.html"), "utf8");
  assert.match(page, /本地预演 · 未上传 · 未提审/);
  assert.match(page, /1\.2\.3 \(#4\) → 1\.4\.0 \(#5\)/);
  assert.match(page, /复用 5 份媒体/);
  assert.match(page, /最新说明[\s\S]+新增项目/);
  assert.equal(page.match(/新增项目/g).length, 1);
  assert.equal((await deliver({ command: "stage" })).state, "not_uploaded");
  assert.equal(writes.length, 0);
});

test("预览图只调整顺序时保留文件名，无声明的资源不自动补声明", async t => {
  const { prepare, deliver, state, current, patch, writes, file, dir, out, objects } = await publishedFixture(t);
  const [wide, narrow, last] = current().item.preview;
  const extra = "media/extra.png", bytes = objects.get(file(last).sha);
  file(last).path = extra;
  patch(m => { m.item.preview = [extra, wide, narrow]; });
  await writeFile(join(dir, "media/preview/extra.png"), bytes);
  const groups = game.screenshots_by_family;
  state.games[0].screenshots_by_family = { ...groups, wide: [...groups.wide, cdn("5/screenshots/wide", bytes)] };
  state.games[0].changelog = "1. 更新说明 <script>不应执行</script>";
  const preview = await deliver();
  assert.equal(preview.state, "would_upload", preview.reason);
  assert.deepEqual(preview.changedFiles, ["manifest_v2.json"]);
  assert.equal(preview.update.reusedMedia, 5);
  assert.ok(preview.update.manifestFields.includes("item.preview"));
  const row = await prepare();
  assert.equal(row.state, "reference", row.reason);
  const plan = JSON.parse(await readFile(join(row.job, "manifest_v2.json"), "utf8"));
  assert.deepEqual(plan.item.preview, [wide, extra, narrow]);
  const page = await readFile(join(out, "queue.html"), "utf8");
  assert.match(page, /&lt;script&gt;不应执行&lt;\/script&gt;/);
  assert.doesNotMatch(page, /<script>不应执行/);
  assert.equal(writes.length, 0);
});

test("仅在明确启用本地覆盖时读取旧稿和换图，更新历史仍保留", async t => {
  const { deliver, prepare, dir, current, writes } = await publishedFixture(t);
  await writeFile(join(dir, "new.png"), png(12, 8, 50));
  await writeFile(join(dir, "intro.txt"), "更新后的简介");
  await writeFile(join(dir, "resource.json"), JSON.stringify({
    cover: "new.png", descriptionFile: "intro.txt", changelog: "本次更新", paidType: "paid",
  }));
  assert.deepEqual((await deliver()).changedFiles, ["manifest_v2.json"]);
  const preview = await deliver({ useProfile: true });
  assert.deepEqual(preview.changedFiles, ["manifest_v2.json", current().item.cover]);
  assert.deepEqual(preview.update.catalogFields, ["paid_type"]);
  const row = await prepare({ useProfile: true });
  assert.equal(row.draft.description, "更新后的简介");
  assert.deepEqual(row.draft.logs[0].logs.map(l => l.content), ["本次更新", "新增项目"]);
  assert.equal(writes.length, 0);
});

test("空素材目录只补当前游戏缺失的原图，混合方向预演不落盘，准备后可离线复核", async t => {
  const { dir, out, state, prepare, deliver, writes } = await publishedFixture(t);
  await rm(dir, { recursive: true });
  const wideUrl = cdn("5/screenshots/wide", wide), narrowUrl = cdn("5/screenshots/narrow", narrow);
  state.games[0].screenshots_by_family = { wide: [wideUrl], narrow: [narrowUrl] };
  state.games[0].screenshot_rotations_by_family = { wide: -90, narrow: 0 };
  const calls = [], original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let invalid = true;
  globalThis.fetch = async (url, opts) => {
    calls.push(url);
    assert.equal(opts.redirect, "error");
    assert.ok([wideUrl, narrowUrl].includes(url));
    return new Response(!invalid && url === wideUrl ? wide : narrow, { headers: { "content-type": "image/png" } });
  };
  const before = await readdir(out);
  assert.match((await deliver()).reason, /原图内容校验失败/);
  invalid = false;
  const preview = await deliver();
  assert.equal(preview.state, "would_upload", preview.reason);
  assert.deepEqual(preview.changedFiles, ["manifest_v2.json", "media/01-pro-home.png"]);
  assert.deepEqual(await readdir(out), before);
  const row = await prepare();
  assert.equal(row.state, "reference", row.reason);
  assert.equal(row.gallery.derived.length, 1);
  assert.equal(row.gallery.derived[0].family, "wide");
  assert.equal((await validateJob(row.job)).files, 5);
  assert.deepEqual((await deliver()).update, preview.update);
  assert.deepEqual(calls, [wideUrl, wideUrl, narrowUrl, wideUrl, narrowUrl]);
  assert.equal(writes.length, 0);
});

test("编辑沿用内容检查，确认标记只允许修改系统标签和原因", async t => {
  const { state, deliver, dir, patch, writes } = await publishedFixture(t);
  state.games[0].changelog = "新增血腥场景";
  const blocked = await deliver();
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.contentCheck.status, "needs_review");
  const contentReview = { digest: blocked.contentCheck.digest, verdict: "sensitive", reason: "含血腥画面" };
  await writeFile(join(dir, "resource.json"), JSON.stringify({ contentReview }));
  const reviewed = await deliver();
  assert.equal(reviewed.state, "would_upload", reviewed.reason);
  assert.deepEqual(reviewed.update.catalogFields, ["tags"]);
  assert.ok(reviewed.update.manifestFields.includes("ext"));
  patch(m => { m.ext.pluginInstall.data.extra = "应保留"; });
  assert.match((await deliver()).reason, /无法原样继承/);
  assert.equal(writes.length, 0);
});

test("历史逐机型隔离，兼容旧版不前移，空日志不清空历史且重跑不重复", async t => {
  const { state, entry, manifest } = await catalogFixture(t);
  const x = manifest.downloads.xmb9p;
  x.updatelogs[0].content = "仅 Pro 适用";
  const published = { gameId: id, entry, manifest };
  const next = { ...state.games[0], version_name: "2.0", release: 5, supported_models: ["o66"] };
  const meta = updateMetadata(next, published, versionChanges(next, published), {});
  const pro = meta.downloads.find(d => d.platformId === "xmb9p");
  assert.equal(pro.versionCode, 4);
  assert.deepEqual(pro.updatelogs, x.updatelogs);
  const fresh = meta.downloads.find(d => d.platformId === "xmb10");
  assert.equal(fresh.versionCode, 5);
  assert.deepEqual(fresh.updatelogs.map(l => l.version), ["2.0", "1.2.3"]);
  assert.ok(!JSON.stringify(fresh).includes("仅 Pro 适用"));
  assert.deepEqual(mergeLogs([fresh.updatelogs[0]], fresh.updatelogs), fresh.updatelogs);
  const blank = updateMetadata({ ...next, changelog: "" }, published, versionChanges(next, published), {});
  assert.deepEqual(blank.downloads[0].updatelogs, manifest.downloads.xmb10.updatelogs);
});

test("只替换一张截图时仅更新该图和清单，上传后重跑与模拟提审均不丢历史", async t => {
  const { dir, state, deliver, writes, pulls, objects, commits, trees, entry } = await publishedFixture(t);
  const replacement = png(7, 10, 21);
  await writeFile(join(dir, "media/preview/04-new.png"), replacement);
  state.games[0].screenshots_by_family = { ...game.screenshots_by_family, wide: [cdn("5/screenshots/wide", replacement)] };
  const preview = await deliver();
  assert.deepEqual(preview.changedFiles, ["manifest_v2.json", "media/01-pro-home.png"]);
  assert.equal(writes.length, 0);
  const upload = await deliver({ apply: true });
  assert.equal(upload.state, "uploaded", upload.reason);
  const files = trees.get(commits.get(upload.commit).tree.sha);
  const data = p => objects.get(files.find(f => f.path === p).sha);
  assert.deepEqual(data("media/01-pro-home.png"), replacement);
  const m = JSON.parse(data("manifest_v2.json"));
  assert.equal(m.downloads.xmb10.updatelogs.length, 2);
  const count = writes.length;
  assert.equal((await deliver({ apply: true })).state, "reused");
  assert.equal(writes.length, count);
  const edit = await deliver({ command: "submit", apply: true });
  assert.equal(edit.state, "submitted", edit.reason);
  assert.equal(edit.request.mode, "edit");
  assert.equal(edit.request.original_id, entry.id);
  assert.equal(pulls.length, 1);
  entry.repo_commit_hash = upload.commit.slice(0, 7);
  assert.equal((await deliver()).state, "unchanged");
});

test("接管目标错误、上架资源损坏和未识别字段均不能静默覆盖", async t => {
  const { deliver, patch, file, writes, objects } = await publishedFixture(t);
  patch(m => { m.ext.pluginInstall.data.game_id = "other.game"; });
  assert.match((await deliver({ apply: true })).reason, /安装目标/);
  patch(m => { m.ext.pluginInstall.data.game_id = id; m.ext.unknown = "不可丢失"; });
  assert.match((await deliver()).reason, /无法原样继承/);
  patch(m => { delete m.ext.unknown; m.downloads.xmb10.updatelogs[0].extra = "历史资料"; });
  assert.match((await deliver()).reason, /历史日志包含未支持的额外字段/);
  patch(m => { delete m.downloads.xmb10.updatelogs[0].extra; });
  objects.set(file("media/cover.png").sha, png(12, 8, 21));
  assert.match((await deliver({ apply: true })).reason, /哈希/);
  assert.equal(writes.length, 0);
  assert.equal(mediaPath("media/中文图片-1.png"), "media/中文图片-1.png");
  for (const target of ["../file.png", "media/../file.png", "media/x,y.png", "media/a.png#b.jpg", "media/x/y.png"]) {
    assert.throws(() => mediaPath(target), /路径异常/);
  }
});

test("跨版本更新按发行号倒序插入各机型适用的日志，排除已收录、重复和未发布的发行", async t => {
  const { state, deliver, prepare, dir, writes } = await publishedFixture(t);
  state.games[0].release = 7;
  const gap = { game_id: id, release_no: 5, version_name: "1.3.0", compatible_models: ["o66"],
    published_at: "2026-01-01T00:00:00Z", changelog: "1. 调整按钮" };
  const other = { ...gap, release_no: 6, version_name: "1.3.1", changelog: "修复存档", compatible_models: ["n67", "o66"] };
  const set = intermediateReleases => writeFile(join(dir, "resource.json"), JSON.stringify({ intermediateReleases }));
  await set([gap, { ...gap, release_no: 4, changelog: "忽略旧版" }, other]);
  const row = await prepare({ useProfile: true });
  assert.equal(row.state, "reference", row.reason);
  const logs = p => row.draft.logs.find(d => d.platform === p).logs;
  assert.deepEqual(logs("xmb10").map(x => x.content), ["最新说明", "修复存档", "调整按钮", "新增项目"]);
  assert.deepEqual(logs("xmb10nfc"), logs("xmb10"));
  assert.deepEqual(logs("xmb9p").map(x => x.version), ["1.4.0", "1.3.1", "1.2.3"]);
  assert.deepEqual((await deliver({ useProfile: true })).update, row.update);
  assert.equal((await deliver()).update.histories[0].logs.length, 2);
  for (const bad of [gap, { ...other, game_id: "wrong.game" }, { ...other, release_no: 7 }, { ...other, published_at: null }]) {
    await set([gap, bad]);
    assert.match((await deliver({ useProfile: true })).reason, /中间发行记录无效/);
  }
  assert.equal(writes.length, 0);
});
