import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { crc32, deflateSync } from "node:zlib";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const owner = "Example";
const id = "hachimi.sample";
const itemId = "com.hachimi.atlas.sample";
const plugins = [{ manifest: { name: "AtlasHub", api_level: 4 } }];
const header = "id,name,restype,repo_owner,repo_name,repo_commit_hash,icon,cover,tags,device_vendors,devices,paid_type";
const registered = "com.other.game,Other,other,Example,another,1234abc,media/icon.png,media/cover.png,a;b;c,xiaomi,xmb9,";
const indexCsv = header + "\n" + registered;
const entry = itemId + ",样本,other,Example,astrobox-resource-com-hachimi-atlas-sample,,media/icon.png,media/cover.png,AtlasHub;游戏;动作,xiaomi,xmb10;xmb10nfc;xmb9p,force_paid";
const listed = entry.replace("sample,,", "sample,1234abc,");

function u32(n) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(n);
  return bytes;
}

function png(w, h, fill) {
  const chunk = (type, payload) => {
    const body = Buffer.concat([Buffer.from(type), payload]);
    return Buffer.concat([u32(payload.length), body, u32(crc32(body))]);
  };
  const ihdr = Buffer.concat([u32(w), u32(h), Buffer.from([8, 0, 0, 0, 0])]);
  const row = Buffer.concat([Buffer.of(0), Buffer.alloc(w, fill)]);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(Array(h).fill(row)))), chunk("IEND", Buffer.alloc(0)),
  ]);
}

const cdn = (kind, bytes) => "https://cdn.atlashub.cn/media/games/" + id + "/" + kind + "/" + hash(bytes) + ".png";
const icon = png(4, 4, 1), wide = png(7, 10, 2), narrow = png(4, 11, 3);
const game = {
  game_id: id, title: "样本", version_name: "1.2.3", release: 4, price_cents: 100, category: "动作",
  description: "测试素材", supported_models: ["o66", "n67"], changelog: "1. 新增项目",
  icon_url: cdn("icon", icon), screenshots_by_family: {
    wide: [cdn("4/screenshots/wide", wide)], narrow: [cdn("4/screenshots/narrow", narrow)],
  },
};

function snapshot(changes = {}) {
  return { format: 1, owner, indexCsv, games: [game], plugins, pending: [], fetchedAt: "2026-12-29T00:00:00Z", ...changes };
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "creator-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const assetsDir = join(root, "assets"), out = join(root, "output");
  const dir = join(assetsDir, id);
  await mkdir(join(dir, "media/preview"), { recursive: true });
  await mkdir(out);
  await writeFile(join(out, "snapshot.json"), JSON.stringify(snapshot()));
  await writeFile(join(dir, "cover.png"), png(12, 8, 4));
  await writeFile(join(dir, "disclaimer.png"), png(9, 16, 5));
  await writeFile(join(dir, "icon.png"), icon);
  await writeFile(join(dir, "media/preview/02-home.png"), wide);
  await writeFile(join(dir, "media/preview/01-narrow-home.png"), narrow);
  const options = { out, assetsDir, releaseDir: root, command: "prepare", ids: [], offline: true };
  const cli = (...args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [
      resolve(import.meta.dirname, "../../cli/abcc.mjs"), ...args, "--out", out,
      "--owner", owner, "--assets", assetsDir, "--release-dir", root, "--json",
    ], { cwd: root, encoding: "utf8", timeout: 10000 });
    assert.ok(stdout, stderr);
    return { status, ...JSON.parse(stdout) };
  };
  return { dir, out, options, cli };
}

export { hash, owner, id, itemId, plugins, header, indexCsv, entry, listed, png, cdn, icon, wide, narrow, game, snapshot, setup };
