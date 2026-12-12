// Magic Raw Picture MCP 启动器（固定路径）
// 作用：MCP 配置指向这个文件，它再定位「当前插件安装目录」里最新的 mcp/server.mjs 并加载。
// 这样插件重装（安装目录是 contentHash 子目录，路径会变）也不会让 MCP 配置失效。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'

const KEY = 'local.magic-raw-picture'
const bases = []
if (process.platform === 'darwin') {
  bases.push(path.join(os.homedir(), 'Library', 'Application Support', 'orca', 'plugins', KEY))
} else if (process.platform === 'win32' && process.env.APPDATA) {
  bases.push(path.join(process.env.APPDATA, 'orca', 'plugins', KEY))
} else {
  bases.push(path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'orca', 'plugins', KEY))
}

let best = null
for (const base of bases) {
  let dirs = []
  try { dirs = fs.readdirSync(base) } catch { continue }
  for (const d of dirs) {
    const f = path.join(base, d, 'mcp', 'server.mjs')
    try {
      const st = fs.statSync(f)
      if (st.isFile() && (!best || st.mtimeMs > best.mtime)) best = { file: f, mtime: st.mtimeMs }
    } catch { /* 跳过没有 server.mjs 的目录 */ }
  }
}

if (!best) {
  process.stderr.write(`找不到插件里的 mcp/server.mjs，插件可能没安装：${bases.join(', ')}\n`)
  process.exit(1)
}

// 直接加载，server.mjs 自己会读 stdin / 写 stdout（其 import.meta.url 指向自己，内部路径正确）
await import(pathToFileURL(best.file).href)
