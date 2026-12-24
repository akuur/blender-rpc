# blender-rpc

External **Discord Rich Presence** daemon for **Blender** on Linux — works with Steam (bypasses `pressure-vessel`), pacman, Flatpak, or tarball builds without installing any Blender add-on, so it can never crash or freeze Blender.

```text
Playing Blender
Editing my_model
Blender 5.3.1 · 4.2 MB
▶ 12:34
```

> Not affiliated with the Blender Foundation. "Blender" and its logo are trademarks of the Blender Foundation.

## Features

- **Zero Blender add-ons & zero npm dependencies** — external Node.js daemon speaking Discord IPC directly over the local socket.
- **Steam-safe** — runs outside Steam's sandbox so it always reaches `/run/user/$UID/discord-ipc-0`.
- **Smart detection** — finds the real `blender` binary (ignoring `blender-mcp` and wrappers), detects version, open `.blend` file (cmdline / open fd / session `recent-files.txt`), file size, and CLI render mode.
- **Hot-reloaded config** — customize templates and privacy (`hideProjectName`) without restarting.

## Setup

### 1. Create a Discord Application (one-time)

1. Go to <https://discord.com/developers/applications> and click **New Application**.
2. Name it **Blender**.
3. Copy the **Application ID** from **General Information** (you do **not** need the Public Key or Client Secret).
4. Under **Rich Presence → Art Assets → Add Image(s)**, upload [`assets/blender.png`](assets/blender.png) (512×512 PNG) with key **`blender`** and click **Save Changes**.

### 2. Install

```bash
cd blender-rpc
chmod +x install.sh presence.js
./install.sh
```

Then set your Application ID in `~/.config/blender-rpc/config.json`:

```json
{
  "discord": {
    "appId": "YOUR_APPLICATION_ID_HERE"
  }
}
```

## CLI

```bash
blender-rpc --status      # Show detected Blender state, Discord IPC, and rendered activity
blender-rpc --dry-run     # Stream activity changes without sending to Discord
blender-rpc --once        # Send one update and exit
```
