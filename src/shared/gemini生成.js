// Gemini 原生 v1beta generateContent 内核：Nano Banana 3 专属能力通道。
//
// 为什么单独一套：NB3 的 8K / 分层 SVG / 硬遮罩 / 原生透明底依赖 v1beta 字段
// （imageConfig.task / imageConfig.background / Part.image_metadata.reference_type /
// imageSize），OpenAI Images 协议透传不了。
// 只传输官方可确认的参数；多图层这类没有官方 task 的需求，由调用方写进提示词。
// Google 官方直连与国内网关的 Gemini 原生路由（AIHubMix / 老张 / CometAPI）
// 请求体形状一致，只是 baseUrl 与鉴权头不同 —— 这一层只管协议，不绑定服务商。
//
// 单次纪律：不做自动重试。任何失败都抛人话错误，由上层包成结构化报告。
// 响应里图片与文字、思考中间图混排：跳过 thought:true，按 mimeType 分别落盘。

/** NB3 尺寸档位：原生 1K/2K，4K/8K 属放大（UPSCALE），SVG 仅 1K/2K。 */
export const IMAGE_SIZES = [
  { value: '1K', label: '1K（原生）' },
  { value: '2K', label: '2K（原生）' },
  { value: '4K', label: '4K（放大）' },
  { value: '8K', label: '8K（放大）' },
]

export const NB3_RATIOS = [
  { value: '1:1', label: '1:1' }, { value: '3:2', label: '3:2' }, { value: '2:3', label: '2:3' },
  { value: '3:4', label: '3:4' }, { value: '4:3', label: '4:3' }, { value: '16:9', label: '16:9' },
  { value: '9:16', label: '9:16' }, { value: '21:9', label: '21:9' },
  { value: '4:5', label: '4:5' }, { value: '5:4', label: '5:4' },
]

// 官方 task 只有两个合法值：UPSCALE / SVG_LAYERING。
// 只传输官方可确认的参数。图层拆分没有官方 task —— 它是一个「提示词注入开关」：
// 勾选后由调用方显式要求，本模块把下面这段固定文本追加到提示词末尾，不作为任何 API 参数发送。
export const OFFICIAL_TASKS = ['UPSCALE', 'SVG_LAYERING']
export const LAYER_HINT = '将这张图拆分为多个独立的透明图层（保留完整画布尺寸），背景层补全为不透明底图。'
export const TASKS = [
  { value: '', label: '普通生成 / 编辑' },
  { value: 'SVG_LAYERING', label: '分层可编辑 SVG' },
  { value: 'UPSCALE', label: '放大（4K / 8K）' },
]

export const THINKING_LEVELS = [
  { value: '', label: '默认（medium）' },
  { value: 'MINIMAL', label: 'MINIMAL' },
  { value: 'MEDIUM', label: 'MEDIUM' },
  { value: 'HIGH', label: 'HIGH' },
]

/** 遮罩模式不是 imageConfig.task，而是一组带 reference_type 的 Part；用单独的值表达。 */
export const TASK_MASK = 'MASK_EDIT'

const MIME_TO_EXT = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg',
  'image/webp': 'webp', 'image/svg+xml': 'svg',
}

function pickOne(value, list, fallback = '') {
  const v = String(value || '').trim().toUpperCase()
  return list.some((x) => x === v) ? v : fallback
}

/** 把网关返回的 base64 内联图片解成 {bytes, mime, ext}；跳过 thought:true 与无 inlineData 的 part。 */
export function extractImages(payload) {
  const candidates = payload?.candidates
  if (!Array.isArray(candidates) || !candidates.length) {
    throw new Error('响应里没有 candidates' + (payload?.error?.message ? `：${payload.error.message}` : ''))
  }
  const images = []
  let texts = []
  for (const cand of candidates) {
    const parts = cand?.content?.parts
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      if (part?.thought === true) continue
      if (typeof part?.text === 'string' && part.text.trim()) texts.push(part.text.trim())
      const inline = part?.inlineData || part?.inline_data
      const mime = String(inline?.mimeType || inline?.mime_type || '').toLowerCase()
      const data = inline?.data
      if (typeof data !== 'string' || !data) continue
      if (!MIME_TO_EXT[mime]) continue
      let bytes
      try {
        bytes = Buffer.from(data.replace(/\s/g, ''), 'base64')
      } catch {
        continue
      }
      if (!bytes.length) continue
      images.push({ bytes, mime, ext: MIME_TO_EXT[mime] })
    }
  }
  if (!images.length) {
    throw new Error('响应里没有图片数据' + (texts.length ? `（模型只回了文字：${texts[0].slice(0, 120)}）` : ''))
  }
  return { images, texts }
}

