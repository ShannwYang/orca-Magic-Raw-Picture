// 真实的透明度检测（零依赖）：解 PNG 的 IDAT、反滤波、逐像素看 alpha。
// 目的：返回"这张图到底有没有真透明"，而不是只看格式有没有 alpha 通道。
// 支持 8-bit 非隔行的 colorType 4（灰度+alpha）与 6（RGBA）。
// 其它情况（16-bit、隔行、调色板、JPEG/WebP）如实标记 verified=false，不谎报。

import zlib from 'node:zlib'

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

/** 反滤波：PNG 每行开头是 filter type，后接 stride 字节。 */
function unfilter(data, width, height, bpp) {
  const stride = width * bpp
  const need = (stride + 1) * height
  if (data.length < need) throw new Error('PNG 数据长度不足')
  const out = Buffer.alloc(stride * height)
  let pos = 0
  for (let y = 0; y < height; y++) {
    const ft = data[pos++]
    const row = y * stride
    const prev = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const raw = data[pos + x]
      const a = x >= bpp ? out[row + x - bpp] : 0
      const b = y > 0 ? out[prev + x] : 0
      const c = x >= bpp && y > 0 ? out[prev + x - bpp] : 0
      let v
      switch (ft) {
        case 0: v = raw; break
        case 1: v = raw + a; break
        case 2: v = raw + b; break
        case 3: v = raw + ((a + b) >> 1); break
        case 4: v = raw + paeth(a, b, c); break
        default: throw new Error(`未知 PNG 行滤波类型：${ft}`)
      }
      out[row + x] = v & 0xff
    }
    pos += stride
  }
  return out
}

/** 读 IHDR 与 IDAT。 */
function parsePng(bytes) {
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIG)) return null
  let i = 8
  let ihdr = null
  const idats = []
  let hasTrns = false
  const MAX_CHUNKS = 100000
  for (let guard = 0; i + 8 <= bytes.length && guard < MAX_CHUNKS; guard++) {
    const len = bytes.readUInt32BE(i)
    const type = bytes.toString('latin1', i + 4, i + 8)
    const bodyStart = i + 8
    const bodyEnd = bodyStart + len
    if (bodyEnd + 4 > bytes.length) break
    if (type === 'IHDR') {
      ihdr = {
        width: bytes.readUInt32BE(bodyStart),
        height: bytes.readUInt32BE(bodyStart + 4),
        bitDepth: bytes[bodyStart + 8],
        colorType: bytes[bodyStart + 9],
        interlace: bytes[bodyStart + 12],
      }
    } else if (type === 'IDAT') {
      idats.push(bytes.subarray(bodyStart, bodyEnd))
    } else if (type === 'tRNS') {
      hasTrns = true
    } else if (type === 'IEND') {
      break
    }
    i = bodyEnd + 4
  }
  if (!ihdr) return null
  return { ihdr, idat: Buffer.concat(idats), hasTrns }
}

const BPP_BY_COLOR = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const ALPHA_OFFSET_BY_COLOR = { 4: 1, 6: 3 }

/**
 * 检测一张图的透明度。
 * @param {Buffer|Uint8Array} bytes
 * @returns {{
 *   format: 'png'|'jpeg'|'webp'|'gif'|'unknown',
 *   hasAlphaChannel: boolean,
 *   verified: boolean,
 *   transparentPixels: number|null,
 *   totalPixels: number|null,
 *   transparentRatio: number|null,
 *   note: string
 * }}
 */
