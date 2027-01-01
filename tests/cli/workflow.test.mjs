import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { catalog, install, validatePublish } from "../../cli/creator.mjs";
import { compileResource } from "../../cli/resource.mjs";
import { validateJob, readJson } from "../../cli/jobs.mjs";
import { runBatch } from "../../cli/queue.mjs";
import { comparePublished, completeDescription, readSnapshot } from "../../cli/sources.mjs";
import { renderQueue } from "../../cli/report.mjs";
import { openCache } from "../../cli/cache.mjs";
import { atlasMetadata } from "../../cli/atlas.mjs";
import { resolveMedia } from "../../cli/media.mjs";

import { hash, owner, id, itemId, plugins, header, indexCsv, entry, listed, png, cdn, icon, wide, narrow, game, snapshot, setup } from "./fixture.mjs";

test("官方清单、插件接管、下载行和投稿 CSV 在无登录环境下可完整回读", async t => {
  const { options, out, cli } = await setup(t);
  const dry = cli("atlas", "prepare", "--all", "--offline", "--dry-run");
  assert.equal(dry.status, 0);
  assert.deepEqual(await readdir(out), ["snapshot.json"]);
  const run = cli("atlas", "prepare", id, id, "--offline");
  assert.equal(run.status, 0);
  assert.equal(run.rows.length, 1);
  const [row] = run.rows;
  assert.equal(row.state, "ready");
  const manifest = await readJson(join(row.job, "manifest_v2.json"));
  assert.equal(manifest.item.restype, "other");
  assert.equal(manifest.item.paid_type, undefined);
  assert.deepEqual(manifest.item.preview, ["media/01-pro-home.png", "media/02-narrow-home.png", "media/03-disclaimer.png"]);
  assert.deepEqual(manifest.links.map(link => link.title), ["游戏主页", "AtlasHub用户交流群"]);
  assert.deepEqual(manifest.ext, {
    pluginInstall: { plugin: "AtlasHub", data: { game_id: id } },
  });
  assert.equal(install.canOmitDownloadPackage(manifest.ext), true);
  assert.equal(install.inspectPluginInstall(manifest.ext).fallback, "block");
  assert.deepEqual(Object.keys(manifest.downloads), ["xmb10", "xmb10nfc", "xmb9p"]);
  assert.deepEqual(manifest.downloads.xmb9p, {
    version: "1.2.3", versionCode: 4, file_name: "", updatelogs: [{ version: "1.2.3", content: "新增项目" }],
  });
  assert.equal(await readFile(join(row.job, "catalog.draft.csv"), "utf8"), header + "\n" + entry);
  assert.deepEqual((await readdir(row.job)).sort(), ["catalog.draft.csv", "manifest_v2.json", "plan.json"]);
  assert.equal(cli("validate", row.job).files, 5);
  assert.equal(cli("atlas", "status").rows[0].job, row.job);
  const again = await runBatch(readSnapshot(snapshot(), owner), options);
  assert.equal(again.rows[0].job, row.job);
  await writeFile(join(row.job, "manifest_v2.json"), "{}");
  await assert.rejects(validateJob(row.job), /不一致/);
  assert.match((await runBatch(readSnapshot(snapshot(), owner), options)).rows[0].reason, /保留/);
  assert.equal(await readFile(join(row.job, "manifest_v2.json"), "utf8"), "{}");
});

test("单款显式关闭声明时跳过已有声明图并以窄屏截图收尾", async t => {
  const { dir, out, cli } = await setup(t);
  const config = join(dir, "resource.json");
  await writeFile(config, JSON.stringify({ disclaimer: false }));
  assert.match(cli("atlas", "prepare", id, "--offline").rows[0].reason, /至少上传 3 张预览图/);
  const battle = png(7, 10, 6);
  await writeFile(join(dir, "media/preview/03-battle.png"), battle);
  const data = await readJson(join(out, "snapshot.json"));
  data.games[0].screenshots_by_family.wide.push(cdn("4/screenshots/wide", battle));
  await writeFile(join(out, "snapshot.json"), JSON.stringify(data));
  const [row] = cli("atlas", "prepare", id, "--offline").rows;
  assert.equal(row.state, "ready", row.reason);
  const manifest = await readJson(join(row.job, "manifest_v2.json"));
  assert.deepEqual(manifest.item.preview, ["media/01-pro-home.png", "media/02-pro-battle.png", "media/03-narrow-home.png"]);
  assert.equal(cli("validate", row.job).files, 5);
  assert.doesNotMatch(await readFile(join(out, "queue.html"), "utf8"), /版权声明|disclaimer/);
  await writeFile(config, JSON.stringify({ disclaimer: true }));
  assert.match(cli("atlas", "prepare", id, "--offline").rows[0].reason, /有效路径 disclaimer/);
});

