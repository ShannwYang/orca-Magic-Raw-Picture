// The plugin's worker: generation kernel + asset library + settings/secrets adapters.
// Orca starts it on the panel's first plugin.request and transpiles this file when it loads.

import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
const execFileAsync = promisify(execFile)

/**
 * 把文本写进系统剪贴板。
 * macOS 必须用 osascript：worker 沙箱里的 pbcopy 只写进隔离的 pasteboard，桌面读不到；
 * osascript 走 AppleScript 的 System Events，能写进真实桌面剪贴板（实测）。
 * 其它平台用标准命令。
 */
function copyToClipboard(text: string): Promise<void> {
  // AppleScript 字符串转义：反斜杠与双引号
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const tries: Array<{ cmd: string; args: string[]; stdin?: string }> = process.platform === 'darwin'
    ? [
      { cmd: '/usr/bin/osascript', args: ['-e', `set the clipboard to "${esc(text)}"`] },
      { cmd: '/usr/bin/pbcopy', args: [], stdin: text },
    ]
    : process.platform === 'win32'
      ? [{ cmd: 'clip', args: [], stdin: text }]
      : [{ cmd: 'wl-copy', args: [], stdin: text }, { cmd: 'xclip', args: ['-selection', 'clipboard'], stdin: text }]
  return new Promise((resolve, reject) => {
    let i = 0
    const next = (lastErr?: string) => {
      if (i >= tries.length) {
        reject(new Error(`写入剪贴板失败：${lastErr || '无可用命令'}`))
        return
      }
      const t = tries[i++]
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(t.cmd, t.args, { stdio: [t.stdin === undefined ? 'ignore' : 'pipe', 'ignore', 'pipe'] })
      } catch (err: any) {
        next(String(err?.message || err))
        return
      }
      let done = false
      let errText = ''
      const finish = (ok: boolean, err?: string) => {
        if (done) return
        done = true
        if (ok) resolve()
        else next(err)
      }
      child.stderr?.on('data', (d: Buffer) => { errText += d.toString() })
      child.on('error', (e) => finish(false, e.message))
      child.on('close', (code) => finish(code === 0, errText || `${t.cmd} 退出码 ${code}`))
      if (t.stdin !== undefined) child.stdin.end(t.stdin, 'utf8')
    }
    next()
  })
}


import { checkKey, sniffImage, modelsInclude, pickImageModels } from './shared/校验.js'
import { ensureLibrary, saveAsset, findAsset, cacheReference, insideLibrary, scanAssets, filterAssets, annotateAsset, deleteAsset, FILE_MB_LIMIT, pendingMove as sharedPendingMove } from './shared/资产库.js'
import {
  resolveLibraryRoot, validateLibraryRoot, writeLocator, clearLocator, libraryRoot as sharedLibraryRoot,
  locatorPath, readLocator, INTERFACE_KINDS,
  KIND_LABEL,
} from './shared/配置.js'
import { resolveApiKey, saveKey, clearStoredKey, keyMask, hasStoredKey, envKeyFor, readSettings, writeSettings, upsertInterface, removeInterface, setDefaultInterface, resolveInterface, describeInterfaces, pureJson } from './store.js'
import { generateWithInterface, describeRoute } from './shared/统一生成.js'
import { failureReport, fetchModels, validateSize, mimeForName, optionalGenerateParams, MAX_REFERENCES, MAX_COUNT } from './shared/生成.js'
import { describeModels as sharedDescribeModels } from './shared/模型.js'
import { comfyStats, comfyModels, COMFY_ASPECTS } from './shared/ComfyUI.js'
import { describeTemplate, SLOTS, SLOT_LABEL } from './shared/工作流.js'

import type { AnyOrca } from './types'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// worker.ts is at src/, so the plugin root is one level up
const PLUGIN_ROOT = path.resolve(HERE, '..')
const REF_MAX_BYTES = 20 * 1024 * 1024
const TASK_LABEL: Record<string, string> = {
  SVG_LAYERING: '分层 SVG', UPSCALE: '放大', MASK_EDIT: '遮罩重绘',
}
// 缩略图缓存：Orca 的 Image 组件只认插件目录内的文件，故把小图落在这里。
// 注意：必须用 dev load 方式运行插件，不能用 orca plugin install——
// 安装态副本会做 contentHash 校验，运行时往 rootDir 写文件会让下次重启 Orca 校验失败。
const THUMB_DIR = path.join(PLUGIN_ROOT, '缩略图缓存')

// ---- 资产库根目录：环境变量 > 自定义路径（location.json，与旧扩展共用）> 用户主目录默认 ----
function libRoot(): string {
  return sharedLibraryRoot()
}