/**
 * 构造 v1beta generateContent 请求体。
 * @param {object} o
 * @param {string} o.prompt
 * @param {string} [o.task] 空 / SVG_LAYERING / UPSCALE（官方值）；MASK_EDIT 为内部遮罩标记，不写入 imageConfig.task
 * @param {boolean} [o.injectLayerHint] 提示词注入开关（非 API 参数）：为 true 时在提示词末尾追加 LAYER_HINT
 * @param {string} [o.imageSize] 1K/2K/4K/8K
 * @param {string} [o.aspectRatio] 1:1 等
 * @param {string} [o.background] AUTO/TRANSPARENT/OPAQUE
 * @param {string} [o.thinkingLevel] MINIMAL/MEDIUM/HIGH
 * @param {Array<{bytes:Buffer, mime:string, role?:'reference'|'base'|'mask'}>} [o.images]
 */
export function buildRequestBody(o) {
  let prompt = String(o.prompt || '').trim()
  if (!prompt) throw new Error('提示词不能为空')
  // injectLayerHint 是「提示词注入开关」，不是 API 参数：
  // 只有显式开启且提示词里还没提到拆层时才追加，避免与调用方自己的写法重复。
  if (o.injectLayerHint === true && !/拆.{0,4}层|图层|layer|decompos/i.test(prompt)) {
    prompt = `${prompt}\n${LAYER_HINT}`
  }
  const parts = [{ text: prompt }]
  for (const img of (o.images || [])) {
    const mime = String(img.mime || 'image/png').toLowerCase()
    // 统一 camelCase：generateContent 规范写法；与 imageConfig 混用 snake_case 会被网关 400。
    const part = {
      inlineData: { mimeType: mime, data: Buffer.isBuffer(img.bytes) ? img.bytes.toString('base64') : String(img.bytes || '') },
    }
    if (img.role === 'base') part.image_metadata = { reference_type: 'BASE_IMAGE' }
    if (img.role === 'mask') part.image_metadata = { reference_type: 'MASK' }
    parts.push(part)
  }

  const imageConfig = {}
  const ratio = String(o.aspectRatio || '').trim()
  if (ratio) imageConfig.aspectRatio = ratio
  const size = pickOne(o.imageSize, ['1K', '2K', '4K', '8K'])
  if (size) imageConfig.imageSize = size
  const bg = pickOne(o.background, ['AUTO', 'TRANSPARENT', 'OPAQUE'])
  if (bg) imageConfig.background = bg
  const task = String(o.task || '').trim().toUpperCase()
  // 遮罩用 reference_type 表达，不写 imageConfig.task；
  // task 只接受官方值，其余一律报错——不把非官方参数发给服务端。
  if (task && task !== TASK_MASK) {
    if (!OFFICIAL_TASKS.includes(task)) {
      throw new Error(`不支持的 task：${task}。官方仅支持 ${OFFICIAL_TASKS.join(' / ')}；` +
        `需要拆层/分层请把要求写进提示词，不要用参数表达`)
    }
    imageConfig.task = task
  }

  const generationConfig = { responseModalities: ['IMAGE'] }
  if (Object.keys(imageConfig).length) generationConfig.imageConfig = imageConfig
  const thinking = pickOne(o.thinkingLevel, ['MINIMAL', 'MEDIUM', 'HIGH'])
  if (thinking) generationConfig.thinkingConfig = { thinkingLevel: thinking }

  // 网关实测：imageConfig.background / task 需要 v1beta，且 camelCase 与 snake_case 不能混写。
  // 这里统一用 camelCase（generateContent 的规范写法，AIHubMix/CometAPI 均按此实测通过）。
  return { contents: [{ role: 'user', parts }], generationConfig }
}

