import { head, oid, upstream, waitFor, writeCommit } from "./github.mjs";
import { protocol } from "./creator.mjs";
import { allReviews } from "./reviews.mjs";
import { clientInfo, submissionPackage } from "./submission.mjs";
import { checkUploaded, upload } from "./upload.mjs";

async function ensureFork(api, fork) {
  const path = "repos/" + fork;
  let data = await api.optional(path);
  if (!data) {
    await api.post("repos/" + upstream + "/forks", { default_branch_only: true });
    data = await waitFor(() => api.get(path), result => result?.parent?.full_name);
  }
  if (!data.fork || data.private || data.full_name !== fork || data.parent?.full_name !== upstream ||
      !data.permissions?.push) throw new Error("提审目标并非本人可写的 AstroBox-Repo Fork");
}

// A fresh branch is based on the exact upstream Git object visible in the
// fork network. Neither upstream/main nor the user's fork/main is rewritten.
async function verifyStage(api, fork, stage, files) {
  const root = "repos/" + fork;
  const tip = await head(api, fork, stage.branch);
  if (tip !== oid(stage.commit)) throw new Error("提审分支在预审后发生变化");
  const commit = await api.get(root + "/git/commits/" + tip);
  if (commit.parents?.length !== 1 || commit.parents[0].sha !== stage.base) {
    throw new Error("提审分支的父提交不匹配");
  }
  const diff = await api.get(root + "/compare/" + stage.base + "..." + tip + "?per_page=1");
  if (diff.total_commits !== 1 || diff.files?.length !== 2 ||
      files.some(file => !diff.files.some(f => f.status === "added" && f.filename === file.path && f.sha === file.sha))) {
    throw new Error("提审分支必须仅新增已核对的 resource.csv 和 request.json");
  }
}

async function writeStage(ctx, fork, stage, files) {
  const { api, save, plan } = ctx;
  const root = "repos/" + fork;
  const ref = await api.optional(root + "/git/ref/heads/" + stage.branch);
  if (ref && ref.object?.sha !== stage.commit) throw new Error("同名提审分支已存在或被修改，已保留");
  if (!ref && stage.verified) throw new Error("已暂存的分支已被删除，请核实审核历史");
  if (!ref) {
    const base = await api.get(root + "/git/commits/" + stage.base);
    if (base.sha !== stage.base) throw new Error("Fork 中未找到上游目录提交");
    if (!stage.commit) {
      stage.commit = await writeCommit(api, fork, stage.base, base.tree.sha, files, "submit: " + plan.entry.id);
      // Save the expected SHA before publishing the ref so a lost response can be recovered.
      await save();
    }
    await api.post(root + "/git/refs", { ref: "refs/heads/" + stage.branch, sha: oid(stage.commit) });
    await waitFor(() => head(api, fork, stage.branch), sha => sha === stage.commit);
  }
  await verifyStage(api, fork, stage, files);
  stage.verified = true;
  await save();
  return !!ref;
}

function checkPr(pr, fork, stage) {
  if (!Number.isSafeInteger(pr?.number) || pr.number < 1 || pr.head?.repo?.full_name !== fork ||
      pr.head.ref !== stage.branch || pr.head.sha !== stage.commit ||
      pr.base?.ref !== "main" || pr.base?.repo?.full_name !== upstream ||
      pr.html_url !== "https://github.com/" + upstream + "/pull/" + pr.number) {
    throw new Error("审核 PR 的来源、目标或提交与回执不符");
  }
  if (pr.state !== "open") throw new Error("此提审分支已有关闭或合并的 PR #" + pr.number + "，请核对结果");
  return pr;
}

