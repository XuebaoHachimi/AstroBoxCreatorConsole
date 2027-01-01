import assert from "node:assert/strict";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import test from "node:test";
import { readArtwork, inMemory } from "../../cli/image.mjs";
import { rotateScreenshot } from "../../cli/rotate-png.mjs";
import { normalizeAngle } from "../../cli/preview-copies.mjs";
import { runBatch } from "../../cli/queue.mjs";
import { readJson, validateJob } from "../../cli/jobs.mjs";
import { readSnapshot } from "../../cli/sources.mjs";
import { runDelivery } from "../../cli/delivery.mjs";
import { releaseBlobs } from "../../cli/upload.mjs";
import { sandbox } from "./github-sandbox.mjs";
import { setup, game, snapshot, owner, id, hash, wide, narrow, cdn, png } from "./fixture.mjs";

const number = value => { const n = Buffer.alloc(4); n.writeUInt32BE(value); return n; };
function chunk(type, content) {
  const body = Buffer.concat([Buffer.from(type), content]);
  return Buffer.concat([number(content.length), body, number(crc32(body))]);
}

// Distinguishable corners, not a solid-colour fixture. This image encodes 123 / 456.
function tiny() {
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([number(3), number(2), Buffer.of(8, 0, 0, 0, 0)])),
    chunk("IDAT", deflateSync(Buffer.of(0, 1, 2, 3, 0, 4, 5, 6))), chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Read the encoder's grayscale Paeth rows with an independent nearest-neighbour predictor.
function grayValues(buf) {
  const width = buf.readUInt32BE(16);
  const offset = buf.indexOf("IDAT");
  const data = inflateSync(buf.subarray(offset + 4, offset + 4 + buf.readUInt32BE(offset - 4)));
  const pixels = [];
  for (let i = 0; i < data.length;) {
    assert.equal(data[i++], 4);
    for (let x = 0; x < width; x++) {
      const a = x ? pixels.at(-1) : 0;
      const b = pixels.at(-width) ?? 0;
      const c = x ? pixels.at(-width - 1) ?? 0 : 0;
      const p = a + b - c;
      const pick = [a, b, c].sort((l, r) => Math.abs(l - p) - Math.abs(r - p))[0];
      pixels.push((pick + data[i++]) % 256);
    }
  }
  return pixels;
}

test("严格按 AtlasHub 的正负方向逐像素换位，支持 180°，拒绝非直角", async () => {
  const src = tiny();
  const art = await readArtwork({ [inMemory]: src, sha256: hash(src), name: "tiny.png" });
  for (const [angle, expected] of [
    [-90, [3, 6, 2, 5, 1, 4]], [90, [4, 1, 5, 2, 6, 3]], [180, [6, 5, 4, 3, 2, 1]],
  ]) {
    const bytes = await rotateScreenshot(art, angle);
    assert.deepEqual(grayValues(bytes), expected);
    assert.deepEqual(await rotateScreenshot(art, angle), bytes);
  }
  assert.deepEqual([270, -270, -180, -360, 450].map(normalizeAngle), [-90, 90, 180, 0, 90]);
  for (const bad of [12, 45.5, "90", Infinity, NaN]) assert.throws(() => normalizeAngle(bad), /角度/);
  assert.deepEqual(Buffer.from(await art.file.arrayBuffer()), src);
});

async function fixture(t, rotations, extra = {}) {
  const local = await setup(t);
  const gh = sandbox(owner);
  const sample = { ...game, screenshot_rotations_by_family: rotations, ...extra };
  const data = readSnapshot(snapshot({ games: [sample], catalogCommit: gh.base, pendingScope: "all" }), owner);
  const run = async (overrides = {}) => {
    let plan;
    const { rows: [row] } = await runBatch(data, {
      ...local.options, ...overrides, onPlan: task => { plan = task.plan; },
    });
    assert.equal(row.state, "ready", row.reason);
    return { row, plan };
  };
  return { ...local, gh, data, run };
}

