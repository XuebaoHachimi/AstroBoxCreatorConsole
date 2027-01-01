// AtlasHub 的 supported_models 用硬件型号，CreatorConsole 的下载项用平台 ID。
const platforms = [
  ["xmb10", "o66"], ["xmb10nfc", "o66"], ["xmb10p", "p67"],
  ["xmb11", "q66"], ["xmb11nfc", "q66"], ["xmb9p", "n67"], ["xmb9", "n66"],
];

function text(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label}必须是非空文本`);
  return value.trim();
}

function strings(values, label) {
  if (!Array.isArray(values) || !values.length) throw new Error(`${label}必须是非空数组`);
  const result = Array.from(values, value => text(value, label));
  if (new Set(result).size !== result.length) throw new Error(`${label}不能重复`);
  return result;
}

function identifier(value, label) {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)+$/.test(value)) {
    throw new Error(`${label}格式无效，请使用点分隔的安全标识符`);
  }
  return value;
}

export function validateGameId(gameId) {
  return identifier(gameId, "AtlasHub 游戏 ID");
}

export function resourceId(gameId) {
  if (!validateGameId(gameId).startsWith("hachimi.")) {
    throw new Error("其他作者的游戏需显式指定 itemId，请先核对资源归属");
  }
  return "com.hachimi.atlas." + gameId.slice("hachimi.".length);
}

// Only fill models missing from the current catalog, using a reviewed release
// record from AtlasHub. Keep both NFC variants on the same version.
function fallbackDownloads(game, records = []) {
  if (!Array.isArray(records)) throw new Error("fallbackReleases 必须是数组");
  const downloads = new Map();
  for (const row of records) {
    if (!row || row.game_id !== game.game_id || row.current_release !== game.release ||
        !Number.isSafeInteger(row.release_no) || row.release_no < 1 || row.release_no >= game.release ||
        !Number.isFinite(Date.parse(row.published_at)) || Date.parse(row.published_at) > Date.now()) {
      throw new Error("兼容版本与当前游戏或目录版本不匹配，请复核发行记录");
    }
    const compatible = strings(row.compatible_models, "兼容机型");
    const version = text(row.version_name, "兼容版本号");
    const content = text(row.changelog, "兼容版本日志").replace(/^\d+[.、]\s*/, "");
    for (const model of strings(row.models, "使用兼容版本的机型")) {
      if (!compatible.includes(model) || game.supported_models.includes(model) || downloads.has(model)) {
        throw new Error("兼容版本机型冲突或不支持 " + model);
      }
      downloads.set(model, { version, versionCode: row.release_no, updatelogs: [{ version, content }] });
    }
  }
  return downloads;
}

export function selectDevices(models, devices) {
  const supported = strings(models, "目录 supported_models");
  for (const model of supported) {
    if (!platforms.some(([, code]) => code === model)) throw new Error(`无法映射机型 ${model}`);
  }
  const available = platforms.filter(([, code]) => supported.includes(code)).map(([id]) => id);
  if (devices === undefined) return available;
  const selected = strings(devices, "devices");
  for (const device of selected) {
    if (!available.includes(device)) throw new Error(`目录不支持平台 ${device}`);
  }
  return available.filter(id => selected.includes(id));
}

function payment({ price_cents: price, access_mode: mode }, paidType, warnings) {
  if (!Number.isSafeInteger(price) || price < 0) throw new Error("目录 price_cents 缺失或无效");
  if (paidType === undefined) {
    if (mode === "demo" || (mode === "paid" && !price) || (mode === "free" && price)) {
      throw new Error("试玩或价格与授权方式不一致，请核实后设置 paidType");
    }
    // Match the AtlasHub plugin's public-catalog fallback when access_mode is absent.
    if (price === 0) {
      warnings.push("按零标价暂列为免费，请复核有无试玩限制或付费扩展。");
      return "";
    }
    warnings.push("按目录正价暂列为强制付费，请核对旧版权益、特殊授权及可选付费内容。");
    return "force_paid";
  }
  if (!["", "free", "paid", "force_paid"].includes(paidType)) throw new Error("paidType 无效");
  if (price > 0 && (!paidType || paidType === "free")) throw new Error("正价游戏不能标为免费");
  return paidType === "free" ? "" : paidType;
}

function gameLinks(gameId, links) {
  if (links === undefined) return [
    { icon: "globe", title: "游戏主页", url: `https://atlashub.cn/?game=${gameId}` },
    { icon: "chats-circle", title: "AtlasHub用户交流群", url: "https://qm.qq.com/q/GUtwo7B8se" },
  ];
  if (!Array.isArray(links)) throw new Error("links 必须是数组");
  return Array.from(links, link => {
    const url = text(link?.url, "链接地址");
    const parsed = URL.parse(url);
    if (parsed?.protocol !== "https:" || parsed.username || parsed.password) throw new Error("链接地址必须是有效的 HTTPS 网址");
    return { icon: text(link.icon, "链接图标"), title: text(link.title, "链接标题"), url };
  });
}

