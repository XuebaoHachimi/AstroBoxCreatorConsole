# AtlasHub 投稿 CLI

这个分支基于 CreatorConsole `v0.6.0`。用本机 Node.js 25 直接运行 `./abcc`，也可用 `node cli/abcc.mjs`。无需安装前端依赖或编译 Tauri。全站在审检查可选用已经登录的 GitHub CLI。

**默认只读线上资料。** CLI 不操作桌面端、不读取其登录信息。`ready` 只代表本地检查通过。远端动作必须显式传入 `--apply` 才会写入 GitHub。只有 `atlas submit --apply` 会创建审核 PR。

## 发现已上架更新

运行 `./abcc atlas updates` 可一次核对本人已收录的 AtlasHub 游戏。需要已登录的 GitHub CLI。该命令只读公开目录、在审记录和目录指定版本的清单，按插件接管的游戏 ID 匹配，逐机型比较发行号。输出包含待更新游戏及可复制的预演命令。加 `--json` 可查看所有机型差异和按目录顺序排列的 `updates` 数组。

不会将同名快应用或当前发行不支持的兼容旧版列为更新。在审项目单列，读取失败、路由冲突、发行号倒退和同号不同版本均提示核对。该命令不接受 `--apply`，不会创建仓库或提交 PR。

### 预演资源更新

先查版本，再对要更新的游戏运行下列命令。可以同时指定多个 ID。`prepare` 只保存本地预审页和可离线核对的任务，`upload --dry-run` 对照资源仓库的当前分支，不上传或暂存。

```sh
./abcc atlas updates
./abcc atlas prepare hachimi.brotato hachimi.pukey hachimi.badpiggies --edit
./abcc atlas upload hachimi.brotato hachimi.pukey hachimi.badpiggies --edit --dry-run
```

- `--edit` 按 AstroBox 目录的已收录提交读取清单和文件树。默认沿用名称、作者、简介、标签、付费类型、链接、机型、专用图标、头图及原声明设置。保留中文文件名。声明按末尾的 `disclaimer` 或 `版权声明` 文件识别，可带序号。原来没有声明的游戏不会自动补图。
- 只升级当前发行支持的已上架机型。每个机型将 AtlasHub 最新日志放在原有记录之前。版本与内容都相同时仅保留一条。没有新日志时仍保留历史，兼容旧版保留原版本和日志。
- 截图按 AtlasHub 最新分组和顺序核对原图哈希，按指定方向生成投稿副本。按最终文件内容复用已上架路径。只调顺序时只改清单，换图时仅写有变化的文件。缺图时按需从 AtlasHub 读取该游戏当前发行的原图并核验 SHA-256。检查和纯预演只在内存处理缺图，本地准备分别将上架素材和缺失原图保存到 `published-media/` 和 `update-sources/`，不改写已有原图或 `media-cache/`。
- `check`、`prepare`、`compare`、`upload`、`stage`、`submit` 都支持 `--edit`，需要联网并明确指定 ID。无法核对目录、资源归属、安装路由、扩展字段或已上架文件时会停止该款。自定义 ID 仍需提供匹配的 `resource.json`。内容复核与图标大小检查继续生效。
- 更新版本时默认忽略本地首发文案和旧素材覆盖项。要刻意修改上架资料，在每一步同时传 `--edit --use-profile`，先检查 `resource.json` 中的字段及文件。为兼容原有的同版本改简介流程，未升级版本时仍支持直接填写 `description`。引用 `descriptionFile` 需显式启用本地覆盖。
- 跨版本更新时，可在单款 `resource.json` 的 `intermediateReleases` 数组中放入 AtlasHub 已发布的中间版本记录，每条保留 `game_id`、`release_no`、`version_name`、`published_at`、`compatible_models` 和 `changelog`。每一步都要带 `--edit --use-profile`。CLI 仅为本次升级的兼容设备补入原发行号与目标发行号之间的日志，按发行号倒序排列，保留原历史。