async function resolveKey(orca: AnyOrca, iface: any) {
  const resolved = await resolveApiKey(orca, iface)
  if (iface.kind === 'cloud' || iface.kind === 'gemini') {
    if (!resolved.key) throw new Error(failureReport('配置', resolved.error || '密钥未配置'))
    const verdict = checkKey(resolved.key)
    if (!verdict.ok) throw new Error(failureReport('配置', verdict.error))
  }
  return resolved
}

async function assertModelAvailable(opts: { iface: any; apiKey: string; model: string; images?: unknown[] }) {
  const { iface, apiKey, model, images = [] } = opts
  if (iface.kind === 'local') return { warning: '' }
  if (iface.kind === 'gemini') return { warning: '' } // Gemini 原生清单协议不同，预检交给请求本身反馈
  let payload
  const { modelCatalogUrl } = await import('./shared/统一生成.js')
  const catalogUrl = modelCatalogUrl(iface, images)
  try {
    payload = await fetchModels({ baseUrl: iface.baseUrl, apiKey, url: catalogUrl })
  } catch (err: any) {
    return { warning: `${err?.message || err}，跳过预检直接尝试生成` }
  }
  if (!modelsInclude(payload, model)) {
    const alternatives = pickImageModels(payload)
    throw new Error(failureReport(
      '预检',
      `模型「${model}」不在役` +
      (alternatives.length ? `；可用图像模型：${alternatives.join('、')}` : '；清单里没有可用图像模型'),
    ))
  }
  return { warning: '' }
}

// ---- 参考图解析：本地路径 / asset:<id> ----

function readReference(root: string, raw: string) {
  const token = String(raw || '').trim()
  if (!token) throw new Error('参考图为空字符串')

  if (token.startsWith('asset:')) {
    const id = token.slice(6)
    const rec = findAsset(root, id)
    if (!rec) throw new Error(`参考图资产不存在：${id}`)
    const abs = insideLibrary(root, rec.file)
    if (!abs) throw new Error('参考图路径越界')
    const bytes = fs.readFileSync(abs)
    return { bytes, name: path.basename(rec.file), mime: mimeForName(rec.file), assetId: rec.id }
  }

  const abs = path.isAbsolute(token) ? token : path.resolve(token)
  let st
  try {
    st = fs.statSync(abs)
  } catch {
    throw new Error(`参考图不存在：${token}`)
  }
  if (!st.isFile()) throw new Error(`参考图不是文件：${token}`)
  if (st.size > REF_MAX_BYTES) throw new Error(`参考图过大（${(st.size / 1048576).toFixed(1)}MB，上限 20MB）：${token}`)
  const bytes = fs.readFileSync(abs)
  const name = path.basename(abs)
  if (!sniffImage(bytes)) throw new Error(`参考图不是有效 PNG/JPEG/WebP/GIF：${token}`)
  return { bytes, name, mime: mimeForName(name), localPath: abs }
}

function referenceRecord(root: string, ref: any) {
  if (ref.assetId) return { kind: 'asset', id: ref.assetId, name: ref.name }
  const file = cacheReference(root, ref.bytes, ref.name)
  return { kind: 'path', path: ref.localPath, file, name: ref.name }
}

function summarizeUsage(usage: any): string {
  if (!usage || typeof usage !== 'object') return ''
  // 兼容两套口径：OpenAI images（total_tokens）与 Gemini（totalTokenCount / candidatesTokenCount）
  const total = usage.total_tokens ?? usage.totalTokenCount ?? usage.candidatesTokenCount
  const img = usage.output_tokens_details?.image_tokens ?? usage.completion_tokens_details?.image_tokens
  if (!Number.isFinite(total) && !Number.isFinite(img)) return ''
  const parts: string[] = []
  if (Number.isFinite(total)) parts.push(`${total} tokens`)
  if (Number.isFinite(img)) parts.push(`其中图片 ${img}`)
  return parts.join('，')
}

async function prepare(orca: AnyOrca, opts: { interfaceId?: string; model?: string } = {}) {
  const settings = await readSettings(orca)
  const wanted = typeof opts.interfaceId === 'string' ? opts.interfaceId.trim() : ''
  const picked = resolveInterface(settings, wanted)
  if (!picked.interface) {
    const list = describeInterfaces(settings)
    throw new Error(failureReport(
      '配置',
      picked.error +
      (list.length ? `；现有接口：${list.map((it: any) => `${it.name}(${it.id}·${it.kindLabel})`).join('、')}` : ''),
    ))
  }
  const iface: any = picked.interface
  const resolved = await resolveKey(orca, iface)
  const model = typeof opts.model === 'string' && opts.model.trim() ? opts.model.trim() : (iface.defaultModel || '')
  return { settings, iface, resolved, model }
}

