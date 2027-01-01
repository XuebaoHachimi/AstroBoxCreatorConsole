import { reviewSummary } from "./content-check.mjs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

export const labels = {
  candidate: "待检查", published: "已上架", reference: "上架对照", pending: "在审",
  blocked: "待补齐", ready: "本地就绪", matched: "一致", different: "有差异",
};

const escape = value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const file = path => escape(pathToFileURL(path).href);
const price = { force_paid: "强制付费", paid: "含付费内容", "": "免费" };

function strip(label, paths, degrees = 0, sizes = []) {
  if (!paths.length) return "";
  const hint = degrees ? " · 已" + (degrees < 0 ? "逆时针" : "顺时针") + "旋转 " + Math.abs(degrees) + "°" +
    (sizes.length ? " · " + sizes.join(" / ") : "") : "";
  return `<h3>${label} · ${paths.length} 张${escape(hint)}</h3><div class="strip">${
    paths.map((path, i) => `<a href="${file(path)}" target="_blank" rel="noopener"><img loading="lazy"
        src="${file(path)}" alt="${label} ${i + 1}"></a>`).join("")
  }</div>`;
}

function gallery({ cover, images, wide, narrow, rotations, derived = [] }) {
  const sizes = family => [...new Set(derived.filter(d => d.family === family)
    .map(({ output }) => output.width + "×" + output.height))];
  return strip("头图", cover ? [cover] : []) +
    strip(rotations.wide ? "Pro 投稿图" : "Pro 原图", images.slice(0, wide), rotations.wide, sizes("wide")) +
    strip(rotations.narrow ? "窄屏投稿图" : "窄屏原图", images.slice(wide, wide + narrow), rotations.narrow, sizes("narrow")) +
    strip("版权声明", images.slice(wide + narrow));
}

function changeDetails({ update, draft }) {
  if (!update?.histories) return "";
  // Show identical histories only once, without hiding device-specific differences.
  const groups = new Map();
  for (const { platform, logs } of draft.logs) {
    const key = JSON.stringify(logs);
    if (!groups.has(key)) groups.set(key, { platforms: [], logs });
    groups.get(key).platforms.push(platform);
  }
  const diff = [
    ["资源仓库", update.changedFiles], ["清单字段", update.manifestFields], ["目录资料（不含提交号）", update.catalogFields],
  ].map(([name, values]) => `<div><small>${name}</small><code>${escape(values.join("、") || "无变化")}</code></div>`).join("");
  return `<div class="diff">${diff}</div>
    ${[...groups.values()].map(({ platforms, logs }) => `<h3>更新日志 · ${platforms.length} 个机型项</h3>
      ${groups.size > 1 ? `<small>${escape(platforms.join(" · "))}</small>` : ""}
      ${logs.map(log => `<div class="log"><strong>v${escape(log.version)}</strong><p class="text">${escape(log.content)}</p></div>`).join("") ||
        "<p>暂无日志</p>"}`).join("")}`;
}

