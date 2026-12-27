// dsh-go-local-dream —— 直接调用 Local Dream 的原生 /generate 接口。
//
// 与其他 OpenAI 兼容通道不同，这里把 Local Dream 的
// 全部生成参数原样发给它的原生 /generate（SSE），包括 steps、cfg、scheduler、
// negative_prompt、width/height、image/mask、denoise_strength、ultrafix、
// tile_size、reference_images 等。结果保存为 PNG 并尽量内联成附件。

import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

export const name = 'dsh-go-local-dream'
export const inject = ['tools']

const DEFAULT_BASE = 'http://127.0.0.1:8081'
const SCHEDULERS = new Set([
  'dpm', 'dpm_karras', 'dpm_sde', 'dpm_sde_karras',
  'euler', 'euler_karras', 'euler_a', 'euler_a_karras', 'eulera',
  'lcm',
])
const OUTPUT_FORMATS = new Set(['png', 'jpeg', 'raw'])
const PREVIEW_FORMATS = new Set(['raw', 'png', 'jpeg'])
const CJK_RE = /[\u3400-\u9fff]/u
const translateCache = new Map()
let hostTranslator = null

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SETTINGS_FILE = join(PLUGIN_DIR, 'data', 'settings.json')

/** 面板里保存的默认参数；localdream_generate 未传的字段会用这些值。 */
const DEFAULT_SETTINGS = {
  prompt: '',
  prompt_en: '',
  prompt_zh: '',
  prompt_mode: 'zh',
  negative_prompt: '',
  steps: 20,
  cfg: 7.5,
  seed: null,
  scheduler: 'dpm',
  width: 512,
  height: 512,
  size: null,
  use_opencl: false,
  show_diffusion_process: false,
  show_diffusion_stride: 1,
  image: '',
  mask: '',
  denoise_strength: 0.6,
  aspect_ratio: '',
  ultrafix: false,
  tile_size: null,
  reference_images: [],
  preview_format: 'raw',
  output_format: 'png',
  timeout_ms: 600000,
}
const PARAM_KEYS = Object.keys(DEFAULT_SETTINGS).filter((key) => !['prompt_en', 'prompt_zh', 'prompt_mode'].includes(key))

/** 面板小贴士：每个参数的作用、范围和注意事项。 */
const TIPS = {
  zh: {
    prompt: '提示词：描述主体、风格、构图、光线和主色调。中文会自动用内置 Bing 翻译成英文；点下方「翻译成英文」会翻译并保存，再点「切回中文」可来回切换。这里留空时，聊天里直接给 localdream_generate 的 prompt 会生效。',
    negative_prompt: '负面提示词：写不想出现的内容，例如 blurry、extra fingers、watermark。只用于抑制这些元素，不会出现在结果里；留空表示不加。英文关键词通常更稳定。',
    steps: '步数：去噪采样迭代次数。越多细节通常越好，但耗时线性增加；太少容易糊或没画完。SD1.5/SDXL 常用 20–30；LCM/Turbo 类模型 4–8 即可。默认 20。',
    cfg: 'CFG Scale：提示词引导强度。越高越贴合提示词，但过高会过饱和、僵硬或崩坏；越低越自由。常用 5–8；LCM、Turbo、Flux 等蒸馏模型通常用 1–2。',
    seed: '种子：决定随机噪声的编号。固定 seed 和参数可以复现同一张图；换 seed 会换构图。留空由 Local Dream 随机；生成结果会显示实际 seed，可复制回来微调。',
    scheduler: '采样器：决定每一步如何去噪。Euler 通用稳定；DPM++ 2M Karras 细节更丰富；带 Karras 的选项使用 Karras 噪声调度；LCM 只适合 LCM/Turbo 模型。换采样器会改变画面和速度。',
    width: '宽：输出图片宽度，必须是 8 的倍数。SD1.5 常用 512，SDXL 常用 1024；超过模型训练分辨率容易崩坏，也更吃内存。',
    height: '高：输出图片高度，必须是 8 的倍数。与宽度一起决定画幅；SD1.5 常用 512，SDXL 常用 1024。过大容易重复构图或内存不足。',
    size: '方形边长（可选）：同时把宽和高设为这个值；填了会覆盖上面的宽/高。适合只要 1:1 方图；留空则使用宽、高两个字段。',
    output_format: '输出格式：PNG 无损、文件较大；JPEG 体积小但有压缩损失；raw 让 Local Dream 返回未压缩原始字节，插件按内容识别后仍会保存为 PNG/JPEG。',
    denoise_strength: '重绘强度：只在图生图/局部重绘时生效，范围 0–1。0 完全保留原图，1 完全重画；0.3–0.6 适合轻微修改，0.6–0.8 改动较大。纯文生图时无效。',
    aspect_ratio: '画幅比例（仅 SDXL/Anima）：写 3:4、16:9 这类比例。模型先按 1024 固定画布生成，再按比例裁切/填充；开启 UltraFix 时不生效。留空则用宽高。',
    use_opencl: 'OpenCL：让 CPU 版模型用 GPU（OpenCL）加速。部分模型/设备支持；每个分辨率首次运行会生成缓存、明显变慢，之后会快一些。遇到花图或崩溃可关闭。',
    show_diffusion_process: '过程预览：仅 NPU 模型生效，生成过程中会返回中间图，速度变慢。插件只使用最终图，但这些事件会用于实时进度显示；平时建议关闭。',
    show_diffusion_stride: '预览间隔：每多少步返回一次过程预览图。数字越小预览越频繁、越慢；仅在开启过程预览时有效。',
    ultrafix: 'UltraFix：用分块 img2img 对整张图精修/放大，适合大图和动漫模型，耗时较长且发热。必须提供输入图，且不能同时用蒙版；建议去噪步数 / 总步数 ≤ 0.5。开启时画幅比例不生效。',
    tile_size: 'UltraFix 分块边长：每个分块的大小，必须是 8 的倍数。SD1.5 默认 512，SDXL 固定 1024；越大越吃内存、越慢。只有开启 UltraFix 时生效。',
    preview_format: '预览格式：过程预览图的返回格式（raw/PNG/JPEG）。只影响中间预览，不影响最终保存的图片；raw 体积小但需要客户端解码。',
    timeout_ms: '超时（毫秒）：插件等待 Local Dream 的最长时间，默认 600000（10 分钟），最长 1800000（30 分钟）。超时会中止等待并报错；这是插件自己的客户端限制，不是 Local Dream 参数。',
    image: '输入图：图生图的底图，可填本机路径、http(s) URL、data URI 或 base64。提供后才会进入 img2img，重绘强度才生效；也可以点「选择图片」直接选。',
    mask: '蒙版：局部重绘，需要先有输入图。白色区域会被重绘，黑色区域保持原图；蒙版会缩放到输出尺寸。可填路径/URL 或点「选择蒙版」；不能与 UltraFix 同时使用。',
    reference_images: '参考图：给支持参考编辑的模型（如 FLUX/Qwen 等）提供参考，用于保持人物、风格或构图，不是 img2img。每行一个路径/URL，最多 4 张；可点「选择参考图」追加。',
    connection: '连接：每 2 秒探测一次 Local Dream 的 /health，显示在线状态、延迟和地址。点「立即测试连接」会立刻再测一次。离线时通常是 App 没加载模型，或后台服务被系统停掉。',
    generation: '生成进度：localdream_generate 调用期间解析 Local Dream 的 progress 事件，显示翻译/准备/连接/生成/保存阶段、步数、百分比和耗时。',
    memory: '内存：读取 /proc/meminfo 的 MemTotal 和 MemAvailable，显示系统已用/总内存和占用百分比；不是 Local Dream 进程单独占用。',
  },
  en: {
    prompt: 'Prompt: describe subject, style, composition, lighting and palette. Chinese is auto-translated to English with built-in Bing; the button below translates and saves, and the same button switches back. Leave empty to use the prompt passed to localdream_generate in chat.',
    negative_prompt: 'Negative prompt: things you do not want, e.g. blurry, extra fingers, watermark. Used only to suppress them and not shown in the result; leave empty for none. English keywords are usually more reliable.',
    steps: 'Steps: number of denoising iterations. More steps usually add detail but cost time linearly; too few look blurry or unfinished. SD1.5/SDXL commonly 20–30; LCM/Turbo models 4–8. Default 20.',
    cfg: 'CFG Scale: prompt guidance strength. Higher follows the prompt more closely, but too high causes oversaturation, stiffness or artifacts; lower is freer. Commonly 5–8; distilled models like LCM, Turbo and Flux usually use 1–2.',
    seed: 'Seed: the random-noise number. A fixed seed and parameters reproduce the same image; changing it changes composition. Empty means Local Dream picks randomly; the result shows the actual seed so you can copy it back.',
    scheduler: 'Sampler: how each denoising step is taken. Euler is general and stable; DPM++ 2M Karras gives more detail; Karras variants use the Karras noise schedule; LCM is for LCM/Turbo models only. Changing it changes the image and speed.',
    width: 'Width: output width, must be a multiple of 8. SD1.5 commonly 512, SDXL commonly 1024; above the training size often breaks and uses more memory.',
    height: 'Height: output height, must be a multiple of 8. Together with width it sets the frame; SD1.5 commonly 512, SDXL commonly 1024. Too large often repeats composition or runs out of memory.',
    size: 'Square size (optional): sets both width and height to this value and overrides them. Useful when you only need a 1:1 square; leave empty to use Width and Height.',
    output_format: 'Output format: PNG is lossless and larger; JPEG is smaller with some loss; raw asks Local Dream for uncompressed bytes, and the plugin still detects and saves PNG/JPEG.',
    denoise_strength: 'Denoise strength: only effective for img2img / inpainting, 0–1. 0 keeps the original, 1 repaints everything; 0.3–0.6 for small edits, 0.6–0.8 for bigger changes. Ignored for text-to-image.',
    aspect_ratio: 'Aspect ratio (SDXL/Anima only): e.g. 3:4 or 16:9. The model generates on a fixed 1024 canvas, then crops/pads to this ratio; ignored when UltraFix is on. Empty uses Width/Height.',
    use_opencl: 'OpenCL: lets CPU models use the GPU via OpenCL. Supported by some models/devices; the first run at each resolution builds caches and is much slower, later runs are faster. Turn off if you see artifacts or crashes.',
    show_diffusion_process: 'Show process: NPU models only. Returns intermediate previews during generation and slows it down. The plugin uses only the final image, but these events drive the live progress; keep it off normally.',
    show_diffusion_stride: 'Preview stride: return a process preview every N steps. Smaller means more frequent and slower; only effective with Show process enabled.',
    ultrafix: 'UltraFix: tiled img2img refinement/upscaling for large images and anime models; slow and heats the device. Requires an input image and cannot be combined with a mask; keep denoise steps / total steps ≤ 0.5. Aspect ratio is ignored while on.',
    tile_size: 'UltraFix tile size: size of each tile, a multiple of 8. SD1.5 defaults to 512, SDXL is fixed at 1024; larger uses more memory and is slower. Only effective with UltraFix on.',
    preview_format: 'Preview format: format of intermediate preview images (raw/PNG/JPEG). Only affects previews, not the saved result; raw is smaller but needs client decoding.',
    timeout_ms: 'Timeout (ms): how long the plugin waits for Local Dream. Default 600000 (10 min), max 1800000 (30 min). On timeout the wait aborts with an error; this is a plugin-side limit, not a Local Dream parameter.',
    image: 'Image: the base image for img2img. Accepts a local path, http(s) URL, data URI or base64. Only when provided does img2img (and denoise strength) take effect; or use Choose image.',
    mask: 'Mask: inpainting, requires an input image. White areas are repainted, black areas are kept; the mask is scaled to the output size. Path/URL or Choose mask; cannot be used with UltraFix.',
    reference_images: 'Reference images: for models with reference editing (e.g. FLUX/Qwen) to keep a person, style or composition; not img2img. One path/URL per line, up to 4; Choose references appends.',
    connection: 'Connection: probes Local Dream /health every 2 seconds and shows status, latency and address. Test connection probes again immediately. Offline usually means the App has not loaded a model, or the background service was stopped.',
    generation: 'Generation: during a localdream_generate call the plugin parses Local Dream progress events and shows stage, steps, percent and elapsed time.',
    memory: 'Memory: reads MemTotal and MemAvailable from /proc/meminfo and shows system used/total and percent; not the Local Dream process alone.',
  },
}