test("接管安装只声明一次，拒绝手填扩展和旧版重复捆绑清单", async t => {
  const { options, dir } = await setup(t);
  const prepare = async () => (await runBatch(readSnapshot(snapshot(), owner), options)).rows[0];
  const { job } = await prepare();
  const manifestPath = join(job, "manifest_v2.json");
  const old = await readJson(manifestPath);
  const bundledResources = { required: [{ type: "plugin", id: "AtlasHub" }] };
  old.ext.bundledResources = bundledResources;
  await writeFile(manifestPath, JSON.stringify(old, null, 2) + "\n");
  await assert.rejects(validateJob(job), /不一致/);
  for (const input of [{ ext: old.ext }, { bundledResources }]) {
    await writeFile(join(dir, "resource.json"), JSON.stringify(input));
    assert.match((await prepare()).reason, /未知字段 (ext|bundledResources)/);
  }
});

test("批量跳过已发布、在审和其他作者，损坏游戏不影响其余条目", async t => {
  const { options, dir } = await setup(t);
  const others = ["hachimi.queued", "hachimi.published", "other.sample", "hachimi.bad"];
  const input = readSnapshot(snapshot({
    games: [...others.map(game_id => ({ ...game, game_id })), game],
    pending: [{ itemId: "com.hachimi.atlas.queued", number: 44 }],
    indexCsv: indexCsv + "\n" + listed.replaceAll("sample", "published"),
  }), owner);
  const { rows } = await runBatch(input, options);
  assert.deepEqual(rows.map(row => row.state), ["pending", "published", "blocked", "ready"]);
  assert.equal(rows[0].pr, 44);
  assert.match(rows[2].reason, /缺少封面/);
  assert.ok(rows[2].draft.description.includes("插件接管"));
  assert.equal(rows[2].job, undefined);
  await writeFile(join(dir, "icon.png"), png(4, 4, 9));
  await assert.rejects(validateJob(rows[3].job), /发生变化/);
});

test("明确指定已上架游戏只能产生对照任务，所有权冲突、归一化重名都会阻止准备", async t => {
  const { options } = await setup(t);
  const run = (indexCsv, games = [game], ids = [id]) =>
    runBatch(readSnapshot(snapshot({ indexCsv, games }), owner), { ...options, ids });
  const remote = header + "\n" + listed;
  assert.equal((await run(remote)).rows[0].state, "reference");
  assert.match((await run(remote.replace(owner, "SomeoneElse"))).rows[0].reason, /占用/);
  const two = ["hachimi.a.b", "hachimi.a-b"].map(game_id => ({ ...game, game_id }));
  assert.ok((await run(indexCsv, two, [])).rows.every(row => row.reason.includes("相同目标仓库")));
});

test("官方表单与图片检查会拒绝错误配图、标签、插件和 CSV", async t => {
  const { options, dir } = await setup(t);
  const meta = atlasMetadata(game);
  const compile = async (updates = {}) =>
    compileResource({ ...meta, ...updates }, await resolveMedia(game, options), owner);
  await assert.rejects(compile({ tags: ["游戏"] }), /标签数量不足/);
  await assert.rejects(compile({ itemName: "a,b" }), /CSV/);
  await assert.rejects(compile({ authors: [{ name: "A", bindABAccount: false }] }), /作者/);
  await writeFile(join(dir, "cover.png"), png(8, 8, 1));
  await assert.rejects(compile(), /封面/);
  await writeFile(join(dir, "cover.png"), "<svg></svg>");
  await assert.rejects(compile(), /格式/);
  assert.throws(() => readSnapshot(snapshot({ plugins: [] }), owner), /插件市场/);
  assert.throws(() => readSnapshot(snapshot({ plugins: [{ manifest: { name: "AtlasHub", api_level: 3 } }] }), owner), /Level 4/);
  assert.throws(() => readSnapshot(snapshot({ indexCsv: "gone" }), owner), /CSV/);
  assert.throws(() => readSnapshot(snapshot(), "someone"), /账号/);
  assert.throws(() => catalog.parseSubmissionCsv(header + "\n" + entry + "\n" + entry), /精确/);
  assert.equal(typeof validatePublish, "function");
});