test("按组旋转只影响预览图，零角度组、图标、头图、末张声明复用原始字节", async t => {
  const { dir, out, run } = await fixture(t, { wide: -90, narrow: 0 });
  const first = await run({ dryRun: true });
  assert.deepEqual(await readdir(out), ["snapshot.json"]);
  assert.equal(first.row.gallery.derived[0].persisted, false);
  const firstBlobs = await releaseBlobs(first.plan);
  const { row, plan } = await run();
  assert.equal(row.fingerprint, first.row.fingerprint);
  assert.deepEqual(await releaseBlobs(plan), firstBlobs);
  const [icon, cover, pro, slim, notice] = plan.files;
  assert.deepEqual([icon, cover, slim, notice].map(f => f.rotation), Array(4).fill(undefined));
  for (const [file, path] of [[icon, "icon.png"], [cover, "cover.png"], [slim, "media/preview/01-narrow-home.png"], [notice, "disclaimer.png"]]) {
    assert.equal(file.source, join(dir, path));
    assert.equal(file.sha256, hash(await readFile(file.source)));
  }
  assert.equal(slim.sha256, hash(narrow));
  assert.equal(pro.rotation.original.sha256, hash(wide));
  assert.equal(pro.rotation.original.path, join(dir, "media/preview/02-home.png"));
  assert.equal(pro.rotation.angle, -90);
  assert.deepEqual([pro.width, pro.height], [10, 7]);
  assert.deepEqual([pro.rotation.original.width, pro.rotation.original.height], [7, 10]);
  assert.equal(pro.source, row.gallery.images[0]);
  assert.equal(pro.sha256, hash(await readFile(pro.source)));
  assert.notEqual(pro.sha256, pro.rotation.original.sha256);
  assert.equal(row.gallery.images.at(-1), notice.source);
  assert.deepEqual((await readJson(join(row.job, "plan.json"))).files, plan.files);
  assert.equal((await validateJob(row.job)).files, 5);
  const before = await stat(pro.source, { bigint: true });
  const again = await run();
  assert.equal(again.row.job, row.job);
  assert.deepEqual(again.row.gallery, row.gallery);
  assert.equal((await stat(pro.source, { bigint: true })).mtimeNs, before.mtimeNs);
  const html = await readFile(join(out, "queue.html"), "utf8");
  assert.ok(html.includes(pro.sha256) && html.includes("已逆时针旋转 90°"));
  assert.ok(!html.includes("02-home.png"));
});

test("缺省和零角度不用副本，支持仅窄屏 192×490 以及双组不同方向", async t => {
  for (const rotations of [undefined, { wide: 0, narrow: 0 }]) {
    const { run, out } = await fixture(t, rotations);
    const { row } = await run();
    assert.deepEqual(row.gallery.derived, []);
    assert.ok(!(await readdir(out)).includes("astrobox-previews-v1"));
  }
  const n = png(192, 490, 11);
  const { run, dir, data } = await fixture(t, { narrow: -90 }, {
    screenshots_by_family: { wide: game.screenshots_by_family.wide, narrow: [cdn("4/screenshots/narrow", n)] },
  });
  await writeFile(join(dir, "media/preview/01-narrow-home.png"), n);
  const result = await run();
  assert.equal(result.plan.files[2].sha256, hash(wide));
  const copy = result.plan.files[3];
  assert.deepEqual([copy.width, copy.height, copy.rotation.family], [490, 192, "narrow"]);
  data.games[0].screenshot_rotations_by_family = { wide: 90, narrow: -90 };
  const both = await run();
  assert.deepEqual(both.row.gallery.derived.map(d => d.angle), [90, -90]);
  assert.equal(both.plan.files[3].sha256, copy.sha256);
});

