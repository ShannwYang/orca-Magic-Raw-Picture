// Magic Raw Picture panel: assets grid / detail / create / settings, over Orca components.
// State lives in atoms; data comes from the worker via plugin.request.

import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  derived,
  EmptyState,
  Grid,
  Heading,
  IconButton,
  Image as OrcaImage,
  Input,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  Textarea,
  update,
  type PanelContext,
} from 'orca'
import type { AssetSummary, InterfaceSummary, LibraryInfo } from './protocol'
import { sizeFromTierRatio, SIZE_TIERS, SIZE_RATIOS, QUALITY_VALUES, COMPLEXITY_VALUES, BACKGROUND_VALUES, MODERATION_VALUES, OUTPUT_FORMAT_VALUES } from './shared/生成.js'
import { IMAGE_SIZES, NB3_RATIOS, TASKS, THINKING_LEVELS, TASK_MASK, LAYER_HINT } from './shared/gemini生成.js'

// ---- state ----

type View = 'assets' | 'create' | 'settings'

const view = atom<View>('view', 'assets', { persist: 'plugin' })
const assets = atom<AssetSummary[] | null>(null)
const tags = atom<string[]>([])
const libRoot = atom('')
const activeTag = atom('')
const search = atom('')
const detailId = atom<string | null>(null)
const thumbs = atom<Record<string, string>>({})
const notice = atom<{ tone: 'danger' | 'success' | 'neutral'; text: string } | null>(null)

// 拉取到的模型（按接口 id 缓存）：{ ok, loading, error, models: ModelInfo[] }
type FetchedModels = { ok: boolean; loading: boolean; error: string; models: Array<{ id: string; known: boolean; group?: string; note?: string }> }
const fetchedModels = atom<Record<string, FetchedModels>>({})
/** 渲染期去重：同一次渲染里不重复发起拉取（真正的并发互斥在 pullModels 里） */
const pullInFlight = new Set<string>()

// 创作
const draftPrompt = atom('draftPrompt', '', { persist: 'plugin' })
const draftImages = atom<string>('draftImages', '', { persist: 'plugin' })
const draftInterface = atom('draftInterface', '', { persist: 'plugin' })
const draftModel = atom('draftModel', '', { persist: 'plugin' })
const draftSize = atom('draftSize', '', { persist: 'plugin' })
const draftCount = atom('draftCount', '1', { persist: 'plugin' })
// 尺寸选择器：档位(1K/2K/4K) + 比例 → draftSize。custom 模式直接手填。
const draftSizeMode = atom('draftSizeMode', 'ratio', { persist: 'plugin' }) // ratio | custom | auto
const draftTier = atom('draftTier', '2K', { persist: 'plugin' })
const draftRatio = atom('draftRatio', '16:9', { persist: 'plugin' })
// GPT Image 2.6 可选参数
const draftQuality = atom('draftQuality', '', { persist: 'plugin' })
const draftComplexity = atom('draftComplexity', '', { persist: 'plugin' })
const draftFormat = atom('draftFormat', '', { persist: 'plugin' })
const draftBackground = atom('draftBackground', '', { persist: 'plugin' })
const draftModeration = atom('draftModeration', '', { persist: 'plugin' })
const showAdvanced = atom('showAdvanced', false, { persist: 'plugin' })
// NB3（Gemini 原生专属）
const draftTask = atom('draftTask', '', { persist: 'plugin' }) // '' | SVG_LAYERING | UPSCALE | MASK_EDIT(内部遮罩标记)
// 图层拆分：不是 API 参数，勾选后把 LAYER_HINT 追加进提示词
const draftInjectLayerHint = atom('draftInjectLayerHint', false, { persist: 'plugin' })
const draftImageSize = atom('draftImageSize', '2K', { persist: 'plugin' })
const draftNbRatio = atom('draftNbRatio', '1:1', { persist: 'plugin' })
const draftThinking = atom('draftThinking', '', { persist: 'plugin' })
const draftBaseImage = atom('draftBaseImage', '', { persist: 'plugin' })
const draftMaskImage = atom('draftMaskImage', '', { persist: 'plugin' })
const generating = atom(false)
const genStage = atom('')
const genResult = atom<{ lines: string; ok: boolean } | null>(null)
const cfgSize = atom('cfg-size', '')
const cfgCount = atom('cfg-count', '1')

// 设置
const settingsData = atom<{
  interfaces: InterfaceSummary[]
  defaultInterface: string
  defaultSize: string
  defaultCount: number
  timeoutMs: number
  kinds: Array<{ value: string; label: string }>
  comfyAspects: Array<{ label: string; value: string }>
  workflowSlots: Array<{ value: string; label: string }>
  library: LibraryInfo
  libraryRoot: string
} | null>(null)
const editingId = atom<string | null>(null) // null=列表, 'new'=新建, 其它=编辑该接口
const editForm = atom<Record<string, string> | null>(null)
const editKind = atom<'cloud' | 'gemini' | 'local'>('cloud')
const editKey = atom('')
const libPathDraft = atom('lib-path', '')

// 详情
const detailAsset = derived<AssetSummary | null>(() => {
  const list = read(assets)
  const id = read(detailId)
  return list?.find((a) => a.id === id) ?? null
})

