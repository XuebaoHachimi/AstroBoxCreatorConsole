import assert from "node:assert/strict";
import test from "node:test";
import { cp, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runDelivery } from "../../cli/delivery.mjs";
import { githubClient } from "../../cli/github.mjs";
import { catalog, protocol } from "../../cli/creator.mjs";
import { clientInfo } from "../../cli/submission.mjs";
import { readSnapshot } from "../../cli/sources.mjs";
import { runBatch } from "../../cli/queue.mjs";
import { setup, game, id, owner, snapshot, itemId, png } from "./fixture.mjs";
import { sandbox } from "./github-sandbox.mjs";

async function prepare(t) {
  const local = await setup(t);
  const gh = sandbox(owner);
  const snap = readSnapshot(snapshot({ catalogCommit: gh.base, pendingScope: "all" }), owner);
  const settings = { ...local.options, owner, ids: [id], command: "upload", apply: true, limit: Infinity };
  const run = (params = {}, deps = {}) => runDelivery({ ...settings, ...params }, {
    api: gh.api, load: async () => snap, reviews: async () => snap.pending,
    client: async () => ({ version: "0.6.0+atlashub.cli", build_user: owner, git_commit_hash: "a9c721f",
      build_time: "2026-12-29T19:26:23.558Z" }), ...deps,
  });
  const first = async (...args) => (await run(...args)).rows[0];
  return { ...local, ...gh, snap, run, first, repo: owner + "/astrobox-resource-com-hachimi-atlas-sample" };
}

test("默认只预演，不写 GitHub、回执、队列或磁盘缓存", async t => {
  const { first, writes, out, cli } = await prepare(t);
  const row = await first({ apply: false });
  assert.equal(row.state, "would_create");
  assert.equal(writes.length, 0);
  assert.deepEqual(await readdir(out), ["snapshot.json"]);
  const api = githubClient(false, () => assert.fail("禁止执行写操作"));
  await assert.rejects(api.post("user/repos", {}), /预演禁止/);
  await assert.rejects(api.patch("repos/Example/Game", {}), /预演禁止/);
  for (const argv of [["upload"], ["upload", id, "--offline"], ["upload", "--all", "--edit"],
    ["upload", id, "--limit", "0"], ["upload", id, "--apply", "--dry-run"], ["prepare", id, "--apply"]]) {
    assert.equal(cli("atlas", ...argv).status, 1);
  }
});

test("一个资源提交包含官方清单和全部原图，回读成功才保存回执，重复执行零写入", async t => {
  const { first, writes, refs, repos, commits, objects, trees, repo } = await prepare(t);
  const row = await first();
  assert.equal(row.state, "uploaded", row.reason);
  assert.equal(row.files, 6);
  assert.equal(row.commit, refs.get(repo + "/main"));
  const result = JSON.parse(await readFile(row.receipt, "utf8"));
  assert.equal(result.commit, row.commit);
  assert.equal(result.itemId, itemId);
  assert.equal(commits.get(row.commit).message, "publish: 样本");
  const files = trees.get(commits.get(row.commit).tree.sha);
  assert.deepEqual(files.map(f => f.path), ["README.md", "manifest_v2.json", "media/icon.png", "media/cover.png",
    "media/01-pro-home.png", "media/02-narrow-home.png", "media/03-disclaimer.png"]);
  const manifest = objects.get(files[1].sha).toString();
  assert.equal(manifest.at(-1), "}");
  assert.deepEqual(JSON.parse(manifest).ext, {
    pluginInstall: { plugin: "AtlasHub", data: { game_id: id } },
  });
  assert.ok(!manifest.includes(row.receipt));
  assert.equal(repos.get(repo).description, "AstroBox resource of 样本");
  assert.deepEqual(repos.get(repo).topics, ["astrobox-resource"]);
  assert.match(repos.get(repo).homepage, /provider=OfficialV2/);
  const count = writes.length;
  assert.equal((await first()).state, "reused");
  assert.equal(writes.length, count);
  assert.ok(!writes.some(([, path]) => path.includes("pulls")));
});