test("模拟上传、回读、重试都使用预审副本，混合分组保留各自首页和后续顺序", async t => {
  const extra = png(7, 10, 17);
  const { run, dir, gh, data, options } = await fixture(t, { wide: -90, narrow: 90 }, {
    screenshots_by_family: {
      wide: [game.screenshots_by_family.wide[0], cdn("4/screenshots/wide", extra)],
      narrow: game.screenshots_by_family.narrow,
    },
  });
  await writeFile(join(dir, "media/preview/00-battle.png"), extra);
  const { row, plan } = await run();
  assert.deepEqual(row.gallery.derived.map(d => [d.family, d.index, d.original.sha256]), [
    ["wide", 0, hash(wide)], ["wide", 1, hash(extra)], ["narrow", 0, hash(narrow)],
  ]);
  assert.deepEqual(plan.manifest.item.preview, [
    "media/01-pro-home.png", "media/02-pro-battle.png", "media/03-narrow-home.png", "media/04-disclaimer.png",
  ]);
  const deliver = () => runDelivery({
    ...options, command: "upload", owner, all: true, ids: [], apply: true, limit: 1,
  }, { api: gh.api, load: async () => data });
  const { rows: [uploaded] } = await deliver();
  assert.equal(uploaded.state, "uploaded", uploaded.reason);
  const files = gh.trees.get(gh.commits.get(uploaded.commit).tree.sha);
  for (const ref of plan.files) {
    const remote = files.find(f => f.path === ref.target);
    assert.equal(hash(gh.objects.get(remote.sha)), ref.sha256);
    if (ref.rotation) assert.notEqual(ref.sha256, ref.rotation.original.sha256);
  }
  const writes = gh.writes.length;
  const { rows: [again] } = await deliver();
  assert.equal(again.state, "reused", again.reason);
  assert.equal(gh.writes.length, writes);
  assert.equal(again.commit, uploaded.commit);
  data.games[0].screenshot_rotations_by_family.wide = 90;
  assert.match((await deliver()).rows[0].reason, /预审内容不一致/);
  assert.equal(gh.writes.length, writes);
});

test("原图或派生文件变化后停止复核与上传，损坏的副本不会被再次旋转", async t => {
  const { run, options, data } = await fixture(t, { wide: -90 });
  const { row, plan } = await run();
  const copy = plan.files[2], original = copy.rotation.original;
  await writeFile(original.path, png(7, 10, 91));
  await assert.rejects(validateJob(row.job), /发生变化/);
  await assert.rejects(releaseBlobs(plan), /发生变化/);
  await writeFile(original.path, wide);
  await writeFile(copy.source, wide);
  const retried = await runBatch(data, options);
  assert.match(retried.rows[0].reason, /发生变化/);
  assert.deepEqual(await readFile(copy.source), wide);
  await assert.rejects(validateJob(row.job), /发生变化/);
  await assert.rejects(releaseBlobs(plan), /发生变化/);
});

test("缓存只能读取，同图跨组独立取向，不回写缓存，不重复为相同角度生成文件", async t => {
  const { out, dir, options, data } = await fixture(t, { wide: 90, narrow: -90 });
  const source = join(out, "immutable-original.png");
  await writeFile(source, wide, { mode: 0o400 });
  await writeFile(join(dir, "media/preview/02-home.png"), png(7, 10, 7));
  const origin = await stat(source, { bigint: true });
  const url = game.screenshots_by_family.wide[0];
  data.games[0].screenshots_by_family = { wide: [url, url], narrow: [url] };
  const cache = { lookup: async () => ({ path: source, name: ".png", sha256: hash(wide) }) };
  const { rows: [row] } = await runBatch(data, { ...options, cache });
  assert.equal(row.state, "ready", row.reason);
  assert.equal(row.gallery.images[0], row.gallery.images[1]);
  assert.notEqual(row.gallery.images[0], row.gallery.images[2]);
  assert.equal((await readdir(join(out, "astrobox-previews-v1"))).length, 2);
  assert.deepEqual(await readFile(source), wide);
  assert.equal((await stat(source, { bigint: true })).mtimeNs, origin.mtimeNs);
});

test("无需声明时，末张窄屏投稿副本允许旋转并通过本地回读", async t => {
  const extra = png(7, 10, 17);
  const { dir, run } = await fixture(t, { wide: 0, narrow: -90 }, {
    screenshots_by_family: {
      wide: [game.screenshots_by_family.wide[0], cdn("4/screenshots/wide", extra)],
      narrow: game.screenshots_by_family.narrow,
    },
  });
  await writeFile(join(dir, "resource.json"), JSON.stringify({ disclaimer: false }));
  await writeFile(join(dir, "media/preview/03-battle.png"), extra);
  const { row, plan } = await run();
  assert.equal(plan.files.at(-1).rotation.family, "narrow");
  assert.equal((await validateJob(row.job)).files, 5);
  assert.equal(row.contentCheck.digest, (await run({ dryRun: true })).row.contentCheck.digest);
});