const filtered = derived<AssetSummary[]>(() => {
  const list = read(assets) ?? []
  const tag = read(activeTag)
  const q = read(search).trim().toLowerCase()
  return list.filter((a) => {
    if (tag && !(a.tags || []).includes(tag)) return false
    if (q) {
      const hay = [a.prompt, a.note, a.model, a.file, ...(a.tags || [])].join(' ').toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
})

async function loadAssets(): Promise<void> {
  try {
    const r = await plugin.request('assets.list', { q: read(search), tag: read(activeTag) })
    set(assets, r.assets)
    set(tags, r.tags)
    set(libRoot, r.root)
  } catch (err: any) {
    set(notice, { tone: 'danger', text: `资产列表加载失败：${String(err?.message || err)}` })
  }
}

async function loadThumb(id: string): Promise<void> {
  if (read(thumbs)[id]) return
  try {
    const r = await plugin.request('assets.thumbnail', { id })
    if (r.src) update(thumbs, (m) => ({ ...m, [id]: r.src as string }))
  } catch { /* 缩略图失败不阻断 */ }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('assets.changed', () => { void loadAssets() }))
  ctx.subscriptions.push(plugin.on('settings.changed', () => { void loadSettings() }))
  ctx.subscriptions.push(plugin.on('generate.progress', ({ phase }) => { set(genStage, phase) }))
  ctx.subscriptions.push(plugin.on('generate.done', ({ result }) => {
    set(generating, false)
    set(genStage, '')
    set(genResult, { lines: result.lines, ok: true })
    void loadAssets()
    set(view, 'assets')
  }))
  ctx.subscriptions.push(plugin.on('generate.failed', ({ error }) => {
    set(generating, false)
    set(genStage, '')
    set(genResult, { lines: error, ok: false })
  }))
  void loadAssets()
  void loadSettings()
}

async function loadSettings(): Promise<void> {
  try {
    const r = await plugin.request('settings.get')
    set(settingsData, r)
    if (!read(draftInterface) && r.interfaces.length) {
      set(draftInterface, r.defaultInterface || r.interfaces[0].id)
    }
    // 初始拉取：默认接口的模型清单（有缓存不重拉）
    const target = read(draftInterface) || r.defaultInterface
    if (target && !read(fetchedModels)[target] && !pullInFlight.has(target)) {
      pullInFlight.add(target)
      void pullModels(target).finally(() => pullInFlight.delete(target))
    }
  } catch { /* 设置加载失败不阻断首屏 */ }
}

/** 拉取某接口的全部模型（云端 /v1/models、本地 object_info），结果按接口缓存。 */
async function pullModels(interfaceId: string): Promise<void> {
  if (!interfaceId) return
  const cur = read(fetchedModels)[interfaceId]
  if (cur?.loading) return
  update(fetchedModels, (m) => ({ ...m, [interfaceId]: { ok: false, loading: true, error: '', models: cur?.models ?? [] } }))
  try {
    const r = await plugin.request('models.pull', { interfaceId })
    update(fetchedModels, (m) => ({
      ...m,
      [interfaceId]: { ok: r.ok, loading: false, error: r.error || '', models: r.models || [] },
    }))
  } catch (err: any) {
    update(fetchedModels, (m) => ({
      ...m,
      [interfaceId]: { ok: false, loading: false, error: String(err?.message || err), models: cur?.models ?? [] },
    }))
  }
}

/** 某接口下拉用的模型选项：拉取到的在前（带组名），手填的兜底，去重。 */
function modelOptionsFor(iface: InterfaceSummary | undefined, fetched: FetchedModels | undefined): Array<{ value: string; label: string }> {
  if (!iface) return []
  const out: Array<{ value: string; label: string }> = []
  const seen = new Set<string>()
  if (iface.defaultModel) {
    out.push({ value: iface.defaultModel, label: `${iface.defaultModel}（默认）` })
    seen.add(iface.defaultModel)
  }
  for (const m of fetched?.models ?? []) {
    if (!m.id || seen.has(m.id)) continue
    seen.add(m.id)
    out.push({ value: m.id, label: m.group ? `${m.id} · ${m.group}` : m.id })
  }
  for (const id of iface.models || []) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ value: id, label: `${id}（手填）` })
  }
  return out
}

// ---- actions ----

async function startGenerate(): Promise<void> {
  set(generating, true)
  set(genStage, '准备…')
  set(genResult, null)
  const images = read(draftImages).split('\n').map((s) => s.trim()).filter(Boolean)
  const ifaces = read(settingsData)?.interfaces ?? []
  const iface = ifaces.find((i) => i.id === read(draftInterface)) ?? ifaces[0]
  const isGemini = iface?.kind === 'gemini'
  const computedSize = sizeFromTierRatio(read(draftTier), read(draftRatio))
  const size = read(draftSizeMode) === 'auto' ? '' : read(draftSizeMode) === 'ratio' ? computedSize : read(draftSize)
  if (!isGemini && read(draftSizeMode) === 'ratio' && !size) {
    set(generating, false)
    set(genResult, { lines: '尺寸档位/比例无效，请重新选择。', ok: false })
    return
  }
  // Orca 的 plugin.request 要求 input 是纯 JSON：undefined 字段会让整条请求被拒
  // （"input: Invalid input"），请求根本到不了 worker。只装有值的字段。
  const payload: Record<string, unknown> = { prompt: read(draftPrompt) }
  if (images.length) payload.images = images
  if (read(draftModel)) payload.model = read(draftModel)
  if (read(draftInterface)) payload.interface = read(draftInterface)
  if (isGemini) {
    // Gemini 原生：NB3 专属字段。普通参考图放 images；底图/遮罩单独走 role=base/mask。
    if (read(draftTask)) payload.task = read(draftTask)
    if (read(draftImageSize)) payload.imageSize = read(draftImageSize)
    if (read(draftNbRatio)) payload.aspectRatio = read(draftNbRatio)
    if (read(draftThinking)) payload.thinkingLevel = read(draftThinking)
    if (read(draftBackground)) payload.background = read(draftBackground)
    if (read(draftInjectLayerHint)) payload.injectLayerHint = true
    if (read(draftTask) === TASK_MASK) {
      if (read(draftBaseImage).trim()) payload.baseImage = read(draftBaseImage).trim()
      if (read(draftMaskImage).trim()) payload.maskImage = read(draftMaskImage).trim()
      delete payload.images
    }
  } else {
    if (size) payload.size = size
    if (read(draftCount)) payload.count = Number(read(draftCount))
    if (read(draftQuality)) payload.quality = read(draftQuality)
    if (read(draftComplexity)) payload.complexity = read(draftComplexity)
    if (read(draftFormat)) payload.output_format = read(draftFormat)
    if (read(draftBackground)) payload.background = read(draftBackground)
    if (read(draftModeration)) payload.moderation = read(draftModeration)
  }
  try {
    await plugin.request('generate.start', payload, { timeoutMs: 10_000 })
  } catch (err: any) {
    set(generating, false)
    set(genStage, '')
    set(genResult, { lines: String(err?.message || err), ok: false })
  }
}

async function deleteAsset(id: string): Promise<void> {
  try {
    await plugin.request('assets.delete', { id })
    set(detailId, null)
    await loadAssets()
  } catch (err: any) {
    set(notice, { tone: 'danger', text: String(err?.message || err) })
  }
}

