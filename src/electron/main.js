const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const http = require('node:http');

// ---------- 配置 ----------
function defaultPythonPath() {
  if (process.platform !== 'win32') return 'python3';
  const local = process.env.LOCALAPPDATA;
  return local
    ? path.join(local, 'AstrBot', 'backend', 'python', 'python.exe')
    : 'python';
}

const DEFAULT_CONFIG = {
  pythonPath: defaultPythonPath(),
  hubPort: 8787,
  astrbotPanelUrl: 'http://127.0.0.1:6185',
  autoStartSidecar: true,
  // 可选：手动指定 sidecar 目录（留空自动查找）
  sidecarPath: '',
};

let mainWindow = null;
let tray = null;
let sidecar = null;
let isQuitting = false;
let stopping = false;
let restartCount = 0;
let restartTimer = null;
const MAX_RESTARTS = 5;

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(cfg) {
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2), 'utf8');
  } catch (err) {
    log(`保存配置失败: ${err.message}`);
  }
}

let config = null;

// ---------- 日志 ----------
function logFile() {
  try {
    return path.join(app.getPath('userData'), 'main.log');
  } catch {
    return null;
  }
}

function log(message) {
  const line = `[${new Date().toLocaleTimeString('zh-CN')}] ${message}`;
  console.log(line);
  try {
    const f = logFile();
    if (f) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.appendFileSync(f, line + '\n', 'utf8');
    }
  } catch {
    /* 日志失败不影响主流程 */
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('hub:log', line);
  }
}

process.on('uncaughtException', (err) => {
  log(`主进程未捕获异常: ${err && err.stack ? err.stack : err}`);
});
process.on('unhandledRejection', (err) => {
  log(`未处理的 Promise 拒绝: ${err && err.stack ? err.stack : err}`);
});

