# Bunshin

**Run several Claude Desktop instances side by side on Windows, each with its own account.**

*Bunshin* (分身, "body double") is a small launcher. Each profile is a fully isolated Claude Desktop: its own login, settings and Claude Code setup, so you can keep a work account and a personal account open at the same time.

![Bunshin](docs/screenshot.png)

> Unofficial project, not affiliated with or endorsed by Anthropic. "Claude" is a trademark of Anthropic.

## Features

- **One window per profile.** Create as many profiles as you need and launch them together. Running and signed-in status is detected live, including instances opened outside Bunshin.
- **Sign in to a different account per profile.** Browser sign-in (Google, e-mail link…) and connector authorizations are sent back to the profile that asked for them, not to the stock Claude.
- **Survives Claude updates.** When a Claude update closes every window, Bunshin reopens your profiles and closes the stock window Windows reopens.
- **Shared Claude Code history.** Profiles can keep separate Claude Code settings while seeing the same sessions.
- **Ready to go.** Starts with a *Personal* and a *Work* profile; existing `%APPDATA%\Claude-Personal` / `Claude-Work` folders are reused.
- **A regular Windows app.** Per-user installer (no admin rights), Start menu entry, notification-area icon, optional start with Windows. A portable `.exe` is available too.

## Requirements

- Windows 10 or 11
- [Claude Desktop](https://claude.ai/download), Microsoft Store (MSIX) or classic installer

## Install

Download `Bunshin-Setup-x.y.z.exe` from the Releases page and run it. It installs for your user only (no admin rights), adds Bunshin to the Start menu and the desktop, and starts it. Your profiles live in `%APPDATA%\Bunshin` and are kept across updates and reinstalls.

Prefer no installer? `Bunshin-x.y.z-portable.exe` runs as is; keep it somewhere stable.

Or build it yourself (see [Development](#development)).

## Usage

Bunshin starts with two profiles, **Personal** and **Work**.

1. A profile that isn't signed in shows **Sign in**. Click it, then sign in inside the window that opens (Google, e-mail link…). The browser's callback is delivered to that profile.
2. **Launch** opens a profile's Claude window, **Launch all** opens every profile, **Stop** closes one (including the Claude Code sessions running in it).
3. **+ New profile** adds more. *Also isolate the Claude Code config* gives the profile its own `CLAUDE_CONFIG_DIR` (`~/.claude-<name>`).
4. The **⋯** menu has edit, data folder, reorder and remove (the data stays on disk).
5. Closing the window keeps Bunshin in the notification area: it has to keep running to route links and to reopen profiles after a Claude update. Quit from its icon's menu. Turn on **Start with Windows** to have it there at every sign-in.

## How it works

### Isolated instances

Each profile runs `Claude.exe --user-data-dir=<folder>`. A different folder means a different Electron single-instance lock, so the instances run independently.

The Store build of Claude has a "user data move": once `%LOCALAPPDATA%\Claude-Data\<package>` exists, Claude ignores `--user-data-dir` and switches to that shared folder. Every profile would then share one login. Claude skips this for a profile whose MSIX copy (`%LOCALAPPDATA%\Packages\<package>\LocalCache\Roaming\<folder>`) holds a `.user-data-back.<package>` marker. Bunshin writes that marker before each launch (`pinToOwnFolder` in `src/claude.js`).

### Sign-in and connector links

Browser sign-in and connector authorizations come back through a `claude://` link. On the Store build, Windows always hands it to Claude's own package handler, which opens it in the stock profile. Only the user can change that default, in Settings.

So while Bunshin runs, it watches for the `Claude.exe "claude://…"` process Windows starts, kills it and passes the link on (`src/intercept.js`):

1. to the profile armed by **Sign in** (for 5 minutes), else
2. to the Claude window you used last (the one that sent you to the browser), else
3. to the only running profile, else it asks you.

If the stock profile is open while you sign in, Bunshin asks to close it first, otherwise it would receive the link before Bunshin can step in.

Every routed link is logged in `%APPDATA%\Bunshin\bunshin.log`, without the one-time codes.

The **Link routing** toggle is optional. It registers Bunshin as a `claude:` handler in Windows, which only matters if you then pick Bunshin in Settings → Default apps.

### Claude updates

To install a Store update, Windows closes every Claude window and reopens only the stock profile, often on its sign-in page. Bunshin notices profiles closing at once while the installed version changes, reopens them with the new version, and closes the stock window if it was not open before. A profile you close yourself is left closed. Claude's path changes with every version, so Bunshin looks it up again before each launch.

### Shared history

For a profile with its own `CLAUDE_CONFIG_DIR`, the session folders (`projects`, `file-history`, `todos`) become junctions to `~/.claude`. Logins and settings stay per profile, sessions are shared. This happens when a closed profile is launched. Existing content is merged first (the newest copy of each file wins), and the original folder is kept as `<folder>.before-bunshin-<date>`. You can turn it off per profile.

## Caveats

- Bunshin relies on undocumented Claude Desktop behavior (the user data move, the sign-in links). A Claude update can break it. If profiles start sharing a login after an update, that's the first place to look.
- Link interception kills a Claude process on purpose: only the bare `Claude.exe "claude://…"` launch Windows makes for a link, never a profile's own process. It stops when Bunshin quits.
- Windows only.

## Development

```bash
npm install
npm start      # run from source
npm test       # unit tests (node --test)
npm run dist   # build dist/Bunshin-<version>.exe
```

- npm 11 blocks install scripts by default. `package.json` allows the ones Electron needs (`allowScripts`).
- If `npm start` says Electron failed to install, extract the zip from `%LOCALAPPDATA%\electron\Cache` into `node_modules/electron/dist` and write `electron.exe` to `node_modules/electron/path.txt`.
- `BUNSHIN_USER_DATA=<folder>` runs Bunshin with a separate data folder (its own profile list and log), handy for trying things without touching your setup.
- When testing from a process started by Claude Desktop (e.g. Claude Code), you're inside Claude's MSIX container: `%APPDATA%` and `HKCU` are virtualized. Start Bunshin through `explorer.exe` to see the real system.

```
src/
  main.js       Electron main process: window, IPC, sign-in routing
  claude.js     finding Claude, launching / stopping instances, MSIX folders
  intercept.js  catches claude:// links while a profile is armed
  history.js    shared Claude Code history (junctions)
  profiles.js   profile list (profiles.json in Bunshin's data folder)
  renderer/     UI
test/           unit tests
```

## License

[MIT](LICENSE)


If you find this project helpful, please consider giving it a ⭐!
