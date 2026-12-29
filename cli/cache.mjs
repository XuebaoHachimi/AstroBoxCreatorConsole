import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { validateGameId } from "./atlas.mjs";
import { images, limits } from "./creator.mjs";

const MiB = 1024 * 1024;
const cacheLimit = 12 * MiB;

function checkSource(game, kind, url, hash) {
  const id = validateGameId(game.game_id);
  const branch = kind === "icon" ? "icon" : game.release + "/screenshots/" + kind;
  const suffix = extname(url);
  if (!Number.isSafeInteger(game.release) || !["wide", "narrow", "icon"].includes(kind) ||
      !/^[a-f0-9]{64}$/.test(hash) || ![".jpg", ".jpeg", ".png", ".webp"].includes(suffix) ||
      url !== "https://cdn.atlashub.cn/media/games/" + id + "/" + branch + "/" + hash + suffix) {
    throw new Error("不是该游戏的 AtlasHub 原图地址 " + id);
  }
  return suffix;
}

async function downloadImage(url, limit) {
  if (limit <= 0) throw new Error("图库缓存达到 12 MiB 上限");
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: "error" });
  if (!res.ok || !res.headers.get("content-type")?.startsWith("image/")) {
    throw new Error("原图读取失败 HTTP " + res.status + " " + url);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) throw new Error("原图超出单文件或图库缓存限制");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

// Called only after all local, SHA-matched candidates are exhausted.
export async function openCache(out, download = false) {
  const dir = join(out, "media-cache");
  const stats = { downloaded: 0, newBytes: 0, reused: 0 };
  if (download) await mkdir(dir, { recursive: true });
  const existing = await lstat(dir).catch(e => { if (e.code !== "ENOENT") throw e; });
  if (!existing) return undefined;
  if (!existing.isDirectory()) throw new Error("图库缓存不能是符号链接");
  let free = cacheLimit;
  if (download) {
    for (const name of await readdir(dir)) free -= (await lstat(join(dir, name))).size;
  }
  async function lookup(game, kind, url, hash, stem) {
    const suffix = checkSource(game, kind, url, hash);
    const path = join(dir, hash + suffix);
    const file = await lstat(path).catch(e => { if (e.code !== "ENOENT") throw e; });
    if (!file && !download) return;
    if (file && (!file.isFile() || file.size > limits.PREVIEW_ANIMATED_MAX_BYTES)) {
      throw new Error("缓存文件无效 " + path);
    }
    if (!file) {
      const { bavail, bsize } = await statfs(dir);
      if (bavail * bsize < 128 * MiB) throw new Error("可用空间低于 128 MiB，暂停缓存缺图");
    }
    const body = file ? await readFile(path) : await downloadImage(url, Math.min(free, limits.PREVIEW_ANIMATED_MAX_BYTES));
    if (createHash("sha256").update(body).digest("hex") !== hash ||
        images.inspectImageBytes(body).format !== images.formatFromExtension(suffix.slice(1))) {
      throw new Error("原图内容校验失败 " + hash);
    }
    if (file) stats.reused++;
    else {
      const temp = path + "." + randomUUID() + ".tmp";
      try {
        await writeFile(temp, body, { flag: "wx", mode: 0o600 });
        await rename(temp, path);
      } finally {
        await rm(temp, { force: true });
      }
      free -= body.length;
      stats.downloaded++;
      stats.newBytes += body.length;
    }
    return { path, sha256: hash, name: stem + suffix };
  }
  return { lookup, stats };
}