/** 生成一个可折叠的小贴士节点；不支持 collapsible 的旧 App 退回普通说明文字。 */
function tipView(key, label, zh, supportsCollapsible) {
  const text = TIPS[zh ? 'zh' : 'en']?.[key]
  if (!text) return null
  if (!supportsCollapsible) return { type: 'text', tone: 'muted', text }
  return {
    type: 'collapsible',
    label: zh ? `小贴士 · ${label}` : `Tip · ${label}`,
    expanded: false,
    children: [{ type: 'text', tone: 'muted', text }],
  }
}


function normalizeSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)
  const optNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const bool = (v, fallback) => (typeof v === 'boolean' ? v : fallback)
  const text = (v, fallback = '') => (typeof v === 'string' ? v : fallback)
  const refs = Array.isArray(s.reference_images)
    ? s.reference_images.filter((x) => typeof x === 'string' && x.trim() !== '').map((x) => x.trim())
    : typeof s.reference_images === 'string'
      ? s.reference_images.split(/\r?\n/u).map((x) => x.trim()).filter(Boolean)
      : []
  return {
    prompt: text(s.prompt),
    prompt_en: text(s.prompt_en),
    prompt_zh: text(s.prompt_zh),
    prompt_mode: ['zh', 'en', 'plain'].includes(String(s.prompt_mode))
      ? String(s.prompt_mode)
      : (hasCjk(s.prompt) ? 'zh' : (text(s.prompt) ? 'plain' : 'zh')),
    negative_prompt: text(s.negative_prompt),
    steps: num(s.steps, DEFAULT_SETTINGS.steps),
    cfg: num(s.cfg, DEFAULT_SETTINGS.cfg),
    seed: optNum(s.seed),
    scheduler: SCHEDULERS.has(String(s.scheduler)) ? String(s.scheduler) : DEFAULT_SETTINGS.scheduler,
    width: num(s.width, DEFAULT_SETTINGS.width),
    height: num(s.height, DEFAULT_SETTINGS.height),
    size: optNum(s.size),
    use_opencl: bool(s.use_opencl, DEFAULT_SETTINGS.use_opencl),
    show_diffusion_process: bool(s.show_diffusion_process, DEFAULT_SETTINGS.show_diffusion_process),
    show_diffusion_stride: num(s.show_diffusion_stride, DEFAULT_SETTINGS.show_diffusion_stride),
    image: text(s.image),
    mask: text(s.mask),
    denoise_strength: num(s.denoise_strength, DEFAULT_SETTINGS.denoise_strength),
    aspect_ratio: text(s.aspect_ratio),
    ultrafix: bool(s.ultrafix, DEFAULT_SETTINGS.ultrafix),
    tile_size: optNum(s.tile_size),
    reference_images: refs,
    preview_format: PREVIEW_FORMATS.has(String(s.preview_format)) ? String(s.preview_format) : DEFAULT_SETTINGS.preview_format,
    output_format: OUTPUT_FORMATS.has(String(s.output_format)) ? String(s.output_format) : DEFAULT_SETTINGS.output_format,
    timeout_ms: num(s.timeout_ms, DEFAULT_SETTINGS.timeout_ms),
  }
}

async function readSettings() {
  try {
    const text = await readFile(SETTINGS_FILE, 'utf8')
    return normalizeSettings(JSON.parse(text))
  } catch {
    return normalizeSettings(DEFAULT_SETTINGS)
  }
}

async function writeSettings(settings) {
  const normalized = normalizeSettings(settings)
  await mkdir(dirname(SETTINGS_FILE), { recursive: true })
  const temp = `${SETTINGS_FILE}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 })
  await rename(temp, SETTINGS_FILE)
  return normalized
}

function formFromSettings(settings) {
  const s = normalizeSettings(settings)
  return {
    prompt: s.prompt,
    prompt_en: s.prompt_en,
    prompt_zh: s.prompt_zh,
    prompt_mode: s.prompt_mode,
    negative_prompt: s.negative_prompt,
    steps: s.steps,
    cfg: s.cfg,
    seed: s.seed,
    scheduler: s.scheduler,
    width: s.width,
    height: s.height,
    size: s.size,
    use_opencl: s.use_opencl,
    show_diffusion_process: s.show_diffusion_process,
    show_diffusion_stride: s.show_diffusion_stride,
    image: s.image,
    mask: s.mask,
    denoise_strength: s.denoise_strength,
    aspect_ratio: s.aspect_ratio,
    ultrafix: s.ultrafix,
    tile_size: s.tile_size,
    reference_images: s.reference_images.join('\n'),
    preview_format: s.preview_format,
    output_format: s.output_format,
    timeout_ms: s.timeout_ms,
  }
}

function formValuesToRaw(values) {
  const raw = {}
  if (!values || typeof values !== 'object') return raw
  for (const [key, value] of Object.entries(values)) {
    const match = /^data\.form\.([A-Za-z_][A-Za-z0-9_-]*)$/u.exec(key)
    if (match) raw[match[1]] = value
    else if (PARAM_KEYS.includes(key)) raw[key] = value
  }
  return raw
}

function mergeArgs(args, settings) {
  const merged = {}
  for (const key of PARAM_KEYS) {
    const value = args?.[key]
    const fallback = settings[key]
    const chosen = (value === undefined || value === null || value === '') ? fallback : value
    if (chosen === undefined || chosen === null || chosen === '') continue
    if (Array.isArray(chosen)) {
      if (chosen.length === 0) continue
      merged[key] = [...chosen]
    } else {
      merged[key] = chosen
    }
  }
  return merged
}

function hasCjk(text) {
  return CJK_RE.test(String(text || ''))
}

function cleanTranslation(text) {
  let s = String(text || '').trim()
  s = s.replace(/^```(?:\w+)?\s*/u, '').replace(/\s*```$/u, '')
  s = s.replace(/^(?:translation|english|英文|翻译)\s*[:：]\s*/iu, '')
  s = s.replace(/^["'“”‘’]+|["'“”‘’]+$/gu, '')
  return s.trim()
}

/**
 * 中文图像提示词翻译成英文，固定使用 DSH Go 内置 Bing 翻译；
 * 失败时返回原文，并标记 translated=false。
 */
async function translateWithHost(text, signal) {
  if (
    !hostTranslator
    || typeof hostTranslator.resolve !== 'function'
    || typeof hostTranslator.translate !== 'function'
  ) return ''
  try {
    const spec = hostTranslator.resolve({
      text,
      targetLanguage: 'en',
      sourceLanguage: 'zh',
      provider: 'bing',
    })
    const translated = await hostTranslator.translate(spec, signal)
    return cleanTranslation(translated || '')
  } catch { /* 保留原文 */ }
  return ''
}

async function translateToEnglish(text, signal) {
  const sourceText = String(text || '').trim()
  if (sourceText === '' || !hasCjk(sourceText)) return { text: sourceText, translated: false }
  if (translateCache.has(sourceText)) return { text: translateCache.get(sourceText), translated: true }

  const translated = await translateWithHost(sourceText, signal)

  if (translated === '') return { text: sourceText, translated: false }
  if (translateCache.size > 200) translateCache.clear()
  translateCache.set(sourceText, translated)
  return { text: translated, translated: true }
}

function translateLabelFor(mode, locale) {
  const zh = !String(locale || '').startsWith('en')
  return mode === 'en'
    ? (zh ? '切回中文' : 'Back to Chinese')
    : (zh ? '翻译成英文' : 'Translate to English')
}

/** Local Dream 的原生 /generate 挂在根路径；环境变量或现有供应商配置可覆盖地址。 */
function resolveBase() {
  let raw = String(process.env.LOCAL_DREAM_URL || '').trim()
  if (raw === '') {
    try {
      const file = join(homedir(), '.dsh', 'imagegen-vendors.json')
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const hit = (parsed?.vendors || []).find((v) => v && (
        v.key === 'localdream' || String(v.baseUrl || '').includes(':8081')
      ))
      if (hit?.baseUrl) raw = String(hit.baseUrl)
    } catch { /* 没有供应商配置就用默认地址 */ }
  }
  if (raw === '') raw = DEFAULT_BASE
  raw = raw.replace(/\/+$/u, '')
  if (raw.endsWith('/v1')) raw = raw.slice(0, -3)
  return raw || DEFAULT_BASE
}

const BASE = resolveBase()

function allowedRoots() {
  const home = homedir()
  return [
    join(home, 'workspace'),
    '/sdcard',
    join(home, '.dsh', 'cache', 'attachments'),
    join(home, '.dsh', 'dsh-go', 'attachments'),
    join(home, '.dsh', 'attachments'),
  ].map((p) => resolve(p))
}

function isInside(file, root) {
  const rel = relative(root, file)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function stripDataUri(value, label) {
  const s = String(value).trim()
  const comma = s.indexOf(',')
  if (comma < 0 || !s.slice(0, comma).toLowerCase().includes(';base64')) {
    throw new Error(`${label} 的 data URI 需要 base64 格式`)
  }
  return s.slice(comma + 1).replace(/\s+/gu, '')
}

async function imageArgToBase64(value, signal, label) {
  const s = String(value ?? '').trim()
  if (s === '') throw new Error(`${label} 不能为空`)
  if (s.startsWith('data:')) return stripDataUri(s, label)

  if (/^https?:\/\//iu.test(s)) {
    let res
    try {
      res = await fetch(s, { signal })
    } catch (error) {
      throw new Error(`${label} 下载失败：${error?.message ?? error}`)
    }
    if (!res.ok) throw new Error(`${label} 下载失败（HTTP ${res.status}）`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length === 0) throw new Error(`${label} 下载内容为空`)
    return buf.toString('base64')
  }

  const candidates = []
  if (s.startsWith('~/')) candidates.push(join(homedir(), s.slice(2)))
  else if (isAbsolute(s)) candidates.push(s)
  else candidates.push(resolve(s))

  for (const candidate of candidates) {
    try {
      const info = await stat(candidate)
      if (!info.isFile()) continue
      const abs = resolve(candidate)
      const roots = allowedRoots()
      if (!roots.some((root) => isInside(abs, root))) {
        throw new Error(`${label} 文件不在允许目录（workspace、/sdcard、附件缓存）内：${abs}`)
      }
      return (await readFile(abs)).toString('base64')
    } catch (error) {
      if (['ENOENT', 'ENAMETOOLONG', 'ENOTDIR'].includes(error?.code)) continue
      throw error
    }
  }

  const clean = s.replace(/\s+/gu, '')
  if (/^[A-Za-z0-9+/]+={0,2}$/u.test(clean) && clean.length >= 32) return clean
  throw new Error(`${label} 既不是存在的图片文件，也不是 URL / data URI / base64`)
}

function checkInteger(value, label, { min, max, multipleOf } = {}) {
  if (!Number.isInteger(value)) throw new Error(`${label} 必须是整数`)
  if (min !== undefined && value < min) throw new Error(`${label} 不能小于 ${min}`)
  if (max !== undefined && value > max) throw new Error(`${label} 不能大于 ${max}`)
  if (multipleOf !== undefined && value % multipleOf !== 0) {
    throw new Error(`${label} 必须是 ${multipleOf} 的倍数`)
  }
}

function checkNumber(value, label, { min, max } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} 必须是数字`)
  }
  if (min !== undefined && value < min) throw new Error(`${label} 不能小于 ${min}`)
  if (max !== undefined && value > max) throw new Error(`${label} 不能大于 ${max}`)
}