async function useAsReference(a: AssetSummary): Promise<void> {
  update(draftImages, (cur) => (cur.trim() ? `${cur.trim()}\nasset:${a.id}` : `asset:${a.id}`))
  set(view, 'create')
}

async function reusePrompt(a: AssetSummary): Promise<void> {
  set(draftPrompt, a.prompt || '')
  set(view, 'create')
}

// ---- components ----

function Header() {
  const v = read(view)
  const tab = (id: View, label: string) => (
    <Button
      variant={v === id ? 'solid' : 'ghost'}
      size="sm"
      onPress={() => set(view, id)}
    >
      {label}
    </Button>
  )
  return (
    <Row justify="between">
      <Row gap="xs">
        {tab('assets', '资产')}
        {tab('create', '创作')}
        {tab('settings', '设置')}
      </Row>
      <IconButton icon="refresh" label="刷新" onPress={() => { void loadAssets() }} />
    </Row>
  )
}

/**
 * 供 label / alt 用的短标题。
 * Orca 组件对 label 与 alt 有 1024 字符上限（PLUGIN_DECLARATIVE_LIMITS.maxLabelLength），
 * 超限时整个组件会降级成「X 在此版本的 Orca 中不可用」占位——超长提示词的图就因此显示不出来。
 * 正文（Text 的 children）另有 16384 上限，详情页展示完整提示词不受影响。
 */
function shortTitle(a: AssetSummary): string {
  const t = (a.prompt || a.id || '').replace(/\s+/g, ' ').trim()
  return t.length > 120 ? `${t.slice(0, 120)}…` : t
}

function AssetTile({ a }: { a: AssetSummary }) {
  const src = read(thumbs)[a.id]
  void loadThumb(a.id)
  const marks: string[] = []
  if (a.referenceCount > 0) marks.push(`参${a.referenceCount}`)
  if (a.alpha) marks.push('α')
  const title = shortTitle(a)
  return (
    <Stack gap="xs" align="stretch">
      {/* 图库格子：用 List+ListItem 包住缩略图，让整块图片可点击（Image/Button 本身都不支持包图） */}
      <List label={title}>
        <ListItem
          onPress={() => void plugin.request('assets.open', { id: a.id }).catch((err: any) => set(notice, { tone: 'danger', text: `打开失败：${String(err?.message || err)}` }))}
        >
          <Box height={92} background="muted" radius="sm" align="center" justify="center">
            {src ? <Image src={src} alt={title} fit="cover" size="full" /> : <Text size="xs" muted>缩略图生成中…</Text>}
          </Box>
        </ListItem>
      </List>
      <List label={`资产名称 ${a.id}`}>
        <ListItem onPress={() => set(detailId, a.id)}>
          <Box shrink>
            <Text size="sm" truncate>{a.prompt || a.id}</Text>
          </Box>
        </ListItem>
      </List>
      {marks.length ? <Text size="xs" muted>{marks.join(' · ')}</Text> : null}
    </Stack>
  )
}

function Image({ src, alt, fit, size }: { src: string; alt: string; fit?: 'contain' | 'cover'; size?: 'xs' | 'sm' | 'md' | 'lg' | 'full' }) {
  // src 是 worker 用 sips 生成、落在插件目录内的缩略图相对路径（Image 组件只认插件文件）。
  return <OrcaImage src={src} alt={alt} fit={fit ?? 'cover'} size={size} />
}

function AssetsView() {
  const list = read(filtered)
  const all = read(assets)
  const allTags = read(tags)
  const tag = read(activeTag)
  if (all === null) return <Spinner label="加载资产" />
  if (all.length === 0) {
    return (
      <EmptyState
        title="还没有生图资产"
        description="在「创作」里发起第一次生成，或让 Agent 通过 MCP 工具生图；图片会自动入库。"
        icon="star"
      />
    )
  }
  return (
    <Stack gap="sm">
      <Input
        label="搜索"
        labelHidden
        type="search"
        placeholder="搜提示词、模型、文件名、标签…"
        value={read(search)}
        onChange={(v) => { set(search, v); void loadAssets() }}
      />
      {allTags.length ? (
        <Row gap="xs" wrap>
          <Button size="xs" variant={tag === '' ? 'solid' : 'ghost'} onPress={() => { set(activeTag, ''); void loadAssets() }}>全部</Button>
          {allTags.map((t) => (
            <Button key={t} size="xs" variant={tag === t ? 'solid' : 'ghost'} onPress={() => { set(activeTag, t); void loadAssets() }}>{t}</Button>
          ))}
        </Row>
      ) : null}
      <Text muted size="xs">{list.length} / {all.length} · {read(libRoot)} · 点缩略图打开原图，点名称进详情</Text>
      <Grid columns={3} gap="sm">
        {list.map((a) => <AssetTile key={a.id} a={a} />)}
      </Grid>
      {list.length === 0 ? <Text muted>没有匹配的资产。</Text> : null}
    </Stack>
  )
}

function DetailView() {
  const a = read(detailAsset)
  if (!a) return null
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading level={3}>资产详情</Heading>
        <IconButton icon="close" label="返回" onPress={() => set(detailId, null)} />
      </Row>
      <Card title={a.prompt ? a.prompt.slice(0, 60) : a.id}>
        <Stack gap="sm">
          <Text size="xs" muted>{a.file} · {a.width}x{a.height} · {a.format.toUpperCase()}{a.alpha ? ' · 透明' : ''} · {(a.bytes / 1024).toFixed(0)} KB</Text>
          <Text muted size="xs">生成于 {new Date(a.createdAt).toLocaleString()} · {a.interfaceName || ''}（{a.interfaceKind === 'local' ? '本地' : '云端'}） · 模型 {a.model || '?'}</Text>
          {a.prompt ? <Text>{a.prompt}</Text> : null}
          {a.note ? <Text size="xs" muted>备注：{a.note}</Text> : null}
          {a.referenceCount > 0 ? <Text size="xs" muted>参考图 {a.referenceCount} 张</Text> : null}
        </Stack>
      </Card>
      <Row gap="sm" wrap>
        <Button icon="folder" onPress={() => void plugin.request('assets.reveal', { id: a.id }).then(() => set(notice, { tone: 'success', text: '已在 Finder 中定位到该图片' })).catch((err: any) => set(notice, { tone: 'danger', text: `定位失败：${String(err?.message || err)}` }))}>在 Finder 中打开</Button>
        <Button icon="copy" onPress={() => void plugin.request('assets.copyPath', { id: a.id }).then(() => set(notice, { tone: 'success', text: '已复制文件路径到剪贴板' })).catch((err: any) => set(notice, { tone: 'danger', text: `复制失败：${String(err?.message || err)}` }))}>复制文件路径</Button>
        <Button icon="zap" onPress={() => void useAsReference(a)}>以此图为参考</Button>
        <Button icon="copy" onPress={() => void reusePrompt(a)}>复用提示词</Button>
        <Button tone="danger" variant="outline" icon="delete" onPress={() => void deleteAsset(a.id)}>删除</Button>
      </Row>
      <TagEditor a={a} />
      <Text size="xs" muted>原图在资产库里：{read(libRoot)}/{a.file}</Text>
    </Stack>
  )
}