展开 `queue.html` 查看版本、文件、目录差异和各机型的完整日志。`--json` 中的 `update.changedFiles` 对照已收录提交，`update.catalogFields` 不含提交号。上传预演顶层的每行 `changedFiles` 对照资源仓库当前的 `main`，重试时两者可能不同。不会删除仓库中未引用的历史素材。

## 资源仓库上传

`./abcc atlas upload hachimi.example` 预演单款上传，`./abcc atlas upload --all --limit 3` 预演最近一次本地预审队列中的三款就绪资源。需要已登录的 `gh`，会核对登录账号、最新目录、全部在审 PR、仓库归属和文件内容。已上架资源只能明确指定 ID 并加 `--edit`。批量执行要求资料摘要与预审时一致。

实际执行时加 `--apply`，上传内容仅为官方清单和引用的媒体。CLI 逐一核对 Git 文件哈希，单次提交，禁止强推。完成后回读仓库并在 `.abcc/delivery/<账号>/` 留存回执。重试会复核并复用相同内容。

## 分批上传和提审

使用能访问本人公开仓库和 AstroBox-Repo Fork 的 GitHub CLI 账号。可先运行 `gh api user --jq .login` 核对用户名。下列命令都只预演，不写入 GitHub。

```sh
./abcc atlas upload --all --limit 3
./abcc atlas stage --all --limit 3
./abcc atlas submit --all --limit 3 --json
./abcc atlas submit hachimi.brotato --edit --dry-run --json
```

| 动作 | 加上 `--apply` 后的实际影响 |
| --- | --- |
| `atlas upload` | 创建本人公开资源仓库或更新已核实的资源，在 `main` 上传并回读清单和投稿图片，不触碰审核分支 |
| `atlas stage` | 复核上传回执，在本人的 AstroBox-Repo Fork 新建 `astrobox-submit-<时间戳>` 分支，写两份提审文件，不开 PR。缺少 Fork 时创建官方目录的个人 Fork |
| `atlas submit` | 复核上传回执，复用或创建上述分支，再向官方目录的 `main` 创建审核 PR，回读 PR 编号和提交。不会自动合并 |

可将 `--all` 换为一个或多个明确的游戏 ID，更新同一资源时每一步都带 `--edit`。只有新增资源可使用 `--all`。批处理按上次预审顺序串行执行。每款第一次尝试远端写入即占用一个 `--limit` 名额，包括响应丢失的情况。已经完成的项目会先复核，复用时不占用新名额。未传 `--limit` 会处理整个指定范围。只想查看计划时省略 `--apply` 或使用 `--dry-run`。

预演不会产生上传回执。未上传的游戏在暂存或提审时显示 `not_uploaded`，不会编造资源提交号。已上架且内容完全相同的游戏可用 `--edit` 预演并查看请求格式，实际上传跳过相同内容。若只是修改付费标记等 CSV 字段，允许在回读原提交后复用媒体。

### 署名与复核

CLI 复用 CreatorConsole 的请求生成器、目录行摘要、CSV 和路径规则。PR 标题沿用 `[ABCC] Add new resource` 或 `[ABCC] Update resource`，正文标注「由 AstroBox CreatorConsole（AtlasHub CLI）上传」。`request.json` 的 `client` 包含原版版本号加 `+atlashub.cli`、当前源码提交的前七位、生成这份 CLI 请求的时间和执行账号。这是来源标识，不提供官方二进制签名，也不覆盖清单内的作者。源码有未提交修改时只供预演，版本会标有 `.dirty`。

暂存分支从核对过的上游提交直接创建，不改动个人目录 Fork 的默认分支。PR 差异必须只有 `tmp/<小写账号>/<仓库>/resource.csv` 和 `request.json`。提审前再次核对原图、资源提交、目录基线、同名路径和在审 ID。上传、暂存和 PR 提交的状态分别保存在本地回执中。PR 的 `prVerified` 为真仅表示已从 GitHub 回读，审核是否通过需另行核实。