function rowHtml(row) {
  const { title, state, itemId, gameId, reason, draft, gallery: media, update } = row;
  const missing = row.missingArtwork ?? [];
  const version = update ? update.from.join(" / ") + " → " + update.to : "AtlasHub v" + row.version;
  const info = [gameId, version, price[row.paidType],
    media && (media.wide + media.narrow) + " 张截图", row.commit && "目录提交 " + row.commit,
    row.pr && "PR #" + row.pr].filter(Boolean);
  const brief = missing.map(s => s.includes("cover.png") ? "头图" : "版权声明").join("、");
  const rotation = media?.rotations.wide || media?.rotations.narrow;
  const name = update?.histories && state === "reference" ? "复用 " + update.reusedMedia + " / " + update.mediaCount + " 份媒体" :
    row.state === "published" ? "目录已收录此 ID，未核对当前版本" :
    row.state === "pending" ? "跳过在审资源" : row.reason ? "需检查" : "查看资料";
  const href = row.job ? file(join(row.job, "manifest_v2.json")) : "";
  const links = draft?.links.map(link => `<a href="${escape(link.url)}" rel="noopener noreferrer" target="_blank">${escape(link.title)} ↗</a>`);
  return `<details data-state="${escape(state)}" data-rotation="${rotation ? "1" : "0"}">
  <summary>
    ${media ? `<img class="icon" loading="lazy" alt="" src="${file(media.icon)}">` : '<span class="icon skip">·</span>'}
    <span class="title"><b>${escape(title)}</b><small>${escape(info.join(" · "))}</small></span>
    <span class="note">${escape(brief ? "缺" + brief : name)}${rotation ? " · 已旋转" : ""}</span>
    <span class="state">${update && state === "reference" ? "预审通过" : labels[state]}</span>
  </summary>
  <section>
    ${reason ? `<p class="alert">${escape(reason)}${missing.length ? `<br>补图目录　<code>${escape(row.assetsDir)}</code>` : ""}</p>` : ""}
    <p><code class="resource">${escape(itemId)}</code>${href ? `　<a href="${href}">查看本地清单 ↗</a>` : ""}</p>
    ${draft ? `${changeDetails(row)}<div class="columns"><div><h3>资源简介</h3><p class="text">${escape(draft.description)}</p></div>
      <div><h3>投稿资料</h3><p>${escape(draft.author)} · other · AtlasHub</p>
      <p>${escape(row.tags.join(" / "))}</p><p>${escape(row.devices.join(" · "))}</p>
      ${update?.histories ? "" : `<h3>更新日志</h3><p class="text">${escape(draft.changelog ?? "未填写")}</p>`}
      <h3>关联链接</h3><div class="links">${links.join("")}</div></div></div>` : ""}
    ${row.contentCheck ? `<p>${escape(reviewSummary(row.contentCheck))}</p><code class="resource">${escape(row.contentCheck.digest)}</code>` : ""}
    ${row.warnings.length ? `<ul>${row.warnings.map(w => "<li>" + escape(w) + "</li>").join("")}</ul>` : ""}
    ${media ? gallery(media) : ""}
  </section></details>`;
}

const styles = `
*{box-sizing:border-box}
html{background:#f3f5f4;color:#182926;font:16px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
body{max-width:1140px;margin:auto;padding:42px 24px 90px}
header>strong{color:#076a55;letter-spacing:.06em}
h1{font-size:clamp(30px,4vw,44px);line-height:1.2;letter-spacing:-.035em;margin:10px 0}
h3{font-size:17px;margin:22px 0 8px}
p{margin:6px 0;overflow-wrap:anywhere}
header p,small,.note{color:#54665f}
nav{display:flex;gap:9px;align-items:center;flex-wrap:wrap;margin:24px 0 16px}
input,button{font:inherit;background:white;border:1px solid #ccd6d0;border-radius:10px;padding:8px 14px;color:inherit}
button{cursor:pointer}
button[aria-pressed=true]{color:white;background:#0e5849;border-color:#0e5849}
input{margin-left:auto;min-width:140px;max-width:100%}
summary{list-style:none;display:grid;grid-template-columns:54px minmax(160px,1fr) auto auto 16px;gap:16px;align-items:center;padding:17px 21px;cursor:pointer}
summary::-webkit-details-marker{display:none}
summary::after{content:"+";font-size:23px;color:#55726b}
details[open] summary::after{content:"−"}
details{margin:10px 0;background:white;border:1px solid #dfe5e2;border-radius:16px}
details:hover,details[open]{border-color:#91aca3}
.icon{height:54px;width:54px;object-fit:contain;border-radius:14px}
.skip{display:grid;place-items:center;font-size:24px;background:#e7efe9;color:#0a5949}
b{font-size:19px}
small{display:block;font-size:14px;overflow-wrap:anywhere}
.note{font-size:15px}
.state{color:#0a5949;background:#e1f2e9;border-radius:8px;padding:4px 12px;font-weight:600;white-space:nowrap}
[data-state=blocked] .state, .alert{color:#89420d;background:#fff1da}
[data-state=pending] .state,[data-state=published] .state{color:#506379;background:#edf1f5}
section{padding:16px 24px 26px;border-top:1px solid #e2e8e5;overflow-wrap:anywhere}
.alert,ul{border-radius:10px;padding:14px 18px;margin:0 0 14px}
ul{padding-left:34px;background:#f3f6f5;color:#445e57;margin-top:16px}
.columns{display:grid;grid-template-columns:1.25fr 1fr;gap:42px}
.diff{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;background:#eff6f2;margin-top:16px;padding:14px 18px;border-radius:10px}
.log{display:grid;grid-template-columns:85px 1fr;gap:12px;padding:10px 0;border-bottom:1px solid #e2e8e5}
.log strong{color:#08664f}.log p{margin:0}
.text{white-space:pre-wrap}
a{color:#08664f;text-underline-offset:3px}
.links{display:grid;gap:6px}
.strip{display:flex;overflow-x:auto;gap:12px;align-items:center;padding:5px 0 12px}
.strip a{display:block;flex:none}
.strip img{display:block;width:auto;height:auto;max-height:236px;max-width:min(520px,72vw)}
@media(max-width:780px){
  body{padding:26px 12px}
  summary{grid-template-columns:44px minmax(95px,1fr) auto;gap:8px;padding:14px}
  .icon{width:42px;height:42px}.note{grid-column:2/-1;grid-row:2}
  summary::after{display:none}.columns,.diff,.log{grid-template-columns:1fr;gap:0}
  .diff{gap:10px}
  section{padding:12px 15px}input{flex:1 1 100%}.state{font-size:14px;padding:4px 8px}
}`;