function TagEditor({ a }: { a: AssetSummary }) {
  return (
    <Row gap="sm">
      <Input
        label="标签"
        defaultValue={(a.tags || []).join(' ')}
        placeholder="逗号或空格分隔"
        onSubmit={(v) => {
          const list = v.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean)
          void plugin.request('assets.annotate', { id: a.id, tags: list, note: a.note }).then(() => loadAssets())
        }}
      />
    </Row>
  )
}

/** 尺寸：自动 / 按比例（档位+宽高比，算出合规 WxH）/ 自定义宽高。 */
function SizePicker() {
  const s = read(settingsData)
  const mode = read(draftSizeMode)
  const computed = sizeFromTierRatio(read(draftTier), read(draftRatio))
  const effective = mode === 'auto' ? 'auto（由网关决定）' : mode === 'ratio' ? (computed || '档位/比例无效') : (read(draftSize) || s?.defaultSize || '1024x1536')
  const modeBtn = (v: string, label: string) => (
    <Button size="xs" variant={mode === v ? 'solid' : 'ghost'} onPress={() => set(draftSizeMode, v)}>{label}</Button>
  )
  return (
    <Stack gap="xs">
      <Text size="sm" weight="medium">尺寸</Text>
      <Row gap="xs" wrap>
        {modeBtn('auto', '自动')}
        {modeBtn('ratio', '按比例')}
        {modeBtn('custom', '自定义宽高')}
      </Row>
      {mode === 'ratio' ? (
        <Stack gap="xs">
          <Row gap="xs" wrap>
            {SIZE_TIERS.map((t) => (
              <Button key={t.value} size="xs" variant={read(draftTier) === t.value ? 'solid' : 'ghost'} onPress={() => set(draftTier, t.value)}>{t.label}</Button>
            ))}
          </Row>
          <Row gap="xs" wrap>
            {SIZE_RATIOS.map((a) => (
              <Button key={a.value} size="xs" variant={read(draftRatio) === a.value ? 'solid' : 'ghost'} onPress={() => set(draftRatio, a.value)}>{a.label}</Button>
            ))}
          </Row>
        </Stack>
      ) : null}
      {mode === 'custom' ? (
        <Input label="自定义宽高" labelHidden value={read(draftSize)} onChange={(v) => set(draftSize, v)} placeholder="如 2560x1440（两边 16 的倍数）" />
      ) : null}
      <Text size="xs" muted>将使用：{effective}</Text>
    </Stack>
  )
}

/** GPT Image 2.6 可选参数：质量 / 复杂度 / 格式 / 背景 / 审核。留空=不发送，老网关行为不变。 */
// Orca 的 Select 拒绝空字符串 value（会丢掉整批 options，显示不可用的占位控件），
// 所以用哨兵值表达「默认」，读写时映射成空串（=不写入请求体）。
const DEFAULT_OPTION = '__default__'
function AdvancedParams() {
  const open = read(showAdvanced)
  const opt = (values: string[]) => [
    { value: DEFAULT_OPTION, label: '默认（不发送）' },
    ...values.map((v) => ({ value: v, label: v })),
  ]
  const sel = (label: string, value: string, values: string[], onPick: (v: string) => void) => (
    <Field label={label}>
      <Select label={label} labelHidden value={value || DEFAULT_OPTION} options={opt(values)}
        onChange={(v) => onPick(v === DEFAULT_OPTION ? '' : v)} />
    </Field>
  )
  return (
    <Stack gap="xs">
      <Button size="xs" variant="ghost" icon="settings" onPress={() => set(showAdvanced, !open)}>
        {open ? '收起高级参数' : `更多：质量 ${read(draftQuality) || '默认'} · 复杂度 ${read(draftComplexity) || '默认'} · 格式 ${read(draftFormat) || '默认'} · 审核 ${read(draftModeration) || '默认'}`}
      </Button>
      {open ? (
        <Stack gap="sm">
          <Row gap="sm" wrap>
            {sel('质量 quality', read(draftQuality), QUALITY_VALUES, (v) => set(draftQuality, v))}
            {sel('复杂度 complexity', read(draftComplexity), COMPLEXITY_VALUES, (v) => set(draftComplexity, v))}
            {sel('格式 output_format', read(draftFormat), OUTPUT_FORMAT_VALUES, (v) => set(draftFormat, v))}
          </Row>
          <Row gap="sm" wrap>
            {sel('背景 background', read(draftBackground), BACKGROUND_VALUES, (v) => set(draftBackground, v))}
            {sel('审核 moderation', read(draftModeration), MODERATION_VALUES, (v) => set(draftModeration, v))}
          </Row>
        </Stack>
      ) : null}
    </Stack>
  )
}