export function detectTransparency(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  const unknown = (note) => ({
    format: 'unknown', hasAlphaChannel: false, verified: false,
    hasTransparency: null, hasOpaqueArea: null,
    transparentPixels: null, totalPixels: null, transparentRatio: null, note,
  })

  // JPEG：没有 alpha
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) {
    return { format: 'jpeg', hasAlphaChannel: false, verified: true, hasTransparency: false, hasOpaqueArea: true, transparentPixels: 0, totalPixels: null, transparentRatio: 0, note: 'JPEG 不支持透明' }
  }
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    return { format: 'webp', hasAlphaChannel: true, verified: false, hasTransparency: null, hasOpaqueArea: null, transparentPixels: null, totalPixels: null, transparentRatio: null, note: 'WebP 可能含 alpha，未逐像素校验' }
  }
  if (buf.length > 6 && buf.toString('latin1', 0, 3) === 'GIF') {
    return { format: 'gif', hasAlphaChannel: true, verified: false, hasTransparency: null, hasOpaqueArea: null, transparentPixels: null, totalPixels: null, transparentRatio: null, note: 'GIF 使用调色板透明，未逐像素校验' }
  }

  const png = parsePng(buf)
  if (!png) return unknown('不是可识别的图片格式')
  const { ihdr, idat, hasTrns } = png
  const totalPixels = ihdr.width * ihdr.height

  // 没有 alpha 通道的彩色/灰度图（colorType 0/2）只有在有 tRNS 时才可能透明
  if (ihdr.colorType === 0 || ihdr.colorType === 2) {
    return {
      format: 'png', hasAlphaChannel: hasTrns, verified: true,
      hasTransparency: hasTrns ? null : false, hasOpaqueArea: true,
      transparentPixels: hasTrns ? null : 0, totalPixels,
      transparentRatio: hasTrns ? null : 0,
      note: hasTrns ? 'PNG 用 tRNS 指定透明色，未逐像素统计' : 'PNG 无 alpha 通道，完全不透明',
    }
  }
  if (ihdr.colorType === 3) {
    return {
      format: 'png', hasAlphaChannel: hasTrns, verified: false,
      hasTransparency: hasTrns ? null : false, hasOpaqueArea: null,
      transparentPixels: null, totalPixels, transparentRatio: null,
      note: hasTrns ? '调色板 PNG 含透明索引，未逐像素统计' : '调色板 PNG 无透明索引',
    }
  }
  const alphaOffset = ALPHA_OFFSET_BY_COLOR[ihdr.colorType]
  if (alphaOffset === undefined || ihdr.bitDepth !== 8) {
    return {
      format: 'png', hasAlphaChannel: true, verified: false,
      hasTransparency: null, hasOpaqueArea: null,
      transparentPixels: null, totalPixels, transparentRatio: null,
      note: `PNG 含 alpha 通道，但 ${ihdr.bitDepth}-bit${ihdr.interlace ? '/隔行' : ''} 未支持逐像素校验`,
    }
  }
  if (ihdr.interlace !== 0) {
    return { format: 'png', hasAlphaChannel: true, verified: false, hasTransparency: null, hasOpaqueArea: null, transparentPixels: null, totalPixels, transparentRatio: null, note: '隔行 PNG，未逐像素校验' }
  }

  const bpp = BPP_BY_COLOR[ihdr.colorType]
  const raw = zlib.inflateSync(idat)
  const pixels = unfilter(raw, ihdr.width, ihdr.height, bpp)
  // 口径说明：不能拿「alpha<255」当透明——sips/网关产出的图常把不透明区压到 251~253，
  // 全图几乎都 <255，那样会把整张图误判成全透明。分三档更实用。
  const CLEAR = 16     // alpha < 16 视为真透明
  const SOLID = 240    // alpha > 240 视为不透明区
  let clear = 0
  let solid = 0
  let minAlpha = 255
  let maxAlpha = 0
  for (let p = alphaOffset; p < pixels.length; p += bpp) {
    const a = pixels[p]
    if (a < minAlpha) minAlpha = a
    if (a > maxAlpha) maxAlpha = a
    if (a < CLEAR) clear++
    else if (a > SOLID) solid++
  }
  const semi = totalPixels - clear - solid
  return {
    format: 'png',
    hasAlphaChannel: true,
    verified: true,
    hasTransparency: clear > 0,
    hasOpaqueArea: solid > 0,
    transparentPixels: clear,
    semiTransparentPixels: semi,
    opaquePixels: solid,
    totalPixels,
    transparentRatio: totalPixels ? clear / totalPixels : 0,
    minAlpha,
    maxAlpha,
    note: `透明区 ${(totalPixels ? clear / totalPixels * 100 : 0).toFixed(1)}%（alpha<${CLEAR}）` +
      `，不透明区 ${(totalPixels ? solid / totalPixels * 100 : 0).toFixed(1)}%（alpha>${SOLID}）` +
      `，alpha 范围 ${minAlpha}~${maxAlpha}` +
      (clear > 0 && solid > 0 ? '——是带透明背景的图' : clear > 0 ? '——整图透明' : '——无透明区'),
  }
}
