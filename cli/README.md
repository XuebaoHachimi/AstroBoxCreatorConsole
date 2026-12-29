# AtlasHub 投稿 CLI

这个分支基于 CreatorConsole `v0.6.0`。用本机 Node.js 25 直接运行 `./abcc`，也可用 `node cli/abcc.mjs`。无需安装前端依赖或编译 Tauri。全站在审检查可选用已经登录的 GitHub CLI。

**默认只读线上资料。** CLI 不操作桌面端、不读取其登录信息。`ready` 只代表本地检查通过。使用 `atlas upload` 时，只有显式传入 `--apply` 才会创建或修改公开的 GitHub 资源仓库。上传不会创建审核 PR。

## 资源仓库上传

`./abcc atlas upload hachimi.example` 预演单款上传，`./abcc atlas upload --all --limit 3` 预演最近一次本地预审队列中的三款就绪资源。需要已登录的 `gh`，会核对登录账号、最新目录、全部在审 PR、仓库归属和文件内容。已上架资源只能明确指定 ID 并加 `--edit`。批量执行要求资料摘要与预审时一致。

实际执行时加 `--apply`，上传内容仅为官方清单和引用的媒体。CLI 逐一核对 Git 文件哈希，单次提交，禁止强推。完成后回读仓库并在 `.abcc/delivery/<账号>/` 留存回执。重试会复核并复用相同内容。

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
| `validate <任务目录>` | 离线重读原图、复核哈希、重建并核对清单和 CSV |

- `check` 和 `prepare` 可用 `--all` 代替 ID 列表，选择 `hachimi.*`，跳过已上架和在审条目。指定已上架 ID 时只生成对照任务。已上架仅表示 ID 已被收录，显示的版本号始终来自 AtlasHub。
- `--offline` 只用上次 `sync` 的快照和本地文件。`sync` 与 `compare` 必须联网。快照时间和在审检查范围随报告保存。
- `--all-prs` 使用 `gh api graphql` 读取全站公开在审 PR，用 CreatorConsole 查询和解析逻辑检查资源 ID、编辑或删除前的原 ID、`tmp/<账号>/<仓库>` 路径。省略此项时，只读取指定 GitHub 账号的 PR。离线加此项会要求快照已覆盖全部在审 PR。碰到缺失或无法解析的文件会报错，不把失败当成无冲突。
- `--media` 仅用于 `sync`。本地匹配失败时，仅为 `hachimi.*` 补取已核对目录地址和 SHA-256 的原始图标和截图。缓存上限 12 MiB，剩余空间低于 128 MiB 时停止新增缓存。不会自动生成头图和声明。
- `--json` 输出机器可读报告。退出码 `0` 表示执行完成，`1` 表示参数、读写或同步失败，`2` 表示有缺件、校验失败或上架比对差异。`status` 成功读取队列时返回 0。
- `--owner` 默认 `XuebaoHachimi`。`--release-dir` 默认本仓库同级 `release-upload`，`--assets` 默认其下的 `astrobox`。`--out` 默认为仓库内 `.abcc`，请使用专用目录。命令行指定的相对路径按运行时当前目录解析。

## 放置素材

优先复用已有的发行归档和专用投稿素材。按 AtlasHub 的 `screenshots_by_family` 顺序逐张匹配原始内容，Pro 在前、窄屏在后，每组第一张沿用线上首图，版权声明排最后。保留原图字节，单独标出 AtlasHub 旋转角度和重复截图。请核对显示方向，以及首图是否仍为主页。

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

已有匹配图标和截图时，只需补 `cover.png`、`disclaimer.png`。单款专用图标可以与 AtlasHub 不同，CLI 会提示差异。优先用单款声明，仅在文字适用于所有相关游戏时使用 `shared/disclaimer.png`。包含具体作品名的声明应留在专属目录。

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

## 复核结果

固定使用 `other`，由 `AtlasHub` 插件以 `game_id` 接管安装，并将该插件列为必需依赖。每个设备的版本号和版本代码取自 `version_name`、`release`。不打包游戏本体。

```sh
./abcc atlas compare hachimi.brotato
./abcc atlas prepare hachimi.brotato --offline
./abcc validate "$(node -p "require('./.abcc/queue.json').rows[0].job")"
./abcc atlas prepare --all --offline
```

任务按内容保存在 `.abcc/jobs/<游戏 ID>/<摘要>/`。重复执行会复用未变的资料，遇到同名任务被手工改动时会停下并保留旧文件。每次批量准备会替换上次的预审页和队列，之前的任务仍然保留。

- `manifest_v2.json` 由 CreatorConsole 的 `buildManifest` 生成，复用 `validatePublish`、清单结构检查、插件规则和媒体限制。
- `catalog.draft.csv` 复用官方投稿 CSV 生成及回读函数。`repo_commit_hash` 留空，实际资源提交产生后才能填写。
- `plan.json` 保存设备、作者、素材源路径、目标路径、尺寸和哈希。各种报告含本机绝对路径，`.abcc/` 已被 Git 忽略，请勿对外上传。

离线回归可运行 `node --test tests/cli/*.test.mjs`。集成测试使用临时目录与本地样本，不依赖真实账号、网络或项目外的游戏素材。
