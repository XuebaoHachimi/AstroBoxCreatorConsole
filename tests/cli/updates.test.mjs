import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { blob } from "../../cli/github.mjs";
import { discoverUpdates, versionChanges } from "../../cli/published.mjs";
import { readSnapshot } from "../../cli/sources.mjs";
import { game, id, itemId, listed, owner, indexCsv, setup, snapshot } from "./fixture.mjs";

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
});
