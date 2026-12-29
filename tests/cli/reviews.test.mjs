import assert from "node:assert/strict";
import test from "node:test";
import { catalog, protocol } from "../../cli/creator.mjs";
import { allReviews, ownerReviews } from "../../cli/reviews.mjs";
import { runBatch } from "../../cli/queue.mjs";
import { validateOwner } from "../../cli/sources.mjs";

const path = protocol.buildSubmissionPath("Example", "astrobox-resource-com-hachimi-atlas-a-b");
const dir = path + "/";
const csv = catalog.CATALOG_CSV_HEADER + "\ncom.hachimi.atlas.new,样本,other,Example,repo,1234abc,icon,cover,tag,xiaomi,xmb9,";
const request = protocol.buildSubmissionRequest({
  schema_version: 1, mode: "edit", original_id: "com.hachimi.atlas.old",
  base_entry_digest: "entry", base_catalog_commit: "1234abc", client: null,
});
const sha = "abcde".repeat(8), other = "12345".repeat(8);
const row = { number: 11, path, itemId: "com.hachimi.atlas.new", originalId: "com.hachimi.atlas.old" };
const files = [
  { filename: dir + "request.json", sha }, { filename: dir + "resource.csv", sha: other },
  { filename: "index_v2.csv" }, { filename: "docs/readme.md" },
];

test("仅本人模式只读取本人在审文件，解析完整 blob，保留编辑原 ID", async () => {
  const calls = [];
  const get = async url => {
    calls.push(url);
    if (url.includes("/pulls?")) return [{ number: 9, user: { login: "N" } }, { number: 11, user: { login: "example" } }];
    if (url.includes("11/files")) return files;
    const id = url.split("/").at(-1);
    return { sha: id, encoding: "base64", content: Buffer.from(id === sha ? request : csv).toString("base64") };
  };
  assert.deepEqual(await ownerReviews("Example", get), [row]);
  assert.equal(calls.length, 4);
  assert.ok(!calls.some(url => url.includes("/pulls/9")));
  await assert.rejects(ownerReviews("Example", url => url.includes("/git/blobs/") ? {} : get(url)), /无法核对/);
  for (const invalid of [undefined, null, "", "/", [], "user--name/"]) assert.throws(() => validateOwner(invalid));
});

test("全部在审模式复用官方 GraphQL，正确分页，缺少提交文件时失败", async () => {
  const query = async (text, variables) => {
    if (text.includes("OpenSubmissionPulls")) {
      const first = !variables.cursor;
      return { pullRequests: {
        nodes: first ? [] : [{ number: 11, headRefOid: sha, files: { nodes: files.map(f => ({ path: f.filename })) } }],
        pageInfo: { hasNextPage: first, endCursor: "p2" },
      } };
    }
    assert.ok(text.includes(sha + ":" + dir + "resource.csv"));
    assert.ok(!text.includes("index_v2.csv"));
    return { f0: { text: request }, f1: { text: csv } };
  };
  assert.deepEqual(await allReviews(query), [row]);
  await assert.rejects(allReviews((text, vars) => vars ? query(text, vars) : {}), /无法解析在审/);
});

test("新 ID、原 ID、同一提交目录均阻止创建，其他 ID 不受影响", async () => {
  const games = ["new", "old", "a.b", "unrelated"].map(slug => ({ game_id: "hachimi." + slug }));
  const { rows } = await runBatch({ owner: "Example", pending: [row], entries: [], games }, {
    ids: [], assetsDir: "/absent/cli-test", command: "list", offline: true,
  });
  assert.deepEqual(rows.map(r => r.state), ["pending", "pending", "pending", "candidate"]);
  assert.equal(rows[2].pr, 11);
});
