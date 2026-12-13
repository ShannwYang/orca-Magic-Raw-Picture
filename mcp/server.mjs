// Magic Raw Picture MCP server (stdio)
// 独立零依赖脚本：让 Orca 启动的 Agent 通过 MCP 调用生图资产库的只读能力。
// 由 orca-Magic-Raw-Picture 插件的 contributes.mcpServers 以 `npx -y orca-magic-raw-picture-mcp` 启动。
// MCP 协议：JSON-RPC 2.0 over stdio（换行分隔）。

import { createInterface } from 'node:readline'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { findAsset, insideLibrary, saveAsset, cacheReference } from '../src/shared/资产库.js'
import { sniffImage } from '../src/shared/校验.js'
import { detectTransparency } from '../src/shared/透明度.js'

const NAME = 'magic_raw_picture'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')
const PLUGIN_KEY = 'local.magic-raw-picture'

/** 插件数据目录（配置在此，密钥不在此：Orca 用 electron-safe-storage 加密，独立进程解不开）。 */
function pluginDataDir() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'orca', 'plugins-data', PLUGIN_KEY)
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'orca', 'plugins-data', PLUGIN_KEY)
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'orca', 'plugins-data', PLUGIN_KEY)
}

/** 面板里配好的接口配置（明文 storage.json 的 settings 段）。 */
function readPluginSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(pluginDataDir(), 'storage.json'), 'utf8'))
    const s = raw?.settings
    if (s && Array.isArray(s.interfaces) && s.interfaces.length) return s
  } catch { /* 没装过或未配置 */ }
  return null
}

/** 与 worker 的 envKeyFor 保持一致：IMAGE_ASSETS_KEY_<接口ID大写>。 */
function envKeyFor(ifaceId) {
  return `IMAGE_ASSETS_KEY_${String(ifaceId || '').replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`
}

function pickInterface(args) {
  const s = readPluginSettings()
  const list = (s?.interfaces || []).filter((i) => i.enabled !== false)
  if (!list.length) return null
  // 1) 显式指定接口
  const wantId = String(args?.interface || '').trim()
  if (wantId) return list.find((i) => i.id === wantId) || null
  // 2) 给了 model：挑包含该模型的接口（多接口时靠这个路由，比如指定 gemini-nano-banana-3 就走 Gemini 接口）
  const wantModel = String(args?.model || '').trim()
  if (wantModel) {
    const hit = list.find((i) => i.defaultModel === wantModel || (Array.isArray(i.models) && i.models.includes(wantModel)))
    if (hit) return hit
  }
  // 3) 面板设置的默认接口
  if (s?.defaultInterface) {
    const hit = list.find((i) => i.id === s.defaultInterface)
    if (hit) return hit
  }
  return list[0]
}

/**
 * 生图用的密钥。优先级：
 *   1. 环境变量 IMAGE_ASSETS_KEY_<接口ID> / MAGIC_RAW_PICTURE_API_KEY / IMAGE_ASSETS_API_KEY
 *   2. 密钥文件（0600）：~/.config/magic-raw-picture/key 或 ~/.magic-raw-picture-key
 * 面板里的 key 存在 Orca 的 electron-safe-storage（macOS 钥匙串）里，独立进程解不开，
 * 所以必须另给一份。
 */
function resolveGenerateKey(iface) {
  for (const name of [envKeyFor(iface.id), 'MAGIC_RAW_PICTURE_API_KEY', 'IMAGE_ASSETS_API_KEY']) {
    const v = String(process.env[name] || '').trim()
    if (v) return { key: v, source: name }
  }
  const cfgDir = process.platform === 'win32' && process.env.APPDATA
    ? path.join(process.env.APPDATA, 'magic-raw-picture')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'magic-raw-picture')
  // 按接口区分：key.<接口id> 优先，再回落到通用 key。<接口id> 里的非法字符归一成 _
  const safeId = String(iface?.id || '').replace(/[^A-Za-z0-9_-]/g, '_')
  for (const p of [
    ...(safeId ? [path.join(cfgDir, `key.${safeId}`)] : []),
    path.join(cfgDir, 'key'),
    path.join(os.homedir(), '.magic-raw-picture-key'),
  ]) {
    try {
      const v = fs.readFileSync(p, 'utf8').trim()
      if (v) return { key: v, source: p }
    } catch { /* 没这个文件 */ }
  }
  return { key: '', source: '' }
}

