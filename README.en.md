# DSH Go · Local Dream

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![npm version](https://img.shields.io/npm/v/dsh-go-local-dream.svg)](https://www.npmjs.com/package/dsh-go-local-dream)

[简体中文](README.md) | English

A dsh-go native plugin that brings [Local Dream](https://github.com/xororz/local-dream) on-device image generation to [DSH Go](https://github.com/ccch1mneyyy/dsh-Go). It calls Local Dream's native `POST /generate` endpoint (SSE) directly, without the field restrictions of OpenAI-compatible layers.

- `localdream_generate` tool: passes Local Dream's generation parameters through as-is, supporting text-to-image, img2img, inpainting, and reference images.
- Native parameter panel: tune parameters, pick images, translate the prompt, and save settings inside dsh-go.
- Native experience: capsule, panels, status strip, message fence, theme, offline canvas, live progress, and memory monitor.
- Chinese/English UI; Chinese prompts are translated to English with DSH Go's built-in Bing translation.

## Requirements

- Android phone with [DSH Go](https://github.com/ccch1mneyyy/dsh-Go) installed; the on-device engine includes the dsh-go bridge (enabled on phones by default).
- [Local Dream](https://github.com/xororz/local-dream) installed, with a model loaded so the HTTP service listens on `127.0.0.1:8081`.
- Declared engine range: `>=0.2.1-rc.2 <0.3.0` or `>=0.3.0-alpha.1 <0.4.0`.

> Native capsules, panels, and status strips require the host's dsh-go bridge; the phone's on-device engine includes it. Remote SSH hosts need an existing compatible bridge — without one only the tool card is available. The `localdream_generate` tool itself only needs the engine to reach Local Dream's HTTP endpoint.

## Installation

### From source

In the phone's Ubuntu environment:

```sh
mkdir -p ~/.dsh/dsh-go/plugins
git clone https://github.com/hhhy3/dsh-go-local-dream.git ~/.dsh/dsh-go/plugins/dsh-go-local-dream
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/dsh-go-local-dream
```

After installation, open DSH Go and find **Local Dream** in Settings → Plugins. The plugin detail page lets you toggle each native entry point. The plugin is installed as a link to the clone directory, so don't delete the directory.

### From a release

Download the [v1.4.6 package](https://github.com/hhhy3/dsh-go-local-dream/releases/tag/v1.4.6), extract it, then install:

```sh
mkdir -p ~/.dsh/dsh-go/plugins/dsh-go-local-dream
tar -xzf dsh-go-local-dream-1.4.6.tgz -C ~/.dsh/dsh-go/plugins/dsh-go-local-dream --strip-components=1
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/dsh-go-local-dream
```

### Update / uninstall

```sh
# Update: pull the latest source, then restart the kernel/engine in the app
cd ~/.dsh/dsh-go/plugins/dsh-go-local-dream && git pull

# Uninstall
dsh plugin --profile web remove dsh-go-local-dream
rm -rf ~/.dsh/dsh-go/plugins/dsh-go-local-dream
```

> Changes to `lib/index.js` need an engine restart. Changes to the `package.json` manifest are picked up automatically by the app.

## Usage

### Calling the tool

Call `localdream_generate` in chat. Parameters you omit (including `prompt`) fall back to the values saved in the panel.

```text
localdream_generate(
  prompt="a glowing blue whale in the deep sea, concept art",
  negative_prompt="lowres, bad anatomy",
  steps=20, cfg=7.5, seed=42, scheduler="dpm",
  width=512, height=512, output_format="png"
)
```

DiT models (Z-Image / FLUX Klein / Qwen Image / Krea, etc.) usually use fewer steps and a lower CFG:

```text
localdream_generate(
  prompt="...", steps=8, cfg=1.0, scheduler="euler",
  width=1024, height=1024
)
```

Image-to-image / inpainting:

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

The result is saved to the output directory and embedded as an image attachment when possible; if embedding fails, the file is still saved and its path returned. One image per call — there is no `n`/batch parameter; batch generation requires multiple calls.

### Parameters

| Parameter | Default | Description |
| --- | --- | --- |
| `prompt` | panel value | Positive prompt; Chinese text is translated to English automatically |
| `negative_prompt` | empty | Negative prompt |
| `steps` | 20 | Sampling steps |
| `cfg` | 7.5 | CFG guidance strength |
| `seed` | random | 0–4294967295; empty lets Local Dream pick randomly |
| `scheduler` | `dpm` | `dpm` `dpm_karras` `dpm_sde` `dpm_sde_karras` `euler` `euler_karras` `euler_a` `euler_a_karras` `eulera` `lcm` |
| `width` / `height` | 512 | Output size, must be a multiple of 8 |
| `size` | empty | Square size; overrides `width` / `height` |
| `image` | empty | img2img input image |
| `mask` | empty | Inpainting mask; requires `image` |
| `denoise_strength` | 0.6 | Denoise strength, 0–1 |
| `use_opencl` | `false` | OpenCL for CPU models |
| `show_diffusion_process` | `false` | Process previews (NPU models only; the tool uses only the final image, preview events drive progress) |
| `show_diffusion_stride` | 1 | Preview stride in steps |
| `aspect_ratio` | empty | SDXL / Anima aspect ratio, e.g. `3:4` |
| `ultrafix` | `false` | UltraFix tiled refinement; requires `image`, cannot be combined with `mask` |
| `tile_size` | empty | UltraFix tile size, multiple of 8 |
| `reference_images` | `[]` | Reference images, up to 4 |
| `preview_format` | `raw` | `raw` / `png` / `jpeg` |
| `output_format` | `png` | `png` / `jpeg` / `raw` |
| `timeout_ms` | 600000 | Wait limit for this call, 1000–1800000 ms |

`image`, `mask`, and `reference_images` accept:

- local file paths (only inside `workspace`, `/sdcard`, and the attachment caches)
- `http(s)` URLs
- `data:image/...;base64,...`
- base64 strings

The Image tab has Choose image / Choose mask / Choose references buttons that open the system image picker. Picked images are saved to `/sdcard/Download/DSH-Go/image_input/` and filled in and saved immediately. PNG / JPG are supported; up to 4 reference images per pick, appended to the existing list.

### Native parameter panel

Entry points include the drawer / plugin detail, the "Image" capsule above the composer, the chat header "Image" button, the plus-panel "Local" tool, the `/dream` slash command, the `@dream` mention, new-chat starters, the quick panel, and the terminal toolbar. The panel opens as a sheet.

- **Prompt**: at the top; below it is a single "Translate to English" button. Tap to translate and switch to English; the button becomes "Back to Chinese", tap again to switch back; English edits are preserved. Translation always uses DSH Go's built-in Bing translation; there are no other translation-source options.
- **Basics**: negative prompt, steps, CFG, seed, scheduler, width, height, square size, output format.
- **Advanced**: denoise strength, aspect ratio, OpenCL, show process, preview stride, UltraFix, tile size, preview format, timeout.
- **Image**: image, mask, reference images.

Tap Save to store parameters; later `localdream_generate` calls use the saved values for omitted fields. The panel prompt may be left empty if you write the prompt in chat. Settings are saved to `data/settings.json` inside the plugin directory.

Each parameter in the main panel has a collapsed "Tips" row: expand to see its purpose, range, common values, and caveats. The runtime panel and the chat dock don't include tips. On older apps without the collapsible component, tips fall back to plain muted text.

### Native UI entry points

The plugin declares every native surface dsh-go offers; each can be toggled on the plugin detail page. Turning all of them off does not affect the `localdream_generate` tool itself.

- Capsule above the composer, status strip (online / offline / progress), panels (at `session.tab` / `features` / `plugin`, opened as a sheet)
- Plus panel, slash commands (`/dream`, `/dreamstatus`), `@dream` mention
- Session actions (open Local Dream / Runtime), turn note (size and elapsed time)
- Settings items (Local Dream entry / status), chat header action, empty-state starters, quick panel, drawer shortcut, session badge, overview card
- File / artifact / diff actions (use as image / use as prompt), terminal toolbar, message actions (use prompt / copy prompt)
- Message code fence `localdream`, composer dock (live progress + memory), theme "Local Dream Blue", offline canvas (placeholder page; open the panel to generate)
- Audio / subtitle entries (currently placeholder media and status text)
- Capability declarations: `files`, `hooks`, `attach`, `canvas`, `audio`, `voice`, `micro`, `overlay`

### Live progress and runtime

- **Connection**: probes `/health` every 2 seconds, showing online/offline, latency, and endpoint; "Test connection" forces a probe.
- **Generation progress**: parses Local Dream `progress` events and shows stage (translating / preparing / connecting / generating / saving), steps, percent, and elapsed time.
- **Memory**: reads `MemTotal` and `MemAvailable` from `/proc/meminfo` and shows system used/total and percent; this is whole-device memory, not Local Dream's process alone.
- **Chat dock** (composer dock): visible only while `localdream_generate` is generating — appears when generation starts and hides automatically when it ends; shows live progress and memory.
- **Runtime panel**: opened from "Runtime" at the bottom of the main panel or via `/dreamstatus`; shows connection, progress, memory, and "Test connection".

CPU, GPU, NPU, and temperature displays were removed; only progress and memory remain.

## Endpoint, output, and configuration

- **Local Dream URL**: defaults to `http://127.0.0.1:8081`. Override with the `LOCAL_DREAM_URL` environment variable, or set the `baseUrl` of the `localdream` vendor in `~/.dsh/imagegen-vendors.json` (a `baseUrl` containing `:8081` is also recognized). A trailing `/v1` is stripped. The URL is resolved when the plugin loads, so restart the engine after changing the environment variable.
- **Output directory**: defaults to `/sdcard/Download/DSH-Go/generate_image` (or `~/generated-images` when `/sdcard/Download` doesn't exist); override with `LOCAL_DREAM_OUT_DIR`.
- **Panel settings**: stored in `data/settings.json` inside the plugin directory (created at runtime; ignored by git).
- **Picked image cache**: `/sdcard/Download/DSH-Go/image_input/`.

## FAQ

- **8081 Connection refused**: Local Dream only starts its HTTP backend after a model is loaded; native `/generate` needs no Authorization. If you switched from another build, model files may still be in `Download/LocalDream`: choose the download directory under Settings → Model storage location in the official Local Dream app, grant all-files access, then load a model.
- **Plugin installed but native entries are missing**: make sure the host has the dsh-go bridge, check the switches on the plugin detail page, and restart the engine after editing `lib/`.
- **Prompt was not translated**: on failure the original prompt is kept and a notice shown; translation uses DSH Go's built-in Bing service.
- **Does the plugin modify other image plugins?** No. It only calls Local Dream's HTTP API and does not touch other image-gen plugins.
- **Previews from `show_diffusion_process`**: passed to Local Dream, but the tool only uses the final image; preview images are ignored while progress events drive the live progress.

## Development and validation

The repository is a complete dsh-go plugin directory with no build step and no third-party dependencies:

```text
package.json       # plugin name, version, dsh / dshGo manifest
cordis.patch.yml   # Cordis bundle patch
lib/index.js       # localdream_generate tool and ctx.dshGo native UI logic
canvas/index.html  # offline canvas placeholder
README.md          # Chinese docs
README.en.md       # English docs (this file)
```

After changes, run the dsh-go bundled checker (requires the dsh-go plugin kit on the device):

```sh
node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load
```

Restart the kernel / engine in the app after changing `lib/index.js` or `package.json`.

## License

[MIT](LICENSE)

## Credits

- [Local Dream](https://github.com/xororz/local-dream): on-device Stable Diffusion for Android. This plugin only calls its native HTTP API and is not affiliated with the Local Dream project.
- [DSH Go](https://github.com/ccch1mneyyy/dsh-Go) / DeepSeek Harness: the plugin host.
- Chinese prompt translation uses DSH Go's built-in Bing translation service.
