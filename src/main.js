const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage, Notification } = require('electron');
const fs = require('fs');
const path = require('path');
const claudeApp = require('./claude');
const { watchClaudeLinks } = require('./intercept');
const history = require('./history');
const { ProfileStore, COLORS } = require('./profiles');

const APP_ID = 'dev.bunshin.claude';
const ARM_DURATION_MS = 5 * 60 * 1000;
const ICON = path.join(__dirname, 'assets', 'icon.png');

// Separate data folder (and so a separate instance), for development and testing.
if (process.env.BUNSHIN_USER_DATA) app.setPath('userData', process.env.BUNSHIN_USER_DATA);

// Bunshin is itself single-instance: a second launch (Start menu, or Windows
// handing us a claude:// link) is forwarded to the running one.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
app.setAppUserModelId(APP_ID);

let win = null;
let tray = null;
let quitting = false;
let store = null;
let claude = null;          // { exe, version, kind, family } or null if not installed
let armed = null;           // { id, until }: where the next claude:// link goes
let pendingLinks = [];      // links waiting for the user to pick a profile
let lastStatus = '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// The stock Claude profile, whether or not it is in the user's list.
const stockProfile = () => store.profiles.find((p) => p.isDefault)
  ?? { id: '__stock', name: 'Claude', isDefault: true, dataDir: claudeApp.DEFAULT_DATA_DIR, configDir: null };

// Routing journal, so a login that "went nowhere" can be traced afterwards.
function log(msg) {
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'bunshin.log'), `${new Date().toISOString()}  ${msg}\n`);
  } catch {}
}