test("图标缓存只读取本游戏的已知 CDN 路径，校验内容且可完全离线复用", async t => {
  const { out } = await setup(t);
  const online = await openCache(out, true);
  let calls = 0;
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => {
    calls++;
    return new Response(icon, { headers: { "content-type": "image/png" } });
  };
  const call = (cache, url, digest) => cache.lookup(game, "icon", url, digest, "icon");
  await assert.rejects(call(online, game.icon_url.replace(id, "other.some"), hash(icon)), /原图地址/);
  await assert.rejects(call(online, game.icon_url.replace("cdn.", "other."), hash(icon)), /原图地址/);
  assert.equal(calls, 0);
  await assert.rejects(call(online, cdn("icon", wide), hash(wide)), /内容校验/);
  const data = await call(online, game.icon_url, hash(icon));
  assert.equal(online.stats.downloaded, 1);
  const offline = await openCache(out);
  assert.deepEqual(await call(offline, game.icon_url, hash(icon)), data);
  assert.equal(offline.stats.reused, 1);
  assert.equal(calls, 2);
});

test("拒绝发布与无范围运行，离线模式不允许同步", async t => {
  const { cli } = await setup(t);
  assert.equal(cli("atlas", "publish", "--all").status, 1);
  assert.equal(cli("atlas", "prepare").status, 1);
  assert.equal(cli("atlas", "sync", "--offline").status, 1);
  assert.equal(cli("atlas", "prepare", "--all", id).status, 1);
  assert.equal(cli("atlas", "compare", id, "--offline").status, 1);
  assert.equal(cli("atlas", "prepare", id, "--offline", "--all-prs").status, 1);
});

test("预审页展示旋转后的副本，保留重复提醒并转义动态文字", async t => {
  const { options, out } = await setup(t);
  const rotated = {
    ...game, screenshot_rotations_by_family: { wide: -90, narrow: 0 },
    screenshots_by_family: { ...game.screenshots_by_family, wide: [...game.screenshots_by_family.wide, ...game.screenshots_by_family.wide] },
  };
  const report = await runBatch(readSnapshot(snapshot({ games: [rotated] }), owner), options);
  const [row] = report.rows;
  assert.equal(row.state, "ready");
  assert.equal(row.gallery.rotations.wide, -90);
  assert.ok(row.warnings.some(w => w.includes("重复")));
  const html = await readFile(join(out, "queue.html"), "utf8");
  assert.ok(html.includes('data-rotation="1"'));
  assert.equal(html.match(/<img /g).length, 6);
  assert.ok(!/<img [^>]*src="https?:/.test(html));
  assert.ok(html.includes("Pro 投稿图") && html.includes("已逆时针旋转 90°"));
  assert.ok(html.indexOf("Pro 投稿图") < html.indexOf("窄屏原图"));
  assert.ok(html.indexOf("窄屏原图") < html.indexOf("版权声明"));
  row.title = row.draft.description = '</b><script>alert("x")</script>';
  const safe = renderQueue(report);
  assert.ok(!safe.includes(row.title));
  assert.ok(safe.includes("&lt;script&gt;"));
});

test("远端比对按已接受提交检查图片内容、清单和目录字段，拒绝截断的目录树", async t => {
  const { options } = await setup(t);
  const plan = await compileResource(atlasMetadata(game), await resolveMedia(game, options), owner);
  const entry = { ...plan.entry, repo_commit_hash: "1234abc" };
  const manifest = structuredClone(plan.manifest), tree = { tree: [] };
  for (const ref of plan.files) {
    const content = await readFile(ref.source);
    const sha = createHash("sha1").update("blob " + content.length + "\0").update(content).digest("hex");
    tree.tree.push({ type: "blob", path: ref.target, sha });
  }
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, config) => {
    assert.equal(config.method ?? "GET", "GET");
    assert.ok(url.includes("/1234abc"));
    calls++;
    return Response.json(url.endsWith("manifest_v2.json") ? manifest : tree);
  });
  assert.equal((await comparePublished(plan, entry)).matches, true);
  manifest.item.name = "changed";
  tree.tree[0].sha = "0".repeat(40);
  const diff = await comparePublished(plan, { ...entry, name: "changed" });
  assert.equal(diff.matches, false);
  assert.deepEqual(diff.changedFiles, ["media/icon.png"]);
  assert.deepEqual(diff.manifestFields, ["item"]);
  assert.deepEqual(diff.catalogFields, ["name"]);
  assert.equal(calls, 4);
  tree.truncated = true;
  await assert.rejects(comparePublished(plan, entry), /不完整/);
});

test("长简介只接受同一游戏同一版的详情，离线目录不吞掉损坏的在审数据", async t => {
  const initial = { ...game, description: "📝".repeat(512) };
  const detail = { ...initial, description: initial.description + "后续内容" };
  t.mock.method(globalThis, "fetch", async () => Response.json(detail));
  assert.deepEqual(await completeDescription(initial), detail);
  detail.release++;
  await assert.rejects(completeDescription(initial), /不一致/);
  assert.throws(() => readSnapshot(snapshot({ pending: [{ number: 1 }] }), owner), /在审快照/);
});