async function runGenerate(orca: AnyOrca, input: any, post: (stage: string) => void, slot = '') {
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
  if (!prompt) throw new Error('prompt 不能为空')

  const prepared = await prepare(orca, { interfaceId: input.interface, model: input.model })
  const { settings, iface, resolved, model } = prepared
  if ((iface.kind === 'cloud' || iface.kind === 'gemini') && !model) {
    throw new Error(failureReport('配置', `接口「${iface.name}」没有默认模型：请在面板里设定，或调用时传 model`))
  }

  const size = validateSize(input.size || settings.defaultSize, settings.defaultSize)
  const count = iface.kind === 'local'
    ? 1
    : Math.min(MAX_COUNT, Math.max(1, Math.round(Number(input.count) || settings.defaultCount || 1)))
  const transparent = input.transparent === true
  // 2.6 可选参数：quality/complexity/background/moderation/output_format 等
  const extra = optionalGenerateParams(input)

  const inputImages: string[] = Array.isArray(input.images) ? input.images.filter((s: unknown): s is string => typeof s === 'string' && !!s.trim()) : []
  if (inputImages.length > MAX_REFERENCES) throw new Error(`参考图最多 ${MAX_REFERENCES} 张（收到 ${inputImages.length} 张）`)
  if (slot === 'i2i' && !inputImages.length) throw new Error('图生图需要至少 1 张参考图')
  if (iface.kind === 'local' && slot === 't2i' && inputImages.length) throw new Error('文生图不接受参考图；要带参考图请走图生图')

  let refs: any[] = []
  if (inputImages.length) {
    post(`读取参考图（${inputImages.length} 张）…`)
    refs = inputImages.map((raw) => readReference(libRoot(), raw))
  }

  // Gemini 原生：给图片打角色（底图 / 遮罩 / 普通参考图），供遮罩重绘与放大使用。
  if (iface.kind === 'gemini') {
    const baseTok = typeof input.baseImage === 'string' ? input.baseImage.trim() : ''
    const maskTok = typeof input.maskImage === 'string' ? input.maskImage.trim() : ''
    if (baseTok) {
      const base = readReference(libRoot(), baseTok)
      base.role = 'base'
      refs.push(base)
    }
    if (maskTok) {
      const mask = readReference(libRoot(), maskTok)
      mask.role = 'mask'
      refs.push(mask)
    }
  }

  if (iface.kind === 'cloud') post('核验模型…')
  else if (iface.kind === 'gemini') post(`Gemini 原生：${model || iface.defaultModel}`)
  else post(`本地工作流：${iface.baseUrl}`)
  const pre = await assertModelAvailable({ iface, apiKey: resolved.key, model, images: refs })

  let out: any
  try {
    out = await generateWithInterface({
      iface,
      apiKey: resolved.key,
      extRoot: PLUGIN_ROOT,
      prompt,
      size,
      count,
      images: refs,
      transparent,
      model,
      slot,
      extra,
      // Gemini 原生专属参数
      task: input.task,
      imageSize: input.imageSize,
      aspectRatio: input.aspectRatio,
      background: input.background,
      thinkingLevel: input.thinkingLevel,
      injectLayerHint: input.injectLayerHint === true,
      // 超时跟随面板设置；此前没传，底层一直用 300s 默认值，长任务（2K/4K 拆层）必被误杀
      timeoutMs: settings.timeoutMs,
    }, async (status: string) => post(status))
  } catch (err: any) {
    throw new Error(failureReport(slot === 'video' ? '视频' : '生成', String(err?.message || err)))
  }

  post('验证图片并入库…')
  const libPaths = ensureLibrary(libRoot())
  const refRecords = refs.map((r) => referenceRecord(libRoot(), r))
  const saved: any[] = []
  for (const [i, result] of (out.results as any[]).entries()) {
    const isSvg = result.mime === 'image/svg+xml' || /^\s*(<\?xml|[\s\n]*<svg)/.test(String(Buffer.from(result.bytes).slice(0, 256).toString('utf8')))
    const info = isSvg ? { type: 'svg', width: 0, height: 0 } : sniffImage(result.bytes)
    if (!info) {
      fs.mkdirSync(libPaths.runtime, { recursive: true })
      const dump = path.join(libPaths.runtime, `无效响应-${Date.now()}-${i}.bin`)
      fs.writeFileSync(dump, result.bytes)
      throw new Error(failureReport('验证', `第 ${i + 1} 张不是有效 PNG/JPEG/WebP/GIF/SVG（原字节已留存 ${dump}）`))
    }
    // SVG 走 .svg 扩展名：saveAsset 按魔数判扩展，这里用 forceExt 覆盖。
    const genParams = iface.kind === 'gemini'
      ? { task: out.task, imageSize: out.imageSize, aspectRatio: input.aspectRatio, background: input.background, thinkingLevel: input.thinkingLevel }
      : extra
    const record = saveAsset(libRoot(), result.bytes, {
      ...(isSvg ? { forceExt: '.svg' } : {}),
      sessionId: null,
      sessionTitle: null,
      projectDirectory: null,
      prompt: out.prompt,
      model: out.model,
      apiSize: out.requestedSize,
      requestedSize: out.requestedSize,
      width: info.width,
      height: info.height,
      format: info.type,
      alpha: info.type === 'png' || (info.type === 'webp' && transparent),
      genParams: (iface.kind === 'cloud' || iface.kind === 'gemini') ? genParams : undefined,
      layerIndex: iface.kind === 'gemini' && out.task === 'SVG_LAYERING' ? i : undefined,
      source: iface.kind === 'local' ? 'comfyui' : iface.kind === 'gemini' ? 'gemini' : 'cloud',
      texts: out.texts && out.texts.length ? out.texts : undefined,
      interfaceId: iface.id,
      interfaceName: iface.name,
      interfaceKind: iface.kind,
      baseUrl: iface.baseUrl,
      endpoint: out.endpoint,
      workflow: out.slot || '',
      referenceIds: refRecords.filter((r) => r.kind === 'asset').map((r) => r.id),
      references: refRecords,
      usage: out.usage,
      tags: Array.isArray(input.tags) ? input.tags : [],
      note: typeof input.note === 'string' ? input.note : '',
    })
    saved.push({ record, info })
  }

  const warnings = [resolved.warning, pre.warning, ...out.warnings].filter(Boolean) as string[]
  const where = iface.kind === 'local' ? `本地 ComfyUI · ${(SLOT_LABEL as any)[out.slot] || out.slot}`
    : iface.kind === 'gemini' ? `Gemini 原生 ${iface.baseUrl}` : `云端 ${iface.baseUrl}`
  const taskLabel = (TASK_LABEL as any)[out.task || ''] || out.task
  const lines = [
    saved.length === 1
      ? `已生成并入库：${path.join(libRoot(), saved[0].record.file)}`
      : `已生成 ${saved.length} 张并入库（图层/多图）：`,
    ...(saved.length === 1 ? [] : saved.map((s, i) => `  ${i + 1}${taskLabel ? ` [${taskLabel}]` : ''}. ${path.join(libRoot(), s.record.file)}`)),
    `接口 ${iface.name}（${(KIND_LABEL as any)[iface.kind] || iface.kind}，${where}）`,
    `模型 ${out.model || model}，请求尺寸 ${out.requestedSize}` +
      `，实际 ${saved[0].info.width}x${saved[0].info.height}` +
      (saved.length > 1 ? '（首张）' : '') +
      (taskLabel ? `，任务 ${taskLabel}` : ''),
    refRecords.length ? `参考图 ${refRecords.length} 张：${refRecords.map((r) => r.name).join('、')}` : '',
    summarizeUsage(out.usage) ? `用量：${summarizeUsage(out.usage)}` : '',
    `资产 id：${saved.map((s) => s.record.id).join('、')}`,
    warnings.length ? `提示：${warnings.join('；')}` : '',
  ]
  return {
    lines: lines.filter(Boolean).join('\n'),
    assets: saved.map((s) => ({
      id: s.record.id,
      file: s.record.file,
      width: s.info.width,
      height: s.info.height,
      format: s.info.type,
    })),
  }
}