async function submitPr(ctx, fork, stage, payload) {
  const { api, owner, snapshot, info, files, receipt, save, reviews } = ctx;
  const root = "repos/" + upstream + "/pulls";
  const label = owner + ":" + stage.branch;
  async function find() {
    const result = await api.get(root + "?state=all&base=main&head=" + encodeURIComponent(label) + "&per_page=100");
    if (!Array.isArray(result) || result.length > 1) throw new Error("无法确认同一分支的审核历史，请核对");
    return result[0] && checkPr(result[0], fork, stage);
  }
  let pr = await find();
  const existing = !!pr;
  if (!pr) {
    if (stage.pr) throw new Error("未找到回执中的审核 PR，请先核对");
    const pending = await reviews();
    const same = (a, b) => a?.toLowerCase() === b.toLowerCase();
    const conflict = pending.find(p => same(p.itemId, payload.entry.id) ||
      same(p.originalId, payload.entry.id) || same(p.path, payload.path));
    if (conflict) throw new Error("出现新的在审冲突 #" + conflict.number);
    await checkUploaded(api, info, files, receipt);
    if (await head(api, upstream) !== snapshot.catalogCommit ||
        await head(api, fork, stage.branch) !== stage.commit) throw new Error("目录或提审分支发生变化，请重试");
    try {
      pr = await api.post(root, { title: payload.title, body: payload.body, head: label, base: "main" });
    } catch (error) {
      // A timeout might follow a successful GitHub write. Do not repeat a POST blindly.
      pr = await find();
      if (!pr) throw error;
    }
  }
  checkPr(pr, fork, stage);
  Object.assign(stage, { pr: pr.number, url: pr.html_url, prVerified: false });
  await save();
  const accepted = checkPr(await api.get(root + "/" + pr.number), fork, stage);
  stage.prVerified = true;
  await save();
  return { state: existing ? "pending" : "submitted", pr: accepted.number, url: accepted.html_url };
}

export async function recoverPending(api, receipt, number) {
  const stage = receipt.stage;
  if (!stage?.commit || (stage.pr && stage.pr !== number)) return;
  const pr = await api.get("repos/" + upstream + "/pulls/" + number);
  const fork = receipt.owner + "/AstroBox-Repo";
  if (pr.head?.repo?.full_name !== fork || pr.head?.ref !== stage.branch) return;
  checkPr(pr, fork, stage);
  if (pr.number !== number) throw new Error("审核编号不符");
  Object.assign(stage, { pr: number, url: pr.html_url, prVerified: true });
  return pr.html_url;
}

export async function review(ctx) {
  const { api, owner, command, plan, info, files, registered, receipt, apply, snapshot, save } = ctx;
  const fork = owner + "/AstroBox-Repo";
  const result = { repository: info.repo, fork };
  let commit = receipt.commit;
  let unchanged = false;
  if (commit) {
    const baseline = registered ? await protocol.canonicalCatalogEntryDigest(registered) : null;
    if (receipt.baseline !== baseline) throw new Error("目录原记录已变化，请重新核对资源后上传");
    await checkUploaded(api, info, files, receipt);
  } else if (!apply) {
    // A previously published resource can be previewed without inventing an upload receipt.
    const remote = await upload(ctx);
    commit = remote.commit;
    unchanged = remote.state === "unchanged";
  }
  if (!commit) return { ...result, state: "not_uploaded", reason: "需先完成并回读 atlas upload" };
  const stage = receipt.stage ?? {
    branch: "astrobox-submit-" + Date.now(), base: oid(snapshot.catalogCommit),
    client: await (ctx.client ?? clientInfo)(owner),
  };
  if (!/^astrobox-submit-\d{13}$/.test(stage.branch)) throw new Error("提审分支名异常");
  const payload = await submissionPackage({ plan, registered, owner, commit, base: stage.base, client: stage.client });
  Object.assign(result, {
    commit, branch: stage.branch, path: payload.path, title: payload.title, body: payload.body,
    request: payload.request, csv: payload.csv,
  });
  if (!apply) {
    if (stage.verified) await verifyStage(api, fork, stage, payload.files);
    return { ...result, state: unchanged ? "unchanged" : command === "stage"
      ? stage.verified ? "already_staged" : "would_stage" : "would_submit" };
  }
  for (const ref of new Set([stage.base, snapshot.catalogCommit])) {
    if (await api.optional("repos/" + upstream + "/contents/" + payload.path + "?ref=" + oid(ref))) {
      throw new Error("上游仍保留同一投稿目录，已停止 " + payload.path);
    }
  }
  if (stage.client.version.endsWith(".dirty")) throw new Error("存在未提交的 CLI 源码变更，无法准确署名");
  receipt.stage = stage;
  await save();
  await ensureFork(api, fork);
  const existing = await writeStage(ctx, fork, stage, payload.files);
  result.stageCommit = stage.commit;
  if (command === "stage") return { ...result, state: existing ? "already_staged" : "staged" };
  return { ...result, ...await submitPr({ ...ctx, reviews: ctx.reviews ?? allReviews }, fork, stage, payload) };
}