test("批次按上次预审摘要锁定，跳过已经完成的条目，拒绝事后更换头图", async t => {
  const { dir, options, snap, run } = await prepare(t);
  const other = { ...game, game_id: "hachimi.next" };
  snap.games.push(other);
  await cp(dir, join(options.assetsDir, other.game_id), { recursive: true });
  await runBatch(snap, options);
  const batch = () => run({ ids: [], all: true, limit: 1 });
  assert.deepEqual((await batch()).rows.map(r => r.state), ["uploaded", "deferred"]);
  const preview = await run({ ids: [], all: true, apply: false, limit: 1 });
  assert.deepEqual(preview.rows.map(r => r.state), ["would_reuse", "would_create"]);
  assert.deepEqual((await batch()).rows.map(r => r.state), ["reused", "uploaded"]);
  await writeFile(join(dir, "cover.png"), png(12, 8, 8));
  assert.match((await batch()).rows[0].reason, /预审内容不一致/);
});

test("blob 内容不一致时保留上次分支，远端成功本地断线后可回读继续", async t => {
  const { first, writes, api, refs, repo } = await prepare(t);
  const post = api.post;
  api.post = (path, body) => path.endsWith("/blobs") ? { sha: "0".repeat(40) } : post(path, body);
  assert.match((await first()).reason, /哈希不一致/);
  assert.equal(writes.filter(([, path]) => path.includes("git/refs")).length, 0);
  api.post = post;
  const patch = api.patch;
  api.patch = async (path, body) => {
    await patch(path, body);
    if (path.includes("git/refs")) throw new Error("模拟断线");
  };
  assert.match((await first()).reason, /模拟断线/);
  const tip = refs.get(repo + "/main");
  api.patch = patch;
  const retry = await first();
  assert.equal(retry.state, "reused");
  assert.equal(retry.commit, tip);
  assert.equal(writes.filter(([, path]) => path.endsWith("/commits")).length, 1);
});

test("在审、仓库分叉、私有仓库和新出现的目录提交均会拦截写入", async t => {
  const { first, snap, repo, repos, refs, writes } = await prepare(t);
  snap.pending = [{ itemId, number: 10 }];
  assert.equal((await first()).state, "pending");
  assert.equal(writes.length, 0);
  snap.pending = [];
  await first();
  const count = writes.length;
  repos.get(repo).private = true;
  assert.match((await first()).reason, /公开资源仓库/);
  repos.get(repo).private = false;
  refs.set(repo + "/main", snap.catalogCommit);
  assert.match((await first()).reason, /未经核对/);
  snap.catalogCommit = "f".repeat(40);
  assert.match((await first()).reason, /上游目录/);
  assert.equal(writes.length, count);
});