// ---------- 窗口 ----------
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 980,
    height: 700,
    minWidth: 860,
    minHeight: 580,
    title: '大肥鱼中转站',
    backgroundColor: '#0f1620',
    autoHideMenuBar: true,
    show: false,
    icon: assetPath('icon-256.png') || undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    log('窗口已打开');
  });

  // 关闭时最小化到托盘，而不是退出
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
      log('已隐藏到托盘');
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ---------- 托盘 ----------
function assetPath(name) {
  const candidates = [
    path.join(__dirname, '..', 'assets', name),
    path.join(process.resourcesPath || '', 'assets', name),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function trayIcon() {
  const file = assetPath('tray-32.png');
  if (file) {
    try {
      const img = nativeImage.createFromPath(file);
      if (!img.isEmpty()) return img;
    } catch (err) {
      log(`托盘图标加载失败: ${err.message}`);
    }
  }
  // 兜底：1x1 透明像素，保证 Tray 一定能创建
  return nativeImage.createFromBuffer(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    )
  );
}

function createTray() {
  try {
    tray = new Tray(trayIcon());
    tray.setToolTip('大肥鱼中转站');
    updateTrayMenu();
    tray.on('double-click', () => showWindow());
  } catch (err) {
    log(`托盘创建失败: ${err.message}`);
  }
}

function updateTrayMenu() {
  if (!tray) return;
  const running = isSidecarRunning();
  const menu = Menu.buildFromTemplate([
    { label: running ? '● 服务运行中' : '○ 服务已停止', enabled: false },
    { type: 'separator' },
    { label: '显示窗口', click: () => showWindow() },
    { label: '启动服务', enabled: !running, click: () => startSidecar() },
    { label: '停止服务', enabled: running, click: () => stopSidecar() },
    { type: 'separator' },
    { label: '打开日志文件夹', click: () => shell.openPath(app.getPath('userData')) },
    {
      label: '退出',
      click: () => {
        isQuitting = true;
        stopSidecar();
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function showWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// ---------- Python sidecar ----------
function sidecarCandidates() {
  const out = [];
  const add = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    const script = resolved.toLowerCase().endsWith('.py') ? resolved : path.join(resolved, 'hub.py');
    if (!out.includes(script)) out.push(script);
  };

  // 1) 用户手动指定（config.json 的 sidecarPath，或环境变量）
  add(config && config.sidecarPath);
  add(process.env.HUB_SIDECAR_DIR);

  // 2) 开发/运行副本、安装包 resources、源码工程
  // 注意：包内路径要优先于数据目录，否则升级后仍会跑旧副本。
  add(path.join(__dirname, '..', 'sidecar'));
  add(path.join(process.resourcesPath || '', 'sidecar'));
  add(path.join(__dirname, '..', '..', 'sidecar'));

  // 3) 数据目录里的稳定副本（包内文件缺失时的回退）
  add(path.join(app.getPath('userData'), 'sidecar'));

  // 4) 解包运行/绿色版可能出现的其他布局
  add(path.join(process.resourcesPath || '', 'app.asar.unpacked', 'sidecar'));
  add(path.join(path.dirname(process.execPath), 'sidecar'));
  return out;
}

function sidecarDiagnostics() {
  const lines = sidecarCandidates().map((p) => `${fs.existsSync(p) ? '[有]' : '[无]'} ${p}`);
  return [
    '找不到 sidecar/hub.py。',
    ...lines,
    `resourcesPath: ${process.resourcesPath || '-'}`,
    `appPath: ${app.getAppPath()}`,
    `execPath: ${process.execPath}`,
    `userData: ${app.getPath('userData')}`,
    `PORTABLE_EXECUTABLE_DIR: ${process.env.PORTABLE_EXECUTABLE_DIR || '-'}`,
    `PORTABLE_EXECUTABLE_FILE: ${process.env.PORTABLE_EXECUTABLE_FILE || '-'}`,
  ].join('\n');
}

// 包内兜底：构建时把 sidecar 源码写进 app.asar 的 sidecar_bundle.json。
// 外部 resources/sidecar 被清除/隔离时，自动还原到数据目录再运行。
function extractBundledSidecar() {
  const bundle = path.join(__dirname, 'sidecar_bundle.json');
  if (!fs.existsSync(bundle)) return '';
  try {
    const files = JSON.parse(fs.readFileSync(bundle, 'utf8'));
    const dest = path.join(app.getPath('userData'), 'sidecar');
    fs.mkdirSync(dest, { recursive: true });
    let count = 0;
    for (const [name, content] of Object.entries(files)) {
      if (!/^[A-Za-z0-9_.-]+$/.test(name)) continue;
      fs.writeFileSync(path.join(dest, name), String(content), 'utf8');
      count += 1;
    }
    const script = path.join(dest, 'hub.py');
    if (count > 0 && fs.existsSync(script)) {
      log(`已从包内还原 sidecar（${count} 个文件）→ ${dest}`);
      return script;
    }
  } catch (err) {
    log(`从包内还原 sidecar 失败: ${err.message}`);
  }
  return '';
}

// sidecar 来自便携版临时目录时，复制到数据目录，避免临时目录被清理后失效。
// 这样 MCP 注册、crypto.py、下次启动都指向同一个稳定位置。
function ensureStableSidecar(script) {
  const dir = path.dirname(script);
  if (!app.isPackaged) return script;
  const userDir = path.resolve(app.getPath('userData'), 'sidecar');
  if (path.resolve(dir) === userDir) return script;
  try {
    fs.mkdirSync(userDir, { recursive: true });
    for (const name of fs.readdirSync(dir)) {
      const src = path.join(dir, name);
      if (!fs.statSync(src).isFile()) continue;
      fs.copyFileSync(src, path.join(userDir, name));
    }
    const stable = path.join(userDir, 'hub.py');
    if (fs.existsSync(stable)) {
      log(`sidecar 已复制到稳定目录: ${userDir}`);
      return stable;
    }
  } catch (err) {
    log(`复制 sidecar 到数据目录失败: ${err.message}（继续使用 ${dir}）`);
  }
  return script;
}

function sidecarScriptPath() {
  for (const candidate of sidecarCandidates()) {
    if (fs.existsSync(candidate)) return ensureStableSidecar(candidate);
  }
  const extracted = extractBundledSidecar();
  if (extracted) return extracted;
  return '';
}

function isSidecarRunning() {
  return Boolean(sidecar && sidecar.exitCode === null && !sidecar.killed);
}

function startSidecar() {
  if (isSidecarRunning()) {
    log('服务已在运行');
    return false;
  }

  const script = sidecarScriptPath();
  if (!script) {
    log(sidecarDiagnostics());
    return false;
  }

  const python = config.pythonPath;
  if (!fs.existsSync(python)) {
    log(`找不到 Python: ${python}（可在配置里修改）`);
    return false;
  }

  log(`启动服务: ${python} ${script}`);
  const dataDir = app.getPath('userData');
  sidecar = spawn(python, ['-X', 'utf8', script], {
    cwd: path.dirname(script),
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      HUB_PORT: String(config.hubPort),
      HUB_DATA_DIR: dataDir,
      HUB_VERSION: app.getVersion(),
      HUB_PARENT_PID: String(process.pid),
      ELECTRON_RUN_AS_NODE: '', // 确保不被当作 node 运行
    },
  });

  sidecar.stdout.on('data', (data) => {
    String(data).split(/\r?\n/).filter(Boolean).forEach((l) => log(`[py] ${l}`));
  });
  sidecar.stderr.on('data', (data) => {
    String(data).split(/\r?\n/).filter(Boolean).forEach((l) => log(`[py!] ${l}`));
  });
  sidecar.on('exit', (code, signal) => {
    log(`服务退出 (code=${code}, signal=${signal || '-'})`);
    sidecar = null;
    updateTrayMenu();
    notifyState();

    // 用户主动停止或正在退出时不重启
    if (stopping || isQuitting) return;

    if (restartCount >= MAX_RESTARTS) {
      log(`已连续重启 ${restartCount} 次仍失败，不再自动重启（请查看日志）`);
      return;
    }
    restartCount += 1;
    const delay = 3000;
    log(`${delay / 1000} 秒后自动重启（第 ${restartCount}/${MAX_RESTARTS} 次）`);
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => startSidecar(), delay);
  });

  // 稳定运行 60 秒后重置计数
  setTimeout(() => {
    if (isSidecarRunning()) restartCount = 0;
  }, 60000);

  updateTrayMenu();
  notifyState();
  return true;
}

function stopSidecar() {
  if (!isSidecarRunning()) {
    log('服务未运行');
    return false;
  }
  log('正在停止服务…');
  stopping = true;
  clearTimeout(restartTimer);
  try {
    sidecar.kill();
  } catch (err) {
    log(`停止失败: ${err.message}`);
  }
  sidecar = null;
  setTimeout(() => {
    stopping = false;
    restartCount = 0;
  }, 1500);
  updateTrayMenu();
  notifyState();
  return true;
}

function notifyState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('hub:state', { running: isSidecarRunning() });
  }
}

// ---------- 健康检查 ----------
function checkHealth(timeoutMs = 2500) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port: config.hubPort, path: '/health', timeout: timeoutMs },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          try {
            resolve({ ok: res.statusCode === 200, data: JSON.parse(body) });
          } catch {
            resolve({ ok: false, error: '返回不是 JSON' });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: '超时' });
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
  });
}

