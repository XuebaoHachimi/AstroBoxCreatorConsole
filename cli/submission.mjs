import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { catalog, config, protocol } from "./creator.mjs";
import { blob, oid } from "./github.mjs";
import { validateOwner } from "./sources.mjs";

const git = promisify(execFile);
const root = resolve(import.meta.dirname, "..");

// For this source-distributed CLI the request is assembled by the active gh user.
// Record the actual fork revision and assembly time, never desktop CI metadata.
export async function clientInfo(owner) {
  const read = async (...args) => (await git("git", ["-C", root, ...args], { timeout: 15_000 })).stdout.trim();
  const revision = oid(await read("rev-parse", "HEAD"));
  const { productName, version } = JSON.parse(await read("show", revision + ":src-tauri/tauri.conf.json"));
  if (productName !== "AstroBox CreatorConsole" || !/^\d+\.\d+\.\d+([+-][a-z0-9.-]+)?$/i.test(version)) {
    throw new Error("无法确定当前 CreatorConsole 源码版本");
  }
  const dirty = await read("status", "--porcelain", "--", "abcc", "cli", "app/config", "app/logic/publish");
  return {
    version: version + (version.includes("+") ? "." : "+") + "atlashub.cli" + (dirty ? ".dirty" : ""),
    git_commit_hash: revision.slice(0, 7),
    build_time: new Date().toISOString(),
    build_user: validateOwner(owner),
  };
}

export async function submissionPackage({ plan, registered, owner, commit, base, client }) {
  if (client?.build_user !== owner || !/^[0-9a-f]{7}$/.test(client?.git_commit_hash) ||
      !/^[\w.+-]+[.+]atlashub\.cli(?:\.dirty)?$/.test(client?.version) ||
      !Number.isFinite(Date.parse(client?.build_time))) throw new Error("CLI 署名无效");
  const entry = { ...plan.entry, repo_commit_hash: oid(commit).slice(0, 7) };
  const path = protocol.buildSubmissionPath(owner, entry.repo_name);
  const request = registered
    ? protocol.editRequestWithClient(client, {
      originalId: registered.id, baseEntryDigest: await protocol.canonicalCatalogEntryDigest(registered),
      baseCatalogCommit: oid(base),
    })
    : protocol.createRequestWithClient(client, oid(base));
  const csv = catalog.buildSubmissionCsv(entry);
  const json = protocol.buildSubmissionRequest(request);
  if (!isDeepStrictEqual(catalog.parseSubmissionCsv(csv), entry) ||
      !isDeepStrictEqual(protocol.parseSubmissionRequestJson(json), request)) throw new Error("提审资料回读不一致");
  const files = [
    blob(protocol.submissionCsvPath(path), csv),
    blob(protocol.submissionRequestPath(path), json),
  ];
  const title = (registered ? "[ABCC] Update resource" : config.STATIC_CONFIG.defaultPrTitle) + ": " + entry.name;
  const body = "由 AstroBox CreatorConsole（AtlasHub CLI）上传 · " + client.version + " · " + client.git_commit_hash;
  return { entry, path, request, csv, files, title, body };
}