// ---- 图片字节 → 面板（base64，受 1 MiB 应答上限约束，面板缩略图用小图）----

function readAssetBytes(root: string, rec: any): { ok: true; bytes: Buffer } | { ok: false; error: string } {
  const abs = insideLibrary(root, rec.file)
  if (!abs) return { ok: false, error: '路径越界' }
  try {
    return { ok: true, bytes: fs.readFileSync(abs) }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) }
  }
}

// ---- 生成任务注册表：进度可补拉（对齐原 service GET /generate/:id）----

const jobs = new Map<string, any>()
const JOB_KEEP = 30

function pruneJobs(): void {
  const list = [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt)
  for (const j of list.slice(JOB_KEEP)) jobs.delete(j.id)
}

export default function activate(orca: AnyOrca) {
  /**
   * 面板请求统一包装：应答必须是纯 JSON（undefined 字段会让 Orca 拒绝：
   * "answered with a non-JSON value"），这里统一剥掉 undefined 再回。
   */
  const handle = (name: string, fn: (input: any, ctx?: any) => unknown) => {
    orca.panels.handle(name, async (input: any, ctx: any) => pureJson(await fn(input, ctx)))
  }

  // ---- 资产 ----
  handle('assets.list', async (input: any) => {
    const root = libRoot()
    const { assets: all, warnings: scanWarnings } = scanAssets(root)
    const filtered = filterAssets(all, {
      q: typeof input?.q === 'string' ? input.q : '',
      tag: typeof input?.tag === 'string' ? input.tag : '',
      sessionId: input?.sessionOnly ? '__none__' : undefined, // worker 侧无会话概念，sessionOnly 视图先空
    })
    const tags = [...new Set(all.flatMap((a: any) => a.tags || []))].sort()
    // 列表只带记录，不带图；面板要图再取 thumbnails
    return {
      assets: filtered.map((a: any) => ({
        id: a.id, file: a.file, prompt: a.prompt, model: a.model,
        width: a.width, height: a.height, format: a.format, alpha: a.alpha,
        bytes: a.bytes, createdAt: a.createdAt, tags: a.tags, note: a.note,
        referenceCount: Array.isArray(a.references) ? a.references.length : 0,
        interfaceName: a.interfaceName, interfaceKind: a.interfaceKind,
      })),
      total: all.length,
      tags,
      root,
    }
  })

  handle('assets.thumbnail', async (input: any) => {
    const rec = findAsset(libRoot(), String(input?.id || ''))
    if (!rec) throw new Error(`资产不存在：${input?.id}`)
    const abs = insideLibrary(libRoot(), rec.file)
    if (!abs || !fs.existsSync(abs)) throw new Error('原图文件不存在')
    // 缩略图文件名按资产 id + 原图修改时间，原图变了会自动重生成。
    const stat = fs.statSync(abs)
    const ext = rec.format === 'png' ? 'png' : rec.format === 'webp' ? 'webp' : rec.format === 'gif' ? 'gif' : 'jpg'
    const thumbName = `${String(rec.id).replace(/[^\w-]/g, '_')}-${stat.mtimeMs}.${ext}`
    const thumbAbs = path.join(THUMB_DIR, thumbName)
    try {
      if (!fs.existsSync(thumbAbs)) {
        fs.mkdirSync(THUMB_DIR, { recursive: true })
        const tmp = thumbAbs + '.tmp'
        // macOS 自带 sips：等比例缩到宽/高最多 320px，不依赖任何第三方库。
        await execFileAsync('/usr/bin/sips', ['-s', 'format', ext === 'jpg' ? 'jpeg' : ext, '-Z', '320', abs, '--out', tmp], { timeout: 15_000 })
        fs.renameSync(tmp, thumbAbs)
      }
      // Image 组件只认插件目录内的文件：返回插件根目录下的相对路径。
      const rel = path.relative(PLUGIN_ROOT, thumbAbs).split(path.sep).join('/')
      const size = fs.statSync(thumbAbs).size
      return { src: rel, bytes: size, tooLarge: false }
    } catch (err: any) {
      return { tooLarge: true, bytes: rec.bytes, error: String(err?.message || err) }
    }
  })

  handle('assets.reveal', async (input: any) => {
    const rec = findAsset(libRoot(), String(input?.id || ''))
    if (!rec) throw new Error(`资产不存在：${input?.id}`)
    const abs = insideLibrary(libRoot(), rec.file)
    if (!abs || !fs.existsSync(abs)) throw new Error(`文件不存在：${abs || rec.file}`)
    if (process.platform !== 'darwin') throw new Error('Finder 定位仅支持 macOS')
    // open -R 在 Finder 中选中并显示该文件所在位置
    await execFileAsync('/usr/bin/open', ['-R', abs], { timeout: 10_000 })
    return { ok: true as const, file: abs }
  })

  handle('assets.copyPath', async (input: any) => {
    const rec = findAsset(libRoot(), String(input?.id || ''))
    if (!rec) throw new Error(`资产不存在：${input?.id}`)
    const abs = insideLibrary(libRoot(), rec.file)
    if (!abs || !fs.existsSync(abs)) throw new Error(`文件不存在：${abs || rec.file}`)
    await copyToClipboard(abs)
    return { ok: true as const, file: abs }
  })

  handle('assets.open', async (input: any) => {
    const rec = findAsset(libRoot(), String(input?.id || ''))
    if (!rec) throw new Error(`资产不存在：${input?.id}（收到 ${JSON.stringify(input)}）`)
    const abs = insideLibrary(libRoot(), rec.file)
    if (!abs || !fs.existsSync(abs)) throw new Error(`原图文件不存在：${abs || rec.file}`)
    if (process.platform !== 'darwin') throw new Error('打开预览仅支持 macOS')
    let lastErr = ''
    // 系统默认应用打开（通常是"预览"），会激活窗口；-a Preview 有时只后台启动不抢焦点。
    try {
      await execFileAsync('/usr/bin/open', [abs], { timeout: 10_000 })
      return { ok: true as const, file: abs }
    } catch (err: any) {
      lastErr = String(err?.message || err)
    }
    try {
      await execFileAsync('/usr/bin/open', ['-a', 'Preview', abs], { timeout: 10_000 })
      return { ok: true as const, file: abs, via: 'Preview', warning: lastErr }
    } catch (err: any) {
      throw new Error(`打开失败（默认应用：${lastErr}；Preview：${String(err?.message || err)}）`)
    }
  })

  handle('assets.annotate', async (input: any) => {
    const rec = annotateAsset(libRoot(), String(input?.id || ''), {
      tags: Array.isArray(input?.tags) ? input.tags : [],
      note: typeof input?.note === 'string' ? input.note : '',
    })
    orca.panels.post('assets.changed', { id: rec.id })
    return { ok: true as const }
  })

  handle('assets.delete', async (input: any) => {
    deleteAsset(libRoot(), String(input?.id || ''))
    orca.panels.post('assets.changed', { id: String(input?.id || '') })
    return { ok: true as const }
  })

  // ---- 设置：接口（富配置视图，对齐原 service configView）----
  handle('settings.get', async () => {
    const settings = await readSettings(orca)
    const list = describeInterfaces(settings)
    const library = resolveLibraryRoot()
    const interfaces = []
    for (const it of list) {
      const iface: any = settings.interfaces.find((x: any) => x.id === it.id) || it
      const ready = await hasStoredKey(orca, iface.id)
      const mask = ready ? await keyMask(orca, iface.id) : ''
      const envName = envKeyFor(iface.id)
      const hasEnv = Boolean(process.env[envName])
      interfaces.push({
        ...it,
        comfy: iface.kind === 'local' ? iface.comfy : undefined,
        templates: iface.kind === 'local'
          ? SLOTS.map((slot) => describeTemplate(PLUGIN_ROOT, slot, iface.comfy?.workflows?.[slot]))
          : [],
        key: {
          hasKey: iface.kind === 'local' ? (ready || hasEnv) : (ready || hasEnv),
          masked: mask,
          source: ready ? 'secrets' : (hasEnv ? 'env' : 'none'),
          stored: ready,
          envName,
          error: iface.kind === 'cloud' && !ready && !hasEnv ? '未配置密钥' : '',
        },
      })
    }
    return pureJson({
      interfaces,
      defaultInterface: settings.defaultInterface,
      defaultSize: settings.defaultSize,
      defaultCount: settings.defaultCount,
      timeoutMs: settings.timeoutMs,
      kinds: INTERFACE_KINDS.map((k) => ({ value: k, label: (KIND_LABEL as any)[k] || k })),
      comfyAspects: COMFY_ASPECTS.map((a) => ({ label: a.label, value: a.value })),
      workflowSlots: SLOTS.map((s) => ({ value: s, label: (SLOT_LABEL as any)[s] || s })),
      library: {
        root: library.root,
        source: library.source,
        custom: library.custom,
        envRoot: library.envRoot,
        defaultRoot: library.defaultRoot,
        locatorPath: locatorPath(),
        updatedAt: library.updatedAt,
        locked: library.source === 'env',
        pendingMove: sharedPendingMove(library.root),
      },
      libraryRoot: library.root,
    })
  })

  handle('settings.saveInterface', async (input: any) => {
    const saved = await upsertInterface(orca, input?.iface || {})
    // 行内密钥：新建接口时 id 由 worker 生成，从保存结果里按名字/back-reference 找回 id。
    if (typeof input?.apiKey === 'string' && input.apiKey.trim()) {
      let id = String((input.iface as any)?.id || '').trim()
      if (!id) {
        const wanted = String((input.iface as any)?.name || '').trim()
        const found = (saved?.interfaces || []).find((it: any) => it.name === wanted)
        id = found?.id || ''
      }
      if (id) await saveKey(orca, id, input.apiKey.trim())
    }
    orca.panels.post('settings.changed', {})
    return { settings: saved }
  })

  handle('settings.removeInterface', async (input: any) => {
    const saved = await removeInterface(orca, String(input?.id || ''))
    orca.panels.post('settings.changed', {})
    return { settings: saved }
  })

  handle('settings.setDefault', async (input: any) => {
    const saved = await setDefaultInterface(orca, String(input?.id || ''))
    orca.panels.post('settings.changed', {})
    return { settings: saved }
  })

  handle('settings.saveDefaults', async (input: any) => {
    const patch: Record<string, unknown> = {}
    for (const k of ['defaultSize', 'defaultCount', 'timeoutMs']) {
      if (input?.[k] !== undefined) patch[k] = input[k]
    }
    const saved = Object.keys(patch).length ? await writeSettings(orca, patch) : await readSettings(orca)
    orca.panels.post('settings.changed', {})
    return { settings: saved }
  })

  // ---- 密钥 ----
  handle('key.save', async (input: any) => {
    const id = String(input?.interfaceId || '')
    if (!id) throw new Error('缺少接口 id')
    const plain = String(input?.key || '')
    if (!plain.trim()) throw new Error('密钥为空')
    await saveKey(orca, id, plain.trim())
    return { mask: await keyMask(orca, id) }
  })

  handle('key.clear', async (input: any) => {
    await clearStoredKey(orca, String(input?.interfaceId || ''))
    return { ok: true as const }
  })

  // ---- 模型（分组视图，对齐原 GET /models）----
  handle('models.pull', async (input: any) => {
    const { settings, iface, resolved } = await prepare(orca, { interfaceId: String(input?.interfaceId || '') })
    const manual: string[] = Array.isArray(iface.models) ? iface.models : []
    if (iface.kind === 'local') {
      try {
        const m = await comfyModels(iface.baseUrl)
        return {
          ok: true as const,
          kind: 'local' as const,
          interfaceId: iface.id,
          manual,
          defaultModel: iface.defaultModel,
          local: m,
          models: [
            ...m.unets.map((x: string) => ({ id: x, known: true, group: '扩散模型', note: '来自 ComfyUI object_info' })),
            ...m.loras.map((x: string) => ({ id: x, known: false, group: 'LoRA', note: '' })),
            ...m.clips.map((x: string) => ({ id: x, known: false, group: '文本编码器', note: '' })),
            ...m.vaes.map((x: string) => ({ id: x, known: false, group: 'VAE', note: '' })),
          ],
          templates: SLOTS.map((slot) => describeTemplate(PLUGIN_ROOT, slot, iface.comfy?.workflows?.[slot])),
        }
      } catch (err: any) {
        return {
          ok: false as const,
          kind: 'local' as const,
          error: String(err?.message || err),
          interfaceId: iface.id,
          manual,
          defaultModel: iface.defaultModel,
          models: manual.map((x) => ({ id: x, known: true, note: '手动填写' })),
          templates: SLOTS.map((slot) => describeTemplate(PLUGIN_ROOT, slot, iface.comfy?.workflows?.[slot])),
        }
      }
    }
    if (iface.kind === 'gemini') {
      // Gemini 原生清单是 /v1beta/models（x-goog-api-key），与 OpenAI /v1/models 不同；
      // 这里直接给出 NB3 系列固定清单，不浪费一次请求，也不依赖网关是否开放清单端点。
      const known = ['gemini-nano-banana-3', 'gemini-nano-banana-2.1', 'gemini-3-pro-image']
      const list = [...new Set([...known, ...manual])].map((id: string) => ({
        id,
        known: known.includes(id),
        note: id === 'gemini-nano-banana-3' ? '旗舰：8K / 拆层 / SVG / 遮罩 / 透明底' : 'Gemini 图像模型',
      }))
      return {
        ok: true as const,
        kind: 'gemini' as const,
        interfaceId: iface.id,
        defaultModel: iface.defaultModel,
        manual,
        total: list.length,
        models: list,
      }
    }
    if (!resolved.key) {
      return {
        ok: false as const,
        kind: 'cloud' as const,
        error: '没有可用密钥',
        interfaceId: iface.id,
        defaultModel: iface.defaultModel,
        manual,
        models: manual.map((x) => ({ id: x, known: true, note: '手动填写' })),
      }
    }
    try {
      const payload = await fetchModels({ baseUrl: iface.baseUrl, apiKey: resolved.key, url: '' })
      const fetched = sharedDescribeModels(payload)
      const byId = new Map(fetched.map((m: any) => [m.id, m]))
      for (const x of manual) if (!byId.has(x)) byId.set(x, { id: x, known: true, note: '手动填写' })
      return {
        ok: true as const,
        kind: 'cloud' as const,
        interfaceId: iface.id,
        defaultModel: iface.defaultModel,
        manual,
        total: Array.isArray(payload?.data) ? payload.data.length : 0,
        models: [...byId.values()],
      }
    } catch (err: any) {
      return {
        ok: false as const,
        kind: 'cloud' as const,
        error: String(err?.message || err),
        interfaceId: iface.id,
        defaultModel: iface.defaultModel,
        manual,
        models: manual.map((x) => ({ id: x, known: true, note: '手动填写' })),
      }
    }
  })

  handle('comfy.probe', async (input: any) => {
    const id = String(input?.interfaceId || '')
    const settings = await readSettings(orca)
    const iface = (settings.interfaces || []).find((it: any) => it.id === id)
    if (!iface || iface.kind !== 'local') throw new Error('不是本地 ComfyUI 接口')
    const stats = await comfyStats(iface.baseUrl)
    return stats
  })

  // ---- 资产库位置 ----
  handle('library.validate', async (input: any) => {
    const result = validateLibraryRoot(String(input?.root || ''))
    return result
  })

  handle('library.move', async (input: any) => {
    const target = String(input?.root || '')
    const verdict = validateLibraryRoot(target)
    if (!verdict.ok) throw new Error(verdict.error)
    const { moveLibrary } = await import('./shared/资产库.js')
    const result = await moveLibrary(libRoot(), target, {})
    writeLocator(target)
    orca.panels.post('settings.changed', {})
    return result
  })

  handle('library.switchOnly', async (input: any) => {
    const target = String(input?.root || '')
    const verdict = validateLibraryRoot(target)
    if (!verdict.ok) throw new Error(verdict.error)
    writeLocator(target)
    orca.panels.post('settings.changed', {})
    return { root: target }
  })

  handle('library.reset', async () => {
    clearLocator()
    orca.panels.post('settings.changed', {})
    return { root: libRoot() }
  })

  // ---- 生成（面板「创作」）----
  handle('generate.start', async (input: any, _ctx?: unknown) => {
    const crypto = await import('node:crypto')
    const job = {
      id: crypto.randomBytes(6).toString('hex'),
      status: 'running' as 'running' | 'done' | 'failed',
      phase: '排队',
      pct: 0,
      startedAt: Date.now(),
      prompt: typeof input?.prompt === 'string' ? input.prompt.trim() : '',
      interfaceId: '',
      error: '',
      result: null as any,
    }
    jobs.set(job.id, job)
    pruneJobs()
    // 后台跑，进度用事件推；请求立即返回 jobId（对齐原 service 202 语义）
    void (async () => {
      try {
        const step = (phase: string, pct: number) => {
          job.phase = phase
          job.pct = pct
          orca.panels.post('generate.progress', { id: job.id, phase, pct })
        }
        step('准备…', 5)
        const r = await runGenerate(orca, input, (stage) => step(stage, Math.max(job.pct, 45)), input?.slot === 'i2i' ? 'i2i' : '')
        job.status = 'done'
        job.pct = 100
        job.phase = '完成'
        job.result = r
        orca.panels.post('generate.done', { id: job.id, result: r })
      } catch (err: any) {
        job.status = 'failed'
        job.error = String(err?.message || err)
        orca.panels.post('generate.failed', { id: job.id, error: job.error })
      }
    })()
    return { id: job.id }
  })

  // 任务补拉：面板错过事件时轮询（对齐原 GET /generate/:id）
  handle('generate.get', async (input: any) => {
    const job = jobs.get(String(input?.id || ''))
    if (!job) throw new Error('任务不存在或已过期')
    return job
  })

  handle('assets.exportFile', async (input: any) => {
    // 导出由面板经 files.saveAs 完成（需要用户手势）；这里只回字节
    const rec = findAsset(libRoot(), String(input?.id || ''))
    if (!rec) throw new Error(`资产不存在：${input?.id}`)
    const read = readAssetBytes(libRoot(), rec)
    if (!read.ok) throw new Error(read.error)
    // 1 MiB 应答上限：超过就拒绝，提示用文件路径
    if (read.bytes.length > 900_000) {
      const abs = insideLibrary(libRoot(), rec.file)
      return { tooLarge: true as const, path: abs || rec.file, bytes: rec.bytes }
    }
    return { data: read.bytes.toString('base64'), name: path.basename(rec.file), mime: mimeForName(rec.file) }
  })
}
