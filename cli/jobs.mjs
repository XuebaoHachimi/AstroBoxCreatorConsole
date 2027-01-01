import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { validateGameId } from "./atlas.mjs";
import { checkMarket, compileResource } from "./resource.mjs";
import { validateOwner } from "./sources.mjs";

export const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const json = data => JSON.stringify(data, null, 2) + "\n";

export async function readProfile(assetsDir, gameId, { inherit = false } = {}) {
  const base = join(assetsDir, validateGameId(gameId));
  const profile = await readJson(join(base, "resource.json")).catch(error => {
    if (error.code === "ENOENT") return {};
    throw error;
  });
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) throw new Error("resource.json 需要一个对象");
  const paths = ["mediaDir", "icon", "cover", "disclaimer", "descriptionFile"];
  const fields = [...paths, "contentReview", "itemId", "description", "tags", "paidType", "author", "links", "devices", "changelog", "fallbackReleases", "intermediateReleases"];
  for (const [key, value] of Object.entries(profile)) {
    if (!fields.includes(key)) throw new Error("resource.json 未知字段 " + key);
    if (key === "disclaimer" && value === false) continue;
    if (paths.includes(key)) {
      if (typeof value !== "string" || !value.trim()) throw new Error("请指定有效路径 " + key);
      profile[key] = resolve(base, value);
    }
  }
  if (profile.descriptionFile) {
    if (profile.description !== undefined) throw new Error("简介只能指定 description 或 descriptionFile 其中一个");
    if (!inherit) profile.description = await readFile(profile.descriptionFile, "utf8");
  }
  return profile;
}

// Keep the previous snapshot/queue intact if disk space runs out mid-write.
export async function saveJson(path, data) {
  return saveText(path, json(data));
}

export async function saveText(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, text, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function ensureDirectory(path) {
  await mkdir(path, { recursive: true });
  if (!(await lstat(path)).isDirectory()) throw new Error("输出路径不是独立目录 " + path);
}

// The plan is local only. Rotated previews also retain their AtlasHub origin.
export async function saveJob(out, metadata, plan, plugins) {
  const record = { format: 1, owner: plan.entry.repo_owner, metadata, files: plan.files, plugins };
  const output = {
    "plan.json": json(record),
    "manifest_v2.json": json(plan.manifest),
    "catalog.draft.csv": plan.csv,
  };
  const fingerprint = createHash("sha256").update(JSON.stringify(output)).digest("hex").slice(0, 20);
  const root = join(out, "jobs");
  const dir = join(root, validateGameId(metadata.gameId));
  const dest = join(dir, fingerprint);
  await ensureDirectory(root);
  await ensureDirectory(dir);
  const existing = await lstat(dest).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (existing) {
    if (!existing.isDirectory()) throw new Error("输出冲突 " + dest);
    for (const [name, contents] of Object.entries(output)) {
      if (await readFile(join(dest, name), "utf8") !== contents) throw new Error("已有文件发生变更，已保留 " + dest);
    }
    return dest;
  }
  const temp = await mkdtemp(join(dir, ".job-"));
  try {
    for (const [name, contents] of Object.entries(output)) {
      await writeFile(join(temp, name), contents, { flag: "wx", mode: 0o600 });
    }
    await rename(temp, dest);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return dest;
}

export async function validateJob(dir) {
  const { format, owner, metadata, files, plugins } = await readJson(join(dir, "plan.json"));
  if (format !== 1 || !Array.isArray(files) || files.length < 3) throw new Error("无效的本地计划");
  validateGameId(metadata.gameId);
  validateGameId(metadata.itemId);
  checkMarket(plugins);
  const [icon, cover, ...previews] = files.map(({ source: path, sha256, target, rotation }) => ({
    path, sha256, rotation, name: target.replace(/^media\//, ""),
  }));
  if (icon.rotation || cover.rotation || previews.some(ref => ref.rotation && /-disclaimer\./i.test(ref.name))) throw new Error("图标、封面和声明禁止旋转");
  const plan = await compileResource(metadata, { icon, cover, previews, warnings: [] }, validateOwner(owner));
  if (JSON.stringify(plan.files) !== JSON.stringify(files) ||
      json(plan.manifest) !== await readFile(join(dir, "manifest_v2.json"), "utf8") ||
      plan.csv !== await readFile(join(dir, "catalog.draft.csv"), "utf8")) {
    throw new Error("本地清单、目录或素材引用与重新生成的结果不一致");
  }
  return { gameId: metadata.gameId, itemId: metadata.itemId, files: files.length, devices: metadata.downloads.length };
}