/** Nano Banana 3 专属能力：8K / 拆层 / 分层 SVG / 放大 / 遮罩重绘 / 透明底。 */
function Nb3Params() {
  const task = read(draftTask)
  const isMask = task === TASK_MASK
  return (
    <Stack gap="sm">
      <Callout tone="accent">
        Gemini 原生通道 · Nano Banana 3 专属能力（8K / 拆层 / 分层 SVG / 遮罩 / 透明底）。
        按张计费，拆层按层计费；请求较慢（分层 SVG 可能 40s+）。
      </Callout>
      <Field label="任务类型">
        <Select
          label="任务类型"
          labelHidden
          value={task || DEFAULT_OPTION}
          options={[
            { value: DEFAULT_OPTION, label: '普通生成 / 编辑' },
            ...TASKS.filter((t) => t.value).map((t) => ({ value: t.value, label: t.label })),
            { value: TASK_MASK, label: '遮罩局部重绘（底图 + 黑白遮罩）' },
          ]}
          onChange={(v) => set(draftTask, v === DEFAULT_OPTION ? '' : v)}
        />
      </Field>
      <Field
        label="图层拆分（非官方参数）"
        hint="官方没有拆层这个 task 参数。勾选只是在提示词末尾追加一段固定文字，不会传给接口任何额外参数。"
      >
        <Stack gap="xs">
          <Switch
            label="在提示词末尾自动追加拆层指令"
            checked={read(draftInjectLayerHint)}
            onChange={(v) => set(draftInjectLayerHint, v)}
          />
          <Text size="xs" muted>
            会追加：{LAYER_HINT}
          </Text>
          <Text size="xs" muted>
            想自己控制分层措辞：保持不勾，直接把写法写进上面的提示词；若提示词里已提到「拆层/图层/layer」，即使勾选也不会重复追加。
          </Text>
        </Stack>
      </Field>
      <Row gap="sm" wrap>
        <Field label="档位">
          <Select label="档位" labelHidden value={read(draftImageSize)}
            options={IMAGE_SIZES.map((x) => ({ value: x.value, label: x.label }))}
            onChange={(v) => set(draftImageSize, v)} />
        </Field>
        <Field label="比例">
          <Select label="比例" labelHidden value={read(draftNbRatio)}
            options={NB3_RATIOS.map((x) => ({ value: x.value, label: x.label }))}
            onChange={(v) => set(draftNbRatio, v)} />
        </Field>
        <Field label="思考档位">
          <Select label="思考档位" labelHidden value={read(draftThinking) || DEFAULT_OPTION}
            options={[{ value: DEFAULT_OPTION, label: '默认（medium）' }, ...THINKING_LEVELS.filter((x) => x.value).map((x) => ({ value: x.value, label: x.label }))]}
            onChange={(v) => set(draftThinking, v === DEFAULT_OPTION ? '' : v)} />
        </Field>
      </Row>
      {task === 'SVG_LAYERING' ? (
        <Text size="xs" muted>分层 SVG 仅支持 1K / 2K；返回可编辑 SVG + PNG 预览，两张三文件都会入库。</Text>
      ) : null}
      {task === 'UPSCALE' ? (
        <Text size="xs" muted>放大任务请用上方「参考图」填源图（asset:资产id 或本地路径）；8K 源图需不低于 2K。</Text>
      ) : null}
      {isMask ? (
        <Stack gap="xs">
          <Field label="底图（不透明图）" hint="asset:资产id 或本地路径；遮罩必须与此图同尺寸">
            <Input label="底图" labelHidden value={read(draftBaseImage)} onChange={(v) => set(draftBaseImage, v)} placeholder="asset:abc123（不透明 JPG/PNG）" />
          </Field>
          <Field label="二值遮罩 PNG" hint="白区按提示词重绘，黑区原样保留；必须无损 PNG 且尺寸与底图一致">
            <Input label="遮罩" labelHidden value={read(draftMaskImage)} onChange={(v) => set(draftMaskImage, v)} placeholder="asset:def456（白改黑留的 PNG）" />
          </Field>
          <Button size="xs" variant="ghost" icon="image" onPress={() => set(view, 'assets')}>去资产页挑底图 / 遮罩（详情里「以此图为参考」可填参考图框）</Button>
        </Stack>
      ) : null}
      <Field label="背景">
        <Select label="背景" labelHidden value={read(draftBackground) || 'AUTO'}
          options={[
            { value: 'AUTO', label: 'AUTO（模型决定）' },
            { value: 'TRANSPARENT', label: 'TRANSPARENT（原生透明 PNG）' },
            { value: 'OPAQUE', label: 'OPAQUE（不透明）' },
          ]}
          onChange={(v) => set(draftBackground, v === 'AUTO' ? '' : v)} />
      </Field>
    </Stack>
  )
}

