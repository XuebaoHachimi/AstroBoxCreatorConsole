import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readdir, rm, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inMemory, readArtwork } from "./image.mjs";
import { rotateScreenshot } from "./rotate-png.mjs";

export function normalizeAngle(value) {
  if (!Number.isSafeInteger(value) || value % 90) throw new Error("无法识别截图旋转角度 " + value);
  return [0, 90, 180, -90][((value % 360) + 360) % 360 / 90];
}

async function copyIndex(dir, wanted) {
  const items = new Map();
  if (!dir) return items;
  const info = await lstat(dir).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!info) return items;
  if (!info.isDirectory()) throw new Error("投稿副本目录不能是符号链接 " + dir);
  for (const name of await readdir(dir)) {
    const match = name.match(/^([a-f0-9]{64}_(?:-?90|180))_([a-f0-9]{64})\.png$/);
    if (!match || !wanted.has(match[1])) continue;
    const [, key, sha256] = match;
    if (items.has(key)) throw new Error("同一原图和角度存在不同副本 " + key);
    items.set(key, { path: join(dir, name), sha256 });
  }
  return items;
}

export async function persistCopy(dir, path, bytes) {
  await mkdir(dir, { recursive: true });
  if (!(await lstat(dir)).isDirectory()) throw new Error("投稿副本目录无效");
  const { bavail, bsize } = await statfs(dir);
  if (bavail * bsize < 128 * 1024 * 1024 + bytes.length) throw new Error("可用空间不足，已暂停生成投稿副本");
  const tmp = join(dir, "." + randomUUID() + ".tmp");
  try {
    await writeFile(tmp, bytes, { flag: "wx", mode: 0o600 });
    // Atomic create without replacing a previously reviewed file.
    await link(tmp, path).catch(e => { if (e.code !== "EEXIST") throw e; });
  } finally {
    await rm(tmp, { force: true });
  }
}

function describe(ref, art) {
  return { path: ref.path, sha256: ref.sha256, width: art.width, height: art.height, bytes: art.file.size,
    ...(ref[inMemory] && { [inMemory]: ref[inMemory] }) };
}

// Only the first wide + narrow entries are screenshots. The last entry can
// be a separate copyright notice. Start from AtlasHub bytes on every lookup.
export async function previewCopies(previews, hashes, rotations, { out, persist }) {
  const derived = [];
  if (!rotations.wide && !rotations.narrow) return derived;
  const dir = out && join(out, "astrobox-previews-v1");
  if (persist && !dir) throw new Error("请指定投稿副本输出目录");
  const wanted = new Set(["wide", "narrow"].flatMap(family =>
    hashes[family].map(sha => sha + "_" + rotations[family])));
  const copies = await copyIndex(dir, wanted);
  let position = 0;
  for (const family of ["wide", "narrow"]) {
    const angle = rotations[family];
    for (const [index, expected] of hashes[family].entries()) {
      const slot = position++;
      if (!angle) continue;
      const src = previews[slot];
      if (src.rotation || src.sha256 !== expected) throw new Error("请输入匹配 AtlasHub 目录的原始截图");
      const original = await readArtwork(src);
      const key = expected + "_" + angle;
      let copy = copies.get(key);
      if (!copy) {
        const data = await rotateScreenshot(original, angle);
        const sha256 = createHash("sha256").update(data).digest("hex");
        const path = join(dir ?? "astrobox-previews-v1", key + "_" + sha256 + ".png");
        copy = { path, sha256, [inMemory]: data };
        const checked = await readArtwork({ ...copy, name: "preview.png" });
        if (checked.width !== (angle === 180 ? original.width : original.height) ||
            checked.height !== (angle === 180 ? original.height : original.width)) {
          throw new Error("旋转后截图尺寸无效");
        }
        if (persist) {
          await persistCopy(dir, path, data);
          delete copy[inMemory];
        }
        copies.set(key, copy);
      }
      const rotation = { family, index, angle, original: describe(src, original) };
      const ref = { ...copy, name: src.name.replace(/\.[^.]+$/, ".png"), rotation };
      const art = await readArtwork(ref);
      derived.push({ ...rotation, output: describe(ref, art), persisted: !ref[inMemory] });
      previews[slot] = ref;
    }
  }
  return derived;
}