// ---------- IPC ----------
ipcMain.handle('hub:start', () => startSidecar());
ipcMain.handle('hub:stop', () => stopSidecar());
ipcMain.handle('hub:appInfo', () => ({
  version: app.getVersion(),
  electron: process.versions.electron,
  node: process.versions.node,
}));

// ---------- 参数调整 ----------
const plug = require('./plugins');

ipcMain.handle('params:plugins', () => plug.listPlugins());
ipcMain.handle('params:pluginGet', (_e, key) => plug.getPluginConfig(key));
ipcMain.handle('params:pluginSave', (_e, key, patch) => {
  const res = plug.savePluginConfig(key, patch);
  log(res.ok ? `插件参数已保存: ${key}（备份 ${res.backup || '无'}）` : `插件参数保存失败: ${key} ${res.error}`);
  return res;
});
ipcMain.handle('params:pluginReload', async (_e, key) => {
  const res = await plug.reloadPlugin(key);
  log(res.ok ? `插件已重载: ${key}` : `插件重载失败: ${key} ${res.error || res.status}`);
  return res;
});

// 中转站自身参数（读写 sidecar/config.json）
function hubConfigPath() {
  // 用户配置始终在数据目录（sidecar 也读这里），包内那份只作模板
  return path.join(app.getPath('userData'), 'config.json');
}