function CreateView() {
  const s = read(settingsData)
  const ifaces = s?.interfaces ?? []
  const iface = ifaces.find((i) => i.id === read(draftInterface)) ?? ifaces[0]
  const isLocal = iface?.kind === 'local'
  const isGemini = iface?.kind === 'gemini'
  const fetched = read(fetchedModels)[iface?.id ?? '']
  const opts = modelOptionsFor(iface, fetched)
  // Select 不接受空值选项：用「默认模型」本身作为首选项表达「跟默认」
  const modelOptions = opts.length
    ? opts
    : [{ value: iface?.defaultModel || '__none__', label: iface?.defaultModel || '（该接口还没有模型清单）' }]
  const modelSelect = (
    <Stack gap="xs">
      <Select
        label="模型"
        labelHidden
        value={read(draftModel) || iface?.defaultModel || ''}
        options={modelOptions}
        onChange={(v) => set(draftModel, v === (iface?.defaultModel || '') ? '' : v)}
      />
      <Row gap="sm" align="center">
        <Button size="xs" variant="ghost" icon="refresh" disabled={fetched?.loading} onPress={() => iface && void pullModels(iface.id)}>
          {fetched?.loading ? '拉取中…' : '拉取模型'}
        </Button>
        {fetched && !fetched.loading ? (
          fetched.ok
            ? <Text size="xs" muted>共 {fetched.models.length} 个模型</Text>
            : <Text size="xs" muted>拉取失败：{fetched.error || '未知错误'}</Text>
        ) : null}
      </Row>
    </Stack>
  )
  return (
    <Stack gap="md">
      <Heading level={3}>创作</Heading>
      <Field label="提示词" hint="按【构图】【人物】【场景】【光线】【画质】分段描述；图生图写清「保留什么、只改什么」">
        <Textarea
          label="提示词"
          labelHidden
          rows={6}
          value={read(draftPrompt)}
          onChange={(v) => set(draftPrompt, v)}
          placeholder="描述要生成什么…"
        />
      </Field>
      <Field label="参考图" hint="每行一个：本地路径，或 asset:资产id（详情页「以此图为参考」会自动填）">
        <Textarea
          label="参考图"
          labelHidden
          rows={2}
          value={read(draftImages)}
          onChange={(v) => set(draftImages, v)}
          placeholder="asset:abc123 或 D:\path\to\ref.png"
        />
      </Field>
      <Row gap="sm">
        <Field label="接口">
          <Select
            label="接口"
            labelHidden
            value={read(draftInterface) || iface?.id || ''}
            options={ifaces.map((i) => ({ value: i.id, label: `${i.name}（${i.kindLabel}${i.isDefault ? ' · 默认' : ''}）` }))}
            onChange={(v) => {
              set(draftInterface, v); set(draftModel, '')
              // 换接口：没有缓存就自动拉取该接口的全部模型
              if (!read(fetchedModels)[v] && !pullInFlight.has(v)) {
                pullInFlight.add(v)
                void pullModels(v).finally(() => pullInFlight.delete(v))
              }
            }}
          />
        </Field>
        {!isLocal ? (
          <Field label="模型">{modelSelect}</Field>
        ) : null}
      </Row>
      {isGemini ? (
        <Nb3Params />
      ) : (
        <>
          <SizePicker />
          <Row gap="sm">
            {!isLocal ? (
              <Field label="张数">
                <Select
                  label="张数"
                  labelHidden
                  value={read(draftCount)}
                  options={[1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))}
                  onChange={(v) => set(draftCount, v)}
                />
              </Field>
            ) : null}
          </Row>
          {!isLocal ? <AdvancedParams /> : null}
        </>
      )}
      {read(generating) ? (
        <Row gap="sm" align="center">
          <Spinner label="生成中" />
          <Text muted>{read(genStage) || '生成中…'}</Text>
        </Row>
      ) : (
        <Button tone="accent" icon="zap" onPress={() => void startGenerate()} disabled={!read(draftPrompt).trim()}>
          生成
        </Button>
      )}
      <GenResult />
    </Stack>
  )
}

function GenResult() {
  const r = read(genResult)
  if (!r) return null
  return (
    <Callout tone={r.ok ? 'success' : 'danger'} title={r.ok ? '完成' : '失败'}>
      <Text size="xs">{r.lines}</Text>
    </Callout>
  )
}

function Field(props: { label: string; hint?: string; children?: unknown }) {
  return (
    <Stack gap="xs">
      <Text size="sm" weight="medium">{props.label}</Text>
      {props.children as never}
      {props.hint ? <Text size="xs" muted>{props.hint}</Text> : null}
    </Stack>
  )
}

// ---- 设置 ----

function emptyIfaceForm(): Record<string, string> {
  return { id: '', name: '', kind: 'cloud', baseUrl: '', defaultModel: '' }
}

function SettingsView() {
  const s = read(settingsData)
  const editing = read(editingId)
  if (editing !== null) return <InterfaceEditor />
  const list = s?.interfaces ?? []
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading level={3}>设置</Heading>
        <Button icon="add" onPress={() => { set(editForm, emptyIfaceForm()); set(editKind, 'cloud'); set(editingId, 'new') }}>新增接口</Button>
      </Row>
      {list.length === 0 ? (
        <EmptyState
          title="还没有接口"
          description="添加一个云端图片 API 或本地 ComfyUI 接口后即可生图。"
          icon="plug"
        />
      ) : (
        <Stack gap="sm">
          {list.map((it) => (
            <Card key={it.id} title={`${it.name}${it.isDefault ? ' ★' : ''}`} description={`${it.kindLabel} · ${it.baseUrl || '(未填地址)'} · 默认模型 ${it.defaultModel || '(未设)'}`}>
              <Row gap="xs">
                {it.key.hasKey ? <Badge tone="success">密钥就绪 {it.key.masked}</Badge> : it.kind === 'cloud' ? <Badge tone="warning">缺密钥</Badge> : <Badge>无需密钥</Badge>}
                {it.isDefault ? <Badge tone="accent">默认</Badge> : null}
              </Row>
              <Row gap="xs">
                {!it.isDefault ? <Button size="sm" onPress={() => void plugin.request('settings.setDefault', { id: it.id }).then(loadSettings)}>设为默认</Button> : null}
                <Button size="sm" variant="outline" onPress={() => {
                  set(editForm, {
                    id: it.id, name: it.name, kind: it.kind, baseUrl: it.baseUrl, defaultModel: it.defaultModel,
                    comfy: (it as any).comfy ? JSON.parse(JSON.stringify((it as any).comfy)) : {},
                  } as any)
                  set(editKind, (it.kind === 'local' || it.kind === 'gemini' ? it.kind : 'cloud') as 'cloud' | 'gemini' | 'local')
                  set(editingId, it.id)
                  set(editKey, '')
                }}>编辑</Button>
                <Button size="sm" tone="danger" variant="outline" onPress={() => void plugin.request('settings.removeInterface', { id: it.id }).then(loadSettings)}>删除</Button>
              </Row>
            </Card>
          ))}
        </Stack>
      )}
      <DefaultsEditor />
      <LibraryView />
    </Stack>
  )
}

/**
 * 模型选择器：拉取某接口的全部模型，下拉选择一个作为默认模型。
 * 接口还没保存时先自动保存（含行内密钥），再拉取。
 * fetched 由调用方传入缓存；编辑器内用它自己的请求结果。
 */