test("上传、暂存与提审分离，正式格式和客户端署名均可回读，重复执行无重复 PR", async t => {
  const { first, fork, refs, pulls, writes, commits, trees, objects, base } = await prepare(t);
  assert.equal((await first({ command: "submit" })).state, "not_uploaded");
  assert.equal(writes.length, 0);
  const uploaded = await first();
  const count = writes.length;
  const preview = await first({ command: "submit", apply: false });
  assert.equal(preview.state, "would_submit", preview.reason);
  assert.equal(writes.length, count);
  const stage = await first({ command: "stage" });
  assert.equal(stage.state, "staged", stage.reason);
  assert.equal(pulls.length, 0);
  assert.equal(refs.get(fork + "/main"), base);
  assert.equal(refs.get(fork + "/" + stage.branch), stage.stageCommit);
  assert.deepEqual(commits.get(stage.stageCommit).parents, [{ sha: base }]);
  const files = trees.get(commits.get(stage.stageCommit).tree.sha).filter(f => f.path.startsWith("tmp/"));
  const dir = "tmp/example/astrobox-resource-com-hachimi-atlas-sample";
  assert.deepEqual(files.map(f => f.path), [dir + "/resource.csv", dir + "/request.json"]);
  const entry = catalog.parseSubmissionCsv(objects.get(files[0].sha).toString());
  assert.equal(entry.repo_commit_hash, uploaded.commit.slice(0, 7));
  assert.equal(entry.paid_type, "force_paid");
  assert.equal(entry.restype, "other");
  const req = protocol.parseSubmissionRequestJson(objects.get(files[1].sha).toString());
  assert.deepEqual(req, stage.request);
  assert.deepEqual(req, {
    schema_version: 1, mode: "create", original_id: null, base_entry_digest: null, base_catalog_commit: base,
    client: { version: "0.6.0+atlashub.cli", git_commit_hash: "a9c721f", build_user: owner,
      build_time: "2026-12-29T19:26:23.558Z" },
  });
  assert.equal((await first({ command: "stage" })).state, "already_staged");
  const submit = await first({ command: "submit" });
  assert.equal(submit.state, "submitted", submit.reason);
  assert.equal(pulls[0].title, "[ABCC] Add new resource: 样本");
  assert.equal(pulls[0].head.sha, stage.stageCommit);
  assert.match(pulls[0].body, /由 AstroBox CreatorConsole（AtlasHub CLI）上传/);
  const total = writes.length;
  assert.equal((await first({ command: "submit" })).state, "pending");
  assert.equal(pulls.length, 1);
  assert.equal(writes.length, total);
  assert.equal(JSON.parse(await readFile(submit.receipt, "utf8")).stage.pr, submit.pr);
});

test("显式更新使用目录中原行的摘要，禁止无改动重复提审或静默改写他人变更", async t => {
  const { first, dir, snap, writes } = await prepare(t);
  const created = await first();
  const preview = await first({ command: "stage", apply: false });
  const published = catalog.parseSubmissionCsv(preview.csv);
  snap.entries.push(published);
  const count = writes.length;
  assert.equal((await first()).state, "blocked");
  assert.equal((await first({ edit: true })).state, "unchanged");
  assert.equal((await first({ edit: true, command: "submit" })).state, "not_uploaded");
  assert.equal(writes.length, count);
  await writeFile(join(dir, "resource.json"), JSON.stringify({ description: "更新简介" }));
  const updated = await first({ edit: true });
  assert.equal(updated.state, "uploaded", updated.reason);
  assert.equal(updated.changed, 1);
  assert.notEqual(updated.commit, created.commit);
  const edit = await first({ command: "stage", edit: true });
  assert.equal(edit.title, "[ABCC] Update resource: 样本");
  assert.equal(edit.request.mode, "edit");
  assert.equal(edit.request.original_id, itemId);
  assert.equal(edit.request.base_entry_digest, await protocol.canonicalCatalogEntryDigest(published));
  published.tags = "另有修改";
  assert.match((await first({ command: "submit", edit: true })).reason, /原记录已变化/);
});

