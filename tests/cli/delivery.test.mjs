import assert from "node:assert/strict";
import test from "node:test";
import { cp, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runDelivery } from "../../cli/delivery.mjs";
import { githubClient } from "../../cli/github.mjs";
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
    api: gh.api, load: async () => snap, ...deps,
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
  assert.equal(JSON.parse(manifest).ext.pluginInstall.data.game_id, id);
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