export function renderQueue(report) {
  const { rows, owner, fetchedAt, pendingScope } = report;
  const counts = { all: rows.length };
  for (const row of rows) counts[row.state] = (counts[row.state] ?? 0) + 1;
  const angles = rows.filter(r => r.gallery?.rotations.wide || r.gallery?.rotations.narrow).length;
  if (angles) counts.rotation = angles;
  const names = { ...labels, all: "全部", rotation: "已旋转" };
  const heading = report.edit ? "资源更新预审" : "投稿预审";
  const status = report.edit ? "本地预演 · 未上传 · 未提审" : "本地草稿 · 未上传";
  let summary = "版本取自 AtlasHub，已上架只表示 AstroBox 已收录该资源 ID。";
  if (report.edit) {
    names.reference = "预审通过";
    const verified = rows.filter(row => row.state === "reference" && row.update?.changedFiles);
    const files = verified.reduce((n, row) => n + row.update.changedFiles.length, 0);
    const reused = verified.reduce((n, row) => n + row.update.reusedMedia, 0);
    summary = verified.length + " 款通过预审，预计改动 " + files + " 个文件，复用 " + reused + " 份媒体。展开可核对差异和历史日志。";
  }
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src file:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>AtlasHub · AstroBox ${heading}</title><style>${styles}</style></head><body>
<header><strong>AtlasHub　/　AstroBox</strong><h1>${heading}</h1>
<p>${status}　${escape(owner)}　${escape(new Date(fetchedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }))} 北京时间</p>
<p>${pendingScope === "all" ? "已检查全部公开在审 PR" : "仅检查本人在审 PR"}。${summary}</p></header>
<nav>${Object.entries(counts).map(([key, count]) =>
    `<button type="button" data-filter="${key}" aria-pressed="${key === "all"}">${names[key]}　${count}</button>`
  ).join("")}<input type="search" aria-label="搜索游戏名或 ID" placeholder="搜索游戏名或 ID"></nav>
<main>${rows.map(rowHtml).join("\n")}<p id="empty" hidden>没有符合条件的游戏。</p></main>
<script>
const rows = [...document.querySelectorAll("details")], input = document.querySelector("input");
const buttons = [...document.querySelectorAll("button")];
let filter = "all";
function update() {
  const term = input.value.trim().toLowerCase();
  for (const row of rows) {
    const show = filter === "all" || filter === row.dataset.state || (filter === "rotation" && row.dataset.rotation === "1");
    const text = row.querySelector(".title").textContent + row.querySelector(".resource").textContent;
    row.hidden = !show || !text.toLowerCase().includes(term);
  }
  document.getElementById("empty").hidden = rows.some(row => !row.hidden);
}
buttons.forEach(button => button.onclick = () => {
  filter = button.dataset.filter;
  buttons.forEach(b => b.setAttribute("aria-pressed", b === button));
  update();
});
input.oninput = update;
</script></body></html>\n`;
}