function libraryRoot() {
  const envRoot = process.env.IMAGE_ASSETS_ROOT?.trim()
  if (envRoot) return path.resolve(envRoot)
  // 与插件共享 location.json 位置指针
  const locatorDir = process.platform === 'win32' && process.env.APPDATA
    ? path.join(process.env.APPDATA, 'openchamber-image-assets')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'openchamber-image-assets')
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(locatorDir, 'location.json'), 'utf8'))
    if (raw?.root && typeof raw.root === 'string') return path.resolve(raw.root)
  } catch { /* 未设置过 */ }
  return path.join(os.homedir(), 'openchamber-image-assets')
}

function scanAssets(root) {
  const indexDir = path.join(root, '索引')
  let names = []
  try { names = fs.readdirSync(indexDir) } catch { return [] }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(indexDir, name), 'utf8'))
      if (rec?.id && fs.existsSync(path.join(root, rec.file || ''))) out.push(rec)
    } catch { /* 跳过坏记录 */ }
  }
  out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  return out
}

function textContent(text) {
  return { content: [{ type: 'text', text }] }
}

const REF_MAX_BYTES = 20 * 1024 * 1024

/** 读本地参考图：绝对路径、大小上限、格式嗅探。 */
function readLocalImage(spec, label) {
  const abs = path.isAbsolute(spec) ? spec : path.resolve(spec)
  let st
  try { st = fs.statSync(abs) } catch { throw new Error(`${label}不存在：${spec}`) }
  if (!st.isFile()) throw new Error(`${label}不是文件：${spec}`)
  if (st.size > REF_MAX_BYTES) throw new Error(`${label}过大（${(st.size / 1048576).toFixed(1)}MB，上限 20MB）：${spec}`)
  return { abs, bytes: fs.readFileSync(abs), name: path.basename(abs) }
}

/** 读资产库里的图：只能读库内文件（insideLibrary 防越界）。 */
function readAssetImage(root, id, label) {
  const rec = findAsset(root, String(id || '').trim())
  if (!rec) throw new Error(`${label}资产不存在：${id}`)
  const abs = insideLibrary(root, rec.file)
  if (!abs) throw new Error(`${label}资产路径越界：${id}`)
  if (!fs.existsSync(abs)) throw new Error(`${label}资产文件缺失：${id}`)
  return { abs, bytes: fs.readFileSync(abs), name: path.basename(rec.file), assetId: rec.id, file: rec.file }
}

/** 把读到的图补上格式/尺寸信息；不是有效图片就报错。 */
function describeImage(raw, label, specForError) {
  const info = sniffImage(raw.bytes)
  if (!info) throw new Error(`${label}不是有效 PNG/JPEG/WebP/GIF：${specForError}`)
  return {
    ...raw,
    mime: info.type === 'png' ? 'image/png' : info.type === 'jpg' ? 'image/jpeg' : `image/${info.type}`,
    width: info.width,
    height: info.height,
    format: info.type,
  }
}

/**
 * 参考图：referenceImageIds 在前、referenceImagePaths 在后，各自保持给定顺序。
 * 服务端负责读图，Agent 不传 base64。
 */
function collectReferences(args, root) {
  const ids = Array.isArray(args?.referenceImageIds) ? args.referenceImageIds : []
  const paths = Array.isArray(args?.referenceImagePaths) ? args.referenceImagePaths : []
  if (!ids.length && !paths.length) return []
  const refs = []
  for (const id of ids) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('referenceImageIds 里有空值')
    refs.push(describeImage(readAssetImage(root, id, '参考图'), '参考图', `asset:${id}`))
  }
  for (const p of paths) {
    if (typeof p !== 'string' || !p.trim()) throw new Error('referenceImagePaths 里有空值')
    refs.push(describeImage(readLocalImage(p, '参考图'), '参考图', p))
  }
  return refs
}

/** 遮罩：必须是 PNG（白区编辑、黑区保留），只允许一份。 */
function collectMask(args, root) {
  const p = String(args?.maskImagePath || '').trim()
  const id = String(args?.maskAssetId || '').trim()
  if (!p && !id) return null
  if (p && id) throw new Error('maskImagePath 与 maskAssetId 只能给一个')
  const raw = id ? readAssetImage(root, id, '遮罩') : readLocalImage(p, '遮罩')
  const b = raw.bytes
  if (!(b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)) {
    throw new Error(`遮罩必须是 PNG（无损；白区编辑、黑区保留）：${id ? `asset:${id}` : p}`)
  }
  const info = sniffImage(b)
  return { bytes: b, name: 'mask.png', mime: 'image/png', width: info?.width || 0, height: info?.height || 0 }
}

