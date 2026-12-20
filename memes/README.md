# Your party-mode files

Drop images and sounds in this folder, then reload the app. No rebuild or restart.

- Images (`.png` `.jpg` `.jpeg` `.gif` `.webp` `.avif`) become the art in the party squares.
- A name starting with `claude`, `codex`, `agy` or `shell` sends that image to those panes. **Style** in the party view can also pick one.
- A name starting with `sticker` makes the image a sticker: it is not party art. **Edit** offers stickers for a square, and they orbit the squares in party mode.
- **Edit** also offers the Claude, Codex and agy logos. Name an image `codex-logo…`, `agy-logo…` or `claude-logo…` to use your own picture for that logo.
- Sounds (`.mp3` `.wav` `.m4a`) replace the built-in horn. A name starting with `radio` makes it a radio track instead; `radio-house.mp3` (or `radio-lofi`, `radio-chip`, `radio-elevator`, `radio-hardstyle`) plays in place of that station's built-in loop.

Limits:
- File names use letters, digits, spaces and `. _ - ( )`, with no `..` and no leading dot.
- Files sit directly in this folder, not in subfolders.
- At most 20 MB per file and 100 files.
- No SVG.

Only signed-in devices can fetch them. Everything here except this file is gitignored.
To use another folder, start the server with `CLAUDETROL_MEMES_DIR=/path/to/folder`.
