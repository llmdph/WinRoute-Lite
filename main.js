const { app, BrowserWindow, ipcMain, Menu, Tray, nativeImage, dialog } = require('electron');
const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { Store } = require('./src/store');
const { ProxyEngine } = require('./src/proxyEngine');
const { TransparentEngine, DEFAULT_TRANSPARENT_PORT } = require('./src/transparentEngine');

let mainWindow = null;
let tray = null;
let store = null;
let isQuitting = false;
let shutdownDone = false;
let quitPromise = null;

const engine = new ProxyEngine();
const transparentEngine = new TransparentEngine(engine);

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-software-rasterizer');

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (app.isReady()) {
      showMainWindow();
      return;
    }
    app.once('ready', showMainWindow);
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1080,
    height: 720,
    minWidth: 860,
    minHeight: 560,
    title: 'WinRoute Lite',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  mainWindow.removeMenu();
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    const windowToClose = mainWindow;
    mainWindow = null;
    windowToClose.destroy();
    updateTrayMenu();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  if (ensureElevatedRuntime()) return;
  store = new Store(path.join(app.getPath('userData'), 'data.json'));
  createTray();
  createWindow();
  app.on('activate', () => {
    showMainWindow();
  });
});

app.on('before-quit', (event) => {
  if (isQuitting) return;
  event.preventDefault();
  requestQuit();
});

app.on('window-all-closed', () => {
  // 保持后台托盘运行。
});

function ensureElevatedRuntime() {
  if (process.platform !== 'win32' || isWindowsAdmin()) return false;

  if (!relaunchAsAdmin()) {
    dialog.showErrorBox(
      '需要管理员权限',
      'WinDivert 透明接管需要管理员权限。请右键 PowerShell 或 VS Code，选择“以管理员身份运行”，再执行 npm.cmd start。'
    );
  }
  app.quit();
  return true;
}

function isWindowsAdmin() {
  const script =
    '$id=[Security.Principal.WindowsIdentity]::GetCurrent();' +
    '$p=New-Object Security.Principal.WindowsPrincipal($id);' +
    'if($p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){exit 0}else{exit 1}';
  try {
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, stdio: 'ignore' }
    );
    return true;
  } catch (err) {
    return false;
  }
}

function relaunchAsAdmin() {
  const args = process.argv.slice(1);
  if (!app.isPackaged && args.length === 0) args.push(app.getAppPath());
  const command =
    '$env:ELECTRON_RUN_AS_NODE=$null;' +
    'Start-Process -FilePath ' +
    psString(process.execPath) +
    ' -ArgumentList ' +
    psString(args.map(quoteWindowsArg).join(' ')) +
    ' -WorkingDirectory ' +
    psString(process.cwd()) +
    ' -Verb RunAs';
  try {
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command],
      { windowsHide: true, stdio: 'ignore' }
    );
    return true;
  } catch (err) {
    return false;
  }
}

