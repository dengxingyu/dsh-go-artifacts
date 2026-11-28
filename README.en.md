# dsh-go-artifacts

A native "chat artifacts" panel for the [dsh-go](https://github.com/ccch1mneyyy/dsh-Go) phone app: workspace files produced by a conversation are grouped by that conversation, so you can clean one chat at a time — or all of them.

General file browsing is dsh-go-files' job. This plugin only answers: which files did this chat produce, how much do they take, and can I delete them.

## What it does

| Where | What |
|---|---|
| Chat detail → Plugins tab, and All features | Panel `Artifacts`: file count, total size, chat count, then one row per conversation |
| Group list | Each row shows that chat's file count and total size, largest first; files no chat claimed go to `unassigned` |
| Inside a chat | One row per file with name, size, relative time and kind (image / temp / other); tap to pick, then batch delete |
| Delete all | Both the group list and the chat view carry a confirm button that deletes the current scope and reports how many files and how much space |

## How a file counts as an artifact

Only files inside the workspace, with deliberately conservative rules — better to miss one than to mis-delete:

- images: `png jpg jpeg webp gif bmp tif tiff svg heic avif`
- temp files: `tmp temp log part crdownload cache bak swp pyc`
- names starting with `img_ shot screenshot crop thumb ocr vision tool tmp temp preview render`
- paths containing `tmp/`, `temp/`, `artifacts/`, `cache/`, `.cache/`

Scan limits: six levels deep, 800 files, files over 64 MiB skipped; `.git`, `node_modules`, `.venv`, `__pycache__`, `.dsh-vision-toolkit` and similar directories are not entered.

## Which chat produced it

It reads the local session logs at `$DSH_HOME/sessions/…/session.v4.jsonl*` (zstd) and matches the paths those logs mention against the files on disk. A file mentioned by several chats is attributed to the most recently ended one; a file no chat mentioned lands in `unassigned`. Everything is read locally: no network, nothing uploaded.

## Deletion safety

- Only regular files inside the workspace root: paths escaping it, symlinks and non-regular files are refused.
- Delete is a plain unlink, no recycle bin, which is why both entry points ask for confirmation. Picking files inside one chat is the safer route.
- Source files, configuration and deliverables are not touched — only candidates matching the rules above ever appear in the list.

## Install

```sh
dsh plugin --profile web add github:[GITHUB_OWNER]/dsh-go-artifacts
```

In the app: chat detail → Plugins tab → Artifacts, or the panel of the same name under All features. After editing `lib/`, restart the engine from the app's Engine page.

npm: install with `dsh plugin --profile web add dsh-go-artifacts` (prebuilt installs skip the `allowBuilds` approval).

## License

MIT.