const TOOLS = [
  {
    name: 'image_assets_status',
    description: '列出 Magic Raw Picture 资产库状态：位置、资产总数、最近 5 张的提示词与模型。只读。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'image_assets_search',
    description: '按关键词与标签搜索生图资产，返回 id、文件相对路径、提示词、模型、尺寸。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '关键词（匹配提示词/备注/文件名）' },
        tag: { type: 'string', description: '按标签过滤' },
        limit: { type: 'integer', description: '最多返回几条，默认 20' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'image_assets_read',
    description: '读取一张资产图，返回 base64（data URL）。图大于 4.5MB 时只返回文件绝对路径。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '资产 id' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'image_generate',
    description: '生成图片并自动入库（会真实消耗接口额度，通常耗时 20–120 秒）。返回新资产 id、文件路径与尺寸。复用面板「设置」里的接口配置；密钥从 MCP 配置的 env 读取（IMAGE_ASSETS_KEY_<接口ID> 或 MAGIC_RAW_PICTURE_API_KEY）。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '提示词（必填）' },
        size: { type: 'string', description: '像素尺寸，如 2560x1440、1024x1536；不传用接口默认' },
        count: { type: 'integer', description: '生成张数，1–4，默认 1' },
        model: { type: 'string', description: '模型名；不传用接口默认模型' },
        interface: { type: 'string', description: '接口 id；不传用默认接口' },
        referenceImageIds: {
          type: 'array',
          items: { type: 'string' },
          description: '参考图：资产库图片 id（先用 image_assets_search 查）。服务端读图并转成底层要求的格式，不需要传 base64。给参考图会走图像编辑通道（/images/edits）。',
        },
        referenceImagePaths: {
          type: 'array',
          items: { type: 'string' },
          description: '参考图：本地图片绝对路径（PNG/JPEG/WebP/GIF，≤20MB）。与 referenceImageIds 同时给出时，顺序为「先 ids、后 paths」。',
        },
        maskImagePath: { type: 'string', description: '局部编辑遮罩：本地 PNG 绝对路径（白区=要改，黑区=保留；尺寸须与底图一致）' },
        maskAssetId: { type: 'string', description: '局部编辑遮罩：资产库里的 PNG id。与 maskImagePath 二选一' },
        transparent: { type: 'boolean', description: '透明背景（参考图模式下也会写入 background/output_format，是否生效取决于网关）' },
        quality: { type: 'string', description: 'GPT Image 2.6：auto/low/medium/high/xhigh/max' },
        complexity: { type: 'string', description: 'GPT Image 2.6：low/medium/high' },
        output_format: { type: 'string', description: 'png/jpeg/webp/gif' },
        background: { type: 'string', description: 'auto/opaque/transparent；Gemini 用 AUTO/TRANSPARENT' },
        moderation: { type: 'string', description: 'auto/low' },
        task: { type: 'string', description: 'Gemini 官方 task，仅支持 SVG_LAYERING（分层 SVG）/ UPSCALE（放大）。拆层没有官方参数，见 injectLayerHint' },
        injectLayerHint: {
          type: 'boolean',
          description: '【非官方参数，只是提示词注入开关】为 true 时在 prompt 末尾追加固定文字：'
            + '「将这张图拆分为多个独立的透明图层（保留完整画布尺寸），背景层补全为不透明底图。」'
            + '不会向接口传任何额外字段。若 prompt 里已提到拆层/图层/layer 则不会重复追加；'
            + '想自己控制分层措辞就别开它，直接写进 prompt。',
        },
        imageSize: { type: 'string', description: 'Gemini NB3 档位：1K/2K/4K/8K' },
        aspectRatio: { type: 'string', description: 'Gemini NB3 比例：1:1/3:2/2:3/16:9/9:16/4:3/3:4' },
        thinkingLevel: { type: 'string', description: 'Gemini NB3 思考档位：MINIMAL/LOW/MEDIUM/HIGH' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'image_capabilities',
    description: '查询当前接口的生成能力与验证状态（verified 已实测可用 / partial 部分生效或条件受限 / unverified 未在本渠道验证 / unsupported 不支持）。只读，不消耗额度。',
    inputSchema: {
      type: 'object',
      properties: {
        interface: { type: 'string', description: '接口 id；不传用默认接口' },
      },
      additionalProperties: false,
    },
  },
]

function handleTool(name, args) {
  const root = libraryRoot()
  if (name === 'image_assets_status') {
    const all = scanAssets(root)
    const recent = all.slice(0, 5).map((a) => `- ${a.id}：${(a.prompt || '').slice(0, 60)}（${a.model || '?'}，${a.width}x${a.height}）`)
    return textContent([`资产库：${root}`, `共 ${all.length} 张`, recent.length ? '最近：' : '（还没有资产）', ...recent].join('\n'))
  }
  if (name === 'image_assets_search') {
    let list = scanAssets(root)
    if (args?.tag) list = list.filter((a) => Array.isArray(a.tags) && a.tags.includes(args.tag))
    if (args?.q) {
      const needle = String(args.q).toLowerCase()
      list = list.filter((a) => [a.prompt, a.note, a.file, ...(a.tags || [])].some((s) => typeof s === 'string' && s.toLowerCase().includes(needle)))
    }
    const limit = Math.max(1, Math.min(100, Number(args?.limit) || 20))
    const lines = list.slice(0, limit).map((a) => `${a.id}\t${a.file}\t${(a.prompt || '').slice(0, 50)}\t${a.width}x${a.height}`)
    return textContent([`共 ${list.length} 条（显示前 ${Math.min(limit, list.length)}）：`, ...lines].join('\n'))
  }
  if (name === 'image_assets_read') {
    const rec = scanAssets(root).find((a) => a.id === args?.id)
    if (!rec) throw new Error(`资产不存在：${args?.id}`)
    const abs = path.join(root, rec.file)
    const bytes = fs.readFileSync(abs)
    if (bytes.length > 4_500_000) return textContent(`图太大（${(bytes.length / 1048576).toFixed(1)}MB），请直接读文件：${abs}`)
    const mime = rec.format === 'png' ? 'image/png' : rec.format === 'jpeg' || rec.format === 'jpg' ? 'image/jpeg' : `image/${rec.format || 'png'}`
    return { content: [{ type: 'image', data: bytes.toString('base64'), mimeType: mime }] }
  }
  if (name === 'image_generate') {
    return generateImage(args, root)
  }
  if (name === 'image_capabilities') {
    return textContent(describeCapabilities(args))
  }
  throw new Error(`未知工具：${name}`)
}

/**
 * 能力清单：只按「本渠道实际验证过」标注，不把模型理论能力写成已支持。
 * verified 依据是本项目在这条接口上的实测；未经实测的一律 unverified。
 */
function describeCapabilities(args) {
  const s = readPluginSettings()
  const list = (s?.interfaces || []).filter((i) => i.enabled !== false)
  if (!list.length) return '没有可用接口：请先在面板「设置」里添加接口。'
  const wantId = String(args?.interface || '').trim()
  const wantModel = String(args?.model || '').trim()
  // 指定了就只查那一个
  if (wantId || wantModel) {
    const iface = pickInterface(args)
    if (!iface) {
      return `没有匹配的接口：interface=${wantId || '-'}，model=${wantModel || '-'}。\n` +
        `已配置：${list.map((i) => `${i.name}(${i.id})`).join('、')}`
    }
    return describeInterface(iface)
  }
  // 没指定就全列：多接口下默认只看第一个会严重误导
  if (list.length === 1) return describeInterface(list[0])
  return [
    `已配置 ${list.length} 个接口，下面逐个列出；只看其中一个请传 model 或 interface 参数。`,
    ...list.map((i) => describeInterface(i)),
  ].join('\n\n' + '─'.repeat(46) + '\n\n')
}

/** 单个接口的能力清单。 */
function describeInterface(iface) {
  const kind = iface.kind
  const rows = []
  const add = (name, status, note) => rows.push({ name, status, note })

  add('text_to_image', 'verified',
    kind === 'gemini' ? '文生图（v1beta generateContent），本项目已实测'
      : kind === 'local' ? '文生图（本地 ComfyUI 工作流），本项目已实测'
      : '文生图（/images/generations），本项目已实测')
  add('auto_archive', 'verified', '生成结果自动入库并写提示词/模型/接口元数据')
  add('dimension_report', 'verified', '返回输入参考图与输出的实际像素尺寸')

  if (kind === 'cloud') {
    add('transparent_png', 'verified', '透明底文生图（gpt-image 2.6 渠道已实测，真 alpha）')
    add('reference_images', 'verified', '2026-12-13 实测：/images/edits 可用；主体保留、按指令改色；耗时 49–58s')
    add('transparent_with_reference', 'unverified',
      '取决于网关是否把 background/output_format 透传给上游。可用「传非法值 background=__BOGUS__」自测：' +
      '返回 400 说明透传（可支持），返回 200 说明字段被丢弃（必不出透明）；输出 PNG 需为 colorType 6')
    add('size_control_with_reference', 'partial',
      'size 在编辑通道通常只是松约束：实测有网关忽略竖版请求、按参考图构图比例输出（请求 1024×1536 得 1536×864）。以返回的实际尺寸为准')
    add('mask_edit', 'unverified', '遮罩局部编辑（/images/edits 的 mask 字段）；本渠道未实测')
    add('multi_reference', 'unverified', `最多 4 张参考图；顺序保留，是否按序生效未实测`)
    add('gemini_native_features', 'unsupported',
      '本接口不是 Gemini 原生，拆层/SVG/8K 走不了；要这些能力请查 model=gemini-nano-banana-3 的接口')
  } else if (kind === 'gemini') {
    add('transparent_png', 'verified', '2026-12-14 实测：输出的 PNG 为真 alpha（colorType 6），拆层各层透明区 56%~99.9%')
    add('multi_layer_output', 'verified',
      '官方无对应 task，靠 injectLayerHint 注入提示词（或自行写进 prompt）。' +
      '2026-12-14 实测：prompt 不含拆层字样、仅打开开关，48s 返回 5 张' +
      '（1 合成 JPG + 4 张透明 PNG 元素层，透明区 85.7%~93.4%）；边缘有轻微灰晕')
    add('reference_images', 'verified',
      '2026-12-14 实测：参考图作底图输入生效（拆层与遮罩重绘均基于参考图完成）；' +
      '走 inlineData，底图可标 reference_type=BASE_IMAGE')
    add('mask_edit', 'verified',
      '2026-12-14 实测：白区局部重绘生效——遮罩指定区域改成星空、其余画面完全不变；' +
      '底图标 reference_type=BASE_IMAGE、遮罩标 MASK（非 OpenAI 的 mask 字段）')
    add('svg_layering', 'unverified', '需要 imageConfig.task=SVG_LAYERING 且网关透传，未实测')
    add('upscale_8k', 'unverified', '需要 imageConfig.imageSize=8K 且网关透传，未实测')
  } else {
    add('reference_images', 'unverified', '本地 ComfyUI 只会上传第一张参考图，模板是否用到取决于工作流')
    add('transparent_png', 'unverified', '取决于本地工作流模板')
    add('mask_edit', 'unsupported', '本地工作流模板未声明遮罩输入')
  }
  add('transparency_report', 'verified', 'PNG 逐像素 alpha 检测（8-bit 非隔行）；其它格式如实标注未校验')

  const lines = [
    `接口：${iface.name || iface.id}（${kind}）`,
    `默认模型：${iface.defaultModel || '未设置'}`,
    '',
    '能力清单（verified=实测可用；partial=部分生效/条件受限；unverified=未验证；unsupported=不支持）：',
    ...rows.map((r) => `- ${r.name}\t${r.status}\t${r.note}`),
    '',
    '说明：模型名自带的理论能力不等于当前渠道透传能力。标注来自真实调用，不是按模型名推测。',
  ]
  return lines.join('\n')
}

/** image_generate：复用插件的统一生成内核（cloud / gemini / local），产物自动入库。 */
async function generateImage(args, root) {
  const prompt = String(args?.prompt ?? '').trim()
  if (!prompt) throw new Error('prompt 不能为空')

  const iface = pickInterface(args)
  if (!iface) {
    throw new Error('没有可用接口：请先在面板「设置」里添加接口（MCP 会复用那里的 baseUrl / 模型）')
  }
  const { key, source } = resolveGenerateKey(iface)
  if (!key && iface.kind !== 'local') {
    throw new Error(
      `接口「${iface.name || iface.id}」没有可用密钥。密钥在 Orca 的加密存储里，独立 MCP 进程读不到；` +
      `请设置环境变量 ${envKeyFor(iface.id)}（或 MAGIC_RAW_PICTURE_API_KEY），` +
      `或把 key 写入文件 ~/.config/magic-raw-picture/key（chmod 600）`,
    )
  }

  const { generateWithInterface } = await import('../src/shared/统一生成.js')

  // 参考图 / 遮罩：服务端读图并转格式，Agent 不需要传 base64
  const refs = collectReferences(args, root)
  const mask = collectMask(args, root)
  if (mask && !refs.length) {
    throw new Error('遮罩只能配合底图使用：请同时给出 referenceImageIds 或 referenceImagePaths')
  }
  if (mask && refs.length && mask.width && refs[0].width &&
      (mask.width !== refs[0].width || mask.height !== refs[0].height)) {
    throw new Error(
      `遮罩尺寸 ${mask.width}x${mask.height} 与底图 ${refs[0].width}x${refs[0].height} 不一致：` +
      `编辑接口要求遮罩与底图同尺寸`,
    )
  }

  const extra = {}
  for (const k of ['quality', 'complexity', 'output_format', 'moderation']) {
    if (args?.[k]) extra[k] = args[k]
  }
  if (args?.background) extra.background = args.background

  const out = await generateWithInterface({
    iface,
    apiKey: key,
    extRoot: PLUGIN_ROOT,
    prompt,
    size: args?.size || '',
    count: args?.count,
    model: args?.model || '',
    images: refs,
    mask,
    transparent: args?.transparent === true,
    task: args?.task || '',
    injectLayerHint: args?.injectLayerHint === true,
    imageSize: args?.imageSize || '',
    aspectRatio: args?.aspectRatio || '',
    thinkingLevel: args?.thinkingLevel || '',
    background: args?.background || '',
    extra,
    timeoutMs: Number(process.env.MAGIC_RAW_PICTURE_TIMEOUT_MS) || Number(readPluginSettings()?.timeoutMs) || 900_000,
  })

  // 不静默降级：给了参考图，但云端请求没走编辑通道 → 直接失败，不要假装成功
  if (refs.length && iface.kind === 'cloud' && out?.endpoint && !String(out.endpoint).includes('edits')) {
    throw new Error(
      `接口没有使用图像编辑通道（实际 endpoint=${out.endpoint}）。` +
      `已中止，避免把参考图悄悄丢掉降级成文生图；请确认该接口支持 /images/edits`,
    )
  }

  const results = Array.isArray(out?.results) ? out.results : []
  if (!results.length) throw new Error('接口没有返回图片（响应里没有可解析的图片数据）')

  // 关联记录：资产用 id，本地文件缓存一份进库（原文件删了也能追溯）
  const referenceIds = refs.filter((r) => r.assetId).map((r) => r.assetId)
  const references = refs.map((r) => (r.assetId
    ? { kind: 'asset', id: r.assetId, name: r.name }
    : { kind: 'path', path: r.abs, file: cacheReference(root, r.bytes, r.name), name: r.name }))

  const saved = []
  for (const r of results) {
    const isSvg = String(r?.ext || '').toLowerCase() === 'svg'
    const info = isSvg ? { width: 0, height: 0, type: 'svg' } : sniffImage(r.bytes)
    if (!isSvg && !info) throw new Error('接口返回的不是有效图片（PNG/JPEG/WebP/GIF）')
    const transparency = detectTransparency(r.bytes)
    const rec = saveAsset(root, r.bytes, {
      ...(isSvg ? { forceExt: '.svg' } : {}),
      sessionId: null,
      sessionTitle: null,
      projectDirectory: null,
      prompt: out.prompt || prompt,
      model: out.model || iface.defaultModel || '',
      apiSize: out.requestedSize || '',
      requestedSize: out.requestedSize || '',
      width: info.width,
      height: info.height,
      format: info.type,
      alpha: transparency.hasAlphaChannel,
      transparency: transparency.verified ? {
        hasTransparency: transparency.hasTransparency,
        hasOpaqueArea: transparency.hasOpaqueArea,
        transparentRatio: transparency.transparentRatio,
        note: transparency.note,
      } : { verified: false, note: transparency.note },
      genParams: iface.kind === 'local' ? undefined : extra,
      source: iface.kind === 'local' ? 'comfyui' : iface.kind === 'gemini' ? 'gemini' : 'cloud',
      interfaceId: iface.id,
      interfaceName: iface.name,
      interfaceKind: iface.kind,
      baseUrl: iface.baseUrl,
      endpoint: out.endpoint || '',
      workflow: out.slot || '',
      referenceIds,
      references,
      usage: out.usage,
      tags: ['mcp'],
      note: '',
    })
    saved.push({
      id: rec.id,
      file: rec.file,
      abs: path.join(root, rec.file),
      width: info.width,
      height: info.height,
      format: info.type,
      bytes: r.bytes.length,
      transparency,
    })
  }

  const lines = [
    `已生成并入库 ${saved.length} 张（接口 ${iface.name}，模型 ${out.model || iface.defaultModel}，密钥来源 ${source || 'n/a'}）`,
    ...saved.map((s, i) => {
      const t = s.transparency
      const tText = t.verified
        ? `透明度：${t.hasTransparency ? `有（透明区 ${(t.transparentRatio * 100).toFixed(1)}%）` : '无（完全不透明）'}`
        : `透明度：未校验（${t.note}）`
      const sizeNote = (args?.size && s.width && `${s.width}x${s.height}` !== String(args.size))
        ? `  ⚠ 尺寸被网关调整：请求 ${args.size}，实际 ${s.width}x${s.height}`
        : ''
      return `${i + 1}. id=${s.id}  实际输出 ${s.width}x${s.height} ${String(s.format).toUpperCase()}  ${s.abs}\n   ${tText}${sizeNote}`
    }),
    refs.length
      ? `输入参考图 ${refs.length} 张（顺序：${refs.map((r) => r.assetId || r.abs).join(' → ')}）：\n` +
        refs.map((r, i) => `  ${i + 1}. ${r.assetId ? `asset:${r.assetId}` : r.abs}  ${r.width}x${r.height} ${String(r.format).toUpperCase()}`).join('\n')
      : '无参考图（文生图通道）',
    mask ? `含遮罩：${mask.width}x${mask.height}（局部编辑）` : '',
    `请求通道：${out.endpoint || '未知'}${out.requestedSize ? `，请求尺寸 ${out.requestedSize}` : ''}`,
    ...(out.warnings?.length ? [`提示：${out.warnings.join('；')}`] : []),
  ].filter(Boolean)

  // 质量反馈：要了透明底但实际不透明 / 参考图模式下透明底不可用
  const wantsTransparent = args?.transparent === true
  if (wantsTransparent && saved.some((s) => s.transparency.verified && !s.transparency.hasTransparency)) {
    lines.push(refs.length
      ? '⚠ 你要了透明底，但实测本渠道「参考图模式」不支持真 alpha：输出不透明（模型会画棋盘格冒充透明）。需要真透明请改用无参考图的文生图。'
      : '⚠ 你要了透明底，但输出检测为完全不透明；该网关这次没有返回真 alpha。')
  }

  return textContent(lines.join('\n'))
}

function reply(msg, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n')
}
function replyError(msg, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code, message } }) + '\n')
}

const rl = createInterface({ input: process.stdin })
// 串行处理：image_generate 是异步长任务，用队列保证应答不会交错、也不会把 Promise 直接序列化成 {}
let queue = Promise.resolve()
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try { msg = JSON.parse(trimmed) } catch { return }
  queue = queue.then(async () => {
    try {
      if (msg.method === 'initialize') {
        reply(msg, {
          protocolVersion: msg.params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: NAME, version: '0.2.0' },
        })
      } else if (msg.method === 'notifications/initialized' || msg.method?.startsWith('notifications/')) {
        // 通知不回
      } else if (msg.method === 'tools/list') {
        reply(msg, { tools: TOOLS })
      } else if (msg.method === 'tools/call') {
        reply(msg, await handleTool(msg.params?.name, msg.params?.arguments))
      } else if (msg.method === 'ping') {
        reply(msg, {})
      } else if (msg.id !== undefined) {
        replyError(msg, -32601, `method not found: ${msg.method}`)
      }
    } catch (err) {
      replyError(msg, -32000, String(err?.message || err))
    }
  })
})
