// Magic Raw Picture MCP server (stdio)
// 独立零依赖脚本：让 Orca 启动的 Agent 通过 MCP 调用生图资产库的只读能力。
// 由 orca-Magic-Raw-Picture 插件的 contributes.mcpServers 以 `npx -y orca-magic-raw-picture-mcp` 启动。
// MCP 协议：JSON-RPC 2.0 over stdio（换行分隔）。

import { createInterface } from 'node:readline'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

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
  const wantId = String(args?.interface || '').trim()
  if (wantId) return list.find((i) => i.id === wantId) || null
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
  for (const p of [path.join(cfgDir, 'key'), path.join(os.homedir(), '.magic-raw-picture-key')]) {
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
        transparent: { type: 'boolean', description: '透明背景（仅云端接口）' },
        quality: { type: 'string', description: 'GPT Image 2.6：auto/low/medium/high/xhigh/max' },
        complexity: { type: 'string', description: 'GPT Image 2.6：low/medium/high' },
        output_format: { type: 'string', description: 'png/jpeg/webp/gif' },
        background: { type: 'string', description: 'auto/opaque/transparent；Gemini 用 AUTO/TRANSPARENT' },
        moderation: { type: 'string', description: 'auto/low' },
        task: { type: 'string', description: 'Gemini NB3 任务：SVG_LAYERING / UPSCALE（拆层靠提示词，不传 task）' },
        imageSize: { type: 'string', description: 'Gemini NB3 档位：1K/2K/4K/8K' },
        aspectRatio: { type: 'string', description: 'Gemini NB3 比例：1:1/3:2/2:3/16:9/9:16/4:3/3:4' },
        thinkingLevel: { type: 'string', description: 'Gemini NB3 思考档位：MINIMAL/LOW/MEDIUM/HIGH' },
      },
      required: ['prompt'],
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
  throw new Error(`未知工具：${name}`)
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
  const { saveAsset } = await import('../src/shared/资产库.js')
  const { sniffImage } = await import('../src/shared/校验.js')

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
    images: [],
    transparent: args?.transparent === true,
    task: args?.task || '',
    imageSize: args?.imageSize || '',
    aspectRatio: args?.aspectRatio || '',
    thinkingLevel: args?.thinkingLevel || '',
    background: args?.background || '',
    extra,
    timeoutMs: Number(process.env.MAGIC_RAW_PICTURE_TIMEOUT_MS) || 300_000,
  })

  const results = Array.isArray(out?.results) ? out.results : []
  if (!results.length) throw new Error('接口没有返回图片（响应里没有可解析的图片数据）')

  const saved = []
  for (const r of results) {
    const isSvg = String(r?.ext || '').toLowerCase() === 'svg'
    const info = isSvg ? { width: 0, height: 0, type: 'svg' } : sniffImage(r.bytes)
    if (!isSvg && !info) throw new Error('接口返回的不是有效图片（PNG/JPEG/WebP/GIF）')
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
      alpha: info.type === 'png' || info.type === 'webp',
      genParams: iface.kind === 'local' ? undefined : extra,
      source: iface.kind === 'local' ? 'comfyui' : iface.kind === 'gemini' ? 'gemini' : 'cloud',
      interfaceId: iface.id,
      interfaceName: iface.name,
      interfaceKind: iface.kind,
      baseUrl: iface.baseUrl,
      endpoint: out.endpoint || '',
      workflow: out.slot || '',
      referenceIds: [],
      references: [],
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
    })
  }

  const lines = [
    `已生成并入库 ${saved.length} 张（接口 ${iface.name}，模型 ${out.model || iface.defaultModel}，密钥来源 ${source || 'n/a'}）`,
    ...saved.map((s, i) => `${i + 1}. id=${s.id}  ${s.width}x${s.height} ${String(s.format).toUpperCase()}  ${s.abs}`),
    ...(out.warnings?.length ? [`提示：${out.warnings.join('；')}`] : []),
  ]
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