export function releaseNotes(changelog) {
  const content = text(changelog, "更新日志 changelog")
    .replace(/^[ \t]*\d+(?:[.．](?!\d)|[、)）])[ \t]*/gm, "").trim();
  if (!content) throw new Error("更新日志 changelog 缺少实际内容");
  return content;
}

export function atlasMetadata(game, overrides = {}) {
  const gameId = validateGameId(game?.game_id);
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) throw new Error("覆盖配置必须是对象");
  const itemId = overrides.itemId === undefined ? resourceId(gameId) : identifier(overrides.itemId, "资源 ID");
  const itemName = text(game.title, "游戏名称");
  if (!gameId.startsWith("hachimi.") && overrides.author === undefined) {
    throw new Error("其他作者的游戏需显式指定 author，请核对 AstroBox 账号绑定");
  }
  const warnings = [];
  if (!gameId.startsWith("hachimi.") || itemId !== resourceId(gameId)) {
    warnings.push("使用自定义资源 ID，请核对作者、账号绑定和插件安装路由。");
  }
  const paidType = payment(game, overrides.paidType, warnings);
  const fallback = fallbackDownloads(game, overrides.fallbackReleases);
  const devices = selectDevices([...game.supported_models, ...fallback.keys()], overrides.devices);
  const version = text(game.version_name, "目录 version_name");
  const versionCode = game.release;
  if (!Number.isSafeInteger(versionCode) || versionCode < 1) throw new Error("目录 release 必须为正整数");
  const { description = game.description, tags = ["AtlasHub", "游戏", game.category],
    author = "easejun", changelog = game.changelog } = overrides;
  let content;
  if (overrides.changelog === undefined && (changelog == null || (typeof changelog === "string" && !changelog.trim()))) {
    warnings.push("目录没有更新日志，已留空，可通过 changelog 补充。");
  } else {
    content = releaseNotes(changelog);
  }
  let summary = text(description, "游戏简介 description");
  if (overrides.description === undefined) {
    if ([...description].length === 512) warnings.push("目录简介达到 512 字，可能已被截断，请补充完整 description。");
    warnings.push("请核对目录简介中的安装步骤、截图顺序和购买说明。");
    const paymentText = {
      force_paid: "本体需付费，已有授权可按提示安装。",
      paid: "游戏含付费内容，购买前请核对授权范围。",
      "": "本体免费。",
    }[paidType];
    summary += "\n\n【安装与授权】\n" + paymentText +
      "点击安装后由 AtlasHub 插件接管。请登录并核对手环和固件兼容性，首次使用需安装手环端管理器。" +
      "\n\n如需帮助，请在 AtlasHub 的「我的」中打开「反馈与工单」。";
  }
  const labels = strings(tags, "标签 tags");
  if (labels.some(tag => /[,，;；\r\n]/.test(tag))) throw new Error("每个标签须单独填写，不能包含分隔符");
  return {
    gameId, itemId, itemName, description: summary, tags: labels, paidType,
    ...(overrides.contentReview !== undefined && { contentReview: overrides.contentReview }),
    sourceSignals: [["目录简介", game.description], ["目录分类", game.category], ["目录更新日志", game.changelog]]
      .filter(([, value]) => typeof value === "string" && value.trim()),
    authors: [{ name: text(author, "作者账号"), bindABAccount: true }],
    links: gameLinks(gameId, overrides.links),
    downloads: devices.map(platformId => ({
      platformId, version, versionCode, updatelogs: content ? [{ version, content }] : [], file: null,
      ...fallback.get(platforms.find(([id]) => id === platformId)[1]),
    })),
    warnings,
  };
}