function validateFields(args, { requirePrompt = true } = {}) {
  if (requirePrompt && (typeof args.prompt !== 'string' || args.prompt.trim() === '')) {
    throw new Error('localdream_generate: prompt 不能为空')
  }
  if (args.prompt !== undefined && typeof args.prompt !== 'string') {
    throw new Error('prompt 必须是字符串')
  }
  if (args.negative_prompt !== undefined && typeof args.negative_prompt !== 'string') {
    throw new Error('negative_prompt 必须是字符串')
  }
  if (args.scheduler !== undefined && !SCHEDULERS.has(String(args.scheduler))) {
    throw new Error(`scheduler 不支持：${args.scheduler}`)
  }
  if (args.output_format !== undefined && !OUTPUT_FORMATS.has(String(args.output_format))) {
    throw new Error(`output_format 只支持 ${[...OUTPUT_FORMATS].join(' / ')}`)
  }
  if (args.preview_format !== undefined && !PREVIEW_FORMATS.has(String(args.preview_format))) {
    throw new Error(`preview_format 只支持 ${[...PREVIEW_FORMATS].join(' / ')}`)
  }
  if (args.steps !== undefined) checkInteger(args.steps, 'steps', { min: 1 })
  if (args.cfg !== undefined) checkNumber(args.cfg, 'cfg')
  if (args.seed !== undefined && args.seed !== null) checkInteger(args.seed, 'seed', { min: 0, max: 4294967295 })
  if (args.width !== undefined) checkInteger(args.width, 'width', { min: 8, multipleOf: 8 })
  if (args.height !== undefined) checkInteger(args.height, 'height', { min: 8, multipleOf: 8 })
  if (args.size !== undefined && args.size !== null) checkInteger(args.size, 'size', { min: 8, multipleOf: 8 })
  if (args.show_diffusion_stride !== undefined) {
    checkInteger(args.show_diffusion_stride, 'show_diffusion_stride', { min: 1 })
  }
  if (args.tile_size !== undefined && args.tile_size !== null) checkInteger(args.tile_size, 'tile_size', { min: 8, multipleOf: 8 })
  if (args.denoise_strength !== undefined) {
    checkNumber(args.denoise_strength, 'denoise_strength', { min: 0, max: 1 })
  }
  if (args.aspect_ratio !== undefined && String(args.aspect_ratio).trim() !== '' && !/^\d+:\d+$/u.test(String(args.aspect_ratio))) {
    throw new Error('aspect_ratio 格式应为 W:H，例如 3:4')
  }
  if (args.reference_images !== undefined && !Array.isArray(args.reference_images)) {
    throw new Error('reference_images 必须是字符串数组')
  }
}

function validateArgs(args) {
  validateFields(args)
  if (args.ultrafix === true && (args.image === undefined || String(args.image).trim() === '')) {
    throw new Error('ultrafix 需要 image')
  }
  if (args.mask !== undefined && String(args.mask).trim() !== '' && (args.image === undefined || String(args.image).trim() === '')) {
    throw new Error('mask 需要同时提供 image')
  }
  if (args.ultrafix === true && args.mask !== undefined && String(args.mask).trim() !== '') {
    throw new Error('ultrafix 不支持 mask')
  }
}

/** 生成一个把原始 RGB/RGBA 字节编码成 PNG 的 Buffer。 */
let crcTable
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
      crcTable[n] = c
    }
  }
  let c = -1
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([length, typeBuf, data, crc])
}

function encodePng(raw, width, height, channels) {
  if (channels !== 3 && channels !== 4) throw new Error(`Local Dream 返回了不支持的通道数：${channels}`)
  const stride = width * channels
  if (raw.length < stride * height) throw new Error('Local Dream 返回的原始像素长度不足')
  const scanlines = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1)
    scanlines[rowStart] = 0
    raw.copy(scanlines, rowStart + 1, y * stride, (y + 1) * stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = channels === 4 ? 6 : 2
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(scanlines)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function parseEventBlock(block) {
  let event = ''
  const dataLines = []
  for (const line of block.split('\n')) {
    const trimmed = line.replace(/\r$/u, '')
    if (trimmed.startsWith('event:')) event = trimmed.slice(6).trim()
    else if (trimmed.startsWith('data:')) dataLines.push(trimmed.slice(5).replace(/^ /u, ''))
  }
  if (dataLines.length === 0) return null
  let payload
  try {
    payload = JSON.parse(dataLines.join('\n'))
  } catch {
    return null
  }
  const type = payload?.type || event
  if (type === 'complete') return { type, payload }
  if (type === 'error') return { type, payload }
  if (type === 'progress') return { type, payload }
  return null
}

async function readSse(response) {
  const decoder = new TextDecoder()
  const result = { complete: null, error: null }
  const consume = (block) => {
    const event = parseEventBlock(block)
    if (!event) return
    if (event.type === 'complete') result.complete = event.payload
    else if (event.type === 'error') result.error = event.payload
    else if (event.type === 'progress') {
      const step = Number(event.payload?.step)
      const total = Number(event.payload?.total_steps)
      const patch = {}
      if (Number.isFinite(step)) patch.step = Math.max(0, Math.trunc(step))
      if (Number.isFinite(total) && total > 0) patch.totalSteps = Math.trunc(total)
      if (patch.totalSteps === undefined && generationState.totalSteps > 0) patch.totalSteps = generationState.totalSteps
      if (patch.step === undefined) patch.step = generationState.step
      patch.percent = patch.totalSteps > 0
        ? Math.min(100, Math.max(0, Math.round((patch.step / patch.totalSteps) * 100)))
        : generationState.percent
      setGenerationStage('generating', patch)
    }
    if (event.type === 'complete') setGenerationStage('saving', { percent: 100 })
  }

  if (!response.body) {
    const text = (await response.text()).replace(/\r\n/gu, '\n')
    for (const block of text.split('\n\n')) consume(block)
    return result
  }

  const reader = response.body.getReader()
  let buffer = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/gu, '\n')
    let index
    while ((index = buffer.indexOf('\n\n')) !== -1) {
      consume(buffer.slice(0, index))
      buffer = buffer.slice(index + 2)
    }
  }
  buffer += decoder.decode()
  if (buffer.trim() !== '') consume(buffer)
  return result
}

let generationState = {
  active: false,
  stage: 'idle',
  prompt: '',
  step: 0,
  totalSteps: 0,
  percent: 0,
  startedAt: 0,
  updatedAt: 0,
  elapsedMs: 0,
  error: '',
}

/** 输入框停靠条只在生成期间注册；由 dshGo 注入把它接到 dock 的注册/注销。 */
let syncLiveDockRegistration = null

function syncLiveDockVisibility() {
  if (typeof syncLiveDockRegistration === 'function') syncLiveDockRegistration()
}

/** 最近一次成功生成的图片，供「附加到输入框」使用。 */
let lastGenerated = null
/** 工具调用 id -> 本轮回合尾注摘要；agent.toolDone 到达后匹配。 */
const pendingGenerationByCallId = new Map()
/** 会话 id -> Map(回合序号 -> 尾注)；以及该会话的 emit 回调。 */
const turnNotesBySession = new Map()
const noteEmitsBySession = new Map()