// Sign-in links carry one-time codes: keep only the route in the log.
const redact = (url) => url.replace(/[?#].*$/, '?…');

function notify(body) {
  send('toast', body);
  if ((!win || !win.isVisible()) && Notification.isSupported()) new Notification({ title: 'Bunshin', body, icon: ICON }).show();
}

// --- Claude itself ------------------------------------------------------------

// Store updates change Claude.exe's path (it carries the version number), so
// the cached path is re-checked before every use instead of trusted.
async function ensureClaude() {
  if (claude && fs.existsSync(claude.exe)) return claude;
  const fresh = await claudeApp.findClaudeExe();
  if (fresh && claude && fresh.version !== claude.version) log(`Claude is now ${fresh.version} (was ${claude.version})`);
  claude = fresh;
  return claude;
}

// Every launch goes through here: a closed profile first gets its Claude Code
// session folders linked to the shared history.
async function startProfile(profile, extraArgs = []) {
  await ensureClaude();
  if (profile.shareHistory !== false && profile.configDir && !claudeApp.isRunning(claude, profile)) {
    try {
      const backups = history.shareHistory(profile.configDir);
      if (backups.length) log(`history shared for ${profile.name} (originals kept: ${backups.join(', ')})`);
    } catch (err) {
      log(`could not share history for ${profile.name}: ${err.message}`);
      send('toast', `History not shared for “${profile.name}”: ${err.message}`);
    }
  }
  claudeApp.launch(claude, profile, extraArgs);
}

const stopping = new Set();   // profiles Bunshin is closing on purpose

async function stopProfile(profile) {
  await ensureClaude();
  stopping.add(profile.id);
  try {
    return await claudeApp.stop(claude, profile);
  } finally {
    setTimeout(() => stopping.delete(profile.id), 5000);
  }
}

// --- Surviving Claude updates -------------------------------------------------
//
// To install an update, Windows closes every Claude window, then reopens only
// the stock profile (often on its sign-in page). When profiles vanish at once
// and the installed version has changed, Bunshin reopens them and closes the
// stock window it did not have before. A profile closed for any other reason
// (quit from its tray menu, crash) is left alone.

let prevRunning = new Set();
let prevStock = false;
let recovering = false;

function watchForUpdates(runningIds, stockNow) {
  const dropped = [...prevRunning].filter((id) => !runningIds.has(id) && !stopping.has(id));
  const stockBefore = prevStock;
  prevRunning = runningIds;
  prevStock = stockNow;
  if (dropped.length && !recovering) recoverFromUpdate(dropped, stockBefore).catch((e) => log(`update recovery failed: ${e.message}`));
}

async function recoverFromUpdate(dropped, stockBefore) {
  recovering = true;
  try {
    const before = claude?.version;
    let fresh = null;
    for (let i = 0; i < 20; i++) {
      fresh = await claudeApp.findClaudeExe();
      if (fresh && fresh.version !== before) break;
      await sleep(3000);
    }
    if (!fresh || fresh.version === before) return;
    claude = fresh;
    const profiles = dropped.map((id) => store.profiles.find((p) => p.id === id)).filter(Boolean);
    log(`Claude updated ${before} -> ${fresh.version}: reopening ${profiles.map((p) => p.name).join(', ')}`);

    if (!stockBefore && !profiles.some((p) => p.isDefault)) {
      const stock = stockProfile();
      for (let i = 0; i < 30; i++) {
        if (claudeApp.isRunning(claude, stock)) {
          await stopProfile(stock);
          log('closed the stock Claude window Windows reopened after the update');
          break;
        }
        await sleep(2000);
      }
    }
    for (const p of profiles) if (!claudeApp.isRunning(claude, p)) await startProfile(p);
    notify(`Claude was updated to ${fresh.version}. ${profiles.map((p) => `“${p.name}”`).join(', ')} reopened.`);
  } finally {
    recovering = false;
  }
}

// --- claude:// routing --------------------------------------------------------

// The portable .exe unpacks itself into a temp folder on every run, so
// process.execPath is short-lived: register the portable file itself.
const handlerExe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
const handlerCommand = () =>
  [handlerExe, ...(process.defaultApp ? [app.getAppPath()] : [])].map((a) => `"${a}"`).join(' ') + ' "%1"';
const linkFrom = (argv) => argv.find((a) => /^claude:\/\//i.test(a));

// Cached registry state:
//   linkHandler: Bunshin is registered as a claude:// handler (the toggle)
//   linkChosen:  Windows actually sends claude:// to it. Under the Store build
//                that takes the user picking Bunshin in Settings > Default apps.
let linkHandler = false;
let linkChosen = false;
async function refreshLinkHandler() {
  const cmd = await claudeApp.readProtocolCommand();
  linkHandler = !!cmd && cmd.toLowerCase() === handlerCommand().toLowerCase();
  linkChosen = linkHandler && (claude?.kind !== 'msix' || (await claudeApp.isChosenLinkApp()));
  return linkHandler;
}

// Under the Store build the watcher runs for as long as Bunshin does: sign-in
// and connector callbacks would otherwise all land in the stock profile.
let watcher = null;
let lastFocusDir = null;   // --user-data-dir of the Claude window used last ('' = stock)

function startWatcher() {
  if (watcher || quitting || claude?.kind !== 'msix') return;
  watcher = watchClaudeLinks(claude, {
    onLink: (url) => {
      log(`link intercepted ${redact(url)}`);
      handleLink(url);
    },
    onFocus: (dir) => { lastFocusDir = dir; },
    onExit: (code, err) => {
      watcher = null;
      if (quitting) return;
      log(`link watcher stopped (code ${code}) ${err}; restarting`);
      setTimeout(startWatcher, 5000);
    },
  });
}

// The Claude window the user was in before the browser took over: that is the
// one that asked for the sign-in or the connector.
function lastFocusedProfile() {
  if (lastFocusDir === null) return null;
  if (lastFocusDir === '') return stockProfile();
  return store.profiles.find((p) => samePath(p.dataDir, lastFocusDir)) ?? null;
}

async function routeLink(url, target) {
  const profile = typeof target === 'string' ? store.get(target) : target;
  await startProfile(profile, [url]);
  pendingLinks = pendingLinks.filter((u) => u !== url);
  log(`link ${redact(url)} -> ${profile.name}`);
  return profile;
}

// Browser sign-in and connector authorizations come back through a claude://
// link, which Windows can't tie to the instance that asked for it. Bunshin
// delivers it to the armed profile, else to the Claude window used last, else
// to the only running profile, and otherwise asks.
async function handleLink(url) {
  if (!url) return;
  let target = null;
  let why = '';
  if (armed && armed.until > Date.now() && store.profiles.some((p) => p.id === armed.id)) {
    target = store.get(armed.id);
    why = 'armed';
    disarm();
  } else if ((target = lastFocusedProfile())) {
    why = 'last used';
  } else {
    const running = store.profiles.filter((p) => claudeApp.isRunning(claude, p));
    if (running.length === 1) [target, why] = [running[0], 'only one running'];
  }
  if (target) {
    try {
      await routeLink(url, target);
      log(`(${why})`);
      notify(`Link sent to “${target.name}”`);
    } catch (err) {
      log(`could not deliver link to ${target.name}: ${err.message}`);
      target = null;
    }
  }
  if (!target) {
    log(`link ${redact(url)}: no obvious profile, asking`);
    if (!pendingLinks.includes(url)) pendingLinks.push(url);
    showWindow();
  }
  pushState();
}

function disarm() {
  armed = null;
}

// --- start with Windows -------------------------------------------------------

const loginItemOptions = () => ({ path: handlerExe, args: [...(process.defaultApp ? [app.getAppPath()] : []), '--hidden'] });
const startsAtLogin = () => app.getLoginItemSettings(loginItemOptions()).openAtLogin;
function setStartAtLogin(on) {
  app.setLoginItemSettings({ ...loginItemOptions(), openAtLogin: !!on });
  log(`start with Windows: ${on ? 'on' : 'off'}`);
  pushState();
}

// --- window / tray / state ----------------------------------------------------

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function showWindow() {
  if (!win) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function state() {
  if (armed && armed.until <= Date.now()) {
    log('sign-in wait expired');
    disarm();
  }
  return {
    claude,
    colors: COLORS,
    linkHandler,
    linkChosen,
    startAtLogin: startsAtLogin(),
    armed,
    pendingLinks,
    profiles: store.profiles.map((p) => ({
      ...p,
      running: claudeApp.isRunning(claude, p),
      signedIn: claudeApp.isSignedIn(claude, p),
      historyShared: history.isShared(p.configDir),
    })),
  };
}

function pushState() {
  const s = state();
  lastStatus = JSON.stringify(s);
  send('state', s);
  updateTray(s);
}

// Poll the profile lockfiles so the UI follows instances opened/closed outside
// Bunshin, and so a Claude update closing them all is noticed.
function watchStatus() {
  setInterval(() => {
    const s = state();
    watchForUpdates(
      new Set(s.profiles.filter((p) => p.running).map((p) => p.id)),
      claude ? claudeApp.isRunning(claude, stockProfile()) : false,
    );
    const json = JSON.stringify(s);
    if (json !== lastStatus) {
      lastStatus = json;
      send('state', s);
      updateTray(s);
    }
  }, 1500);
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  tray.setToolTip('Bunshin');
  tray.on('click', showWindow);
  updateTray(state());
}

function updateTray(s) {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Bunshin', click: showWindow },
    { type: 'separator' },
    ...s.profiles.map((p) => ({
      label: `${p.running ? 'Show' : 'Launch'} ${p.name}`,
      click: () => startProfile(store.get(p.id)).catch((e) => notify(e.message)),
    })),
    { type: 'separator' },
    { label: 'Start with Windows', type: 'checkbox', checked: s.startAtLogin, click: (item) => setStartAtLogin(item.checked) },
    { label: 'Quit Bunshin', click: () => { quitting = true; app.quit(); } },
  ]));
}

let toldAboutTray = false;

function createWindow() {
  win = new BrowserWindow({
    width: 860,
    height: 640,
    minWidth: 520,
    minHeight: 420,
    show: false,
    backgroundColor: '#1a1917',
    autoHideMenuBar: true,
    title: 'Bunshin',
    icon: ICON,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Closing the window keeps Bunshin in the tray: it has to keep running to
  // route sign-in links and to reopen profiles after a Claude update.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!toldAboutTray) {
      toldAboutTray = true;
      notify('Bunshin keeps running in the notification area. Right-click its icon to quit.');
    }
  });
  win.on('closed', () => { win = null; });
}

