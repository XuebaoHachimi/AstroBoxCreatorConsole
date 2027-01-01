import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { blob, oid } from "./github.mjs";
import { inMemory, mediaPath } from "./image.mjs";
import { persistCopy } from "./preview-copies.mjs";
import { verifiedBytes } from "./published.mjs";

function listedFile(published, target) {
  const file = published.tree.entries.get(mediaPath(target));
  if (file?.type !== "blob" || file.mode !== "100644" || file.size > 12 * 1024 * 1024) {
    throw new Error("上架媒体缺失、类型异常或超限 " + target);
  }
  return oid(file.sha);
}

async function loadArt(api, published, target, out, persist) {
  const sha = listedFile(published, target);
  const dir = join(out, "published-media");
  const name = basename(target), path = join(dir, sha + extname(target));
  const stat = p => lstat(p).catch(e => { if (e.code !== "ENOENT") throw e; });
  const root = await stat(dir);
  if (root && !root.isDirectory()) throw new Error("上架媒体缓存目录无效");
  const file = await stat(path);
  if (file && (!file.isFile() || file.size > 12 * 1024 * 1024)) throw new Error("上架媒体缓存文件无效");
  const bytes = file ? await readFile(path) : verifiedBytes(
    await api.get("repos/" + published.repo + "/git/blobs/" + sha), sha, 12 * 1024 * 1024);
  if (blob(target, bytes).sha !== sha) throw new Error("缓存与已上架媒体不匹配 " + target);
  if (!file && persist) await persistCopy(dir, path, bytes);
  return {
    name, path, sha256: createHash("sha256").update(bytes).digest("hex"),
    ...(!file && !persist && { [inMemory]: bytes }),
  };
}

export async function inheritedArt(api, published, options, profile, persist) {
  const { item } = published.manifest;
  if (published.entry.icon !== item.icon || published.entry.cover !== item.cover) {
    throw new Error("上架清单与目录的图标或头图路径不同");
  }
  const paths = [item.icon, item.cover, ...item.preview];
  if (new Set(paths).size !== paths.length) throw new Error("上架媒体路径重复，需核对共用媒体");
  for (const target of paths) listedFile(published, target);
  const notices = item.preview.filter(p => /\/(?:\d+-)?(?:disclaimer|版权声明)\./i.test(p));
  if (notices.length > 1 || (notices.length && item.preview.at(-1) !== notices[0])) {
    throw new Error("上架声明图的数量或位置异常");
  }
  const local = options.useProfile ? profile : {};
  const load = target => loadArt(api, published, target, options.out, persist);
  // Finish in-flight cache writes before reporting even a single failed blob.
  const results = await Promise.allSettled([
    local.icon ? undefined : load(item.icon),
    local.cover ? undefined : load(item.cover),
    local.disclaimer !== undefined ? undefined : notices.length ? load(notices[0]) : false,
  ]);
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
  const [icon, cover, notice] = results.map(result => result.value);
  return { icon, cover, notice, screenshots: item.preview.filter(p => !notices.includes(p)) };
}

// Match final bytes first (including rotated submission copies). Reordering
// screenshots changes only manifest.item.preview. Never rename a file just
// because the local release directory used a different slug.
export async function retainPreviewNames(published, previous, media, wide, narrow) {
  const shots = media.previews.slice(0, wide + narrow);
  const used = new Set([media.icon.name, media.cover.name, ...media.previews.slice(shots.length).map(x => x.name)]);
  const names = [];
  const old = previous.map(path => ({ name: basename(path), sha: listedFile(published, path) }));
  const hashes = await Promise.all(shots.map(async ref =>
    blob("", ref[inMemory] ?? await readFile(ref.path)).sha));
  for (const [i, sha] of hashes.entries()) {
    const match = old.find(f => !used.has(f.name) && f.sha === sha);
    if (match) {
      names[i] = match.name;
      used.add(match.name);
    }
  }
  for (const [i, ref] of shots.entries()) {
    const slot = old[i]?.name;
    if (!names[i] && slot && !used.has(slot) && old.length === shots.length &&
        extname(slot).toLowerCase() === extname(ref.name).toLowerCase()) {
      names[i] = slot;
      used.add(slot);
    }
    if (!names[i]) {
      let name = ref.name;
      if (used.has(name) || published.tree.entries.has("media/" + name)) {
        name = String(i + 1).padStart(2, "0") + "-" + (i < wide ? "pro-" : "narrow-") +
          hashes[i].slice(0, 12) + extname(ref.name);
        if (used.has(name) || published.tree.entries.has("media/" + name)) throw new Error("新增截图与仓库路径冲突");
      }
      names[i] = name;
      used.add(name);
    }
    ref.name = names[i];
  }
}