function psString(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function quoteWindowsArg(value) {
  const text = String(value);
  if (!/[ \t"]/u.test(text)) return text;
  return '"' + text.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/g, '$&$&') + '"';
}

function createTray() {
  if (tray) return;
  tray = new Tray(createTrayImage());
  tray.setToolTip('WinRoute Lite');
  tray.on('click', showMainWindow);
  updateTrayMenu();
}

function createTrayImage() {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">' +
    '<rect width="32" height="32" rx="7" fill="#1f2937"/>' +
    '<path d="M9 17.5h8.2a3.8 3.8 0 1 0 0-3H9a1.5 1.5 0 0 0 0 3Z" fill="#38bdf8"/>' +
    '<circle cx="21" cy="16" r="2.2" fill="#f8fafc"/>' +
    '</svg>';
  let image = nativeImage.createFromDataURL(
    'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg)
  );
  if (image.isEmpty()) {
    image = nativeImage.createFromDataURL(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='
    );
  }
  return image.resize({ width: 16, height: 16 });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  updateTrayMenu();
}

function updateTrayMenu() {
  if (!tray) return;
  const state = store ? store.getState() : { servers: [] };
  const servers = state.servers || [];
  const anyRunning = servers.some((server) =>
    (server.proxies || []).some((proxy) => proxy.running)
  );
  const anyMasterOn = servers.some((server) => server.masterOn);
  const serverItems = servers.length
    ? servers.map((server) => ({
        label: server.name || server.host || '未命名服务器',
        type: 'checkbox',
        checked: !!server.masterOn,
        click: (menuItem) => toggleServerFromTray(server.id, menuItem.checked),
      }))
    : [{ label: '暂无服务器', enabled: false }];

  const menu = Menu.buildFromTemplate([
    {
      label: anyRunning ? '透明接管运行中' : '未运行',
      enabled: false,
    },
    { type: 'separator' },
    { label: '打开主窗口', click: showMainWindow },
    {
      label: '服务器总开关',
      enabled: servers.length > 0,
      submenu: serverItems,
    },
    { type: 'separator' },
    {
      label: '全部启动',
      enabled: servers.length > 0,
      click: () => setAllServersFromTray(true),
    },
    {
      label: '全部关闭',
      enabled: anyMasterOn || anyRunning,
      click: () => setAllServersFromTray(false),
    },
    { type: 'separator' },
    { label: '退出', click: requestQuit },
  ]);

  tray.setToolTip(
    anyRunning ? 'WinRoute Lite 透明接管运行中' : 'WinRoute Lite 未运行'
  );
  tray.setContextMenu(menu);
}

function buildConfig(server, proxy) {
  return {
    name: proxy.name,
    upstream: {
      host: server.host,
      port: proxy.port,
      protocol: proxy.protocol,
      authEnabled: proxy.authEnabled,
      username: proxy.username,
      password: proxy.password,
    },
    rules: proxy.rules || [],
  };
}

async function startProxy(server, proxy) {
  const config = buildConfig(server, proxy);
  engine.register(proxy.id, config);
  proxy.running = true;
}

async function stopProxy(server, proxy) {
  engine.unregister(proxy.id);
  proxy.running = false;
  pushLog({ time: Date.now(), level: 'info', name: proxy.name, message: '已停止' });
}

function pushLog(entry) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('log', entry);
  }
}

engine.on('log', pushLog);
transparentEngine.on('log', pushLog);

function pushState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('state', store.getState());
  }
}

async function commitState() {
  store.save();
  await syncTransparentEngine();
  pushState();
  updateTrayMenu();
}

async function syncTransparentEngine() {
  const state = store.getState();
  const anyRunning = (state.servers || []).some((server) =>
    (server.proxies || []).some((proxy) => proxy.running)
  );
  if (!anyRunning) {
    await transparentEngine.stop();
    return;
  }

  await transparentEngine.start({
    state,
    transparentPort: state.transparentPort || DEFAULT_TRANSPARENT_PORT,
    scriptPath: resolveRuntimePath('scripts', 'windivert-helper.ps1'),
    helperPath: resolveRuntimePath('scripts', 'windivert-helper.exe'),
    windivertDir: resolveRuntimePath('assets', 'windivert', 'x64'),
  });
}

function resolveRuntimePath(...parts) {
  const unpacked = path.join(process.resourcesPath || __dirname, 'app.asar.unpacked', ...parts);
  if (fs.existsSync(unpacked)) return unpacked;
  return path.join(__dirname, ...parts);
}

async function applyServerMaster(server, on) {
  server.masterOn = !!on;
  if (on) {
    for (const proxy of server.proxies || []) {
      if (proxy.status === 'enabled' && !proxy.running) {
        try {
          await startProxy(server, proxy);
        } catch (err) {
          pushLog({
            time: Date.now(),
            level: 'error',
            name: proxy.name,
            message: '启动失败：' + err.message,
          });
        }
      }
    }
    return;
  }

  for (const proxy of server.proxies || []) {
    if (proxy.running) {
      await stopProxy(server, proxy);
    }
  }
}

async function toggleServerFromTray(serverId, on) {
  if (!store) return;
  const server = store.findServer(serverId);
  if (!server) return;
  await applyServerMaster(server, on);
  await commitState();
}

async function setAllServersFromTray(on) {
  if (!store) return;
  for (const server of store.getState().servers || []) {
    await applyServerMaster(server, on);
  }
  await commitState();
}

