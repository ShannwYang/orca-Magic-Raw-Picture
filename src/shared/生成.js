// 共享纯逻辑：生图内核（对话工具与扩展服务共用的唯一实现）。
//
// 这些写法来自实际网关的行为约定：
//   - response_format=b64_json 可能被忽略，返回的是图片 URL → URL 下载是主路径
//   - size 不严格校验、可能半透传 → 只做形态校验，实际尺寸由调用方入库时对照
//   - 错误响应 body 常为空 → 只能按状态码映射
//   - 透明背景只在文生图可用 → 参考图模式下不传该参数，只给提示
//   - n>1 可用 → 一次请求多张
// 单次请求纪律：不重试、不循环；失败就把原因抛出去。

export const SIZE_PRESETS = [
  { label: '1:1', size: '1024x1024' },
  { label: '2:3', size: '1024x1536' },
  { label: '3:2', size: '1536x1024' },
  { label: '3:4', size: '1152x1536' },
  { label: '4:3', size: '1536x1152' },
  { label: '16:9', size: '1536x864' },
  { label: '9:16', size: '864x1536' },
  { label: '21:9', size: '1792x768' },
]

// GPT Image 2.6 系列：基准分辨率（长边）与宽高比 → 具体像素。
// 约束（各家网关口径一致）：两边 16 的倍数、长边 ≤ 3840、比例 ≤ 3:1、
// 总像素 655360~8294400。sizeFromTierRatio 直接算出合规尺寸。
export const SIZE_TIERS = [
  { value: '1K', label: '1K', longEdge: 1280 },
  { value: '2K', label: '2K', longEdge: 2560 },
  { value: '4K', label: '4K', longEdge: 3840 },
]
export const SIZE_RATIOS = [
  { value: '1:1', label: '1:1', r: 1 },
  { value: '3:2', label: '3:2', r: 3 / 2 },
  { value: '2:3', label: '2:3', r: 2 / 3 },
  { value: '16:9', label: '16:9', r: 16 / 9 },
  { value: '9:16', label: '9:16', r: 9 / 16 },
  { value: '4:3', label: '4:3', r: 4 / 3 },
  { value: '3:4', label: '3:4', r: 3 / 4 },
  { value: '21:9', label: '21:9', r: 21 / 9 },
]
const PX_MIN = 655360
const PX_MAX = 8294400
const snap16 = (n) => Math.max(16, Math.round(Number(n) / 16) * 16)

/** 基准档位 + 比例 → 合规的 WxH；不合法输入返回空串。 */
export function sizeFromTierRatio(tier, ratio) {
  const t = SIZE_TIERS.find((x) => x.value === String(tier || '').toUpperCase())
  const a = SIZE_RATIOS.find((x) => x.value === String(ratio || '').trim())
  if (!t || !a) return ''
  const baseW = snap16(t.longEdge)
  const baseH = snap16(baseW / a.r)
  const pixels0 = baseW * baseH
  // snap 到 16 的倍数后可能轻微越过像素上下限；循环收敛到合规区间（最多 4 轮）。
  let factor = pixels0 > PX_MAX ? Math.sqrt(PX_MAX / pixels0)
    : pixels0 < PX_MIN ? Math.sqrt(PX_MIN / pixels0) : 1
  let w = baseW, h = baseH
  for (let i = 0; i < 4; i++) {
    w = snap16(baseW * factor)
    h = snap16(baseH * factor)
    const p = w * h
    if (p <= PX_MAX && p >= PX_MIN) break
    factor *= p > PX_MAX ? Math.sqrt(PX_MAX / p) : Math.sqrt(PX_MIN / p)
  }
  if (w < 256 || h < 256 || w > 4096 || h > 4096) return ''
  if (w * h > PX_MAX || w * h < PX_MIN) return ''
  return `${w}x${h}`
}

// 2.6 系列的可选生成参数白名单。空值一律不进请求体，老网关行为不变。
export const QUALITY_VALUES = ['auto', 'low', 'medium', 'high', 'xhigh', 'max']
export const COMPLEXITY_VALUES = ['low', 'medium', 'high']
export const BACKGROUND_VALUES = ['auto', 'opaque', 'transparent']
export const MODERATION_VALUES = ['auto', 'low']
export const OUTPUT_FORMAT_VALUES = ['png', 'jpeg', 'webp', 'gif'] // svg 是矢量文本，资产库暂不入库
export const RESPONSE_FORMAT_VALUES = ['url', 'b64_json']

