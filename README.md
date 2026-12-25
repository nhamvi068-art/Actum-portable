<div align="center">
  <img src="assets/iconwords.svg" alt="Magpie Logo" width="400" />
</div>

# Magpie 🐦

Open-source MCP image manager for AI agents and editor assistants.

Collect, tag, rate, and search like a magpie with an eye for treasure.

🌐 Official Website: [https://www.magpie.pet](https://www.magpie.pet)

<div align="center">
  <img src="assets/ui_preview.png" alt="Magpie Web Gallery UI" />
</div>

## Features

- **21 MCP tools** for agents — import, tag, rate, rename, folders, color search, duplicate detection
- **Web gallery UI** — waterfall layout at `localhost:8899`
- **Perceptual hashing** — find visually similar images, not just exact copies
- **Color search** — find images by dominant color palette
- **SVG-friendly collection** — keep SVG files as first-class gallery items with their original filenames and browser-native previews
- **Folder management** — organize into collections
- **Codex image generation capture** — save `gpt-image-2` results into Magpie and use stable `[#id]` refs

## Install Standalone Desktop App

If you prefer a native desktop application experience without using the command line or an IDE, you can build Magpie as a standalone app (e.g., `.app` for macOS or `.exe` for Windows). 

This standalone app has zero environment dependencies for the end user and runs its own isolated UI, while sharing the same underlying database as the CLI and MCP plugins.

**To build the desktop app:**

1. Ensure you have Python installed, then install the desktop dependencies:
   ```bash
   pip install -e ".[desktop]"
   ```
2. Run the build script:
   ```bash
   ./scripts/build-desktop.sh
   ```
3. Once the build finishes, you will find the standalone application in the `dist/` directory (e.g., `dist/Magpie.app` on macOS).
4. You can now move this application to your Applications folder or share it with others. They can just double-click it to run—no terminal required!

## Install In Codex

The easiest way is a one-command installer. Copy and paste this into your Terminal:

```bash
curl -fsSL https://raw.githubusercontent.com/HarrisonCUI/Magpie/main/scripts/install-codex.sh | bash
```

*(If you are in a region with slow GitHub or PyPI access, you can set `MAGPIE_PIP_INDEX` before running the command, e.g., `export MAGPIE_PIP_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple`)*

Alternatively, you can ask Codex to install Magpie for you:

Copy this message into Codex:

```text
Please install the Magpie plugin from https://github.com/HarrisonCUI/Magpie into ~/.magpie/Magpie, not inside my current project. Run ./scripts/start.sh codex and tell me when I should restart Codex.
```

After installation, restart Codex, then open `/plugin` -> Media -> **Magpie**.

If you prefer to run the install yourself, copy these commands into Terminal:

```bash
git clone https://github.com/HarrisonCUI/Magpie.git ~/.magpie/Magpie
cd ~/.magpie/Magpie
./scripts/start.sh codex
```

If you already cloned Magpie before, update it first:

```bash
cd ~/.magpie/Magpie
git pull
./scripts/start.sh codex
```

For private repos or SSH-only setups:

```bash
git clone git@github.com:HarrisonCUI/Magpie.git ~/.magpie/Magpie
cd ~/.magpie/Magpie
./scripts/start.sh codex
```

What the installer does:

- installs Python dependencies
- initializes `~/Library/Application Support/Magpie` for new installs
- registers Magpie in your personal Codex plugin marketplace
- runs `codex plugin add magpie@personal`

By default, the plugin source lives at `~/.magpie/Magpie`. The installer first
tries to create an isolated plugin runtime at `~/.magpie/Magpie/.venv`. If the
host Python cannot create virtual environments, it falls back to a user-site
install and prints the reason.

To verify an install:

```bash
~/.magpie/Magpie/scripts/doctor.sh
```

`doctor.sh` is a thin wrapper around the single self-check implementation:

```bash
magpie doctor
```

It prints three things per item — what is missing, how to fix it, and whether
it blocks the startup — and exits non-zero when something blocks.

## Install In Other MCP Clients

For Claude Desktop, Claude Code, VS Code MCP extensions, and other stdio MCP
clients, use `pipx` when available:

```bash
pipx install git+https://github.com/HarrisonCUI/Magpie.git
magpie init "$HOME/Library/Application Support/Magpie"
```

Then point your MCP client at the installed `magpie-mcp` executable. Check the
absolute path with:

```bash
pipx environment --value PIPX_BIN_DIR
```

Editable development install:

```bash
git clone https://github.com/HarrisonCUI/Magpie.git
cd Magpie
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -e .
magpie init "$HOME/Library/Application Support/Magpie"
```

Example MCP server config:

```json
{
  "mcpServers": {
    "magpie": {
      "command": "/absolute/path/to/magpie-mcp",
      "args": [
        "--lib",
        "/absolute/path/to/Library/Application Support/Magpie"
      ]
    }
  }
}
```

Use absolute paths in editor and desktop app configs; most MCP clients do not
resolve paths relative to this repository.

See `mcp-config.example.json` for a copyable template.

Magpie needs Python 3.10+ for the MCP package. If your default `python3` is too
old, create a virtual environment with a newer Python or use `pipx`.

## Troubleshooting

Run:

```bash
./scripts/start.sh doctor
```

If Codex reports `handshaking with MCP server failed: connection closed`, the
MCP process exited before initialization. The usual causes are missing Python
dependencies, a half-created `.venv`, or a plugin path that resolves relative
to the wrong directory. `doctor.sh` checks those cases directly.

Magpie stores its default library in `~/Library/Application Support/Magpie`.
If you explicitly move the library under `~/Pictures/Magpie` and Magpie says it
cannot write there, the app launching Magpie does not currently have access to
the macOS Pictures folder. Grant that app `Pictures Folder` access in System
Settings, restart it, then run `./scripts/start.sh doctor` again.

## Usage

### In Your Agent

```
"Import all images from ~/Downloads and tag them"
"Find duplicate images in my library"
"Show me all 5-star photos with blue tones"
"Open the gallery"
"Use Magpie to generate a pink corgi sticker and save it"
"Put all images generated in this conversation into Magpie"
"Import this image into Magpie and tag what is in it"
"Find my cat images and list the matching refs"
"Create folders for my unfiled images and sort similar images together"
"Describe [#33] and make a variation from it"
```

### Codex Workflows

Magpie is designed around short image refs such as `[#33]`. Copy a ref from the
gallery or mention it in chat, and Codex can call `image_info` to resolve the
local file, dimensions, tags, rating, notes, and folder.

Useful workflows:

- **Generate into the library**: ask "Use Magpie to generate ..." and Codex uses
  `gpt-image-2`, then imports the generated file when Codex exposes a
  `savedPath` or transcript image result.
- **Capture a conversation**: ask "Put all images generated in this conversation
  into Magpie" to decode local Codex image generation results and assign real
  Magpie refs.
- **Organize generated sets**: generate a few variants, then ask Codex to tag,
  rate, rename, or move them into a folder.
- **One-line import and tagging**: paste or save an image, then ask Codex to
  import it into Magpie, identify the contents, and apply useful tags such as
  `cat`, `logo`, `screenshot`, `ui`, or `product`.
- **Auto-file unorganized images**: ask Codex to review unfiled images, create
  folders for clear groups, and move similar images together. Codex should show
  the proposed groups before making broad organization changes.
- **Find a theme**: ask "find my cat images" or "show me UI screenshots with
  blue tones" and Codex will search filenames, notes, folders, tags, colors, and
  available metadata, then list the best matching refs.
- **Reuse refs in prompts**: say "compare [#12] and [#18]" or "make [#33] more
  minimal" and Codex will resolve those refs through Magpie before answering.

### Web Gallery

```bash
./scripts/start.sh
# -> installs if needed, then starts http://localhost:8899
```

Equivalent explicit form:

```bash
./scripts/start.sh gallery
```

Advanced/manual launch after the environment is already set up:

```bash
./scripts/run-gallery.sh
```

CLI-native launch after the environment is already set up:

```bash
magpie-gallery --lib "$HOME/Library/Application Support/Magpie"
# -> http://localhost:8899
```

Or ask your agent: "Magpie, open the gallery". The `image_gallery` tool starts a
local server and returns the URL.

### Standalone CLI

```bash
magpie import ~/photos
magpie list --tag landscape --rating 4
magpie dupes --method phash
magpie stats
```

## Tools (21)

| Tool | Purpose |
|------|---------|
| `image_import` | Bulk-import images from a directory |
| `image_import_file` | Import one local image file and return its Magpie ref |
| `image_list` | Browse with filters: tag, rating, color, keyword |
| `image_info` | Full metadata: dimensions, format, tags, rating, palette, EXIF |
| `image_tag` / `image_untag` | Tag management |
| `image_rate` | Star rating 1-5 |
| `image_note` | Free-text notes |
| `image_rename` | Rename an image's display filename |
| `image_blur` | Blur the image (optionally only a region); saves a NEW image, the original is untouched |
| `image_search_by_color` | Find by dominant color |
| `image_find_duplicates` | Exact (md5) or perceptual (phash) duplicate detection |
| `image_stats` | Library overview |
| `image_delete` | Remove from library |
| `image_all_tags` | Tag catalog |
| `image_folder_create` / `image_folder_set` | Folder management |
| `image_folder_rename` / `image_folder_merge` / `image_folder_delete` | Rename, merge, or delete folders |
| `image_gallery` | Launch the web gallery UI |

## License

MIT — HarrisonCUI

<br />
<div align="center">
  <img src="assets/WEBbottom.png" alt="Magpie Brand" />
</div>