function turnNoteSummary(width, height, generationTimeMs) {
  const base = `${width}×${height}`
  const seconds = Number.isFinite(Number(generationTimeMs)) ? Number(generationTimeMs) / 1000 : null
  const text = seconds === null ? base : `${base} · ${seconds.toFixed(1)}s`
  return text.length > 16 ? text.slice(0, 16) : text
}

/** 一小段 8kHz 单声道静音 WAV，供媒体面板播放。 */
function silentWav(seconds = 0.3) {
  const sampleRate = 8000
  const dataSize = Math.floor(sampleRate * seconds) * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataSize, 4); buf.write('WAVE', 8)
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(dataSize, 40)
  return buf
}

function publishTurnNotes(sessionId) {
  const emit = noteEmitsBySession.get(sessionId)
  if (!emit) return
  const notes = {}
  const map = turnNotesBySession.get(sessionId)
  if (map) {
    for (const [turn, note] of map) notes[turn] = note
  }
  emit(notes)
}

function rememberTurnNote(sessionId, turnId, note) {
  if (!sessionId || !turnId) return
  let map = turnNotesBySession.get(sessionId)
  if (!map) {
    map = new Map()
    turnNotesBySession.set(sessionId, map)
  }
  map.set(String(turnId), note)
  if (map.size > 64) {
    const oldest = map.keys().next().value
    map.delete(oldest)
  }
  publishTurnNotes(sessionId)
}

function beginGeneration(prompt, args) {
  const total = Number.isInteger(args?.steps) && args.steps > 0 ? args.steps : 20
  generationState = {
    active: true,
    stage: 'translating',
    prompt: String(prompt || ''),
    step: 0,
    totalSteps: total,
    percent: 0,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    elapsedMs: 0,
    error: '',
  }
  syncLiveDockVisibility()
}

function setGenerationStage(stage, patch = {}) {
  if (!generationState.active) return
  generationState = { ...generationState, stage, ...patch, updatedAt: Date.now() }
}

function markGenerationError(error) {
  if (!generationState.active) return
  generationState = {
    ...generationState,
    active: false,
    stage: 'error',
    error: String(error?.message || error || '生成失败').slice(0, 120),
    elapsedMs: Math.max(0, Date.now() - generationState.startedAt),
    updatedAt: Date.now(),
  }
  syncLiveDockVisibility()
}

function finishGeneration() {
  if (!generationState.active) return
  generationState = {
    ...generationState,
    active: false,
    elapsedMs: Math.max(0, Date.now() - generationState.startedAt),
    updatedAt: Date.now(),
  }
  syncLiveDockVisibility()
}

function generationSnapshot() {
  const state = generationState
  return {
    ...state,
    elapsedMs: state.active ? Math.max(0, Date.now() - state.startedAt) : state.elapsedMs,
  }
}

let healthState = {
  online: false,
  status: '离线',
  tone: 'bad',
  latencyMs: null,
  checkedAt: 0,
  endpoint: BASE,
}
let healthProbe = null

async function checkHealth(force = false) {
  const now = Date.now()
  if (!force && healthState.checkedAt > 0 && now - healthState.checkedAt < 2_000) return healthState
  if (healthProbe) return healthProbe
  const startedAt = Date.now()
  healthProbe = (async () => {
    try {
      const res = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(2_500) })
      healthState = {
        online: res.ok,
        status: res.ok ? '在线' : `HTTP ${res.status}`,
        tone: res.ok ? 'good' : 'bad',
        latencyMs: Math.max(0, Date.now() - startedAt),
        checkedAt: Date.now(),
        endpoint: BASE,
      }
    } catch {
      healthState = {
        online: false,
        status: '离线',
        tone: 'bad',
        latencyMs: null,
        checkedAt: Date.now(),
        endpoint: BASE,
      }
    } finally {
      healthProbe = null
    }
    return healthState
  })()
  return healthProbe
}

let memoryState = {
  memoryUsedGB: null,
  memoryTotalGB: null,
  memoryPercent: null,
  updatedAt: 0,
}
let memoryProbe = null

async function sampleMemory(force = false) {
  const now = Date.now()
  if (!force && memoryState.updatedAt > 0 && now - memoryState.updatedAt < 900) return memoryState
  if (memoryProbe) return memoryProbe
  memoryProbe = (async () => {
    try {
      const mem = await readFile('/proc/meminfo', 'utf8')
      const totalKb = Number(/MemTotal:\s+(\d+)/u.exec(mem)?.[1])
      const availableKb = Number(/MemAvailable:\s+(\d+)/u.exec(mem)?.[1])
      if (Number.isFinite(totalKb) && totalKb > 0 && Number.isFinite(availableKb)) {
        const usedKb = Math.max(0, totalKb - availableKb)
        memoryState = {
          memoryUsedGB: usedKb / 1024 / 1024,
          memoryTotalGB: totalKb / 1024 / 1024,
          memoryPercent: (usedKb / totalKb) * 100,
          updatedAt: Date.now(),
        }
      }
    } catch { /* 保留上一次采样 */ }
    return memoryState
  })().finally(() => { memoryProbe = null })
  return memoryProbe
}

function memoryViewFor(memory, zh) {
  const memoryText = memory.memoryUsedGB === null || memory.memoryTotalGB === null
    ? '—'
    : `${memory.memoryUsedGB.toFixed(1)} / ${memory.memoryTotalGB.toFixed(1)} GB`
  const memoryCaption = memory.memoryPercent === null ? '' : `${Math.round(memory.memoryPercent)}%${zh ? ' 已用' : ' used'}`
  return { memoryText, memoryCaption }
}

function healthCaptionFor(health) {
  if (!health?.online) return health?.endpoint || BASE
  const latency = Number.isFinite(health.latencyMs) ? `${health.latencyMs} ms · ` : ''
  return `${latency}${health.endpoint || BASE}`
}

function generationProgressView(zh) {
  const state = generationSnapshot()
  let percent = state.active ? state.percent : (state.stage === 'done' ? 100 : state.percent)
  if (!Number.isFinite(percent)) percent = 0
  percent = Math.min(100, Math.max(0, Math.round(percent)))
  let label = zh ? '生成进度' : 'Generation'
  let caption = zh ? '空闲' : 'Idle'
  let tone = 'muted'
  if (state.active) {
    label = ({
      translating: zh ? '翻译中' : 'Translating',
      preparing: zh ? '准备中' : 'Preparing',
      connecting: zh ? '连接中' : 'Connecting',
      generating: zh ? '生成中' : 'Generating',
      saving: zh ? '保存中' : 'Saving',
    })[state.stage] || (zh ? '生成中' : 'Generating')
    const stepText = state.totalSteps > 0 ? `${state.step}/${state.totalSteps}` : ''
    caption = [stepText, `${(state.elapsedMs / 1000).toFixed(1)}s`].filter(Boolean).join(' · ')
    tone = 'info'
  } else if (state.stage === 'done') {
    caption = zh ? `完成 · ${(state.elapsedMs / 1000).toFixed(1)}s` : `Done · ${(state.elapsedMs / 1000).toFixed(1)}s`
    tone = 'good'
  } else if (state.stage === 'error') {
    label = zh ? '生成失败' : 'Failed'
    caption = state.error || (zh ? '未知错误' : 'Unknown error')
    tone = 'bad'
  }
  return { percent, label, caption, tone }
}

function outputDir() {
  if (process.env.LOCAL_DREAM_OUT_DIR) return resolve(process.env.LOCAL_DREAM_OUT_DIR)
  if (existsSync('/sdcard/Download')) return '/sdcard/Download/DSH-Go/generate_image'
  return join(homedir(), 'generated-images')
}

const IMAGE_ITEM = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string' },
    attached: { type: 'boolean' },
    image: {
      type: 'object',
      additionalProperties: false,
      properties: {
        attachmentId: { type: 'string' },
        mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp'] },
        bytes: { type: 'integer' },
        width: { type: 'integer' },
        height: { type: 'integer' },
        name: { type: 'string' },
      },
      required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
    },
    note: { type: 'string' },
  },
  required: ['path', 'attached'],
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    provider: { type: 'string' },
    model: { type: 'string' },
    prompt: { type: 'string' },
    translated: { type: 'boolean' },
    original_prompt: { type: 'string' },
    width: { type: 'integer' },
    height: { type: 'integer' },
    steps: { type: 'integer' },
    cfg: { type: 'number' },
    scheduler: { type: 'string' },
    seed: { type: 'integer' },
    output_format: { type: 'string' },
    generation_time_ms: { type: 'integer' },
    first_step_time_ms: { type: 'integer' },
    images: { type: 'array', items: IMAGE_ITEM },
    mode: { type: 'string', enum: ['inline', 'file'] },
  },
  required: ['provider', 'model', 'prompt', 'width', 'height', 'steps', 'cfg', 'scheduler', 'seed', 'output_format', 'images', 'mode'],
}