function pickValue(raw, allowed) {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return allowed.includes(v) ? v : ''
}

/** 从任意输入里挑出合法的 2.6 可选参数；没有的就留空（不发送）。 */
export function optionalGenerateParams(input = {}) {
  const out = {
    quality: pickValue(input.quality, QUALITY_VALUES),
    complexity: pickValue(input.complexity, COMPLEXITY_VALUES),
    background: pickValue(input.background, BACKGROUND_VALUES),
    moderation: pickValue(input.moderation, MODERATION_VALUES),
    output_format: pickValue(input.output_format || input.format, OUTPUT_FORMAT_VALUES),
    response_format: pickValue(input.response_format, RESPONSE_FORMAT_VALUES),
  }
  const comp = Number(input.output_compression)
  out.output_compression = Number.isFinite(comp) && comp >= 0 && comp <= 100 ? Math.round(comp) : ''
  return out
}

export const MAX_REFERENCES = 4
export const MAX_COUNT = 4
export const GEN_TIMEOUT_MS = 300_000

const SIZE_RE = /^(\d{3,5})x(\d{3,5})$/i
const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }

export function validateSize(size, fallback = '1024x1536') {
  const raw = typeof size === 'string' ? size.trim().toLowerCase() : ''
  const m = raw.match(SIZE_RE)
  if (!m) return fallback
  const w = Number(m[1])
  const h = Number(m[2])
  if (w < 256 || h < 256 || w > 4096 || h > 4096) return fallback
  return `${w}x${h}`
}

export function mimeForName(name) {
  const ext = String(name || '').split('.').pop().toLowerCase()
  return MIME_BY_EXT[ext] || 'image/png'
}

export function endpointFor(images) {
  return Array.isArray(images) && images.length ? '/images/edits' : '/images/generations'
}

/** 状态码 → 人能看懂的原因。网关错误 body 通常为空，所以这里是唯一的信息来源。 */
export function mapHttpError(status, endpoint = '/images/generations', bodyText = '') {
  const snippet = String(bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 300)
  const tail = snippet ? `；响应片段：${snippet}` : '（响应体为空）'
  const where = endpoint === '/images/edits' ? '参考图生图' : '文生图'
  switch (status) {
    case 400:
      return `${where}被拒（HTTP 400）：多为图片格式/体积不被接受或参数组合非法${tail}`
    case 401:
    case 403:
      return `${where}密钥被拒绝（HTTP ${status}）：请在扩展设置里检查密钥${tail}`
    case 404:
      return `${where}接口不存在（HTTP 404）：请检查 API 地址是否正确${tail}`
    case 413:
      return `${where}请求体过大（HTTP 413）：参考图请压到 10MB 以内${tail}`
    case 429:
      return `${where}触发限流（HTTP 429）：稍后再试${tail}`
    case 500:
    case 502:
    case 503:
    case 504:
      return `${where}上游失败（HTTP ${status}）：网关或模型侧错误，与本地参数无关${tail}`
    default:
      return `${where}失败（HTTP ${status}）${tail}`
  }
}

/**
 * 一次生成请求。
 * @param {object} opts
 * @param {string} opts.baseUrl
 * @param {string} opts.apiKey
 * @param {string} opts.model
 * @param {string} opts.prompt
 * @param {string} opts.size
 * @param {number} opts.count
 * @param {Array<{bytes: Buffer|Uint8Array, mime?: string, name?: string}>} [opts.images]
 * @param {boolean} [opts.transparent]
 * @param {{bytes: Buffer|Uint8Array, mime?: string, name?: string}} [opts.mask] 局部编辑遮罩（仅 /images/edits；PNG，白改黑留，需与底图同尺寸）
 * @param {object} [opts.extra] 2.6 可选参数：quality/complexity/background/moderation/output_format 等
 * @param {number} [opts.timeoutMs]
 * @param {(text: string) => void | Promise<void>} [onProgress]
 * @returns {Promise<{endpoint: string, requestedSize: string, results: Array<{bytes: Buffer, mode: string}>, usage: object|null, warnings: string[]}>}
 */