function requestQuit() {
  if (quitPromise) return quitPromise;
  isQuitting = true;
  quitPromise = shutdownRuntime().finally(() => {
    app.quit();
  });
  return quitPromise;
}

async function shutdownRuntime() {
  if (shutdownDone) return;
  shutdownDone = true;
  if (store) {
    markRuntimeStopped();
    store.save();
  }
  await engine.stopAll();
  await transparentEngine.stop();
  pushState();
  updateTrayMenu();
}

async function reply(extra) {
  try {
    await commitState();
    return Object.assign({ ok: true, state: store.getState() }, extra || {});
  } catch (err) {
    pushLog({
      time: Date.now(),
      level: 'error',
      name: '透明接管',
      message: '启动失败：' + err.message,
    });
    await transparentEngine.stop();
    await engine.stopAll();
    markRuntimeStopped();
    store.save();
    pushState();
    updateTrayMenu();
    return fail('透明接管启动失败：' + err.message);
  }
}

function fail(message) {
  return { ok: false, error: message, state: store.getState() };
}

function markRuntimeStopped() {
  for (const server of store.getState().servers || []) {
    server.masterOn = false;
    for (const proxy of server.proxies || []) {
      proxy.running = false;
    }
  }
}

ipcMain.handle('state:get', () => store.getState());

ipcMain.handle('server:add', async (_event, payload) => {
  if (!payload || !payload.host) return fail('请填写服务器地址');
  store.addServer(payload);
  return reply();
});

ipcMain.handle('server:update', async (_event, { serverId, fields }) => {
  store.updateServer(serverId, fields);
  return reply();
});

ipcMain.handle('server:delete', async (_event, { serverId }) => {
  const server = store.findServer(serverId);
  if (server) {
    for (const proxy of server.proxies || []) {
      if (proxy.running) await stopProxy(server, proxy);
    }
  }
  store.deleteServer(serverId);
  return reply();
});

ipcMain.handle('proxy:add', async (_event, { serverId, proxy }) => {
  if (!proxy || !proxy.name || !proxy.port) return fail('请填写代理名称和端口');
  const server = store.findServer(serverId);
  const created = store.addProxy(serverId, proxy);
  if (server && created && server.masterOn && created.status === 'enabled') {
    try {
      await startProxy(server, created);
    } catch (err) {
      return fail('启动代理失败: ' + err.message);
    }
  }
  return reply();
});

ipcMain.handle('proxy:update', async (_event, { serverId, proxyId, fields }) => {
  const proxy = store.findProxy(serverId, proxyId);
  const server = store.findServer(serverId);
  if (!proxy || !server) return fail('代理不存在');

  const wasRunning = proxy.running;
  if (wasRunning) await stopProxy(server, proxy);
  store.updateProxy(serverId, proxyId, fields);

  if (server.masterOn && proxy.status === 'enabled') {
    try {
      await startProxy(server, proxy);
    } catch (err) {
      return fail('重启代理失败: ' + err.message);
    }
  }
  return reply();
});

ipcMain.handle('proxy:delete', async (_event, { serverId, proxyId }) => {
  const server = store.findServer(serverId);
  const proxy = store.findProxy(serverId, proxyId);
  if (server && proxy && proxy.running) await stopProxy(server, proxy);
  store.deleteProxy(serverId, proxyId);
  return reply();
});

ipcMain.handle('proxy:setStatus', async (_event, { serverId, proxyId, status }) => {
  const server = store.findServer(serverId);
  const proxy = store.findProxy(serverId, proxyId);
  if (!server || !proxy) return fail('代理不存在');
  if (status === 'disabled' && proxy.running) await stopProxy(server, proxy);
  store.updateProxy(serverId, proxyId, { status });
  if (status === 'enabled' && server.masterOn && !proxy.running) {
    try {
      await startProxy(server, proxy);
    } catch (err) {
      return fail('启动代理失败: ' + err.message);
    }
  }
  return reply();
});

ipcMain.handle('server:toggleMaster', async (_event, { serverId, on }) => {
  const server = store.findServer(serverId);
  if (!server) return fail('服务器不存在');
  await applyServerMaster(server, on);
  return reply();
});