网络中断时使用同一命令重试。CLI 会按预期提交和分支查找已完成的动作，不强制推送或重开已关闭的 PR。发现额外文件、陌生提交或资料变更时先核对差异。若进程被强行终止，`delivery.lock` 记录其进程号，移除前先确认原进程已经退出。

付费资源还需单独核对首位绑定作者、免费资源比例或 Creator Pro 权益，以及实际授权方式。这里不会创建商品、修改支付或授权配置，也不保证审核结果。

## 先跑一遍

在本仓库根目录运行。第一次同步后就能离线重复检查。

```sh
./abcc atlas sync --media --all-prs
./abcc atlas list --offline
./abcc atlas check hachimi.brotato --offline
./abcc atlas prepare --all --offline
./abcc atlas status
```

打开 [本地预审页](../.abcc/queue.html) 核对游戏名、简介、链接、支持机型和截图顺序。它只引用本机文件，可以按状态、方向、名称和 ID 筛选。缺图时 `prepare` 仍会生成可查看的草稿并以退出码 2 结束。按页内的补图目录放好素材后，重新运行 `prepare` 即可。

| 命令 | 行为 |
| --- | --- |
| `atlas sync` | 保存 AtlasHub 目录、长简介、AstroBox 目录、插件市场信息和在审记录到 `.abcc/snapshot.json` |
| `atlas list [ID…]` | 仅核对目录归属和在审状态，不检查图片 |
| `atlas check ID…` | 逐款跑表单、设备、插件、媒体和清单校验，不写文件 |
| `atlas prepare ID…` | 保存上一次批次的 `queue.json` 和 `queue.html`，资料完整时保存本地任务 |
| `atlas prepare --dry-run ID…` | 与 `check` 一样不写文件 |
| `atlas status` | 查看最后一次保存的本地队列，不主动联网更新 |
| `atlas compare hachimi.brotato` | 联网比对本人已上架 `other` 资源，按目录记录的提交核对清单字段、CSV 字段和所有引用文件的 Git 对象 ID |
| `validate <任务目录>` | 离线复核原图及投稿副本的哈希与尺寸，重建并核对清单和 CSV |

- `check` 和 `prepare` 可用 `--all` 代替 ID 列表，选择 `hachimi.*`，跳过已上架和在审条目。未加 `--edit` 时，指定已上架 ID 只生成首发草稿对照任务。已上架仅表示 ID 已被收录，普通列表显示的是 AtlasHub 版本。
- `--offline` 只用上次 `sync` 的快照和本地文件。`sync`、`updates`、`compare` 和 `--edit` 必须联网。快照时间和在审检查范围随报告保存。
- `--all-prs` 使用 `gh api graphql` 读取全站公开在审 PR，用 CreatorConsole 查询和解析逻辑检查资源 ID、编辑或删除前的原 ID、`tmp/<账号>/<仓库>` 路径。省略此项时，只读取指定 GitHub 账号的 PR。离线加此项会要求快照已覆盖全部在审 PR。碰到缺失或无法解析的文件会报错，不把失败当成无冲突。
- `--media` 仅用于 `sync`。本地匹配失败时，仅为 `hachimi.*` 补取已核对目录地址和 SHA-256 的原始图标和截图。缓存上限 12 MiB，剩余空间低于 128 MiB 时停止新增缓存。不会自动生成头图和声明。
- `--json` 输出机器可读报告。退出码 `0` 表示执行完成，`1` 表示参数、读写或同步失败，`2` 表示有缺件、校验失败、远端动作被阻止或上架比对差异。批次中跳过的项目会单独列出。`status` 读取预审队列，远端执行结果以各自的回执为准。
- `--owner` 默认 `XuebaoHachimi`。`--release-dir` 默认本仓库同级 `release-upload`，`--assets` 默认其下的 `astrobox`。`--out` 默认为仓库内 `.abcc`，请使用专用目录。命令行指定的相对路径按运行时当前目录解析。