test("审核前复查最新冲突和分支内容，不能提交夹带额外文件的 PR", async t => {
  const { first, pulls, api, refs, fork } = await prepare(t);
  await first();
  const stage = await first({ command: "stage" });
  const conflict = await first({ command: "submit" }, { reviews: async () => [{ number: 46, originalId: itemId }] });
  assert.match(conflict.reason, /在审冲突 #46/);
  const read = api.get;
  api.get = async path => {
    const data = await read(path);
    if (path.includes("/compare/")) data.files.push({ filename: "index_v2.csv", status: "modified" });
    return data;
  };
  assert.match((await first({ command: "submit" })).reason, /必须仅新增/);
  api.get = read;
  refs.set(fork + "/" + stage.branch, "b".repeat(40));
  assert.match((await first({ command: "submit" })).reason, /同名提审分支/);
  assert.equal(pulls.length, 0);
});

test("暂存和 PR 返回丢失均能重试，已关闭的 PR 不会重新创建", async t => {
  const { first, api, pulls, writes } = await prepare(t);
  await first();
  const post = api.post;
  api.post = async (path, body) => {
    const result = await post(path, body);
    if (path.endsWith("/refs") || path.endsWith("/pulls")) throw new Error("远端已写，连接断开");
    return result;
  };
  assert.match((await first({ command: "stage" })).reason, /连接断开/);
  const submitted = await first({ command: "submit" });
  assert.equal(submitted.state, "submitted", submitted.reason);
  assert.equal(pulls.length, 1);
  assert.equal(writes.filter(([, path]) => path.endsWith("/git/refs")).length, 1);
  pulls[0].state = "closed";
  assert.match((await first({ command: "submit" })).reason, /已.*关闭/);
  assert.equal(pulls.length, 1);
});

test("拒绝已更换的上传内容和提审目标，署名来自当前 CreatorConsole 源码", async t => {
  const { first, repos, refs, fork, repo, pulls } = await prepare(t);
  const data = await clientInfo(owner);
  assert.match(data.version, /^\d+\.\d+\.\d+\+atlashub\.cli/);
  assert.match(data.git_commit_hash, /^[a-f0-9]{7}$/);
  assert.equal(data.build_user, owner);
  const uploaded = await first();
  refs.set(repo + "/main", "d".repeat(40));
  assert.match((await first({ command: "submit" })).reason, /main 已变化/);
  refs.set(repo + "/main", uploaded.commit);
  repos.get(fork).parent.full_name = "Other/repo";
  assert.match((await first({ command: "submit" })).reason, /Fork/);
  assert.equal(pulls.length, 0);
});

test("首款建仓后断线仍占一个批次名额，丢失建仓回执和非 main 默认分支可恢复", async t => {
  const { api, dir, options, snap, run, refs, repo, writes } = await prepare(t);
  const other = { ...game, game_id: "hachimi.second" };
  snap.games.push(other);
  await cp(dir, join(options.assetsDir, other.game_id), { recursive: true });
  await runBatch(snap, options);
  const post = api.post;
  api.post = async (path, body) => {
    const result = await post(path, body);
    if (path === "user/repos") throw new Error("建仓响应丢失");
    return result;
  };
  const params = { ids: [], all: true, limit: 1 };
  const failed = await run(params);
  assert.equal(failed.count, 1);
  assert.deepEqual(failed.rows.map(r => r.state), ["blocked", "deferred"]);
  assert.match(failed.rows[0].reason, /已尝试远端写入/);
  assert.equal(writes.length, 1);
  const get = api.optional;
  api.optional = async path => {
    const result = await get(path);
    if (path === "repos/" + repo) result.default_branch = "default";
    return result;
  };
  refs.set(repo + "/default", refs.get(repo + "/main"));
  refs.delete(repo + "/main");
  api.post = post;
  const retry = await run(params);
  assert.equal(retry.rows[0].state, "uploaded", retry.rows[0].reason);
  assert.equal(retry.rows[1].state, "deferred");
  assert.equal(writes.filter(([, path]) => path === "user/repos").length, 1);
});

test("上传后只修改无关文件也不能采纳未知 HEAD", async t => {
  const { first, commits, refs, repo, writes } = await prepare(t);
  const result = await first();
  const count = writes.length;
  const sha = "d".repeat(40);
  commits.set(sha, { ...commits.get(result.commit), sha, message: "另一个提交" });
  refs.set(repo + "/main", sha);
  assert.match((await first()).reason, /未经核对/);
  assert.equal(writes.length, count);
});

test("PR 已创建但 GET 失败，下一轮在审检查可核实并补全回执", async t => {
  const { first, api, snap, pulls, writes } = await prepare(t);
  const upload = await first();
  const get = api.get;
  api.get = async path => {
    if (path.endsWith("/pulls/100")) throw new Error("回读失败");
    return get(path);
  };
  const params = { command: "submit" };
  const failed = await first(params);
  assert.match(failed.reason, /回读失败/);
  const receipt = async () => JSON.parse(await readFile(upload.receipt, "utf8")).stage;
  assert.equal((await receipt()).pr, 100);
  assert.equal((await receipt()).prVerified, false);
  api.get = get;
  snap.pending = [{ number: 100, itemId }];
  const count = writes.length;
  const retry = await first(params);
  assert.equal(retry.state, "pending");
  assert.equal(retry.url, pulls[0].html_url);
  assert.equal((await receipt()).prVerified, true);
  assert.equal(writes.length, count);
  assert.equal(pulls.length, 1);
});

test("NSFW 风险按目录和投稿文案筛查，未确认或换图后禁止远端写入", async t => {
  const { first, dir, writes, snap } = await prepare(t);
  const path = join(dir, "resource.json");
  snap.games = [{ ...snap.games[0], description: "含恐怖玩偶、闪烁和突然惊吓" }];
  const profile = { description: "在办公室坚持五夜" };
  await writeFile(path, JSON.stringify(profile));
  for (const command of ["upload", "stage", "submit"]) {
    const row = await first({ command });
    assert.equal(row.state, "blocked");
    assert.match(row.reason, /目录简介含「恐怖」/);
    assert.equal(row.contentCheck.status, "needs_review");
    assert.equal(row.contentCheck.hits.length, 2);
  }
  const { contentCheck } = await first({ apply: false });
  const review = { digest: contentCheck.digest, verdict: "clear" };
  await writeFile(path, JSON.stringify({ ...profile, contentReview: review }));
  assert.equal((await first({ apply: false })).state, "would_create");
  await writeFile(join(dir, "cover.png"), png(12, 8, 17));
  const stale = await first();
  assert.equal(stale.state, "blocked");
  assert.equal(stale.contentCheck.status, "stale");
  assert.equal(writes.length, 0);
});

test("敏感内容确认后沿用官方标记和说明，插件路由不变，复核记录留在本机", async t => {
  const { dir, cli } = await prepare(t);
  const config = join(dir, "resource.json");
  const profile = { changelog: "含血腥画面" };
  await writeFile(config, JSON.stringify(profile));
  const prepareGame = () => cli("atlas", "prepare", id, "--offline").rows[0];
  const { digest } = prepareGame().contentCheck;
  const review = { digest, verdict: "sensitive", reason: "含血腥画面", clearCover: true };
  await writeFile(config, JSON.stringify({ ...profile, contentReview: review }));
  const row = prepareGame();
  assert.equal(row.state, "ready", row.reason);
  assert.equal(row.contentCheck.status, "sensitive");
  assert.equal(cli("validate", row.job).files, 5);
  const manifest = JSON.parse(await readFile(join(row.job, "manifest_v2.json"), "utf8"));
  assert.deepEqual(manifest.ext, { pluginInstall: { plugin: "AtlasHub", data: { game_id: id } },
    nsfw: { reason: review.reason } });
  assert.ok(!JSON.stringify(manifest).includes(digest));
  assert.match(await readFile(join(row.job, "catalog.draft.csv"), "utf8"), /<__NSFW__>;<__NSFW_NO_BLUR__>/);
  await writeFile(config, JSON.stringify({ ...profile, contentReview: { ...review, reason: "惊".repeat(121) } }));
  assert.equal(prepareGame().state, "blocked");
});

test("图标以实际投稿字节为准，100000 字节可过，超出即阻止上传", async t => {
  const { first, dir, writes, cli } = await prepare(t);
  const path = join(dir, "icon.png");
  const data = await readFile(path);
  const sized = n => Buffer.concat([data, Buffer.alloc(n - data.length)]);
  await writeFile(path, sized(100000));
  const valid = await first({ apply: false });
  assert.equal(valid.state, "would_create", valid.reason);
  assert.equal(valid.contentCheck.iconBytes, 100000);
  await writeFile(path, sized(100001));
  const blocked = await first();
  assert.equal(blocked.state, "blocked");
  assert.match(blocked.reason, /图标 100001 字节/);
  assert.equal(cli("atlas", "prepare", id, "--offline").rows[0].state, "blocked");
  assert.equal(writes.length, 0);
});