ipcMain.handle('params:hubGet', () => {
  const cfg = plug.readJson(hubConfigPath());
  if (!cfg) return { ok: false, error: '读取 sidecar 配置失败' };
  const values = {};
  for (const f of plug.HUB_SPECS) values[f.path] = plug.getByPath(cfg, f.path);
  return { ok: true, fields: plug.HUB_SPECS, values };
});

ipcMain.handle('params:hubSave', (_e, patch) => {
  const file = hubConfigPath();
  const cfg = plug.readJson(file);
  if (!cfg) return { ok: false, error: '读取 sidecar 配置失败' };
  for (const [dotPath, value] of Object.entries(patch || {})) {
    if (!plug.HUB_SPECS.some((f) => f.path === dotPath)) continue;
    plug.setByPath(cfg, dotPath, value);
  }
  const bak = plug.backupFile(file);
  try {
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (err) {
    return { ok: false, error: err.message };
  }
  log(`中转站参数已保存（备份 ${bak || '无'}），需重启服务生效`);
  return { ok: true, backup: bak, needsRestart: true };
});
ipcMain.handle('hub:status', () => ({
  running: isSidecarRunning(),
  port: config.hubPort,
  python: config.pythonPath,
  sidecar: sidecarScriptPath(),
}));
ipcMain.handle('hub:health', () => checkHealth());
ipcMain.handle('hub:getConfig', () => config);
ipcMain.handle('hub:setConfig', (_e, patch) => {
  config = { ...config, ...patch };
  saveConfig(config);
  log(`配置已保存: ${JSON.stringify(patch)}`);
  return config;
});
ipcMain.handle('hub:revealLogs', () => shell.openPath(app.getPath('userData')));
ipcMain.handle('hub:configPath', () => hubConfigPath());

// 连通性自检 / 清理测试数据（转发到 sidecar）
function sidecarPost(pathname) {
  return new Promise((resolve) => {
    const req = require('node:http').request(
      {
        host: '127.0.0.1',
        port: config.hubPort || 8787,
        path: pathname,
        method: 'POST',
        headers: adminHeaders({ 'Content-Type': 'application/json', 'Content-Length': 2 }),
        timeout: 180000,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve({ ok: false, error: body.slice(0, 200) });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: '超时' });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.end('{}');
  });
}


function adminHeaders(extra) {
  const headers = Object.assign({}, extra || {});
  try {
    const token = fs.readFileSync(path.join(app.getPath('userData'), 'admin.token'), 'utf8').trim();
    if (token) headers['X-Hub-Admin'] = token;
  } catch {
    /* token 还没生成 */
  }
  return headers;
}

function sidecarGet(pathname) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port: config.hubPort || 8787, path: pathname, timeout: 20000, headers: adminHeaders() },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve({ ok: false, error: body.slice(0, 200) });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: '超时' });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
  });
}

function sidecarPostJson(pathname, payload) {
  return new Promise((resolve) => {
    const data = JSON.stringify(payload || {});
    const req = require('node:http').request(
      {
        host: '127.0.0.1',
        port: config.hubPort || 8787,
        path: pathname,
        method: 'POST',
        headers: adminHeaders({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }),
        timeout: 60000,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve({ ok: false, error: body.slice(0, 200) });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: '超时' });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.end(data);
  });
}

