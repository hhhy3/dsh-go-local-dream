# DSH Go · Local Dream

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![npm version](https://img.shields.io/npm/v/dsh-go-local-dream.svg)](https://www.npmjs.com/package/dsh-go-local-dream)

[简体中文](README.md) | [English](README.en.md)

把 Android 上 [Local Dream](https://github.com/xororz/local-dream) 的本地生图能力接入 [DSH Go](https://github.com/ccch1mneyyy/dsh-Go) 的 dsh-go 原生插件。它直接调用 Local Dream 的原生 `POST /generate`（SSE），不经过其他 OpenAI 兼容层的字段限制。

- 工具 `localdream_generate`：把 Local Dream 的生成参数原样发给它，支持文生图、图生图、局部重绘和参考图。
- 原生参数面板：在 dsh-go 里直接调参、选图、翻译提示词并保存。
- 原生体验：胶囊、面板、状态条、消息围栏、主题、离线画布、实时生成进度与内存监控。
- 中英双语界面；中文提示词会用 DSH Go 内置 Bing 翻译成英文。

## 环境要求

- Android 手机 + 已安装 [DSH Go](https://github.com/ccch1mneyyy/dsh-Go)，本机引擎带 dsh-go 桥接（手机本机引擎默认可用）。
- 已安装 [Local Dream](https://github.com/xororz/local-dream)，并在 App 里加载模型，让 HTTP 服务监听 `127.0.0.1:8081`。
- 插件声明的引擎范围：`>=0.2.1-rc.2 <0.3.0` 或 `>=0.3.0-alpha.1 <0.4.0`。

> 原生胶囊、面板、状态条依赖宿主端的 dsh-go 桥接；手机本机引擎自带桥接。SSH 远端需要已有兼容桥接，未装桥时只有工具卡。`localdream_generate` 工具本身只要求引擎能访问 Local Dream 的 HTTP 地址。

## 安装

### 从源码安装

在手机本机的 Ubuntu 环境里执行：

```sh
mkdir -p ~/.dsh/dsh-go/plugins
git clone https://github.com/hhhy3/dsh-go-local-dream.git ~/.dsh/dsh-go/plugins/dsh-go-local-dream
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/dsh-go-local-dream
```

装好后打开 DSH Go，在「设置 → 插件」里找到 **Local Dream**。插件详情页可以逐个开关原生界面入口。安装是以链接方式指向克隆目录的，目录不能删。

### 从 Release 安装

下载 [v1.4.6 的插件包](https://github.com/hhhy3/dsh-go-local-dream/releases/tag/v1.4.6)，解压后再安装：

```sh
mkdir -p ~/.dsh/dsh-go/plugins/dsh-go-local-dream
tar -xzf dsh-go-local-dream-1.4.6.tgz -C ~/.dsh/dsh-go/plugins/dsh-go-local-dream --strip-components=1
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/dsh-go-local-dream
```

### 更新与卸载

```sh
# 更新：拉取最新源码后，在 App 里重启内核 / 引擎
cd ~/.dsh/dsh-go/plugins/dsh-go-local-dream && git pull

# 卸载
dsh plugin --profile web remove dsh-go-local-dream
rm -rf ~/.dsh/dsh-go/plugins/dsh-go-local-dream
```

> 修改 `lib/index.js` 后需要重启引擎才能生效；只改 `package.json` 清单时 App 会自动重读。

## 使用

### 调用工具

在聊天里调用 `localdream_generate`。未传的参数（包括 `prompt`）会使用面板里保存的值。

```text
localdream_generate(
  prompt="a glowing blue whale in the deep sea, concept art",
  negative_prompt="lowres, bad anatomy",
  steps=20, cfg=7.5, seed=42, scheduler="dpm",
  width=512, height=512, output_format="png"
)
```

DiT 模型（Z-Image / FLUX Klein / Qwen Image / Krea 等）通常步数更低、CFG 更小：

```text
localdream_generate(
  prompt="...", steps=8, cfg=1.0, scheduler="euler",
  width=1024, height=1024
)
```

图生图 / 局部重绘：

```text
localdream_generate(
  prompt="anime style", image="/sdcard/Download/DSH-Go/in.jpg",
  denoise_strength=0.6, width=512, height=512
)

localdream_generate(
  prompt="repaint the background", image="/sdcard/Download/DSH-Go/in.jpg",
  mask="/sdcard/Download/DSH-Go/mask.png", denoise_strength=0.7
)
```

结果会保存到输出目录，并尽量通过 attachments 内联成图片附件；内联失败时仍会保存文件并返回路径。一次调用只生成一张图，没有 `n` / 批量参数，批量需要多次调用。

### 参数表

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `prompt` | 面板保存值 | 正向提示词；含中文时会自动翻译成英文 |
| `negative_prompt` | 空 | 负面提示词 |
| `steps` | 20 | 采样步数 |
| `cfg` | 7.5 | CFG 引导强度 |
| `seed` | 随机 | 0–4294967295；留空由 Local Dream 随机 |
| `scheduler` | `dpm` | `dpm` `dpm_karras` `dpm_sde` `dpm_sde_karras` `euler` `euler_karras` `euler_a` `euler_a_karras` `eulera` `lcm` |
| `width` / `height` | 512 | 输出宽高，必须是 8 的倍数 |
| `size` | 空 | 方形边长，填了会覆盖 `width` / `height` |
| `image` | 空 | 图生图输入图 |
| `mask` | 空 | 局部重绘蒙版，需要同时提供 `image` |
| `denoise_strength` | 0.6 | 重绘强度 0–1 |
| `use_opencl` | `false` | CPU 模型使用 OpenCL |
| `show_diffusion_process` | `false` | 过程预览（仅 NPU 模型；插件只用最终图，预览事件用于显示进度） |
| `show_diffusion_stride` | 1 | 过程预览间隔步数 |
| `aspect_ratio` | 空 | SDXL / Anima 画幅比例，例如 `3:4` |
| `ultrafix` | `false` | UltraFix 分块修复，需要 `image`，不能与 `mask` 同时使用 |
| `tile_size` | 空 | UltraFix 分块边长，8 的倍数 |
| `reference_images` | `[]` | 参考图，最多 4 张 |
| `preview_format` | `raw` | `raw` / `png` / `jpeg` |
| `output_format` | `png` | `png` / `jpeg` / `raw` |
| `timeout_ms` | 600000 | 本次调用的等待上限，1000–1800000 毫秒 |

`image`、`mask`、`reference_images` 支持：

- 本机文件路径（只允许 `workspace`、`/sdcard`、附件缓存目录内）
- `http(s)` URL
- `data:image/...;base64,...`
- base64 字符串

面板「图生图」页的「选择图片」「选择蒙版」「选择参考图」会直接打开系统图片选择器。选中的图片保存到 `/sdcard/Download/DSH-Go/image_input/`，并立即回填、保存路径。支持 PNG / JPG；参考图一次最多选 4 张，会追加到已有列表。

### 原生参数面板

入口包括：侧滑栏 / 插件详情、输入框上方的「生图」胶囊、聊天顶栏「生图」按钮、加号面板「本地生图」、斜杠命令 `/dream`、`@dream` 提及、新对话建议卡、快捷面板、终端工具栏等。面板以弹层打开。

- **提示词**：顶部输入；下方只有一个「翻译成英文」按钮，点一下翻译并切换为英文，按钮变成「切回中文」，再点可切回；手动改过的英文会保留。翻译固定使用 DSH Go 内置 Bing 翻译服务，不提供其他翻译源选项。
- **常用**：负面提示词、步数、CFG、种子、采样器、宽、高、方形边长、输出格式。
- **高级**：重绘强度、画幅比例、OpenCL、过程预览、预览间隔、UltraFix、分块边长、预览格式、超时。
- **图生图**：输入图、蒙版、参考图。

点「保存设置」保存参数；之后 `localdream_generate` 未传的字段会使用面板保存的值。面板里的提示词也可以留空，直接在聊天里写提示词。保存位置：插件目录下的 `data/settings.json`。

主面板里每个参数旁都有默认收起的「小贴士」，点开后说明该参数的作用、取值范围、常用值和注意事项；运行状态面板和聊天停靠视图不加贴士。旧 App 不支持折叠组件时，小贴士会退回普通说明文字。

### 原生界面入口

插件声明了 dsh-go 提供的全部原生界面位置，可在插件详情页逐个开关；全部关闭不影响 `localdream_generate` 工具本身。

- 输入框上方胶囊、状态条（在线 / 离线 / 生成进度）、面板（`session.tab` / `features` / `plugin` 三个位置，弹层打开）
- 加号面板、斜杠命令（`/dream`、`/dreamstatus`）、`@dream` 提及
- 对话操作（打开 Local Dream / 运行状态）、回合尾注（尺寸和耗时）
- 设置项（Local Dream 入口 / 状态）、聊天顶栏按钮、新对话建议卡、快捷面板、抽屉快捷入口、会话徽标、概览卡
- 文件 / 产物 / Diff 操作（用作输入图 / 用作提示词）、终端工具栏、消息菜单（用作提示词 / 复制提示词）
- 消息代码块围栏 `localdream`、输入框停靠条（实时进度 + 内存）、主题「Local Dream 蓝」、离线画布（占位页，生图请用面板）
- 声音 / 字幕入口（当前为占位媒体与状态文案）
- 能力声明：`files`、`hooks`、`attach`、`canvas`、`audio`、`voice`、`micro`、`overlay`

不需要哪些，在插件详情页点对应开关关闭即可。

### 实时进度与运行状态

- **连接**：每 2 秒探测一次 `/health`，显示在线 / 离线、延迟和地址；「立即测试连接」会强制探测。
- **生成进度**：解析 Local Dream 的 `progress` 事件，显示阶段（翻译 / 准备 / 连接 / 生成 / 保存）、步数、百分比和耗时。
- **内存**：读取 `/proc/meminfo` 的 `MemTotal` 与 `MemAvailable`，显示系统已用 / 总内存和占用百分比；这是整机内存，不是 Local Dream 进程单独占用。
- **聊天停靠视图**（composer dock）：只在 `localdream_generate` 生成期间显示，生成开始出现、结束自动收起；显示实时进度和内存。
- **运行状态面板**：由主面板底部「运行状态」或 `/dreamstatus` 打开，显示连接、进度、内存和「立即测试连接」。

CPU、GPU、NPU 和温度显示已移除，只保留进度与内存。

## 地址、输出与配置

- **Local Dream 地址**：默认 `http://127.0.0.1:8081`。可用环境变量 `LOCAL_DREAM_URL` 覆盖，或读取 `~/.dsh/imagegen-vendors.json` 里 `localdream` 的 `baseUrl`（也会识别 `baseUrl` 含 `:8081` 的条目）。末尾的 `/v1` 会自动去掉。地址在插件加载时解析，修改环境变量后需要重启引擎。
- **输出目录**：默认 `/sdcard/Download/DSH-Go/generate_image`（没有 `/sdcard/Download` 时用 `~/generated-images`）；可用 `LOCAL_DREAM_OUT_DIR` 覆盖。
- **面板设置**：保存在插件目录的 `data/settings.json`（运行时生成，已加入 `.gitignore`）。
- **选图缓存**：`/sdcard/Download/DSH-Go/image_input/`。

## 常见问题

- **8081 Connection refused**：Local Dream 必须先加载模型，HTTP 后端才会启动；原生 `/generate` 不需要 Authorization。若从其他分支切换过来，模型文件可能还在 `Download/LocalDream`：在原版 Local Dream 的「设置 → 模型存储位置」选择下载目录并授予“所有文件访问权限”，再加载模型。
- **插件装上了但原生入口没出现**：确认宿主有 dsh-go 桥接；在插件详情页检查对应开关；修改 `lib/` 后重启引擎。
- **提示词没有翻译**：翻译失败时会保留原文并提示；翻译使用 DSH Go 内置 Bing 服务。
- **插件会改其他生图插件吗**：不会。本插件只调用 Local Dream 的 HTTP 接口，不修改其他生图插件；其他插件仍走自己的路径。
- **`show_diffusion_process` 的预览图**：会传给 Local Dream，但本工具只取最终图，进度预览图会被忽略，进度事件会用于实时进度显示。

## 开发与验证

仓库就是完整的 dsh-go 插件目录，无构建步骤、无第三方依赖：

```text
package.json       # 插件名、版本、dsh / dshGo 清单
cordis.patch.yml   # Cordis bundle 补丁
lib/index.js       # 工具 localdream_generate 与 ctx.dshGo 原生界面逻辑
canvas/index.html  # 离线画布占位页
README.md          # 中文说明
README.en.md       # English README
```

修改后可以用 dsh-go 自带的检查器自查（需要本机已安装 dsh-go 插件工具包）：

```sh
node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load
```

改 `lib/index.js` 或 `package.json` 后，在 App 里重启内核 / 引擎即可生效。

## 许可

[MIT](LICENSE)

## 致谢

- [Local Dream](https://github.com/xororz/local-dream)：Android 上的本地 Stable Diffusion 应用，本插件只调用它的原生 HTTP 接口，与 Local Dream 项目无隶属关系。
- [DSH Go](https://github.com/ccch1mneyyy/dsh-Go) / DeepSeek Harness：插件宿主。
- 中文提示词翻译使用 DSH Go 内置 Bing 翻译服务。