/** 把 dsh-tools 的参数写法转成宿主接受的 JSON Schema。 */
function compileParameters(spec) {
  const properties = {}
  const required = []
  for (const [key, value] of Object.entries(spec)) {
    const { required: isRequired, ...schema } = value
    if (isRequired === true) required.push(key)
    properties[key] = schema
  }
  return {
    type: 'object',
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

export function apply(ctx) {
  ctx.inject(['translator'], (translatorCtx) => {
    hostTranslator = translatorCtx.translator
    return () => {
      if (hostTranslator === translatorCtx.translator) hostTranslator = null
    }
  })

  ctx.inject(['attachments'], (imageCtx) => {
    imageCtx.tools.register({
      name: 'localdream_generate',
      description: [
        '直接调用 Local Dream 的原生 /generate 出图，支持它的全部生成参数。',
        '原生面板里可以直接调参数并保存；未传的字段（包括 prompt）会使用面板保存的值。',
        '中文 prompt 会自动用 DSH Go 内置 Bing 翻译成英文。',
        '参数：prompt、negative_prompt、steps、cfg、seed、scheduler、width、height、size、use_opencl、show_diffusion_process、show_diffusion_stride、image（图生图）、mask（局部重绘）、denoise_strength、aspect_ratio、ultrafix、tile_size、reference_images、preview_format、output_format。',
        'Local Dream 必须先加载模型并监听 127.0.0.1:8081（可用 LOCAL_DREAM_URL 覆盖）。',
        '只调用一次，不自动重试、不换模型。结果会保存并尽量内联成附件。',
        'image/mask/reference_images 可接受本机文件路径（workspace、/sdcard、附件缓存内）、http(s) URL、data URI 或 base64。',
        '面板「图生图」页可直接打开系统选图，选中后回填输入图/蒙版/参考图路径。',
        'DiT 模型通常用 cfg=1.0，步数按模型（Z-Image/FLUX Klein/Qwen/Krea 等）设置；SD1.5 一般 20 步、cfg 7.5、scheduler=dpm。',
      ].join('\n'),
      timeoutMs: 1_800_000,
      parameters: compileParameters({
        prompt: { type: 'string', description: '正向提示词；不传用面板里保存的提示词' },
        negative_prompt: { type: 'string', description: '负面提示词' },
        steps: { type: 'integer', description: '采样步数；不传用 Local Dream 默认 20' },
        cfg: { type: 'number', description: 'CFG；不传用 Local Dream 默认 7.5' },
        seed: { type: 'integer', description: '随机种子；不传由 Local Dream 随机' },
        scheduler: {
          type: 'string',
          enum: ['dpm', 'dpm_karras', 'dpm_sde', 'dpm_sde_karras', 'euler', 'euler_karras', 'euler_a', 'euler_a_karras', 'eulera', 'lcm'],
          description: '采样器；不传用 dpm',
        },
        width: { type: 'integer', description: '输出宽度，8 的倍数；不传用默认 512' },
        height: { type: 'integer', description: '输出高度，8 的倍数；不传用默认 512' },
        size: { type: 'integer', description: '方形边长；传了会覆盖 width/height，必须是 8 的倍数' },
        use_opencl: { type: 'boolean', description: 'CPU 模式下使用 OpenCL' },
        show_diffusion_process: { type: 'boolean', description: '让 /generate 返回过程预览；本工具只取最终图，过程事件会被忽略' },
        show_diffusion_stride: { type: 'integer', description: '预览间隔步数' },
        image: { type: 'string', description: '图生图输入：文件路径、http(s) URL、data URI 或 base64' },
        mask: { type: 'string', description: '局部重绘蒙版：文件路径、URL、data URI 或 base64；需要同时给 image' },
        denoise_strength: { type: 'number', description: '图生图/重绘去噪强度 0–1；不传用默认 0.6' },
        aspect_ratio: { type: 'string', description: 'SDXL/Anima 固定画布比例，如 3:4；宽高用 size/width/height 时忽略' },
        ultrafix: { type: 'boolean', description: '启用 UltraFix 分块修复；需要 image' },
        tile_size: { type: 'integer', description: 'UltraFix 分块边长，8 的倍数' },
        reference_images: {
          type: 'array',
          items: { type: 'string' },
          description: '原生参考图编辑（FLUX/Qwen/Krea 等）的参考图列表：路径、URL、data URI 或 base64',
        },
        preview_format: { type: 'string', enum: ['raw', 'png', 'jpeg'], description: '过程预览格式' },
        output_format: { type: 'string', enum: ['png', 'jpeg', 'raw'], description: '结果格式；raw 会由插件转成 PNG 后保存' },
        timeout_ms: { type: 'integer', description: '本次 HTTP 等待上限（毫秒），默认 600000，最大 1800000' },
      }),
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => {
          const blocks = []
          const item = Array.isArray(value.images) ? value.images[0] : undefined
          if (item) {
            let text = `<path>${item.path}</path>\n<type>image</type>\n<content>\n`
            text += `Local Dream · ${value.width}×${value.height} · ${value.steps} 步 · CFG ${value.cfg} · seed ${value.seed}`
            if (value.translated) text += ' · 已自动翻译'
            if (value.generation_time_ms !== undefined) text += ` · ${value.generation_time_ms} ms`
            text += '\n'
            if (item.image) {
              text += `${item.image.mediaType} image, ${item.image.width}×${item.image.height} px, ${item.image.bytes} bytes\n`
            } else {
              text += `${item.note ?? '已保存（未内联附件）'}\n`
            }
            text += '</content>'
            blocks.push({ type: 'text', text })
            if (item.image) {
              blocks.push({
                type: 'image',
                attachment: {
                  attachmentId: item.image.attachmentId,
                  mediaType: item.image.mediaType,
                  bytes: item.image.bytes,
                  width: item.image.width,
                  height: item.image.height,
                  ...(item.image.name === undefined ? {} : { name: item.image.name }),
                },
              })
            }
          }
          if (value.translated && value.original_prompt) {
            blocks.push({ type: 'text', text: `原文：${value.original_prompt}` })
          }
          return blocks
        },
        presentationMeta: (_args, value) => {
          const children = [
            { type: 'text', text: `${value.width}×${value.height} · ${value.steps} 步 · CFG ${value.cfg} · seed ${value.seed}` },
          ]
          if (value.generation_time_ms !== undefined) {
            children.push({ type: 'text', text: `用时 ${value.generation_time_ms} ms`, tone: 'muted' })
          }
          return { 'dsh-go/view': { type: 'stack', title: 'Local Dream', children } }
        },
      },
      async execute(rawArgs, exec) {
        const settings = await readSettings()
        const args = mergeArgs(rawArgs, settings)
        validateArgs(args)
        beginGeneration(args.prompt, args)
        try {
        const timeout = Math.min(Math.max(Number.isInteger(args.timeout_ms) ? args.timeout_ms : 600_000, 1_000), 1_800_000)
        const signal = AbortSignal.any([
          exec.signal ?? new AbortController().signal,
          AbortSignal.timeout(timeout),
        ])
        const originalPrompt = args.prompt.trim()
        let translation = await translateToEnglish(originalPrompt, signal)
        if (!translation.translated && settings.prompt.trim() === originalPrompt && settings.prompt_en.trim() !== '') {
          translation = { text: settings.prompt_en.trim(), translated: true }
        }
        args.prompt = translation.text
        setGenerationStage('preparing', { prompt: args.prompt })

        const body = { prompt: args.prompt.trim(), output_format: args.output_format || 'png' }
        const passThrough = [
          'negative_prompt', 'steps', 'cfg', 'seed', 'scheduler', 'use_opencl',
          'show_diffusion_process', 'show_diffusion_stride', 'denoise_strength',
          'aspect_ratio', 'ultrafix', 'tile_size', 'preview_format',
        ]
        for (const key of passThrough) {
          if (args[key] !== undefined && args[key] !== null && args[key] !== '') body[key] = args[key]
        }
        if (args.size !== undefined && args.size !== null) {
          body.size = args.size
        } else {
          if (args.width !== undefined && args.width !== null) body.width = args.width
          if (args.height !== undefined && args.height !== null) body.height = args.height
        }
        if (args.image !== undefined && String(args.image).trim() !== '') {
          body.image = await imageArgToBase64(args.image, signal, 'image')
        }
        if (args.mask !== undefined && String(args.mask).trim() !== '') {
          body.mask = await imageArgToBase64(args.mask, signal, 'mask')
        }
        if (Array.isArray(args.reference_images) && args.reference_images.length > 0) {
          body.reference_images = []
          for (let i = 0; i < args.reference_images.length; i++) {
            body.reference_images.push(await imageArgToBase64(args.reference_images[i], signal, `reference_images[${i}]`))
          }
        }

        setGenerationStage('connecting')
        let response
        try {
          response = await fetch(`${BASE}/generate`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal,
          })
        } catch (error) {
          if (signal.aborted) throw new Error('localdream_generate: 请求已取消或超时')
          throw new Error(`localdream_generate: 连不上 Local Dream（${BASE}）：${error?.message ?? error}`)
        }

        if (!response.ok) {
          const text = await response.text().catch(() => '')
          let detail = text
          try {
            const parsed = JSON.parse(text)
            detail = parsed?.error?.message || text
          } catch {}
          throw new Error(`localdream_generate: Local Dream HTTP ${response.status}：${String(detail).slice(0, 500)}`)
        }
        setGenerationStage('generating')

        let events
        try {
          events = await readSse(response)
        } catch (error) {
          if (signal.aborted) throw new Error('localdream_generate: 请求已取消或超时')
          throw error
        }
        if (events.error) {
          const message = events.error?.message || JSON.stringify(events.error)
          throw new Error(`localdream_generate: Local Dream 生成失败：${String(message).slice(0, 500)}`)
        }
        if (!events.complete || typeof events.complete.image !== 'string') {
          throw new Error('localdream_generate: Local Dream 没有返回 complete 事件或图片数据')
        }

        const complete = events.complete
        const width = Number.isInteger(Number(complete.width)) ? Number(complete.width) : (args.size ?? args.width ?? 512)
        const height = Number.isInteger(Number(complete.height)) ? Number(complete.height) : (args.size ?? args.height ?? 512)
        const seed = Number.isFinite(Number(complete.seed)) ? Math.trunc(Number(complete.seed)) : (Number.isInteger(args.seed) ? args.seed : 0)
        const reportedFormat = String(complete.format || body.output_format || 'png').toLowerCase()
        const binary = Buffer.from(complete.image, 'base64')
        let data
        let mediaType
        let extension
        if (reportedFormat === 'jpeg' || reportedFormat === 'jpg') {
          data = binary
          mediaType = 'image/jpeg'
          extension = '.jpg'
        } else if (reportedFormat === 'png') {
          data = binary
          mediaType = 'image/png'
          extension = '.png'
        } else {
          const channels = Number.isInteger(Number(complete.channels)) ? Number(complete.channels) : 3
          data = encodePng(binary, width, height, channels)
          mediaType = 'image/png'
          extension = '.png'
        }
        if (!data || data.length === 0) throw new Error('localdream_generate: Local Dream 返回了空图片')

        const dir = outputDir()
        await mkdir(dir, { recursive: true })
        const stamp = new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19)
        const filename = `localdream-${stamp}-${seed}${extension}`
        const path = join(dir, filename)
        await writeFile(path, data)
        lastGenerated = { path, name: filename, mediaType, width, height, bytes: data.byteLength, at: Date.now() }

        let item = { path, attached: false }
        const attachments = imageCtx.get('attachments')
        if (attachments) {
          try {
            const ref = await attachments.saveImage({ data, mediaType, name: filename })
            item = {
              path,
              attached: true,
              image: {
                attachmentId: ref.attachmentId,
                mediaType: ref.mediaType,
                bytes: ref.bytes ?? data.byteLength,
                width: ref.width ?? width,
                height: ref.height ?? height,
                ...(ref.name === undefined ? {} : { name: ref.name }),
              },
            }
          } catch (error) {
            item = { path, attached: false, note: `附件失败：${String(error?.message ?? error).slice(0, 120)}` }
          }
        } else {
          item = { path, attached: false, note: '附件服务不可用，仅落盘' }
        }

        const result = {
          provider: 'localdream',
          model: 'active',
          prompt: args.prompt,
          translated: translation.translated,
          width,
          height,
          steps: Number.isInteger(args.steps) ? args.steps : 20,
          cfg: typeof args.cfg === 'number' ? args.cfg : 7.5,
          scheduler: String(args.scheduler || 'dpm'),
          seed,
          output_format: mediaType === 'image/png' ? 'png' : 'jpeg',
          images: [item],
          mode: item.attached ? 'inline' : 'file',
        }
        if (translation.translated) result.original_prompt = originalPrompt
        if (Number.isFinite(Number(complete.generation_time_ms))) {
          result.generation_time_ms = Math.round(Number(complete.generation_time_ms))
        }
        if (Number.isFinite(Number(complete.first_step_time_ms))) {
          result.first_step_time_ms = Math.round(Number(complete.first_step_time_ms))
        }
        if (exec?.callId !== undefined) {
          pendingGenerationByCallId.set(String(exec.callId), {
            text: turnNoteSummary(width, height, complete.generation_time_ms),
            at: Date.now(),
          })
          if (pendingGenerationByCallId.size > 64) {
            const oldest = pendingGenerationByCallId.keys().next().value
            pendingGenerationByCallId.delete(oldest)
          }
        }
        setGenerationStage('done', { percent: 100 })
        return result
        } catch (error) {
          markGenerationError(error)
          throw error
        } finally {
          finishGeneration()
        }
      },
    })
  })

  ctx.inject(['dshGo'], (goCtx) => {
    const readHealth = async (force = false) => ({ ...(await checkHealth(force)), endpoint: BASE })
    goCtx.dshGo.on('localdream-capsule', () => ({ open: 'panel:localdream' }))
    goCtx.dshGo.on('localdream-session-open', () => ({ open: 'panel:localdream' }))
    goCtx.dshGo.on('localdream-session-runtime', () => ({ open: 'panel:localdream-monitor' }))
    goCtx.dshGo.on('localdream-message-copy', (scope) => ({
      copy: String(scope?.message || '').slice(0, 8000),
      toast: '已复制提示词',
    }))
    const adoptTextAsPrompt = async (text) => {
      const value = String(text || '').trim().slice(0, 2000)
      if (!value) return { toast: '消息为空' }
      const current = await readSettings()
      await writeSettings(normalizeSettings({
        ...current,
        prompt: value,
        prompt_zh: '',
        prompt_en: value,
        prompt_mode: 'plain',
      }))
      return { toast: '已填入提示词', open: 'panel:localdream' }
    }
    goCtx.dshGo.on('localdream-message-prompt', (scope) => adoptTextAsPrompt(scope?.message))
    goCtx.dshGo.on('localdream-diff-prompt', (scope) => adoptTextAsPrompt(scope?.diff))
    const useFileAsImage = async (scope) => {
      const path = typeof scope?.path === 'string' ? scope.path : ''
      if (!path) return { toast: '没有文件路径' }
      const current = await readSettings()
      await writeSettings({ ...current, image: path })
      return { toast: '已设为输入图', open: 'panel:localdream' }
    }
    goCtx.dshGo.on('localdream-use-file', useFileAsImage)
    goCtx.dshGo.on('localdream-use-artifact', useFileAsImage)

    const PICK_DIR = '/sdcard/Download/DSH-Go/image_input'
    const imageExtension = (bytes) => {
      if (
        bytes.length >= 8
        && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      ) return 'png'
      if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
      return ''
    }
    const savePickedFile = async (file) => {
      if (typeof goCtx.dshGo.readPickedFile !== 'function') {
        throw new Error('当前 App 不支持系统选图')
      }
      const bytes = Buffer.from(await goCtx.dshGo.readPickedFile(file.handle))
      const ext = imageExtension(bytes)
      if (ext === '') throw new Error('请选择 PNG 或 JPG 图片')
      await mkdir(PICK_DIR, { recursive: true })
      const saved = join(PICK_DIR, `picked-${randomUUID()}.${ext}`)
      await writeFile(saved, bytes)
      return saved
    }
    const handlePicked = async (event, target) => {
      const value = event?.value
      if (value?.status === 'cancelled') return { toast: '已取消选图' }
      if (value?.status !== 'selected') return { toast: '选图失败' }
      const files = Array.isArray(value.files) ? value.files : []
      if (files.length === 0) return { toast: '没有选到图片' }
      try {
        if (target === 'reference') {
          const paths = []
          for (const file of files.slice(0, 4)) paths.push(await savePickedFile(file))
          const current = await readSettings()
          const merged = [...current.reference_images, ...paths]
          await writeSettings({ ...current, reference_images: merged })
          return {
            patch: { form: { reference_images: merged.join('\n') } },
            toast: '已添加参考图',
          }
        }
        const saved = await savePickedFile(files[0])
        const current = await readSettings()
        await writeSettings({ ...current, [target]: saved })
        return {
          patch: { form: { [target]: saved } },
          toast: target === 'mask' ? '已选择蒙版' : '已选择输入图',
        }
      } catch (error) {
        return { toast: String(error?.message || '选图失败').slice(0, 40) }
      }
    }

    goCtx.dshGo.panel('localdream', {
      view: (scope, caps) => {
        const zh = !String(caps?.locale || '').startsWith('en')
        const canPick = Array.isArray(caps?.features) && caps.features.includes('files')
        const canAttach = Array.isArray(caps?.features) && caps.features.includes('attach')
        const canCollapse = Array.isArray(caps?.components) && caps.components.includes('collapsible')
        const tip = (key, label) => tipView(key, label, zh, canCollapse)
        const field = (type, label, bind, extra = {}) => {
          const input = { type, label, bind: `data.form.${bind}`, ...extra }
          const tipNode = tip(bind, label)
          return tipNode ? [input, tipNode] : [input]
        }
        return {
          v: 2,
          type: 'stack',
          title: 'Local Dream',
          children: [
            {
              type: 'metric',
              label: zh ? '连接' : 'Status',
              value: { $: 'data.status' },
              tone: { $: 'data.tone' },
              caption: { $: 'data.endpoint' },
            },
            ...(tip('connection', zh ? '连接' : 'Status') ? [tip('connection', zh ? '连接' : 'Status')] : []),
            {
              type: 'text',
              tone: 'muted',
              text: zh
                ? '提示词用下方按钮翻译/切换并保存；其他参数点「保存设置」保存。'
                : 'Use the button under the prompt to translate/switch and save it; Save stores the parameters below.',
            },
            {
              type: 'form',
              submit: 'translatePrompt',
              submitLabel: { $: 'data.translateLabel' },
              label: zh ? '提示词' : 'Prompt',
              children: [
                ...field('textField', zh ? '提示词内容' : 'Prompt text', 'prompt', {
                  multiline: true,
                  maxLines: 4,
                  maxLength: 2000,
                  placeholder: zh ? '主体、风格、构图、光线、主色调' : 'subject, style, composition, light, palette',
                }),
              ],
            },
            {
              type: 'form',
              submit: 'save',
              submitLabel: zh ? '保存设置' : 'Save',
              label: zh ? '生成参数' : 'Generation parameters',
              children: [
                {
                  type: 'tabs',
                  items: [
                    {
                      label: zh ? '常用' : 'Basics',
                      children: [
                        ...field('textField', zh ? '负面提示词' : 'Negative prompt', 'negative_prompt', {
                          multiline: true,
                          maxLines: 3,
                          maxLength: 2000,
                        }),
                        ...field('slider', zh ? '步数' : 'Steps', 'steps', { min: 1, max: 100, step: 1 }),
                        ...field('slider', 'CFG', 'cfg', { min: 0, max: 20, step: 0.5 }),
                        ...field('number', zh ? '种子' : 'Seed', 'seed', {
                          min: 0,
                          max: 4294967295,
                          step: 1,
                          pattern: 'integer',
                          placeholder: zh ? '留空随机' : 'empty = random',
                        }),
                        ...field('select', zh ? '采样器' : 'Scheduler', 'scheduler', {
                          options: [
                            { label: 'DPM++ 2M', value: 'dpm' },
                            { label: 'DPM++ 2M Karras', value: 'dpm_karras' },
                            { label: 'DPM++ 2M SDE', value: 'dpm_sde' },
                            { label: 'DPM++ 2M SDE Karras', value: 'dpm_sde_karras' },
                            { label: 'Euler', value: 'euler' },
                            { label: 'Euler Karras', value: 'euler_karras' },
                            { label: 'Euler a', value: 'euler_a' },
                            { label: 'Euler a Karras', value: 'euler_a_karras' },
                            { label: 'LCM', value: 'lcm' },
                          ],
                        }),
                        ...field('number', zh ? '宽' : 'Width', 'width', {
                          min: 8, max: 8192, step: 8, pattern: 'integer',
                        }),
                        ...field('number', zh ? '高' : 'Height', 'height', {
                          min: 8, max: 8192, step: 8, pattern: 'integer',
                        }),
                        ...field('number', zh ? '方形边长（可选）' : 'Square size (optional)', 'size', {
                          min: 8,
                          max: 8192,
                          step: 8,
                          pattern: 'integer',
                          placeholder: zh ? '留空用宽高' : 'empty = width/height',
                        }),
                        ...field('select', zh ? '输出格式' : 'Output format', 'output_format', {
                          options: [
                            { label: 'PNG', value: 'png' },
                            { label: 'JPEG', value: 'jpeg' },
                            { label: 'raw', value: 'raw' },
                          ],
                        }),
                      ],
                    },
                    {
                      label: zh ? '高级' : 'Advanced',
                      children: [
                        ...field('slider', zh ? '重绘强度' : 'Denoise', 'denoise_strength', {
                          min: 0, max: 1, step: 0.05,
                        }),
                        ...field('textField', zh ? '画幅比例（SDXL/Anima）' : 'Aspect ratio', 'aspect_ratio', {
                          maxLength: 16,
                          placeholder: '3:4',
                        }),
                        ...field('toggle', 'OpenCL', 'use_opencl'),
                        ...field('toggle', zh ? '过程预览' : 'Show process', 'show_diffusion_process'),
                        ...field('stepper', zh ? '预览间隔' : 'Preview stride', 'show_diffusion_stride', {
                          min: 1, max: 100, step: 1,
                        }),
                        ...field('toggle', 'UltraFix', 'ultrafix'),
                        ...field('number', zh ? 'UltraFix 分块边长' : 'UltraFix tile', 'tile_size', {
                          min: 8,
                          max: 4096,
                          step: 8,
                          pattern: 'integer',
                          placeholder: zh ? '留空用默认' : 'empty = default',
                        }),
                        ...field('select', zh ? '预览格式' : 'Preview format', 'preview_format', {
                          options: [
                            { label: 'raw', value: 'raw' },
                            { label: 'PNG', value: 'png' },
                            { label: 'JPEG', value: 'jpeg' },
                          ],
                        }),
                        ...field('number', zh ? '超时（毫秒）' : 'Timeout (ms)', 'timeout_ms', {
                          min: 1000,
                          max: 1800000,
                          step: 1000,
                          pattern: 'integer',
                        }),
                      ],
                    },
                    {
                      label: zh ? '图生图' : 'Image',
                      children: [
                        ...(canPick ? [] : [{
                          type: 'text',
                          tone: 'muted',
                          text: zh
                            ? '当前 App 不支持系统选图，请手动填写路径。'
                            : 'System picker is unavailable in this App; enter a path manually.',
                        }]),
                        ...field('textField', zh ? '输入图' : 'Image', 'image', {
                          maxLength: 2000,
                          placeholder: zh ? '路径 / URL / data URI' : 'path / URL / data URI',
                        }),
                        ...(canPick ? [{
                          type: 'actions',
                          items: [{ label: zh ? '选择图片' : 'Choose image', action: 'pickImage', icon: 'image' }],
                        }] : []),
                        ...field('textField', zh ? '蒙版' : 'Mask', 'mask', {
                          maxLength: 2000,
                          placeholder: zh ? '路径 / URL / data URI' : 'path / URL / data URI',
                        }),
                        ...(canPick ? [{
                          type: 'actions',
                          items: [{ label: zh ? '选择蒙版' : 'Choose mask', action: 'pickMask', icon: 'image' }],
                        }] : []),
                        ...field('textField', zh ? '参考图（每行一个）' : 'Reference images (one per line)', 'reference_images', {
                          multiline: true,
                          maxLines: 6,
                          maxLength: 2000,
                          placeholder: zh ? '每行一个路径 / URL' : 'one path / URL per line',
                        }),
                        ...(canPick ? [{
                          type: 'actions',
                          items: [{ label: zh ? '选择参考图' : 'Choose references', action: 'pickReference', icon: 'gallery' }],
                        }] : []),
                      ],
                    },
                  ],
                },
              ],
            },
            {
              type: 'actions',
              items: [
                { label: zh ? '填入指令' : 'Use', action: 'fillCall' },
                { label: zh ? '刷新状态' : 'Refresh', action: 'refresh' },
                { label: zh ? '运行状态' : 'Runtime', action: 'openMonitor' },
                ...(canAttach ? [{ label: zh ? '挂到输入框' : 'Attach', action: 'attachLast', icon: 'download' }] : []),
              ],
            },
            {
              type: 'callout',
              tone: 'info',
              text: zh
                ? '中文提示词点「翻译成英文」，再点「切回中文」可以来回切换；提示词由这个按钮保存，翻译使用内置 Bing。所有参数直接发给 Local Dream 原生 /generate。'
                : 'Tap Translate to English, then Back to Chinese to switch. The prompt is saved by that button and translated with built-in Bing. Every parameter goes to Local Dream native /generate.',
            },
          ],
        }
      },
      data: (scope, emit, caps) => {
        let alive = true
        const load = async () => {
          const [settings, health] = await Promise.all([readSettings(), readHealth()])
          if (!alive) return
          emit({
            ...health,
            endpoint: BASE,
            form: formFromSettings(settings),
            translateLabel: translateLabelFor(settings.prompt_mode, caps?.locale),
          })
        }
        void load()
        return () => { alive = false }
      },
      actions: {
        save: async (_scope, event) => {
          const current = await readSettings()
          const raw = formValuesToRaw(event?.value?.values)
          const next = normalizeSettings({ ...current, ...raw })
          validateFields(next, { requirePrompt: false })
          const saved = await writeSettings(next)
          const form = formFromSettings(saved)
          delete form.prompt
          delete form.prompt_en
          delete form.prompt_zh
          delete form.prompt_mode
          return { patch: { form }, toast: '设置已保存' }
        },
        translatePrompt: async (_scope, event) => {
          const values = event?.value?.values || {}
          const value = String(values['data.form.prompt'] ?? '').trim()
          const current = await readSettings()
          const locale = event?.locale

          if (value === '') {
            if (current.prompt_mode === 'en' && current.prompt_zh.trim() !== '') {
              const next = normalizeSettings({ ...current, prompt: current.prompt_zh, prompt_mode: 'zh' })
              const saved = await writeSettings(next)
              return {
                patch: { form: { prompt: saved.prompt }, translateLabel: translateLabelFor(saved.prompt_mode, locale) },
                toast: '已切回中文',
              }
            }
            const next = normalizeSettings({
              ...current,
              prompt: '',
              prompt_zh: '',
              prompt_en: '',
              prompt_mode: 'zh',
            })
            const saved = await writeSettings(next)
            return {
              patch: { form: { prompt: saved.prompt }, translateLabel: translateLabelFor(saved.prompt_mode, locale) },
              toast: '已清空提示词',
            }
          }

          if (hasCjk(value)) {
            let english = ''
            if (
              current.prompt_zh.trim() === value
              && current.prompt_en.trim() !== ''
            ) {
              english = current.prompt_en.trim()
            } else {
              const translated = await translateToEnglish(value)
              if (translated.translated) english = translated.text
            }
            if (english !== '') {
              const next = normalizeSettings({
                ...current,
                prompt: english,
                prompt_zh: value,
                prompt_en: english,
                prompt_mode: 'en',
              })
              const saved = await writeSettings(next)
              return {
                patch: { form: { prompt: saved.prompt }, translateLabel: translateLabelFor(saved.prompt_mode, locale) },
                toast: '已翻译成英文',
              }
            }
            const next = normalizeSettings({
              ...current,
              prompt: value,
              prompt_zh: value,
              prompt_en: '',
              prompt_mode: 'zh',
            })
            const saved = await writeSettings(next)
            return {
              patch: { form: { prompt: saved.prompt }, translateLabel: translateLabelFor(saved.prompt_mode, locale) },
              toast: '翻译失败，保留中文',
            }
          }

          if (current.prompt_mode === 'en' && current.prompt_zh.trim() !== '') {
            const edited = value !== current.prompt_en.trim()
            const next = normalizeSettings({
              ...current,
              prompt: current.prompt_zh,
              prompt_en: edited ? value : current.prompt_en,
              prompt_mode: 'zh',
            })
            const saved = await writeSettings(next)
            return {
              patch: { form: { prompt: saved.prompt }, translateLabel: translateLabelFor(saved.prompt_mode, locale) },
              toast: edited ? '已切回中文（英文修改已保留）' : '已切回中文',
            }
          }

          const next = normalizeSettings({
            ...current,
            prompt: value,
            prompt_zh: '',
            prompt_en: value,
            prompt_mode: 'plain',
          })
          const saved = await writeSettings(next)
          return {
            patch: { form: { prompt: saved.prompt }, translateLabel: translateLabelFor(saved.prompt_mode, locale) },
            toast: '已保存英文提示词',
          }
        },
        refresh: async () => {
          const value = await readHealth(true)
          return { patch: { ...value, endpoint: BASE } }
        },
        pickImage: () => ({ type: 'pickImage', action: 'imagePicked', maxFiles: 1 }),
        pickMask: () => ({ type: 'pickImage', action: 'maskPicked', maxFiles: 1 }),
        pickReference: () => ({ type: 'pickImage', action: 'referencePicked', maxFiles: 4 }),
        imagePicked: (_scope, event) => handlePicked(event, 'image'),
        maskPicked: (_scope, event) => handlePicked(event, 'mask'),
        referencePicked: (_scope, event) => handlePicked(event, 'reference'),
        openMonitor: () => ({ open: 'panel:localdream-monitor' }),
        attachLast: async () => {
          if (!lastGenerated) return { toast: '还没有生成图' }
          if (typeof goCtx.dshGo.stageAttachment !== 'function') return { toast: '当前 App 不支持附件' }
          try {
            const bytes = await readFile(lastGenerated.path)
            const src = goCtx.dshGo.stageAttachment({
              name: lastGenerated.name,
              body: bytes,
              mediaType: lastGenerated.mediaType,
            })
            return {
              type: 'attach',
              src,
              name: lastGenerated.name,
              mediaType: lastGenerated.mediaType,
              bytes: bytes.byteLength,
            }
          } catch (error) {
            return { toast: String(error?.message || '附加失败').slice(0, 40) }
          }
        },
        fillCall: async () => {
          const settings = await readSettings()
          const prompt = settings.prompt.trim()
          const text = prompt
            ? `用 localdream_generate 画一张：${prompt}。只传 prompt，steps/cfg/seed/scheduler/宽高等不要传，直接使用面板保存值；只调用一次，失败先告诉我，不要换模型或重试。`
            : '用 localdream_generate 画一张：<主体、风格、构图、光线、主色调>。只传 prompt，steps/cfg/seed/scheduler/宽高等不要传，直接使用面板保存值；只调用一次，失败先告诉我，不要换模型或重试。'
          return { insert: text.slice(0, 2000) }
        },
      },
    })

    goCtx.dshGo.panel('localdream-monitor', {
      view: (scope, caps) => {
        const zh = !String(caps?.locale || '').startsWith('en')
        return {
          v: 2,
          type: 'stack',
          title: zh ? '运行状态' : 'Runtime',
          children: [
            {
              type: 'metric',
              label: zh ? 'Local Dream 连接' : 'Local Dream',
              value: { $: 'data.status' },
              tone: { $: 'data.tone' },
              caption: { $: 'data.healthCaption' },
            },
            {
              type: 'progress',
              value: { $: 'data.generationPercent' },
              max: 100,
              label: { $: 'data.generationLabel' },
              caption: { $: 'data.generationCaption' },
              tone: { $: 'data.generationTone' },
            },
            {
              type: 'metric',
              label: zh ? '内存' : 'Memory',
              value: { $: 'data.memoryText' },
              caption: { $: 'data.memoryCaption' },
            },
            {
              type: 'actions',
              items: [
                { label: zh ? '立即测试连接' : 'Test connection', action: 'testConnection' },
              ],
            },
            {
              type: 'callout',
              tone: 'info',
              text: zh
                ? '连接每 2 秒探测；生图进度来自 Local Dream 的 progress 事件；内存来自 /proc/meminfo。'
                : 'Connection is probed every 2 s; generation progress comes from Local Dream progress events; memory comes from /proc/meminfo.',
            },
          ],
        }
      },
      data: (scope, emit, caps) => {
        let alive = true
        const tick = async () => {
          const [health, memory] = await Promise.all([checkHealth(), sampleMemory()])
          if (!alive) return
          const zh = !String(caps?.locale || '').startsWith('en')
          const generation = generationProgressView(zh)
          const view = memoryViewFor(memory, zh)
          emit({
            status: health.status,
            tone: health.tone,
            healthCaption: healthCaptionFor(health),
            generationPercent: generation.percent,
            generationLabel: generation.label,
            generationCaption: generation.caption,
            generationTone: generation.tone,
            ...view,
          })
        }
        void tick()
        const timer = setInterval(() => { void tick() }, 1_000)
        return () => { alive = false; clearInterval(timer) }
      },
      actions: {
        testConnection: async (_scope, event) => {
          const health = await checkHealth(true)
          const zh = !String(event?.locale || '').startsWith('en')
          return {
            patch: {
              status: health.status,
              tone: health.tone,
              healthCaption: healthCaptionFor(health),
            },
            toast: health.online
              ? (zh ? `连接正常 · ${health.latencyMs} ms` : `Connected · ${health.latencyMs} ms`)
              : (zh ? 'Local Dream 离线' : 'Local Dream offline'),
          }
        },
      },
    })

    // 输入框停靠条只在 localdream_generate 进行期间显示：生成开始时才注册
    // localdream-live，结束后立即注销。未注册时该条目的 ready=false，App 不画它；
    // 其余状态（空闲、完成、失败）都不显示。
    const liveDockDef = {
      view: (scope, caps) => {
        const zh = !String(caps?.locale || '').startsWith('en')
        return {
          v: 2,
          type: 'stack',
          children: [
            {
              type: 'progress',
              value: { $: 'data.generationPercent' },
              max: 100,
              label: { $: 'data.generationLabel' },
              caption: { $: 'data.generationCaption' },
              tone: { $: 'data.generationTone' },
            },
            {
              type: 'metric',
              label: zh ? '内存' : 'Memory',
              value: { $: 'data.memoryText' },
              caption: { $: 'data.memoryCaption' },
            },
          ],
        }
      },
      data: (scope, emit, caps) => {
        let alive = true
        const tick = async () => {
          const memory = await sampleMemory()
          if (!alive) return
          const zh = !String(caps?.locale || '').startsWith('en')
          const generation = generationProgressView(zh)
          const view = memoryViewFor(memory, zh)
          emit({
            generationPercent: generation.percent,
            generationLabel: generation.label,
            generationCaption: generation.caption,
            generationTone: generation.tone,
            ...view,
          })
        }
        void tick()
        const timer = setInterval(() => { void tick() }, 1_000)
        return () => { alive = false; clearInterval(timer) }
      },
    }
    let disposeLiveDock = null
    const syncLiveDock = () => {
      const active = generationState.active === true
      if (active && disposeLiveDock === null) {
        disposeLiveDock = goCtx.dshGo.dock('localdream-live', liveDockDef)
      } else if (!active && disposeLiveDock !== null) {
        disposeLiveDock()
        disposeLiveDock = null
      }
    }
    syncLiveDockRegistration = syncLiveDock
    syncLiveDock()

    goCtx.dshGo.settings((scope, emit) => {
      let alive = true
      const tick = async () => {
        const health = await checkHealth()
        if (!alive) return
        emit({
          'localdream-settings-status': {
            subtitle: health.online
              ? (health.latencyMs !== null ? `在线 · ${health.latencyMs} ms` : '在线')
              : '离线',
          },
        })
      }
      void tick()
      const timer = setInterval(() => { void tick() }, 10_000)
      return () => { alive = false; clearInterval(timer) }
    })

    goCtx.dshGo.turnNote('localdream-note', (scope, emit) => {
      const sessionId = String(scope?.sessionId || '')
      if (!sessionId) return () => {}
      noteEmitsBySession.set(sessionId, emit)
      publishTurnNotes(sessionId)
      return () => {
        if (noteEmitsBySession.get(sessionId) === emit) noteEmitsBySession.delete(sessionId)
      }
    })

    goCtx.dshGo.onEvent('agent.toolDone', (event) => {
      if (event?.toolName !== 'localdream_generate' || event?.isError) return
      const scope = event?.scope || {}
      const callId = scope.callId !== undefined ? String(scope.callId) : ''
      const pending = callId ? pendingGenerationByCallId.get(callId) : undefined
      if (pending) pendingGenerationByCallId.delete(callId)
      if (!pending) return
      if (!scope.sessionId || scope.turnId === undefined) return
      rememberTurnNote(scope.sessionId, scope.turnId, { text: pending.text, tone: 'muted' })
    })

    goCtx.dshGo.media('localdream-media', async () => ({ body: silentWav(), contentType: 'audio/wav' }))
    goCtx.dshGo.micro('localdream-micro', {
      data: (scope, emit) => {
        emit({ text: 'Local Dream 就绪', progress: 0 })
        return () => {}
      },
    })

    goCtx.dshGo.sessionBadge('localdream-badge', (scope, emit) => {
      let alive = true
      const tick = () => {
        if (!alive) return
        const out = {}
        for (const sessionId of turnNotesBySession.keys()) {
          out[sessionId] = { text: 'LD', icon: 'generate-image', tone: 'good' }
        }
        emit(out)
      }
      tick()
      const timer = setInterval(tick, 5_000)
      return () => { alive = false; clearInterval(timer) }
    })

    goCtx.dshGo.overviewCard('localdream-overview', {
      view: (scope, caps) => {
        const zh = !String(caps?.locale || '').startsWith('en')
        return {
          v: 2,
          type: 'stack',
          children: [
            { type: 'metric', label: zh ? '连接' : 'Status', value: { $: 'data.status' }, tone: { $: 'data.tone' }, caption: { $: 'data.caption' } },
            { type: 'progress', value: { $: 'data.percent' }, max: 100, label: { $: 'data.progressLabel' }, caption: { $: 'data.progressCaption' }, tone: { $: 'data.progressTone' } },
            { type: 'metric', label: zh ? '内存' : 'Memory', value: { $: 'data.memoryText' }, caption: { $: 'data.memoryCaption' } },
          ],
        }
      },
      data: (scope, emit, caps) => {
        let alive = true
        const tick = async () => {
          const [health, memory] = await Promise.all([checkHealth(), sampleMemory()])
          if (!alive) return
          const zh = !String(caps?.locale || '').startsWith('en')
          const generation = generationProgressView(zh)
          const memoryView = memoryViewFor(memory, zh)
          emit({
            status: health.status,
            tone: health.tone,
            caption: healthCaptionFor(health),
            percent: generation.percent,
            progressLabel: generation.label,
            progressCaption: generation.caption,
            progressTone: generation.tone,
            ...memoryView,
          })
        }
        void tick()
        const timer = setInterval(() => { void tick() }, 2_000)
        return () => { alive = false; clearInterval(timer) }
      },
    })

    goCtx.dshGo.mention('localdream-mention', (query) => {
      const q = String(query || '').trim()
      return [{
        label: q ? `生图：${q.slice(0, 30)}` : 'Local Dream 生图',
        insertText: `用 localdream_generate 画一张：${q || '<主体、风格、构图、光线、主色调>'}`,
        detail: 'Local Dream 生图',
        icon: 'generate-image',
      }]
    })

    goCtx.dshGo.fence('localdream-fence', (input) => ({
      v: 2,
      type: 'stack',
      children: [
        { type: 'text', text: 'Local Dream 参数' },
        { type: 'text', tone: 'muted', text: String(input?.content || '').slice(0, 2000) || '（空）' },
      ],
    }))

    goCtx.dshGo.strip('localdream-status', (scope, emit, caps) => {
      let alive = true
      const tick = async () => {
        if (!alive) return
        const zh = !String(caps?.locale || '').startsWith('en')
        const state = generationSnapshot()
        if (state.active) {
          emit({ text: zh ? `Local Dream 生成中 ${Math.round(state.percent)}%` : `Local Dream ${Math.round(state.percent)}%`, tone: 'info' })
        } else if (state.stage === 'done' && Date.now() - state.updatedAt < 10_000) {
          emit({ text: zh ? 'Local Dream 生成完成' : 'Local Dream done', tone: 'good' })
        } else if (state.stage === 'error' && Date.now() - state.updatedAt < 30_000) {
          emit({ text: zh ? 'Local Dream 生成失败' : 'Local Dream failed', tone: 'bad' })
        } else {
          const value = await readHealth()
          if (!alive) return
          emit({ text: zh ? (value.online ? 'Local Dream 在线' : 'Local Dream 离线') : (value.online ? 'Local Dream on' : 'Local Dream off'), tone: value.online ? 'good' : 'bad' })
        }
      }
      void tick()
      const timer = setInterval(() => { void tick() }, 1_000)
      return () => { alive = false; clearInterval(timer) }
    })

    return () => {
      if (syncLiveDockRegistration === syncLiveDock) syncLiveDockRegistration = null
      disposeLiveDock = null
    }
  })
}