ipcMain.handle('memory:list', (_e, params) => {
  const q = new URLSearchParams({
    query: (params && params.query) || '',
    limit: String((params && params.limit) || 30),
    offset: String((params && params.offset) || 0),
    include_selftest: (params && params.include_selftest) ? '1' : '0',
    date_from: (params && params.date_from) || '',
    date_to: (params && params.date_to) || '',
  });
  return sidecarGet('/v1/memories?' + q.toString());
});
ipcMain.handle('memory:delete', (_e, id) => sidecarPostJson('/v1/memories/delete', { id }));
ipcMain.handle('config:archiveGet', () => sidecarGet('/v1/config/archive'));
ipcMain.handle('clients:get', () => sidecarGet('/v1/clients'));
ipcMain.handle('clients:save', (_e, data) => sidecarPostJson('/v1/clients/save', data));
ipcMain.handle('mcp:status', () => sidecarGet('/v1/mcp/status'));
ipcMain.handle('mcp:register', () => sidecarPost('/v1/mcp/register'));
ipcMain.handle('config:archiveSet', (_e, patch) => sidecarPostJson('/v1/config/archive', patch));


ipcMain.handle('astrbot:openPlugins', async () => {
  const base = (config.astrbotPanelUrl || 'http://127.0.0.1:6185').replace(/\/+$/, '');
  const url = base + '/#/plugin';
  try {
    await shell.openExternal(url);
    log('已打开 AstrBot 插件页: ' + url);
    return { ok: true, url };
  } catch (e) {
    log('打开 AstrBot 插件页失败: ' + e.message);
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('selftest:run', () => sidecarPost('/v1/selftest'));
ipcMain.handle('selftest:cleanup', () => sidecarPost('/v1/selftest/cleanup'));

// 记忆原子补丁状态
ipcMain.handle('archive:exportKey', async () => {
  const { dialog } = require('electron');
  const res = await dialog.showSaveDialog(win, {
    title: '导出归档密钥',
    defaultPath: 'archive.key.bak',
    filters: [{ name: '密钥文件', extensions: ['bak', 'key', 'bin'] }],
  });
  if (res.canceled || !res.filePath) return { ok: false, canceled: true };

  const py = findPython();
  if (!py) return { ok: false, error: '找不到 Python' };
  const script = path.join(path.dirname(sidecarScriptPath()), 'crypto.py');
  return new Promise((resolve) => {
    require('node:child_process').execFile(
      py,
      ['-X', 'utf8', script, '--export', res.filePath],
      { env: { ...process.env, HUB_DATA_DIR: dataDir }, timeout: 30000 },
      (err, stdout, stderr) => {
        if (err) {
          log('导出密钥失败: ' + (stderr || err.message));
          resolve({ ok: false, error: (stderr || err.message || '').slice(0, 200) });
        } else {
          log('归档密钥已导出到 ' + res.filePath);
          resolve({ ok: true, path: res.filePath });
        }
      }
    );
  });
});

ipcMain.handle('patch:status', () => sidecarPost('/v1/patch/status'));
ipcMain.handle('patch:apply', async () => {
  // 统一走 sidecar 的 patch_manager：版本 + 锚点哈希门都在那边
  const res = await sidecarPost('/v1/patch/apply');
  log(res && res.state === 'ok' ? '记忆原子补丁已重新打上' : `补丁未应用: ${(res && res.detail) || '未知'}`);
  if (res && res.state === 'ok') {
    const reload = await plug.reloadPlugin('livingmemory');
    log(reload.ok ? '插件已重载，补丁生效' : '插件重载失败：重启 AstrBot 后生效');
    return { ...res, ok: true, reloaded: reload.ok };
  }
  return { ...res, ok: false };
});


// ---------- 生命周期 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());

  app.whenReady().then(() => {
    config = loadConfig();
    createWindow();
    createTray();
    // 补丁状态由 sidecar 的契约监控负责上报，这里只提示一次
    log('记忆原子补丁: 交给 sidecar 契约监控检查');
    if (config.autoStartSidecar) {
      startSidecar();
    }
    app.on('activate', () => showWindow());
  });

  app.on('window-all-closed', () => {
    // 保持托盘常驻：窗口关掉也不退出应用
    // 注意：该事件没有 event 参数，不能调用 preventDefault
  });

  app.on('before-quit', () => {
    isQuitting = true;
    if (isSidecarRunning()) {
      try {
        sidecar.kill();
      } catch {
        /* 忽略 */
      }
    }
  });
}
