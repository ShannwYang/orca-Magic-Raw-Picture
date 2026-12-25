# Magic Raw Picture (Orca 插件)

Orca 插件：在侧边栏直接发起**生图**（文生图 / 参考图生图），图片自动入库；管理**生图资产库**，支持**多接口**（云端图片 API / 本地 ComfyUI 工作流），密钥经 Orca secrets 加密存储。另有独立 MCP server（`mcp/server.mjs`），把资产库查询**与生图能力**开放给 Agent。

> 由 OpenChamber 扩展 [openchamber-image-assets](https://github.com/Mivimcrs/openchamber-image-assets) 迁移适配而来；资产库目录格式与旧版兼容，旧图直接可见。

## 安装

**必须用开发模式从源码目录加载，不要用 `orca plugin install`：**

```
orca plugin dev load /path/to/magic-raw-picture --approve <fingerprint>
```

原因：Orca 的 `Image` 组件只认插件目录内的文件，所以 worker 会把缩略图写到插件根的 `缩略图缓存/`。而 `orca plugin install` 装出的副本受 contentHash 完整性校验，运行时写入缩略图后目录内容就和 contentHash 不一致；**下次重启 Orca** 校验失败，插件被判 invalid，面板报 `Failed to fetch dynamically imported module: orca-plugin-frame://…/src/panel.tsx`（这会被误认为"升级 Orca 后插件坏了"）。开发模式目录不参与 contentHash 校验，且改源码会自动重载；数据仍存在同名 plugin key 的 plugins-data 下。首次加载会列出权限（自有存储 / 加密密钥 / 自有设置），确认后启用。

## 组成

| 部分 | 说明 |
| --- | --- |
| `orca-plugin.json` | 插件清单：面板 + 设置声明 |
| `src/panel.tsx` | 侧边栏面板：资产 / 创作 / 设置（Orca 原生组件，无构建步骤） |
| `src/worker.ts` | 插件 worker：生成内核、资产库、接口配置、密钥解析 |
| `src/store.ts` | Orca 适配层：配置存 storage，密钥存 secrets |
| `src/shared/` | 共享纯逻辑（生成内核 / ComfyUI 客户端 / 资产库 / 校验），与旧扩展同源 |
| `mcp/server.mjs` | 独立 MCP server（stdio，零依赖）：资产库只读查询给 Agent 用 |
| `工作流/` | 本地 ComfyUI 的 API 格式模板 |
| `src/*.test.tsx` | `orca plugin test` 测试；`src/panel.check.ts` 供 `orca plugin check` 渲染 |

## 面板

- **资产**：网格缩略图、按标签筛选、按关键词搜索；详情页有大图信息、提示词、模型、尺寸、用量、标签编辑、以此图为参考、复用提示词、删除。
- **创作**：提示词、参考图（`asset:<id>` 或本地路径，0–4 张）、接口选择、**模型自动拉取**（选中接口后自动从云端 `/v1/models` 或本地 ComfyUI `object_info` 获取全部模型，下拉选择，可手动刷新；拉取结果只作补充，不覆盖手填项）、画幅、张数、透明底开关；生成进度实时推送，完成后自动入库。
- **设置**：多接口管理（云端 API / 本地 ComfyUI，新增/编辑/删除/设为默认）、每接口密钥（加密存储，只显示末 4 位）、模型清单拉取（编辑器里一键拉取全部模型并从结果中选默认模型，不覆盖手填项）、默认画幅/张数、资产库位置（校验/只切换/整库搬迁/回到默认）。

## 接口与生成

- 接口手动配置，新装时列表为空，不预置任何服务商。
- 每个接口可选 `cloud`（云端图片 API）或 `local`（本机 ComfyUI）。
- 一份路由两种后端：云端走 `/v1/images/generations` 或 `/v1/images/edits`（multipart，多参考图 + 中文提示词可用）；本地走健康检查 → 上传参考图 → 打桩 API 模板 → `POST /prompt` → 轮询 → 下载 → 入库。
- 本地槽位按请求自动选：无参考图走 `t2i`，有参考图走 `i2i`；视频留了接口位，没有模板时明确报错。
- **单次纪律**：不自动重试；失败抛结构化报告，把原因给用户看，经确认再重试。

## 密钥与配置

- 配置存在 Orca 插件自有 storage（明文，不含密钥）；密钥存在 Orca secrets（操作系统钥匙串加密），面板与日志永远拿不到明文。
- 环境变量回落：`IMAGE_ASSETS_KEY_<接口ID大写>`；面板保存的优先。
- 资产库位置解析顺序：环境变量 `IMAGE_ASSETS_ROOT` > 面板保存的自定义路径（与旧版共用的 `location.json`）> 用户主目录默认。

## MCP server（Agent 对话入口）

`mcp/server.mjs` 是零依赖 stdio MCP server，提供五个工具：

| 工具 | 能力 |
|---|---|
| `image_assets_status` | 库位置、总数、最近 5 张（只读） |
| `image_assets_search` | 按关键词/标签搜索资产（只读） |
| `image_assets_read` | 读一张图，返回 base64；>4.5MB 只给路径（只读） |
| `image_generate` | **生成图片并自动入库**（会消耗接口额度，20–120 秒） |
| `image_capabilities` | 查当前接口的能力与**验证状态**（verified / unverified / unsupported），只读 |

### 参考图与遮罩（image_generate）

| 参数 | 说明 |
|---|---|
| `referenceImageIds` | 资产库里的图片 id（先 `image_assets_search` 查） |
| `referenceImagePaths` | 本地图片绝对路径（PNG/JPEG/WebP/GIF，≤20MB） |
| `maskImagePath` / `maskAssetId` | 局部编辑遮罩，PNG（白区改、黑区留），**尺寸须与底图一致**，二选一 |
| `injectLayerHint` | **非官方参数，只是提示词注入开关**：为 true 时在 `prompt` 末尾追加「将这张图拆分为多个独立的透明图层（保留完整画布尺寸），背景层补全为不透明底图。」，不向接口传任何额外字段。`prompt` 里已提到拆层/图层/layer 时不重复追加。要自定义分层措辞就别开它 |

规则：

- 服务端自己读图并转成底层格式，**Agent 不用传 base64**。
- 两个参考图参数可同时给，**顺序为「先 ids、后 paths」**，各自保持给定顺序。
- 有参考图就走 `/images/edits` 编辑通道；**没有参考图仍是原来的文生图**，行为不变。
- **不会静默降级**：给了参考图但底层没走编辑通道、或网关拒绝，会直接报错中止，不会偷偷丢掉参考图当文生图跑。
- 返回**输入参考图与输出的实际像素尺寸**、**PNG 逐像素透明度检测**；入库记录里带 `referenceIds` / `references`（本地文件会缓存一份进库，原文件删了也能追溯）。

### 在 sixoner（gpt-image 2.6）上实测到的限制

2026-12-13 真实调用 4 次（1K，每次约 ¥0.2）的结论，不是推测：

| 项 | 实测结果 |
|---|---|
| 编辑通道 | ✅ 可用，耗时 49–58s；主体保留、按指令改色 |
| `size` | ⚠ **松约束**：请求 1024×1536 竖版，实际输出 1536×1024 / 1536×864 **横版**；输出按参考图的构图比例走 |
| `transparent: true` + 参考图 | ❌ **不生效**——原因见下，**不是模型限制** |

**透明底失效的真因（已定位）**：该中转站的 `/images/edits` 会丢弃 `background` / `output_format` 字段。

证据：给这两个字段传非法值 `__BOGUS__`，网关仍返回 **200 并正常出图**、无任何校验错误。OpenAI 官方 API 对非法值会回 `400 Invalid value: '__BOGUS__'. Supported values are: 'transparent', 'opaque', 'auto'`。说明字段在解析阶段就被丢掉了，没到上游。

对照：同一时刻、同一 key、同一模型，**文生图**（`/images/generations`，JSON body）用同样字段 → `colorType 6`（RGBA，透明区 81.6%）；**编辑**（multipart）→ `colorType 2`（RGB，无 alpha 通道）。

参考：[OpenAI 图像编辑 API 文档](https://developers.openai.com/api/reference/cli/resources/images/methods/edit)（`background` 合法、要求 `output_format=png|webp`）；[LibreChat #17142](https://github.com/LibreChat-AI/LibreChat/issues/17142) 记录了同一 bug 的另一种形态（中间层未透传 `background`，直接 curl 打 API 就能拿到 RGBA）。

所以：**要真透明底，本渠道只有无参考图的文生图可用**；带参考图想要透明，需要换一个真正透传 `background` 的网关，或在本地做纯色底 + 去背。

`image_generate` 复用面板「设置」里的接口配置（读插件数据目录的 `storage.json`），因此 **baseUrl / 模型不用重复填**；但**密钥必须另给一份**——面板里的 key 存在 Orca 的 `electron-safe-storage`（macOS 钥匙串）加密文件里，独立 MCP 进程解不开。

### 为什么不自动注册

manifest 支持 `contributes.mcpServers`，但实测 Orca 1.4.301 **不会解析其中的相对路径**（`args: ["mcp/server.mjs"]` 会按当前工作目录解析，找不到文件），而写绝对路径又绑定插件的 contentHash 安装目录，**每次重装都会失效**。所以用固定位置的启动器代替。

### 一次性部署（两步）

**1. 放启动器**（路径固定，重装插件不受影响）：

```sh
mkdir -p ~/.config/magic-raw-picture
# 把仓库里的 mcp/launcher.mjs 复制过去并改名 run.mjs
cp <插件目录>/mcp/launcher.mjs ~/.config/magic-raw-picture/run.mjs
```

**2. 在 Orca → Settings → MCP servers 添加一条**：

```json
{
  "command": "node",
  "args": ["/Users/<你>/.config/magic-raw-picture/run.mjs"]
}
```

**3. 给密钥**（二选一）：

```sh
# 方式 A：写进 0600 文件（推荐，配置文件里不出现明文 key）
mkdir -p ~/.config/magic-raw-picture
printf '%s' 'sk-你的key' > ~/.config/magic-raw-picture/key
chmod 600 ~/.config/magic-raw-picture/key
```

或在 MCP 条目的 `env` 里设 `IMAGE_ASSETS_KEY_<接口ID大写>` / `MAGIC_RAW_PICTURE_API_KEY`。

密钥优先级：`IMAGE_ASSETS_KEY_<接口ID大写>` > `MAGIC_RAW_PICTURE_API_KEY` > `IMAGE_ASSETS_API_KEY` > `~/.config/magic-raw-picture/key`。

> 想彻底关掉生图能力，停用/删除这条 MCP 配置即可；只读查询不受影响。

## 开发

```sh
orca plugin types .        # 写 .orca/types
npx tsc -p .               # 类型检查
orca plugin test .         # 单测（面板 + worker）
orca plugin check .        # 渲染检查（含 check 场景）
orca plugin validate .     # 清单校验
orca plugin dev watch .    # 开发循环：加载 + 日志 + 热重载 + shot
```

## 发版

```sh
# 1. 改 orca-plugin.json 的 version
# 2. 全套自检
npx tsc -p . && orca plugin test . && orca plugin check . && orca plugin validate .
# 3. 提交并打 tag
git add -A && git commit -m "release: vX.Y.Z"
git tag vX.Y.Z && git push origin main --tags
```

---

**English (summary):** Magic Raw Picture is an Orca plugin for image generation (text-to-image and image-to-image via cloud image APIs or a local ComfyUI) with a built-in asset library. The sidebar panel offers assets browsing, a create form, and multi-interface settings; API keys are stored encrypted via Orca secrets. A standalone zero-dependency MCP server (`mcp/server.mjs`) exposes read-only asset-library queries to agents. Migrated from the OpenChamber extension `openchamber-image-assets` — the library format is compatible, so existing assets carry over. Load it from a source folder with `orca plugin dev load <dir> --approve <fingerprint>` (do **not** use `orca plugin install`: the worker writes runtime thumbnails into the plugin root, which breaks the installed copy's contentHash check on the next Orca restart).

## License

MIT