## 放置素材

优先复用已有的发行归档和专用投稿素材。按 AtlasHub 的 `screenshots_by_family` 顺序逐张匹配原始内容，Pro 在前、窄屏在后，每组保留线上首页首图，如有版权声明，排在最后。

### 横屏截图

CLI 分别读取 `screenshot_rotations_by_family.wide` 和 `.narrow`。未设置或为 0 时直接引用原始字节。−90° 表示逆时针，90° 表示顺时针，180° 表示倒转。只对截图副本按像素换位，不裁剪、缩放、拉伸或加框。头图、图标和版权声明始终按原样使用。

| AtlasHub 源图 | 旋转 90° 后的投稿图 |
| --- | --- |
| Pro 336×480 | 480×336 |
| 窄屏 212×520 | 520×212 |
| 窄屏 192×490 | 490×192 |

`prepare` 先核对 AtlasHub 源 SHA-256，把有旋转角度的副本放到 `.abcc/astrobox-previews-v1/`。原图和 `media-cache` 保持只读。预审页面的“已旋转”筛选显示实际投稿图、方向及尺寸。即使还缺头图或声明，也可查看这些截图。

`queue.json` 的 `gallery.derived` 分别记录来源和副本的路径、尺寸、字节数及哈希。任务 `plan.json` 的 `files[].source` 指向实际投稿文件，`rotation.original` 追溯到 AtlasHub 原图。预审、上传、比对和重试按原图哈希与角度复用同一副本。更改方向后请重新运行 `prepare`。缺少副本时，`check` 和预演仅在内存中计算。

普通非交错 8 位和 16 位 PNG 由 Node.js 直接处理。遇到需要旋转的 JPEG、WebP、交错或低位深 PNG 时，使用本机 ImageMagick 7 的 `magick` 解码并无损输出 PNG。缺少该工具、遇到动图或非直角时会提示检查，避免误用未旋转的图。

```text
release-upload/
  astrobox/
    hachimi.example/
      cover.png
      disclaimer.png
      icon.png
      resource.json
      media/preview/
    shared/disclaimer.png
```

自研游戏如无需声明，在单款 `resource.json` 中设置 `"disclaimer": false`，将跳过专属、归档和共享声明图。未设置时仍会核对声明图。

默认情况下，已有匹配图标和截图时，只需补 `cover.png`、`disclaimer.png`。单款专用图标可以与 AtlasHub 不同，CLI 会提示差异。优先用单款声明，仅在文字适用于所有相关游戏时使用 `shared/disclaimer.png`。包含具体作品名的声明应留在专属目录。

每款的 `resource.json` 可选。配置文件中的相对路径以它所在的目录为准。下例引用《土豆兄弟》原来的投稿简介和标签。

```json
{
  "descriptionFile": "../../土豆兄弟-1.3.0-AstroBox-Pro版/AtlasHub原图投稿/资源简介.txt",
  "tags": ["游戏", "动作", "生存", "射击", "肉鸽", "单机", "自动攻击", "装备搭配"],
  "paidType": "force_paid"
}
```

| 覆盖项 | 规则 |
| --- | --- |
| `itemId`、`author` | `hachimi.*` 默认转为 `com.hachimi.atlas.*`，绑定作者 `easejun`。其他作者必须逐款指定两项，先核对归属 |
| `description`、`descriptionFile` | 二选一，完整替换自动简介。默认在目录介绍后追加适配插件的安装和授权说明 |
| `tags`、`changelog`、`links` | 标签用字符串数组，更新日志用字符串，链接用 `{icon,title,url}` 对象数组，仅接受 HTTPS。缺少日志时留空 |
| `paidType` | `free`、`paid` 或 `force_paid`。默认按目录零标价暂列免费、正价暂列强制付费，试玩或授权冲突须人工确认。正价不能标为免费 |
| `devices` | 只可从目录支持的设备中选择子集。`n66`、`n67`、`o66`、`p67`、`q66` 分别映射至小米手环 9、9 Pro、10 系列普通及 NFC、10 Pro、11 系列普通及 NFC |
| `mediaDir`、`icon`、`cover`、`disclaimer` | 显式指定素材路径。指定 `mediaDir` 后优先按该目录的 `preview/` 匹配，不再查找历史截图和缓存 |