export async function requestImages(opts, onProgress) {
  const {
    baseUrl, apiKey, model, prompt, size, count = 1, images = [], transparent = false, extra = {}, mask = null,
  } = opts
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : GEN_TIMEOUT_MS
  const base = String(baseUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error('API 地址未配置')
  if (!apiKey) throw new Error('密钥未配置')
  const text = typeof prompt === 'string' ? prompt.trim() : ''
  if (!text) throw new Error('提示词不能为空')

  const endpoint = endpointFor(images)
  const requestedSize = validateSize(size)
  const n = Math.min(MAX_COUNT, Math.max(1, Math.round(Number(count) || 1)))
  const warnings = []
  if (images.length && images.length > MAX_REFERENCES) {
    throw new Error(`参考图最多 ${MAX_REFERENCES} 张`)
  }
  if (mask && !images.length) {
    throw new Error('遮罩（mask）只能配合参考图/底图使用：请同时提供至少一张参考图')
  }
  if (images.length && transparent) {
    warnings.push('参考图 + 透明底：已把 background/output_format 写入编辑请求，是否生效取决于网关')
  }

  const trans = (label) => { try { const r = onProgress?.(label); if (r && typeof r.then === 'function') r.catch(() => {}) } catch { /* 进度失败不阻断 */ } }

  trans(images.length ? `提交参考图生图（${images.length} 张参考图）…` : '提交文生图请求…')

  // 2.6 可选字段：只有非空才写入。显式设置优先于「透明背景」开关的推断值。
  const activeExtra = Object.fromEntries(Object.entries(extra || {}).filter(([, v]) => v !== '' && v !== undefined && v !== null))
  const setExtra = (target, isForm) => {
    for (const [k, v] of Object.entries(activeExtra)) {
      if (isForm) target.set(k, String(v)); else target[k] = v
    }
  }

  let res
  try {
    if (endpoint === '/images/edits') {
      const fd = new FormData()
      fd.set('model', model)
      fd.set('prompt', text)
      fd.set('size', requestedSize)
      fd.set('n', String(n))
      setExtra(fd, true)
      // 透明底：编辑请求同样带上 background/output_format（不覆盖用户显式选择）
      if (transparent) {
        if (!fd.has('background')) fd.set('background', 'transparent')
        if (!fd.has('output_format')) fd.set('output_format', 'png')
        // 要原始 base64：若网关返回图片 URL，下载下来多半是转码后的无 alpha 图
        if (!fd.has('response_format')) fd.set('response_format', 'b64_json')
      }
      for (const [i, img] of images.entries()) {
        const bytes = Buffer.isBuffer(img.bytes) ? img.bytes : Buffer.from(img.bytes)
        fd.append('image', new Blob([bytes], { type: img.mime || mimeForName(img.name) }), img.name || `ref-${i + 1}.png`)
      }
      // 遮罩：只在编辑请求里传，且必须是图片（调用方负责验成 PNG、与底图同尺寸）
      if (mask) {
        const mb = Buffer.isBuffer(mask.bytes) ? mask.bytes : Buffer.from(mask.bytes)
        fd.set('mask', new Blob([mb], { type: mask.mime || 'image/png' }), mask.name || 'mask.png')
      }
      res = await fetch(`${base}${endpoint}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: fd,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } else {
      const body = { model, prompt: text, n, size: requestedSize }
      if (transparent) {
        body.background = 'transparent'
        body.output_format = 'png'
      }
      setExtra(body, false)
      res = await fetch(`${base}${endpoint}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
    }
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new Error(`生成超时（${Math.round(timeoutMs / 1000)}s）：网关未在时限内返回`)
    }
    throw new Error(`网络错误：${err?.message || err}`)
  }

  const bodyText = await res.text()
  if (!res.ok) throw new Error(mapHttpError(res.status, endpoint, bodyText))

  let parsed
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    throw new Error(`响应不是 JSON：${bodyText.slice(0, 200)}`)
  }
  const items = Array.isArray(parsed?.data) ? parsed.data : []
  if (!items.length) throw new Error('响应里没有图片数据')

  trans('下载图片…')
  const results = []
  for (const item of items) {
    if (item?.b64_json) {
      results.push({ bytes: Buffer.from(String(item.b64_json).replace(/\s/g, ''), 'base64'), mode: 'b64' })
      continue
    }
    if (item?.url) {
      const bytes = await downloadImage(item.url, timeoutMs)
      results.push({ bytes, mode: 'url' })
      continue
    }
    throw new Error('响应缺少 b64_json 与 url')
  }

  return {
    endpoint,
    requestedSize,
    results,
    usage: parsed?.usage && typeof parsed.usage === 'object' ? parsed.usage : null,
    warnings,
    model,
    prompt: text,
    count: n,
  }
}