function ModelPicker(props: {
  interfaceId: string
  canPull: boolean
  defaultModel: string
  manualModels: string[]
  onPick: (id: string) => void
}) {
  const key = props.interfaceId || '__unsaved__'
  const cached = read(fetchedModels)[key]
  const loading = cached?.loading === true
  const pull = async () => {
    if (!props.canPull) {
      set(notice, { tone: 'neutral', text: '先填 API 地址' })
      return
    }
    // 编辑器里：接口/密钥可能还没保存 → 先保存再拉取
    if (!props.interfaceId) {
      try {
        const savePayload: Record<string, unknown> = { iface: read(editForm) as any }
        if (read(editKey).trim()) savePayload.apiKey = read(editKey).trim()
        const saved = await plugin.request('settings.saveInterface', savePayload)
        // 取回真实 id（normalizeInterface 生成的）
        const list = saved.settings?.interfaces as any[]
        const id = list?.length ? list[list.length - 1].id : ''
        set(editForm, { ...(read(editForm) as any), id } as any)
        if (read(editKey).trim()) await plugin.request('key.save', { interfaceId: id, key: read(editKey).trim() })
        await loadSettings()
        update(fetchedModels, (m) => ({ ...m, [id]: { ok: false, loading: true, error: '', models: [] } }))
        const r = await plugin.request('models.pull', { interfaceId: id })
        update(fetchedModels, (m) => ({ ...m, [id]: { ok: r.ok, loading: false, error: r.error || '', models: (r.models as any) || [] } }))
        set(editingId, id) // 从「新建」转入编辑已保存接口
      } catch (err: any) {
        set(notice, { tone: 'danger', text: String(err?.message || err) })
      }
      return
    }
    // 已保存接口：编辑器里刚输入的密钥可能还没落盘 → 先保存（有输入才写），再拉取
    try {
      if (read(editKey).trim()) {
        await plugin.request('key.save', { interfaceId: props.interfaceId, key: read(editKey).trim() })
        set(editKey, '') // 已落盘，清空输入框（避免误以为还没保存）
        await loadSettings()
      }
    } catch (err: any) {
      set(notice, { tone: 'danger', text: `密钥保存失败：${String(err?.message || err)}` })
      return
    }
    await pullModels(props.interfaceId)
  }
  const loadingNow = key === '__unsaved__'
    ? read(fetchedModels)[read(editForm)?.id as string]?.loading === true
    : loading
  const cachedNow = key === '__unsaved__'
    ? read(fetchedModels)[read(editForm)?.id as string]
    : cached
  const opts = modelOptionsFor(
    { defaultModel: props.defaultModel, models: props.manualModels } as InterfaceSummary,
    cachedNow,
  )
  const selectOpts = opts.length
    ? opts
    : [{ value: props.defaultModel || '__none__', label: props.defaultModel || '（先拉取或手填默认模型）' }]
  return (
    <Stack gap="xs">
      <Select
        label="默认模型"
        value={props.defaultModel || ''}
        placeholder={props.defaultModel ? undefined : '选择默认模型'}
        options={selectOpts}
        onChange={props.onPick}
      />
      <Row gap="sm" align="center">
        <Button size="xs" variant="ghost" icon="refresh" disabled={loadingNow} onPress={() => void pull()}>
          {loadingNow ? '拉取中…' : '拉取模型'}
        </Button>
        {cachedNow && !loadingNow ? (
          cachedNow.ok
            ? <Text size="xs" muted>共 {cachedNow.models.length} 个模型，选择后作为默认</Text>
            : <Text size="xs" muted>拉取失败：{cachedNow.error || '未知错误'}</Text>
        ) : null}
      </Row>
    </Stack>
  )
}

function InterfaceEditor() {
  const form = read(editForm) ?? emptyIfaceForm()
  const isNew = read(editingId) === 'new'
  const kind = read(editKind)
  // 本地接口的 comfy 参数（对齐原面板设置页）
  const comfy: any = (form as any).comfy ?? {}
  const setComfy = (k: string, v: string) => {
    const next: any = { ...comfy }
    if (k === 't2i' || k === 'i2i') {
      next.workflows = { ...(comfy.workflows || {}), [k]: v }
    } else {
      next[k] = v
    }
    set(editForm, { ...form, comfy: next } as any)
  }
  const save = async () => {
    try {
      const iface: Record<string, unknown> = {
        name: form.name,
        kind,
        baseUrl: form.baseUrl,
        defaultModel: form.defaultModel,
        ...(kind === 'local' ? { comfy } : {}),
      }
      if (form.id) iface.id = form.id
      const keyText = read(editKey).trim()
      // 新建接口 id 由 worker 生成：用行内 apiKey 让 worker 在保存后按 id 落密钥。
      await plugin.request('settings.saveInterface', keyText ? { iface, apiKey: keyText } : { iface })
      if (keyText && form.id) {
        await plugin.request('key.save', { interfaceId: form.id, key: keyText })
      }
      set(editingId, null)
      await loadSettings()
    } catch (err: any) {
      set(notice, { tone: 'danger', text: String(err?.message || err) })
    }
  }
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading level={3}>{isNew ? '新增接口' : `编辑 ${form.name || form.id}`}</Heading>
        <IconButton icon="close" label="返回" onPress={() => set(editingId, null)} />
      </Row>
      <Input label="名称" value={form.name} placeholder="如：云端主接口 / 本地 ComfyUI" onChange={(v) => set(editForm, { ...form, name: v })} />
      <Field label="接口类型">
        <Select label="接口类型" labelHidden value={kind}
          options={[
            { value: 'cloud', label: '云端 API（OpenAI 兼容）' },
            { value: 'gemini', label: 'Gemini 原生（NB3 全部能力）' },
            { value: 'local', label: '本地 ComfyUI' },
          ]}
          onChange={(v) => set(editKind, v as 'cloud' | 'gemini' | 'local')} />
      </Field>
      {kind === 'gemini' ? (
        <Stack gap="sm">
          <Input label="Gemini 网关地址" value={form.baseUrl} placeholder="https://aihubmix.com/gemini" onChange={(v) => set(editForm, { ...form, baseUrl: v })} />
          <Input label="密钥" type="password" value={read(editKey)} placeholder="网关 key（保存后加密存储，只显示末 4 位）" onChange={(v) => set(editKey, v)} />
          <Input label="默认模型" value={form.defaultModel} placeholder="gemini-nano-banana-3" onChange={(v) => set(editForm, { ...form, defaultModel: v })} />
          <Text size="xs" muted>填 Gemini 原生根地址（不带 /v1beta）。已知可用：AIHubMix https://aihubmix.com/gemini、老张 https://api.laozhang.ai、CometAPI https://api.cometapi.com。用各家的 key；按张计费，无免费额度。</Text>
          <Text size="xs" muted>模型固定清单：gemini-nano-banana-3（旗舰）/ gemini-nano-banana-2.1 / gemini-3-pro-image。保存后可在创作页用 NB3 专属控件。</Text>
        </Stack>
      ) : kind === 'cloud' ? (
        <Stack gap="sm">
          <Input label="API 地址" value={form.baseUrl} placeholder="https://api.example.com/v1" onChange={(v) => set(editForm, { ...form, baseUrl: v })} />
          <Input label="密钥" type="password" value={read(editKey)} placeholder="sk-…（保存后加密存储，只显示末 4 位）" onChange={(v) => set(editKey, v)} />
          <ModelPicker
            interfaceId={form.id}
            canPull={Boolean(form.baseUrl.trim())}
            defaultModel={form.defaultModel}
            manualModels={[]}
            onPick={(id) => set(editForm, { ...form, defaultModel: id })}
          />
          <Text size="xs" muted>填好地址（和密钥）后点「拉取模型」自动获取全部模型；不拉取也可以手填默认模型。</Text>
        </Stack>
      ) : (
        <Stack gap="sm">
          <Input label="ComfyUI 地址" value={form.baseUrl} placeholder="http://127.0.0.1:8188" onChange={(v) => set(editForm, { ...form, baseUrl: v })} />
          <Text size="xs" muted>本地接口不需要密钥；工作流模板默认用插件自带模板，可在下方填自定义 API 模板路径覆盖。</Text>
          <ModelPicker
            interfaceId={form.id}
            canPull={Boolean(form.baseUrl.trim())}
            defaultModel={form.defaultModel}
            manualModels={[]}
            onPick={(id) => set(editForm, { ...form, defaultModel: id })}
          />
          <Input
            label="覆盖默认模型（可选）"
            defaultValue={form.defaultModel || ''}
            placeholder="留空用模板自带模型名"
            onChange={(v) => set(editForm, { ...form, defaultModel: v })}
          />
          <Input
            label="文生图模板路径"
            defaultValue={comfy.workflows?.t2i || ''}
            placeholder="留空用自带模板"
            onChange={(v) => setComfy('t2i', v)}
          />
          <Input
            label="图生图模板路径"
            defaultValue={comfy.workflows?.i2i || ''}
            placeholder="留空用自带模板"
            onChange={(v) => setComfy('i2i', v)}
          />
          <Input label="反向提示词" defaultValue={comfy.negative || ''} onChange={(v) => setComfy('negative', v)} />
          <Row gap="sm">
            <Input label="步数" defaultValue={comfy.steps ? String(comfy.steps) : ''} placeholder="25" onChange={(v) => setComfy('steps', v)} />
            <Input label="CFG" defaultValue={comfy.cfg ? String(comfy.cfg) : ''} placeholder="2.5" onChange={(v) => setComfy('cfg', v)} />
          </Row>
          <Text size="xs" muted>模板路径按槽位覆盖：只填想换的槽位，其它槽位继续用自带模板。</Text>
        </Stack>
      )}
      <Row gap="sm">
        <Button tone="accent" onPress={() => void save()}>保存</Button>
        <Button variant="ghost" onPress={() => set(editingId, null)}>取消</Button>
      </Row>
    </Stack>
  )
}