默认外链依次为「游戏主页」和「[AtlasHub用户交流群](https://qm.qq.com/q/GUtwo7B8se)」。游戏主页按每款游戏的 ID 跳转。交流群与 AtlasHub 插件的「加入交流群」使用相同的 QQ 群邀请地址，图标为 `chats-circle`。已有自定义链接的游戏继续沿用各自的 `links` 配置。

## 上传前内容检查

图标按投稿文件的实际字节数检查。CLI 采用保守上限 100,000 字节，超过即阻止上传。CreatorConsole 的压缩目标为 100 KiB。只压缩投稿副本，通过单款 `icon` 指定，不修改原图。

检查覆盖准备、上传、暂存与提交。查看 `queue.html` 或 JSON 中的 `contentCheck`，核对游戏、图标、头图和预览图。程序用关键词筛查标题、标签、简介、目录资料、链接标题和更新日志，提示恐怖惊吓、频闪、血腥、成人内容及自伤等线索。图片使用文件哈希跟踪复核状态，CLI 不做图像语义识别。未命中时提示待看图，命中、旧复核失效或配置错误时阻止写入。

核对后可在单款 `resource.json` 中填写 `"contentReview": {"digest":"本次检查的完整摘要","verdict":"clear"}`。需要标记时使用 `"verdict":"sensitive"` 并填写 1 至 120 字的 `reason`，默认模糊封面，可按审核意见显式设置 `clearCover: true`。仅此时由 CreatorConsole 生成对应的系统标签和 `ext.nsfw.reason`。复核摘要保留在本地。换图、改动投稿文案或版本后需重新核对。标记不能使违规内容获得发布许可。

## 复核结果

固定使用 `other`。自定义扩展留空，未标记敏感内容时 CreatorConsole 只生成该类型必需的 `ext.pluginInstall`，由 `AtlasHub` 按 `game_id` 接管安装。不要在 `resource.json` 中填写 `ext` 或 `bundledResources`，以免重复列出插件。每个设备的版本号和版本代码取自 `version_name`、`release`。不打包游戏本体。

旧版已准备的批次需要重新运行 `atlas prepare`。单独使用 `compare` 可检查本地投稿草稿，`compare --edit` 则检查继承上架资料后的更新差异。两种对照都不会修改线上资源。

```sh
./abcc atlas compare hachimi.brotato
./abcc atlas prepare hachimi.brotato --offline
./abcc validate "$(node -p "require('./.abcc/queue.json').rows[0].job")"
./abcc atlas prepare --all --offline
```

任务按内容保存在 `.abcc/jobs/<游戏 ID>/<摘要>/`。重复执行会复用未变的资料，遇到同名任务被手工改动时会停下并保留旧文件。每次批量准备会替换上次的预审页和队列，之前的任务仍然保留。

- `manifest_v2.json` 由 CreatorConsole 的 `buildManifest` 生成，复用 `validatePublish`、清单结构检查、插件规则和媒体限制。
- `catalog.draft.csv` 复用官方投稿 CSV 生成及回读函数。`repo_commit_hash` 在本地草稿中留空，暂存时使用经回读的实际资源提交前七位。
- `plan.json` 保存设备、作者、素材源路径、目标路径、尺寸和哈希。各种报告含本机绝对路径，`.abcc/` 已被 Git 忽略，请勿对外上传。

离线回归可运行 `node --test tests/cli/*.test.mjs`。集成测试使用临时目录与本地样本，不依赖真实账号、网络或项目外的游戏素材。