/** 下载接口返回的图片（常见为公网直链，无需伪装 UA）。 */
export async function downloadImage(url, timeoutMs = 120_000) {
  if (!/^https?:\/\//i.test(String(url))) throw new Error('图片地址不是 http(s)')
  let res
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new Error('下载图片超时')
    throw new Error(`下载图片失败：${err?.message || err}`)
  }
  if (!res.ok) throw new Error(`下载图片 HTTP ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

/** 只读拉模型清单（不耗生成额度）。url 可覆盖默认地址（官方 media 用 /api/v1/media/models）。 */
export async function fetchModels({ baseUrl, apiKey, timeoutMs = 30_000, url = '' }) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  if (!base && !url) throw new Error('API 地址未配置')
  if (!apiKey) throw new Error('密钥未配置')
  const target = url || `${base}/models`
  let res
  try {
    res = await fetch(target, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new Error('模型清单请求超时')
    throw new Error(`模型清单不可达：${err?.message || err}`)
  }
  const text = await res.text()
  if (res.status === 401 || res.status === 403) throw new Error(`密钥被拒绝（HTTP ${res.status}）`)
  if (!res.ok) throw new Error(`模型清单查询失败（HTTP ${res.status}）`)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('模型清单响应无法解析')
  }
}

/** 给模型看的失败报告（单次纪律：不自动重试）。 */
export function failureReport(stage, detail) {
  return [
    `生图失败（阶段：${stage}）：${detail}`,
    '单次请求纪律：不要自动重试。请把失败原因报告给用户，经用户确认后再重新调用本工具；重发前先复述将要使用的模型与提示词要点。',
  ].join('\n')
}

// ---- OpenDesign 官方 Media API 图生图 ----
//
// 官网手册 https://open-design.ai/zh/help/cloud-api/ 的接口与 OpenAI 风格 /v1/images/edits
// 是两套不兼容协议：后者对 amr-link 返回 404，前者走上传 asset → commit → edits → 异步 task。
// 仅当云端接口 baseUrl 命中 amr-link 且有参考图时走这条路线；t2i 与其他网关原样不动。

const OPENMEDIA_HOST = 'amr-link.open-design.ai'
const OPENMEDIA_PREFIX = '/api/v1/media'

/** 这条接口 + 这次调用是否应走 OpenDesign 官方 i2i。 */
export function isOpenMediaI2I(iface, images = []) {
  if (!iface || iface.kind !== 'cloud') return false
  const base = String(iface.baseUrl || '').toLowerCase()
  if (!base.includes(OPENMEDIA_HOST)) return false
  return Array.isArray(images) && images.length > 0
}

/** 官方接口路径固定挂在域名根的 /api/v1/media，不沿用接口的 /v1 base。 */
function openMediaBase(baseUrl) {
  let origin
  try {
    origin = new URL(String(baseUrl)).origin
  } catch {
    throw new Error(`OpenDesign API 地址无法解析：${baseUrl}`)
  }
  return origin + OPENMEDIA_PREFIX
}

/** 官方 i2i 的只读模型清单地址（预检用，不耗额度）。 */
export function openMediaModelsUrl(baseUrl) {
  return `${openMediaBase(baseUrl)}/models?include_audio=true`
}

function randomIdem() {
  return `od-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 走官方 Media API 完成一次参考图生图：上传 → commit → edits → 轮询 → 下载。
 * 返回形状与 requestImages 一致，便于统一生成层无需分支处理入库。
 */
export async function requestOpenMediaI2I(opts, onProgress) {
  const {
    baseUrl, apiKey, model, prompt, images = [], count = 1, timeoutMs = GEN_TIMEOUT_MS,
  } = opts
  if (!apiKey) throw new Error('密钥未配置')
  const text = typeof prompt === 'string' ? prompt.trim() : ''
  if (!text) throw new Error('提示词不能为空')
  if (!Array.isArray(images) || !images.length) throw new Error('官方图生图需要至少 1 张参考图')
  if (images.length > MAX_REFERENCES) throw new Error(`参考图最多 ${MAX_REFERENCES} 张`)

  const root = openMediaBase(baseUrl)
  const trans = (label) => { try { const r = onProgress?.(label); if (r && typeof r.then === 'function') r.catch(() => {}) } catch { /* 进度失败不阻断 */ } }

  async function call(pathname, init = {}) {
    const headers = { Authorization: `Bearer ${apiKey}`, ...(init.headers || {}) }
    let res
    try {
      res = await fetch(root + pathname, {
        ...init, headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new Error('官方 i2i 请求超时')
      throw new Error(`官方 i2i 网络错误：${err?.message || err}`)
    }
    const bodyText = await res.text()
    if (!res.ok) throw new Error(mapHttpError(res.status, '/images/edits', bodyText))
    try {
      return JSON.parse(bodyText)
    } catch {
      throw new Error(`官方 i2i 响应不是 JSON：${bodyText.slice(0, 200)}`)
    }
  }

  // 1) 逐张上传参考图：申请 → PUT → commit
  trans(`上传参考图到 OpenDesign（${images.length} 张）…`)
  const assetIds = []
  for (const [i, img] of images.entries()) {
    const bytes = Buffer.isBuffer(img.bytes) ? img.bytes : Buffer.from(img.bytes)
    const mime = img.mime || mimeForName(img.name)
    const up = await call('/uploads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mime_type: mime, size_bytes: bytes.length }),
    })
    const assetId = up?.asset_id
    const uploadUrl = up?.upload_url
    if (!assetId || !uploadUrl) throw new Error(`参考图 ${i + 1} 上传申请缺少 asset_id/upload_url`)

    let put
    try {
      put = await fetch(uploadUrl, {
        method: 'PUT', headers: { 'Content-Type': mime }, body: bytes,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new Error(`参考图 ${i + 1} 上传超时`)
      throw new Error(`参考图 ${i + 1} 上传失败：${err?.message || err}`)
    }
    if (!put.ok) throw new Error(`参考图 ${i + 1} 上传失败（HTTP ${put.status}）`)

    const cm = await call(`/uploads/${assetId}/commit`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })
    if (cm?.status !== 'ready') throw new Error(`参考图 ${i + 1} 提交未完成（status=${cm?.status || '未知'}）`)
    assetIds.push(assetId)
  }

  // 2) 每张成品一个任务（不同幂等键），收集 task_id
  const n = Math.min(MAX_COUNT, Math.max(1, Math.round(Number(count) || 1)))
  trans(`提交官方 i2i（${n} 张）…`)
  const taskIds = []
  for (let i = 0; i < n; i++) {
    const ed = await call('/images/edits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomIdem() },
      body: JSON.stringify({ model, prompt: text, images: assetIds }),
    })
    if (!ed?.task_id) throw new Error(`官方 i2i 提交未返回 task_id：${JSON.stringify(ed).slice(0, 200)}`)
    taskIds.push(ed.task_id)
  }

  // 3) 轮询任务到终态，下载成品
  trans('等待官方 i2i 生成…')
  const results = []
  const deadline = Date.now() + timeoutMs
  for (const taskId of taskIds) {
    let final = null
    while (Date.now() < deadline) {
      const t = await call(`/images/tasks/${taskId}`)
      const st = t?.status
      if (st === 'succeeded') { final = t; break }
      if (st === 'failed' || st === 'cancelled') {
        throw new Error(`官方 i2i 任务 ${taskId} ${st}：${JSON.stringify(t).slice(0, 300)}`)
      }
      await new Promise((res) => setTimeout(res, 3000))
    }
    if (!final) throw new Error(`官方 i2i 任务 ${taskId} 轮询超时（${Math.round(timeoutMs / 1000)}s）`)
    const assets = Array.isArray(final.assets) ? final.assets : []
    if (!assets.length) throw new Error(`官方 i2i 任务 ${taskId} 成功后没有 assets`)
    for (const a of assets) {
      if (!a?.url) continue
      results.push(await downloadImage(a.url, timeoutMs))
    }
  }
  if (!results.length) throw new Error('官方 i2i 没有可下载的成品')

  return {
    endpoint: 'openmedia:/images/edits',
    requestedSize: validateSize(opts.size),
    results: results.map((bytes) => ({ bytes, mode: 'url' })),
    usage: null,
    warnings: ['官方 Media API 出图尺寸由模型决定，未做裁切'],
    model,
    prompt: text,
    count: n,
  }
}