// --- IPC ----------------------------------------------------------------------

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      const result = await fn(...args);
      pushState();
      return { ok: true, result };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
}

function registerIpc() {
  handle('state:get', () => state());

  handle('profile:create', (data) => store.create(data));
  handle('profile:update', (id, data) => store.update(id, data));
  handle('profile:remove', (id) => {
    if (armed?.id === id) disarm();
    store.remove(id);
  });
  handle('profile:move', (id, delta) => store.move(id, delta));

  handle('profile:launch', (id) => startProfile(store.get(id)));
  handle('profile:stop', (id) => stopProfile(store.get(id)));
  handle('profile:launchAll', async () => {
    for (const p of store.profiles) {
      if (!claudeApp.isRunning(claude, p)) await startProfile(p);
    }
  });
  handle('profile:openFolder', (id) => shell.openPath(claudeApp.liveDataDir(claude, store.get(id))));

  // "Sign in": open the profile and send the next sign-in link to it.
  handle('profile:arm', async (id, { closeDefault = false } = {}) => {
    await ensureClaude();
    await refreshLinkHandler();
    const p = store.get(id);
    if (claude?.kind === 'msix' && !linkChosen && !p.isDefault) {
      // A running stock profile would grab the link through Electron's
      // single-instance hand-off before the watcher can stop it.
      const stock = stockProfile();
      if (claudeApp.isRunning(claude, stock)) {
        if (!closeDefault) return { needsCloseDefault: true, name: stock.name };
        await stopProfile(stock);
        log(`profile ${stock.name} closed for ${p.name}'s sign-in`);
      }
      startWatcher();
    } else if (!p.isDefault && !linkChosen) {
      throw new Error('Turn on link routing first (bottom of the window).');
    }
    armed = { id, until: Date.now() + ARM_DURATION_MS };
    log(`armed: ${p.name}`);
    await startProfile(p);
    return { armed: true };
  });
  handle('profile:disarm', () => disarm());

  handle('link:route', (url, id) => routeLink(url, id));
  handle('link:dismiss', (url) => { pendingLinks = pendingLinks.filter((u) => u !== url); });

  handle('linkHandler:set', async (enabled) => {
    if (enabled) {
      await claudeApp.registerAsLinkApp(handlerCommand(), handlerExe);
    } else {
      await claudeApp.restoreProtocolToClaude(await ensureClaude());
    }
    const on = await refreshLinkHandler();
    log(`link routing ${enabled ? 'on' : 'off'} (registered: ${on}, chosen in Windows: ${linkChosen})`);
    if (on !== enabled) throw new Error('Windows did not accept the claude:// handler change.');
  });

  handle('loginItem:set', (on) => setStartAtLogin(on));
}

