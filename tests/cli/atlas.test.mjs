import assert from "node:assert/strict";
import test from "node:test";
import { atlasMetadata, resourceId, validateGameId } from "../../cli/atlas.mjs";

const game = {
  game_id: "hachimi.demo_game", title: "示例", category: "动作", description: "试玩介绍",
  supported_models: ["n66", "n67", "o66", "p67", "q66"],
  price_cents: 499, release: 7, version_name: "1.3.0", changelog: "1. 新增关卡\n2、修复显示\n1.2 倍速度",
};

test("游戏 ID 是安全路径段，自动生成资源 ID 仅适用于 hachimi", () => {
  assert.equal(resourceId("hachimi.brotato"), "com.hachimi.atlas.brotato");
  assert.equal(validateGameId(game.game_id), game.game_id);
  for (const id of [null, "", "../", "hachimi.", "hachimi..a", "a.b/c", "a.b\\c", "a.%2f", "a.b?", "a.b\n"]) {
    assert.throws(() => validateGameId(id), /游戏 ID/);
  }
  const other = { ...game, game_id: "other.demo" };
  assert.throws(() => atlasMetadata(other), /itemId/);
  assert.throws(() => atlasMetadata(other, { itemId: "../demo" }), /资源 ID/);
  assert.throws(() => atlasMetadata(other, { itemId: "com.other.demo" }), /author/);
  const result = atlasMetadata(other, { itemId: "com.other.demo", author: "other" });
  assert.equal(result.itemId, "com.other.demo");
  assert.equal(result.authors[0].name, "other");
  assert.ok(result.warnings.some(w => w.includes("插件")));
});

test("平台顺序、版本和更新内容与正式清单格式一致", () => {
  const result = atlasMetadata(game);
  assert.deepEqual(result.authors, [{ name: "easejun", bindABAccount: true }]);
  assert.equal(result.paidType, "force_paid");
  assert.deepEqual(result.links, [
    { icon: "globe", title: "游戏主页", url: "https://atlashub.cn/?game=hachimi.demo_game" },
    { icon: "chats-circle", title: "AtlasHub用户交流群", url: "https://qm.qq.com/q/GUtwo7B8se" },
  ]);
  assert.deepEqual(result.downloads.map(d => d.platformId),
    ["xmb10", "xmb10nfc", "xmb10p", "xmb11", "xmb11nfc", "xmb9p", "xmb9"]);
  assert.deepEqual(result.downloads[0], {
    platformId: "xmb10", version: "1.3.0", versionCode: 7, file: null,
    updatelogs: [{ version: "1.3.0", content: "新增关卡\n修复显示\n1.2 倍速度" }],
  });
});

test("型号单独映射，配置仅可缩小覆盖范围", () => {
  for (const [model, ids] of Object.entries({
    n66: ["xmb9"], n67: ["xmb9p"], o66: ["xmb10", "xmb10nfc"], p67: ["xmb10p"], q66: ["xmb11", "xmb11nfc"],
  })) {
    const result = atlasMetadata({ ...game, supported_models: [model] });
    assert.deepEqual(result.downloads.map(d => d.platformId), ids);
  }
  const limited = { ...game, supported_models: ["o66"] };
  assert.deepEqual(atlasMetadata(limited, { devices: ["xmb10"] }).downloads.map(d => d.platformId), ["xmb10"]);
  for (const devices of [[], ["xmb9"], ["xmb10", "xmb10"]]) {
    assert.throws(() => atlasMetadata(limited, { devices }), /平台|devices/);
  }
  assert.throws(() => atlasMetadata({ ...game, supported_models: ["o66", "unknown"] }), /机型/);
});

test("按插件的价格规则生成免费草稿，冲突、试玩需要确认，正价不可误标免费", () => {
  const zero = { ...game, price_cents: 0 };
  assert.equal(atlasMetadata(zero).paidType, "");
  assert.match(atlasMetadata(zero).description, /本体免费/);
  assert.match(atlasMetadata(game).description, /本体需付费/);
  assert.throws(() => atlasMetadata({ ...zero, access_mode: "paid" }), /paidType/);
  assert.throws(() => atlasMetadata({ ...zero, access_mode: "demo" }), /paidType/);
  assert.equal(atlasMetadata(zero, { paidType: "free" }).paidType, "");
  assert.equal(atlasMetadata(zero, { paidType: "paid" }).paidType, "paid");
  assert.throws(() => atlasMetadata(game, { paidType: "" }), /免费/);
  assert.throws(() => atlasMetadata(game, { paidType: "unknown" }), /paidType/);
});

test("简介、标签、链接与日志可覆盖，空目录日志不臆造", () => {
  const partial = { ...game, description: "字".repeat(512), changelog: "" };
  const raw = atlasMetadata(partial);
  assert.deepEqual(raw.downloads[0].updatelogs, []);
  assert.match(raw.warnings.join(" "), /截断/);
  assert.match(raw.warnings.join(" "), /changelog/);
  const links = [{ icon: "globe", title: "游戏", url: "https://example.org/" }];
  const result = atlasMetadata(partial, { description: "完整", tags: ["标签"], links, changelog: "首发" });
  assert.equal(result.description, "完整");
  assert.deepEqual(result.tags, ["标签"]);
  assert.deepEqual(result.links, links);
  assert.equal(result.downloads[0].updatelogs[0].content, "首发");
  assert.throws(() => atlasMetadata(game, { changelog: " " }), /日志/);
  assert.throws(() => atlasMetadata(game, { links: [{ ...links[0], url: "file:///demo" }] }), /链接/);
});

test("核心字段缺失或无效时失败", () => {
  for (const changes of [
    { title: "" }, { description: null }, { version_name: " " }, { release: 0 }, { release: "7" },
    { price_cents: undefined }, { price_cents: -1 }, { supported_models: [] },
  ]) assert.throws(() => atlasMetadata({ ...game, ...changes }), /[\u4e00-\u9fff]/);
});

test("兼容版本只补充旧版支持的缺失机型，标准与 NFC 使用相同记录", () => {
  const current = { ...game, supported_models: ["p67"] };
  const prior = { game_id: game.game_id, current_release: 7, release_no: 4, version_name: "1.1.1",
    models: ["q66"], compatible_models: ["p67", "q66"], published_at: "2025-01-01T00:00:00Z", changelog: "1. 修复存档" };
  const build = (...rows) => atlasMetadata(current, { fallbackReleases: rows }).downloads;
  assert.deepEqual(build(prior).map(d => [d.platformId, d.version, d.versionCode]), [
    ["xmb10p", "1.3.0", 7], ["xmb11", "1.1.1", 4], ["xmb11nfc", "1.1.1", 4],
  ]);
  assert.equal(build(prior)[1].updatelogs[0].content, "修复存档");
  for (const patch of [{ game_id:"hachimi.other" }, { current_release:6 }, { models:["p67"] },
    { models:["o66"] }, { release_no:7 }, { published_at:null }]) {
    assert.throws(() => build({ ...prior, ...patch }), /兼容版本/);
  }
  assert.throws(() => build(prior, prior), /机型冲突/);
});
