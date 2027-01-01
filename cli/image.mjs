import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { crc32 } from "node:zlib";
import { images, limits } from "./creator.mjs";

// Dry runs may need the exact candidate bytes before any copy exists on disk.
// Symbol keys stay out of plans and JSON output.
export const inMemory = Symbol("preview");

// In the GUI the browser supplies naturalWidth/naturalHeight.
function dimensions(bytes, format) {
  const ascii = (i, n) => bytes.toString("ascii", i, i + n);
  const u32 = i => bytes.readUInt32BE(i);
  if (format === "png" && bytes.length >= 45 && u32(8) === 13 && ascii(12, 4) === "IHDR") {
    let data = false;
    for (let i = 8; i + 12 <= bytes.length;) {
      const end = i + 8 + u32(i);
      if (end + 4 > bytes.length || crc32(bytes.subarray(i + 4, end)) !== u32(end)) break;
      const type = ascii(i + 4, 4);
      if (type === "IDAT" && u32(i)) data = true;
      if (type === "IEND" && data && !u32(i)) return [u32(16), u32(20)];
      i = end + 4;
    }
  }
  if (format === "webp" && bytes.length >= 30 && bytes.readUInt32LE(4) + 8 === bytes.length) {
    switch (ascii(12, 4)) {
      case "VP8X": return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)];
      case "VP8L": {
        const packed = bytes.readUInt32LE(21);
        if (bytes[20] === 0x2f) return [(packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1];
        break;
      }
      case "VP8 ":
        if (bytes.readUIntBE(23, 3) === 0x9d012a) {
          return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
        }
    }
  }
  if (format === "jpeg" && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9) {
    for (let i = 2; i + 8 < bytes.length && bytes[i] === 0xff;) {
      if (bytes[i + 1] === 0xff) { i++; continue; }
      const marker = bytes[i + 1], size = bytes.readUInt16BE(i + 2);
      if (marker === 0xda || size < 2 || i + 2 + size > bytes.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && size >= 8) {
        return [bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5)];
      }
      i += 2 + size;
    }
  }
  return [];
}

// Preserve accepted CreatorConsole filenames, including Chinese titles, without
// permitting path components or characters that would break the catalog CSV.
export function mediaPath(target) {
  if (typeof target !== "string" ||
      !/^media\/[\p{L}\p{N}_-][\p{L}\p{N}\p{M} _()-]*\.(?:png|webp|jpe?g)$/iu.test(target)) {
    throw new Error("媒体文件或目标路径异常 " + target);
  }
  return target;
}

export async function readArtwork(ref) {
  const { path, name, sha256, rotation } = ref;
  const info = ref[inMemory] ? { size: ref[inMemory].length } : await lstat(path);
  if ((!ref[inMemory] && !info.isFile()) || !info.size || info.size > limits.PREVIEW_TOTAL_MAX_BYTES ||
      !name || name !== basename(name) || /[\\\0]/.test(name)) {
    throw new Error("图片路径或大小异常 " + path);
  }
  const bytes = ref[inMemory] ?? await readFile(path);
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error("图片已发生变化，请重新准备 " + name);
  }
  const imageMeta = images.inspectImageBytes(bytes);
  const { format } = imageMeta;
  if (format !== images.formatFromExtension(images.imageExtension(name)) ||
      !["png", "webp", "jpeg"].includes(format) || imageMeta.partial) {
    throw new Error("图片内容与格式不符或不完整 " + name);
  }
  const [width, height] = dimensions(bytes, format);
  if (!width || !height) throw new Error("无法核实图片尺寸或文件损坏 " + name);
  if (rotation) {
    const { angle, original, family, index } = rotation;
    if (![-90, 90, 180].includes(angle) || !["wide", "narrow"].includes(family) ||
        !Number.isSafeInteger(index) || index < 0 || !original || original.path === path ||
        basename(path) !== original.sha256 + "_" + angle + "_" + sha256 + ".png" ||
        format !== "png" || imageMeta.animated) throw new Error("投稿副本信息异常 " + name);
    const src = await readArtwork({ path: original.path, sha256: original.sha256, name: basename(original.path),
      [inMemory]: original[inMemory] });
    if (src.width !== original.width || src.height !== original.height || src.file.size !== original.bytes ||
        width !== (angle === 180 ? src.width : src.height) || height !== (angle === 180 ? src.height : src.width)) {
      throw new Error("投稿副本与原图尺寸不一致 " + name);
    }
  }
  const file = new File([bytes], name, { type: images.formatToMime(format) });
  return { name, id: name, imageMeta, file, width, height };
}

export async function readPlannedBytes(ref) {
  const art = await readArtwork({
    path: ref.source, name: basename(ref.target), sha256: ref.sha256,
    rotation: ref.rotation, [inMemory]: ref[inMemory],
  });
  if (art.file.size !== ref.bytes || art.width !== ref.width || art.height !== ref.height) {
    throw new Error("计划文件尺寸或大小已变化 " + ref.target);
  }
  return Buffer.from(await art.file.arrayBuffer());
}