function DefaultsEditor() {
  const s = read(settingsData)
  if (!s) return null
  return (
    <Card title="默认生成参数">
      <Row gap="sm">
        <Input
          label="默认画幅"
          defaultValue={s.defaultSize}
          onChange={(v) => set(cfgSize, v)}
        />
        <Select
          label="默认张数"
          defaultValue={String(s.defaultCount)}
          options={[1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))}
          onChange={(v) => set(cfgCount, v)}
        />
        <Button size="sm" onPress={() => void plugin.request('settings.saveDefaults', { defaultSize: read(cfgSize).trim(), defaultCount: Number(read(cfgCount)) }).then(loadSettings)}>保存</Button>
      </Row>
    </Card>
  )
}

function LibraryView() {
  const s = read(settingsData)
  const lib = s?.library
  const pathA = libPathDraft
  return (
    <Card title="资产库位置" description={`当前：${lib?.root || s?.libraryRoot || ''}`}>
      <Stack gap="sm">
        <Text size="xs" muted>
          来源：{lib?.source === 'env' ? '环境变量 IMAGE_ASSETS_ROOT（锁定，改路径不生效）' : lib?.source === 'custom' ? '自定义路径' : '出厂默认'}
          {lib?.locked ? ' · 已锁' : ''}{lib?.pendingMove ? ' · 有未完成的搬迁' : ''}
        </Text>
        <Input label="新位置" value={read(pathA)} placeholder="D:\生图资产" onChange={(v) => set(pathA, v)} />
        <Row gap="xs">
          <Button size="sm" onPress={async () => {
            try {
              const v = await plugin.request('library.validate', { root: read(pathA).trim() })
              set(notice, v.ok ? { tone: 'success', text: '路径可用' } : { tone: 'danger', text: v.error })
            } catch (err: any) { set(notice, { tone: 'danger', text: String(err?.message || err) })
            }
          }}>校验</Button>
          <Button size="sm" disabled={lib?.locked} onPress={() => void plugin.request('library.switchOnly', { root: read(pathA).trim() }).then(() => { void loadSettings(); void loadAssets() })}>只切换</Button>
          <Button size="sm" disabled={lib?.locked} onPress={() => void plugin.request('library.move', { root: read(pathA).trim() }).then(() => { void loadSettings(); void loadAssets() })}>整库搬迁</Button>
          <Button size="sm" variant="ghost" disabled={lib?.locked} onPress={() => void plugin.request('library.reset').then(() => { void loadSettings(); void loadAssets() })}>回到默认</Button>
        </Row>
      </Stack>
    </Card>
  )
}

// ---- root ----

export default function Panel() {
  const v = read(view)
  const id = read(detailId)
  const n = read(notice)
  return (
    <Stack gap="md">
      {n && id !== null && v === 'assets' ? <Callout tone={n.tone} title="提示"><Text size="xs">{n.text}</Text></Callout> : null}
      {id !== null && v === 'assets' ? <DetailView /> : (
        <Stack gap="md">
          <Header />
          {n ? <Callout tone={n.tone} title="提示"><Text size="xs">{n.text}</Text></Callout> : null}
          {v === 'assets' ? <AssetsView /> : v === 'create' ? <CreateView /> : <SettingsView />}
        </Stack>
      )}
    </Stack>
  )
}