/** 能力组合的本地校验：把用户挡在明显非法的组合外，不浪费一次付费请求。 */
export function validateNB3Options(o) {
  const warnings = []
  const task = String(o.task || '').trim().toUpperCase()
  const size = pickOne(o.imageSize, ['1K', '2K', '4K', '8K'])
  const images = Array.isArray(o.images) ? o.images : []
  const bases = images.filter((x) => x.role === 'base')
  const masks = images.filter((x) => x.role === 'mask')

  if (task === 'SVG_LAYERING' && (size === '4K' || size === '8K')) {
    throw new Error('分层 SVG 只支持 1K / 2K（内嵌光栅层上限 2K），请降档')
  }
  if (task === 'UPSCALE' && !images.length) {
    throw new Error('放大任务需要一张源图：请在参考图里填 asset:资产id 或本地路径')
  }
  if (task === 'UPSCALE' && (size === '4K' || size === '8K') && images.length) {
    warnings.push('8K 要求源图不低于 2K；若源图仅 1K，请先放大到 2K 再升 8K')
  }
  if (task === TASK_MASK) {
    if (bases.length !== 1 || masks.length !== 1) {
      throw new Error('遮罩重绘需要恰好 1 张底图（角色=底图）和 1 张遮罩（角色=遮罩）')
    }
    if (size === '4K' || size === '8K') {
      warnings.push('硬遮罩建议 2K 或以下；放大可在编辑后再做')
    }
    const mask = masks[0]
    const base = bases[0]
    if (String(mask.mime || '').toLowerCase() !== 'image/png') {
      throw new Error('遮罩必须是无损 PNG（白区编辑、黑区保留），当前不是 PNG')
    }
    const baseInfo = sniff(base.bytes)
    const maskInfo = sniff(mask.bytes)
    if (baseInfo && maskInfo && (baseInfo.width !== maskInfo.width || baseInfo.height !== maskInfo.height)) {
      throw new Error(`遮罩尺寸必须与底图一致：底图 ${baseInfo.width}x${baseInfo.height}，遮罩 ${maskInfo.width}x${maskInfo.height}`)
    }
  }
  if (!task && (size === '4K' || size === '8K') && !images.length) {
    warnings.push('4K / 8K 属于放大档：原生只生成 1K / 2K，大图由模型放大，细节以实际返回为准')
  }
  return warnings
}

// 轻量 PNG/JPEG 尺寸嗅探（与 校验.js 同口径，避免循环依赖这里内联最小实现）。
function sniff(bytes) {
  if (!bytes || bytes.length < 24) return null
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]) === 'IHDR') {
    const w = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0
    const h = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0
    return w > 0 && h > 0 ? { width: w, height: h } : null
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i++; continue }
      const marker = bytes[i + 1]
      if (marker === 0xff) { i++; continue }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
      const len = (bytes[i + 2] << 8) | bytes[i + 3]
      if (len < 2) return null
      const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (sof) {
        const h = (bytes[i + 5] << 8) | bytes[i + 6]
        const w = (bytes[i + 7] << 8) | bytes[i + 8]
        return w > 0 && h > 0 ? { width: w, height: h } : null
      }
      if (marker === 0xda) return null
      i += 2 + len
    }
  }
  return null
}

/**
 * 一次 Gemini 原生生图请求。
 * @returns {Promise<{endpoint, model, results:[{bytes,mime,ext}], texts, usage, warnings}>}
 */
export async function requestGeminiImage(opts, onProgress) {
  const {
    baseUrl, apiKey, model, prompt, images = [], task = '', imageSize = '',
    aspectRatio = '', background = '', thinkingLevel = '', timeoutMs = 300_000,
    injectLayerHint = false,
  } = opts
  const base = String(baseUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error('API 地址未配置')
  if (!apiKey) throw new Error('密钥未配置')
  if (!String(model || '').trim()) throw new Error('模型未配置（如 gemini-nano-banana-3）')

  const warnings = validateNB3Options({ task, imageSize, images })
  const body = buildRequestBody({ prompt, task, imageSize, aspectRatio, background, thinkingLevel, images, injectLayerHint })
  const endpoint = `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`

  const trans = (label) => { try { const r = onProgress?.(label); if (r && typeof r.then === 'function') r.catch(() => {}) } catch { /* 进度失败不阻断 */ } }
  trans(task === 'SVG_LAYERING' ? '提交分层 SVG 请求（可能需 40s+）…' : task === 'UPSCALE' ? '提交放大请求…' : '提交 Gemini 生图请求…')

  let res
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Number(timeoutMs) > 0 ? Number(timeoutMs) : 300_000),
    })
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new Error(`生成超时（${Math.round(timeoutMs / 1000)}s）：网关未在时限内返回；分层 SVG 官方建议 ≥300s`)
    }
    throw new Error(`网络错误：${err?.message || err}`)
  }

  const text = await res.text()
  if (!res.ok) {
    const snippet = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 300)
    const reason = res.status === 400
      ? '多为参数组合非法（如 4K/8K 配 SVG、遮罩尺寸不符、snake_case/camelCase 混写）'
      : res.status === 401 || res.status === 403 ? '密钥被拒绝，请检查密钥' :
        res.status === 429 ? '触发限流，稍后再试' :
          res.status >= 500 ? '网关/模型侧错误，与本地参数无关' : '请求被拒'
    throw new Error(`Gemini 生图失败（HTTP ${res.status}）：${reason}${snippet ? `；响应片段：${snippet}` : ''}`)
  }

  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`响应不是 JSON：${text.slice(0, 200)}`)
  }
  const { images: results, texts } = extractImages(payload)
  return {
    endpoint,
    model: payload?.modelVersion || model,
    results,
    texts,
    usage: payload?.usageMetadata && typeof payload.usageMetadata === 'object' ? payload.usageMetadata : null,
    warnings,
    task,
    imageSize,
  }
}