// --- boot ---------------------------------------------------------------------

app.on('second-instance', (_e, argv) => {
  const url = linkFrom(argv);
  if (url) handleLink(url);
  else showWindow();
});

app.whenReady().then(async () => {
  store = new ProfileStore(path.join(app.getPath('userData'), 'profiles.json'));
  claude = await claudeApp.findClaudeExe();
  await refreshLinkHandler();
  // Keep the app registration complete and current (older builds wrote less).
  if (linkHandler) await claudeApp.registerAsLinkApp(handlerCommand(), handlerExe).then(refreshLinkHandler, () => {});
  log(`start ${app.getVersion()} (Claude ${claude?.version ?? 'not found'}, link routing: ${linkHandler}, chosen in Windows: ${linkChosen})`);
  registerIpc();
  createWindow();
  createTray();
  if (!process.argv.includes('--hidden')) win.once('ready-to-show', showWindow);
  watchStatus();
  startWatcher();
  // The registration can be changed from outside (e.g. a Claude reinstall).
  setInterval(refreshLinkHandler, 4000);
  handleLink(linkFrom(process.argv));
});

// The tray keeps Bunshin alive when its window is closed.
app.on('window-all-closed', () => {});
app.on('before-quit', () => {
  quitting = true;
  watcher?.stop();
});
