import { app, BrowserWindow, Menu, Tray, nativeImage, shell, dialog, ipcMain, Notification } from 'electron';
import { spawn, execSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import http from 'http';
import net from 'net';
import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// ── Constants ──
const APP_NAME = '钉哥联盟 AI 智盘';
const DEFAULT_PORT = 18789;
const MAX_PORT = 18799;
const GATEWAY_STARTUP_TIMEOUT = 180000;
// ── Paths ──
const isPackaged = app.isPackaged;
const appRoot = isPackaged ? path.resolve(process.resourcesPath, '..') : path.resolve(__dirname, '..', '..', '..');
// ── Icon Path ──
const preferredIcon = path.join(appRoot, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
const fallbackIcon = path.join(appRoot, 'assets', 'icon.png');
const iconPath = fs.existsSync(preferredIcon)
    ? preferredIcon
    : (fs.existsSync(fallbackIcon) ? fallbackIcon : preferredIcon);
function getTrayImage() {
    if (process.platform === 'darwin') {
        const trayTemplatePath = path.join(appRoot, 'assets', 'trayTemplate.png');
        if (fs.existsSync(trayTemplatePath)) {
            const img = nativeImage.createFromPath(trayTemplatePath);
            img.setTemplateImage(true);
            return { image: img, isTemplate: true };
        }
    }
    return { image: iconPath, isTemplate: false };
}
// Resource directory (where Config.html and loading.html are placed)
const resourcesPath = isPackaged
    ? path.join(process.resourcesPath, 'resources')
    : path.join(appRoot, 'resources');
// Unified OpenClaw CLI entry & cross-platform runner
const openclawBat = path.join(appRoot, 'OpenClaw.bat');
const openclawSh = path.join(appRoot, 'openclaw.sh');
function getOpenClawRunner() {
    const isWin = process.platform === 'win32';
    const nodeBin = isWin
        ? path.join(appRoot, 'runtime', 'node.exe')
        : path.join(appRoot, 'runtime', 'bin', 'node');
    const openclawMjs = path.join(appRoot, 'node_modules', 'openclaw', 'openclaw.mjs');
    if (isWin && fs.existsSync(openclawBat)) {
        return { command: openclawBat, argsPrefix: [], shell: true };
    }
    if (!isWin && fs.existsSync(openclawSh)) {
        return { command: openclawSh, argsPrefix: [], shell: true };
    }
    const nodeExec = fs.existsSync(nodeBin) ? nodeBin : 'node';
    return { command: nodeExec, argsPrefix: [openclawMjs], shell: false };
}
function getOpenClawExecCmd(argsStr) {
    const isWin = process.platform === 'win32';
    const nodeBin = isWin
        ? path.join(appRoot, 'runtime', 'node.exe')
        : path.join(appRoot, 'runtime', 'bin', 'node');
    const openclawMjs = path.join(appRoot, 'node_modules', 'openclaw', 'openclaw.mjs');
    if (isWin && fs.existsSync(openclawBat)) {
        return `"${openclawBat}" ${argsStr}`;
    }
    if (!isWin && fs.existsSync(openclawSh)) {
        return `bash "${openclawSh}" ${argsStr}`;
    }
    const nodeExec = fs.existsSync(nodeBin) ? nodeBin : 'node';
    return `"${nodeExec}" "${openclawMjs}" ${argsStr}`;
}
function hasOpenClawEntry() {
    const isWin = process.platform === 'win32';
    const openclawMjs = path.join(appRoot, 'node_modules', 'openclaw', 'openclaw.mjs');
    if (isWin) {
        return fs.existsSync(openclawBat) || fs.existsSync(openclawMjs);
    }
    return fs.existsSync(openclawSh) || fs.existsSync(openclawMjs);
}
// Portable data paths
const configDir = path.join(appRoot, 'config');
const configPath = path.join(configDir, 'openclaw.json');
// ── State ──
let mainWindow = null;
let tray = null;
let gatewayProcess = null;
let gatewayPort = DEFAULT_PORT;
let gatewayReady = false;
let configServerPort = null;
let isQuitting = false;
let keepRunningInBackground = true;
let hasShownTrayBalloon = false;
const isStartupHidden = process.argv.includes('--hidden') || process.argv.includes('--autostart');
// ── Deep Merge Utility ──
function deepMerge(target, source) {
    const result = { ...target };
    for (const key of Object.keys(source)) {
        const val = source[key];
        if (val === null || val === undefined)
            continue;
        if (Array.isArray(val)) {
            result[key] = [...val];
        }
        else if (typeof val === 'object') {
            const targetVal = result[key];
            if (targetVal && typeof targetVal === 'object' && !Array.isArray(targetVal) && targetVal !== null) {
                result[key] = deepMerge(targetVal, val);
            }
            else {
                result[key] = val;
            }
        }
        else {
            result[key] = val;
        }
    }
    return result;
}
// ── Critical Field Protection (Force Restore) ──
// After any merge, re-read the disk copy and unconditionally restore critical fields.
// These fields are managed by OpenClaw gateway / other system code and must NEVER
// be overwritten or deleted by a partial frontend save.
function protectCriticalFields(merged) {
    try {
        const disk = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        // [FORCE] agents.list — user's saved workspace / agent definitions.
        // Frontend only sends agents.defaults; without this, the list is wiped.
        if (disk.agents?.list && Array.isArray(disk.agents.list)) {
            if (!merged.agents)
                merged.agents = {};
            merged.agents.list = disk.agents.list;
            console.log(`[${APP_NAME}] FORCE-protected agents.list (${merged.agents.list.length} items)`);
        }
        // [FORCE] channels — Telegram, QQ, Feishu, WeCom, WeChat config.
        // Partial save never includes these; always preserve from disk.
        if (disk.channels && Object.keys(disk.channels).length > 0) {
            merged.channels = disk.channels;
            console.log(`[${APP_NAME}] FORCE-protected channels`);
        }
        // [FORCE] plugins — installed plugin definitions managed by OpenClaw CLI.
        if (disk.plugins && Object.keys(disk.plugins).length > 0) {
            merged.plugins = disk.plugins;
            console.log(`[${APP_NAME}] FORCE-protected plugins`);
        }
    }
    catch { /* Cannot read disk — skip protection */ }
    merged.update = { ...(merged.update || {}), auto: { enabled: false }, checkOnStart: false };
    return merged;
}
// ── Config Management ──
function ensureConfig() {
    try {
        fs.mkdirSync(configDir, { recursive: true });
        fs.mkdirSync(path.join(appRoot, 'data', 'memory'), { recursive: true });
        fs.mkdirSync(path.join(appRoot, 'data', 'backups'), { recursive: true });
        // Always backup user config on startup
        const userBak = configPath + '.userbak';
        if (fs.existsSync(configPath)) {
            try {
                const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
                if (Object.keys(cfg).filter(k => k !== 'gateway').length > 0)
                    fs.copyFileSync(configPath, userBak);
            }
            catch { }
        }
        if (!fs.existsSync(configPath)) {
            // Try restoring user backup first
            if (fs.existsSync(userBak)) {
                fs.copyFileSync(userBak, configPath);
                console.log(`[${APP_NAME}] Restored config from backup`);
            }
            else {
                const templatePath = configPath + '.template';
                if (fs.existsSync(templatePath)) {
                    fs.copyFileSync(templatePath, configPath);
                    console.log(`[${APP_NAME}] Created config from template`);
                }
                else {
                    const defaultConfig = {
                        gateway: { mode: 'local', auth: { token: 'lubanai-disk-token' } },
                        update: { auto: { enabled: false }, checkOnStart: false },
                    };
                    fs.writeFileSync(configPath, JSON.stringify(defaultConfig, null, 2), 'utf-8');
                    console.log(`[${APP_NAME}] Created default config`);
                }
            }
        }
    }
    catch (e) {
        console.error(`[${APP_NAME}] Failed to ensure config directory:`, e);
    }
}
function getConfig() {
    try {
        return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
    catch {
        return { gateway: { mode: 'local', auth: { token: 'lubanai-disk-token' } } };
    }
}
function cleanupOpenClawState() {
    try {
        // Delete .bak file to prevent stale baseline comparison
        const bakPath = `${configPath}.bak`;
        if (fs.existsSync(bakPath)) {
            fs.unlinkSync(bakPath);
            console.log(`[${APP_NAME}] Deleted stale .bak`);
        }
        // Delete config health state to prevent restore from old baseline
        const userDir = process.env.USERPROFILE || process.env.HOME || '';
        if (userDir) {
            const healthPath = path.join(userDir, '.openclaw', 'logs', 'config-health.json');
            if (fs.existsSync(healthPath)) {
                fs.unlinkSync(healthPath);
                console.log(`[${APP_NAME}] Deleted config health state`);
            }
        }
    }
    catch (e) {
        console.error(`[${APP_NAME}] Failed to cleanup OpenClaw state:`, e);
    }
}
function ensureConfigHasGatewayMode(config) {
    if (!config.gateway || typeof config.gateway !== 'object') {
        config.gateway = {};
    }
    if (!config.gateway.mode || typeof config.gateway.mode !== 'string') {
        config.gateway.mode = 'local';
    }
    if (!config.gateway.auth || typeof config.gateway.auth !== 'object') {
        config.gateway.auth = { token: 'lubanai-disk-token' };
    }
}
function ensureConfigStructure() {
    try {
        const config = getConfig();
        const oldMode = config.gateway?.mode;
        const oldAuth = config.gateway?.auth?.token;
        ensureConfigHasGatewayMode(config);
        const changed = config.gateway?.mode !== oldMode || config.gateway?.auth?.token !== oldAuth;
        if (changed) {
            fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
            console.log(`[${APP_NAME}] Config structure validated/updated`);
        }
    }
    catch (e) {
        console.error(`[${APP_NAME}] Failed to validate config structure:`, e);
    }
}
function hasModelConfigured() {
    const config = getConfig();
    if (config.agents?.defaults?.model?.primary)
        return true;
    if (config.env && Object.keys(config.env).some((k) => k.includes('API_KEY')))
        return true;
    if (config.models?.providers && Object.keys(config.models.providers).length > 0)
        return true;
    if (config.agent?.model)
        return true;
    return false;
}
function getToken() {
    const config = getConfig();
    return config?.gateway?.auth?.token || 'lubanai-disk-token';
}
// ── Port Detection ──
function isPortAvailable(port) {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.once('error', () => resolve(false));
        server.once('listening', () => {
            server.close();
            resolve(true);
        });
        server.listen(port, '127.0.0.1');
    });
}
async function findAvailablePort() {
    for (let port = DEFAULT_PORT; port <= MAX_PORT; port++) {
        if (await isPortAvailable(port))
            return port;
    }
    throw new Error(`No available port in range ${DEFAULT_PORT}-${MAX_PORT}`);
}
// ── Mini HTTP Server for Config.html ──
function startConfigServer() {
    return new Promise((resolve, reject) => {
        const server = http.createServer(async (req, res) => {
            const url = new URL(req.url || '/', `http://${req.headers.host}`);
            if (req.method === 'GET' && url.pathname === '/api/config') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(getConfig()));
                return;
            }
            if (req.method === 'POST' && url.pathname === '/api/config') {
                let body = '';
                req.on('data', (chunk) => (body += chunk));
                req.on('end', () => {
                    try {
                        const newConfig = JSON.parse(body);
                        const existing = getConfig();
                        // Deep merge: only update fields present in newConfig,
                        // preserving channels (Telegram, QQ, Feishu, WeCom, WeChat) etc.
                        const merged = deepMerge(existing, newConfig);
                        // Restore critical fields that must never be lost by partial save
                        const safe = protectCriticalFields(merged);
                        // Always ensure gateway.mode is present to prevent
                        // OpenClaw gateway's auto-recovery from restoring backup
                        ensureConfigHasGatewayMode(safe);
                        fs.writeFileSync(configPath, JSON.stringify(safe, null, 2), 'utf-8');
                        console.log(`[${APP_NAME}] Config saved (partial merge)`);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: true }));
                    }
                    catch (e) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: e.message }));
                    }
                });
                return;
            }
            if (req.method === 'POST' && url.pathname === '/api/done') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
                setTimeout(() => {
                    if (mainWindow && gatewayReady) {
                        const token = getToken();
                        mainWindow.loadURL(`http://127.0.0.1:${gatewayPort}/#token=${token}`);
                    }
                }, 500);
                return;
            }
            // WeChat endpoints (cross-platform via OpenClaw)
            if (url.pathname === '/api/wechat/login' && req.method === 'POST') {
                try {
                    const runner = getOpenClawRunner();
                    const child = spawn(runner.command, [...runner.argsPrefix, 'channels', 'login', '--channel', 'openclaw-weixin'], {
                        cwd: appRoot, stdio: 'inherit', shell: runner.shell,
                    });
                    await new Promise((resolve, reject) => {
                        child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`login exited with code ${code}`)));
                        child.on('error', reject);
                    });
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: true }));
                }
                catch (e) {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: e.message }));
                }
                return;
            }
            if (url.pathname === '/api/wechat/channel-status' && req.method === 'GET') {
                try {
                    const cmd = getOpenClawExecCmd('channels status');
                    const out = execSync(cmd, { cwd: appRoot, encoding: 'utf-8', timeout: 15000 });
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ online: out.toLowerCase().includes('online'), status: out }));
                }
                catch {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ online: false, status: '' }));
                }
                return;
            }
            if (url.pathname === '/api/wechat/install-plugin' && req.method === 'POST') {
                try {
                    const cmd = getOpenClawExecCmd('plugins install "@tencent-weixin/openclaw-weixin"');
                    execSync(cmd, { cwd: appRoot, timeout: 60000 });
                    const cfg = getConfig();
                    if (!cfg.plugins)
                        cfg.plugins = {};
                    if (!cfg.plugins.entries)
                        cfg.plugins.entries = {};
                    cfg.plugins.entries['openclaw-weixin'] = { enabled: true };
                    if (!cfg.plugins.allow)
                        cfg.plugins.allow = [];
                    if (!cfg.plugins.allow.includes('openclaw-weixin'))
                        cfg.plugins.allow.push('openclaw-weixin');
                    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: true }));
                }
                catch (e) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: e.message }));
                }
                return;
            }
            if (url.pathname === '/api/wechat/plugin-status' && req.method === 'GET') {
                try {
                    const cmd = getOpenClawExecCmd('plugins list --enabled');
                    const out = execSync(cmd, { cwd: appRoot, encoding: 'utf-8', timeout: 10000 });
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ installed: out.includes('openclaw-weixin') }));
                }
                catch {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ installed: false }));
                }
                return;
            }
            // Skills import/export
            if (url.pathname === '/api/config/export/skills' && req.method === 'GET') {
                try {
                    const skillsDir = path.join(appRoot, 'skills');
                    const files = {};
                    if (fs.existsSync(skillsDir)) {
                        const walk = (dir, prefix) => {
                            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                                const full = path.join(dir, entry.name);
                                const key = prefix ? `${prefix}/${entry.name}` : entry.name;
                                if (entry.isDirectory())
                                    walk(full, key);
                                else if (entry.name !== '.gitkeep')
                                    files[key] = fs.readFileSync(full, 'utf-8');
                            }
                        };
                        walk(skillsDir, '');
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="lubanai-skills.json"' });
                    res.end(JSON.stringify(files, null, 2));
                }
                catch (e) {
                    res.writeHead(500);
                    res.end(JSON.stringify({ error: e.message }));
                }
                return;
            }
            if (url.pathname === '/api/config/import/skills' && req.method === 'POST') {
                let body = '';
                req.on('data', (chunk) => (body += chunk));
                req.on('end', () => {
                    try {
                        const imported = JSON.parse(body);
                        const skillsDir = path.join(appRoot, 'skills');
                        fs.mkdirSync(skillsDir, { recursive: true });
                        let count = 0;
                        for (const [filePath, content] of Object.entries(imported)) {
                            const target = path.join(skillsDir, filePath);
                            fs.mkdirSync(path.dirname(target), { recursive: true });
                            fs.writeFileSync(target, content, 'utf-8');
                            count++;
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: true, count }));
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end(JSON.stringify({ error: e.message }));
                    }
                });
                return;
            }
            // Config import/export
            if (url.pathname === '/api/config/import' && req.method === 'POST') {
                let body = '';
                req.on('data', (chunk) => (body += chunk));
                req.on('end', () => {
                    try {
                        const imported = JSON.parse(body);
                        // Skip install-specific fields (gateway, version metadata)
                        delete imported.gateway;
                        for (const key of ['_version', 'lastTouchedVersion', 'lastTouchedAt', 'meta', 'wizard'])
                            delete imported[key];
                        // Backup
                        const bakPath = configPath + '.bak.' + Date.now();
                        try {
                            fs.copyFileSync(configPath, bakPath);
                        }
                        catch { }
                        // Deep merge: preserve existing config, only override imported fields
                        const existing = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
                        const merged = deepMerge(existing, imported);
                        // Restore critical fields that must never be lost by partial save
                        const safe = protectCriticalFields(merged);
                        fs.writeFileSync(configPath, JSON.stringify(safe, null, 2), 'utf-8');
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: true, backup: path.basename(bakPath) }));
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end(JSON.stringify({ error: e.message }));
                    }
                });
                return;
            }
            if (url.pathname === '/api/config/export' && req.method === 'GET') {
                try {
                    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
                    // Only export portable config (skip install-specific fields)
                    delete cfg.gateway;
                    for (const key of ['_version', 'lastTouchedVersion', 'lastTouchedAt', 'meta', 'wizard'])
                        delete cfg[key];
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Content-Disposition': 'attachment; filename="lubanai-config.json"',
                    });
                    res.end(JSON.stringify(cfg, null, 2));
                }
                catch (e) {
                    res.writeHead(500);
                    res.end(JSON.stringify({ error: e.message }));
                }
                return;
            }
            const configHtml = path.join(resourcesPath, 'Config.html');
            if (fs.existsSync(configHtml)) {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                fs.createReadStream(configHtml).pipe(res);
            }
            else {
                res.writeHead(404);
                res.end('Config.html not found');
            }
        });
        server.listen(0, '127.0.0.1', () => {
            const port = server.address().port;
            configServerPort = port;
            console.log(`[${APP_NAME}] Config server on http://127.0.0.1:${port}`);
            resolve(port);
        });
        server.on('error', (err) => reject(err));
    });
}
function getConfigURL() {
    return `http://127.0.0.1:${configServerPort}/?port=${gatewayPort}`;
}
// ── Gateway Management ──
function startGateway(port) {
    return new Promise((resolve, reject) => {
        console.log(`[${APP_NAME}] Starting OpenClaw gateway on port ${port}...`);
        if (!hasOpenClawEntry()) {
            reject(new Error(`OpenClaw entry not found in: ${appRoot}`));
            return;
        }
        const runner = getOpenClawRunner();
        const runtimeBinDir = path.join(appRoot, 'runtime', 'bin');
        const pathEnv = process.platform === 'win32'
            ? `${path.join(appRoot, 'runtime')};${path.join(appRoot, 'node_modules', '.bin')};${process.env.PATH || ''}`
            : `${runtimeBinDir}:${path.join(appRoot, 'node_modules', '.bin')}:${process.env.PATH || ''}`;
        gatewayProcess = spawn(runner.command, [...runner.argsPrefix, 'gateway', 'run', '--allow-unconfigured', '--force', '--port', String(port)], {
            cwd: appRoot,
            shell: runner.shell,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
                ...process.env,
                PATH: pathEnv,
                OPENCLAW_HOME: appRoot,
                OPENCLAW_STATE_DIR: configDir,
                OPENCLAW_CONFIG_PATH: configPath,
                OPENCLAW_EMBEDDED_IN: APP_NAME,
                OPENCLAW_DISABLE_BONJOUR: '1',
                OPENCLAW_NO_UPDATE: '1',
                OPENCLAW_SKIP_UPDATE_CHECK: '1',
            },
        });
        gatewayProcess.stdout?.on('data', (data) => {
            const msg = data.toString().trim();
            if (msg)
                console.log(`[OpenClaw] ${msg}`);
        });
        gatewayProcess.stderr?.on('data', (data) => {
            const msg = data.toString().trim();
            if (msg)
                console.error(`[OpenClaw:err] ${msg}`);
        });
        gatewayProcess.on('error', (err) => {
            console.error(`[${APP_NAME}] Gateway process error:`, err);
            reject(err);
        });
        gatewayProcess.on('exit', (code) => {
            console.log(`[${APP_NAME}] Gateway exited with code ${code}`);
            gatewayProcess = null;
            gatewayReady = false;
        });
        // Poll for gateway readiness (HTTP + WebSocket)
        const startTime = Date.now();
        const checkReady = () => {
            if (Date.now() - startTime > GATEWAY_STARTUP_TIMEOUT) {
                reject(new Error('Gateway startup timeout'));
                return;
            }
            const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
                // HTTP responds - now check WebSocket
                const socket = net.connect(port, '127.0.0.1', () => {
                    const upgradeReq = [
                        'GET / HTTP/1.1',
                        'Host: 127.0.0.1:' + port,
                        'Upgrade: websocket',
                        'Connection: Upgrade',
                        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
                        'Sec-WebSocket-Version: 13',
                        '',
                        '',
                    ].join('\r\n');
                    let wsResponded = false;
                    socket.write(upgradeReq);
                    socket.once('data', (data) => {
                        const response = data.toString();
                        if (response.includes('101') || response.includes('200')) {
                            wsResponded = true;
                            socket.destroy();
                            gatewayReady = true;
                            gatewayPort = port;
                            console.log(`[${APP_NAME}] Gateway ready on port ${port}`);
                            resolve(port);
                        }
                    });
                    socket.on('error', () => { });
                    setTimeout(() => {
                        socket.destroy();
                        if (!wsResponded) {
                            // HTTP works but WebSocket didn't upgrade - still mark as ready
                            gatewayReady = true;
                            gatewayPort = port;
                            console.log(`[${APP_NAME}] Gateway ready (HTTP only) on port ${port}`);
                            resolve(port);
                        }
                    }, 1000);
                });
                socket.on('error', () => setTimeout(checkReady, 500));
            });
            req.on('error', () => setTimeout(checkReady, 500));
            req.setTimeout(2000, () => {
                req.destroy();
                setTimeout(checkReady, 500);
            });
        };
        setTimeout(checkReady, 1000);
    });
}
function stopGateway() {
    if (gatewayProcess) {
        console.log(`[${APP_NAME}] Stopping gateway...`);
        gatewayProcess.kill('SIGTERM');
        setTimeout(() => {
            if (gatewayProcess)
                gatewayProcess.kill('SIGKILL');
        }, 5000);
    }
}
function showMainWindow() {
    if (!mainWindow) {
        createWindow();
        return;
    }
    if (mainWindow.isMinimized())
        mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
}
// ── Window Management ──
function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        minWidth: 900,
        minHeight: 650,
        title: APP_NAME,
        icon: fs.existsSync(iconPath) ? iconPath : undefined,
        show: !isStartupHidden,
        backgroundColor: '#0a0a0a',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            preload: path.join(__dirname, '..', 'preload', 'index.js'),
        },
    });
    mainWindow.on('close', (event) => {
        if (!isQuitting && keepRunningInBackground) {
            event.preventDefault();
            mainWindow?.hide();
            if (!hasShownTrayBalloon && tray) {
                hasShownTrayBalloon = true;
                try {
                    if (process.platform === 'win32') {
                        tray.displayBalloon({
                            title: APP_NAME,
                            content: '钉哥联盟 AI 智盘已最小化到右下角托盘后台运行，双击图标可重新打开',
                            iconType: 'info',
                        });
                    }
                    else if (process.platform === 'darwin') {
                        new Notification({
                            title: APP_NAME,
                            body: '钉哥联盟 AI 智盘已最小化到托盘后台运行，点击图标可重新打开',
                        }).show();
                    }
                }
                catch { }
            }
        }
    });
    mainWindow.on('closed', () => {
        mainWindow = null;
    });
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith('http'))
            shell.openExternal(url);
        return { action: 'deny' };
    });
    mainWindow.webContents.on('did-finish-load', () => {
        if (!mainWindow || mainWindow.isDestroyed())
            return;
        const currentUrl = mainWindow.webContents.getURL();
        if (!currentUrl.startsWith(`http://127.0.0.1:${gatewayPort}`))
            return;
        mainWindow.webContents.insertCSS(`
      .chat-sidebar > div {
        flex: 1;
        min-height: 0;
        height: 100%;
        display: flex;
        flex-direction: column;
      }
    `).catch(() => { });
    });
    loadAppPage();
}
function loadAppPage() {
    if (!mainWindow)
        return;
    if (gatewayReady) {
        const token = getToken();
        mainWindow.loadURL(`http://127.0.0.1:${gatewayPort}/#token=${token}`);
    }
    else {
        const loadingHtml = path.join(resourcesPath, 'loading.html');
        mainWindow.loadFile(loadingHtml);
    }
}
function loadConfigPage() {
    if (!mainWindow || !gatewayReady || !configServerPort)
        return;
    mainWindow.loadURL(getConfigURL());
}
// ── Auto-start Helpers ──
function getAutoStart() {
    try {
        return app.getLoginItemSettings().openAtLogin;
    }
    catch {
        return false;
    }
}
function setAutoStart(enable) {
    try {
        if (isPackaged) {
            app.setLoginItemSettings({
                openAtLogin: enable,
                args: ['--hidden'],
            });
        }
        else {
            app.setLoginItemSettings({
                openAtLogin: enable,
                path: process.execPath,
                args: [appRoot, '--hidden'],
            });
        }
        console.log(`[${APP_NAME}] Auto-start set to: ${enable}`);
    }
    catch (err) {
        console.warn(`[${APP_NAME}] Failed to configure auto-start:`, err);
    }
}
function updateTrayMenu() {
    if (!tray)
        return;
    const autoStart = getAutoStart();
    const contextMenu = Menu.buildFromTemplate([
        {
            label: '打开主界面',
            click: () => showMainWindow(),
        },
        { type: 'separator' },
        {
            label: '关闭时最小化到托盘',
            type: 'checkbox',
            checked: keepRunningInBackground,
            click: (menuItem) => {
                keepRunningInBackground = menuItem.checked;
                createMenu();
                updateTrayMenu();
            },
        },
        {
            label: '开机自动启动',
            type: 'checkbox',
            checked: autoStart,
            click: (menuItem) => {
                setAutoStart(menuItem.checked);
                createMenu();
                updateTrayMenu();
            },
        },
        { type: 'separator' },
        {
            label: '退出',
            click: () => {
                isQuitting = true;
                app.quit();
            },
        },
    ]);
    tray.setContextMenu(contextMenu);
}
// ── Tray ──
function createTray() {
    try {
        const { image } = getTrayImage();
        if (typeof image === 'string' && !fs.existsSync(image)) {
            console.warn(`[${APP_NAME}] Tray icon file not found at: ${image}`);
            return;
        }
        tray = new Tray(image);
        tray.setToolTip(APP_NAME);
        updateTrayMenu();
        tray.on('click', () => {
            showMainWindow();
        });
        tray.on('double-click', () => {
            showMainWindow();
        });
    }
    catch (e) {
        console.warn(`[${APP_NAME}] Failed to initialize tray icon at ${iconPath}:`, e);
    }
}
// ── Menu ──
function createMenu() {
    const template = [
        {
            label: APP_NAME,
            submenu: [
                { label: `关于 ${APP_NAME}`, role: 'about' },
                { type: 'separator' },
                { label: '模型与渠道配置', accelerator: 'CmdOrCtrl+,', click: () => loadConfigPage() },
                { label: '对话主面板', accelerator: 'CmdOrCtrl+D', click: () => loadAppPage() },
                { type: 'separator' },
                { label: '打开数据目录', click: () => shell.openPath(appRoot) },
                { type: 'separator' },
                {
                    label: '关闭时最小化到托盘（后台常驻）',
                    type: 'checkbox',
                    checked: keepRunningInBackground,
                    click: (menuItem) => {
                        keepRunningInBackground = menuItem.checked;
                        updateTrayMenu();
                    },
                },
                {
                    label: '开机自动启动',
                    type: 'checkbox',
                    checked: getAutoStart(),
                    click: (menuItem) => {
                        setAutoStart(menuItem.checked);
                        updateTrayMenu();
                    },
                },
                { type: 'separator' },
                {
                    label: '退出',
                    accelerator: 'CmdOrCtrl+Q',
                    click: () => {
                        isQuitting = true;
                        app.quit();
                    },
                },
            ],
        },
        {
            label: '编辑',
            submenu: [
                { role: 'undo' },
                { role: 'redo' },
                { type: 'separator' },
                { role: 'cut' },
                { role: 'copy' },
                { role: 'paste' },
                { role: 'selectAll' },
            ],
        },
        {
            label: '视图',
            submenu: [
                { role: 'reload' },
                { role: 'forceReload' },
                { role: 'toggleDevTools' },
                { type: 'separator' },
                { role: 'resetZoom' },
                { role: 'zoomIn' },
                { role: 'zoomOut' },
                { type: 'separator' },
                { role: 'togglefullscreen' },
            ],
        },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
// ── IPC Handlers ──
function setupIPC() {
    ipcMain.handle('get-gateway-status', () => ({
        ready: gatewayReady,
        port: gatewayPort,
        token: getToken(),
        hasModel: hasModelConfigured(),
    }));
    ipcMain.handle('open-dashboard', () => {
        if (mainWindow && gatewayReady) {
            const token = getToken();
            mainWindow.loadURL(`http://127.0.0.1:${gatewayPort}/#token=${token}`);
        }
    });
    ipcMain.handle('open-config', () => loadConfigPage());
}
// ── Single Instance Lock ──
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
    console.log(`[${APP_NAME}] Another instance is already running. Quitting.`);
    app.quit();
}
else {
    app.on('second-instance', () => {
        showMainWindow();
    });
    // ── App Lifecycle ──
    app.whenReady().then(async () => {
        console.log(`[${APP_NAME}] starting...`);
        ensureConfig();
        ensureConfigStructure();
        cleanupOpenClawState();
        createMenu();
        setupIPC();
        createWindow();
        createTray();
        await startConfigServer();
        try {
            const port = await findAvailablePort();
            await startGateway(port);
            if (hasModelConfigured()) {
                loadAppPage();
            }
            else {
                console.log(`[${APP_NAME}] No model configured, opening configuration wizard.`);
                loadConfigPage();
            }
        }
        catch (err) {
            console.error(`[${APP_NAME}] Failed to start gateway:`, err);
            const msg = err.message.includes('timeout')
                ? `OpenClaw 网关启动超时（${GATEWAY_STARTUP_TIMEOUT / 1000}秒）。\n\n请检查端口 ${DEFAULT_PORT}-${MAX_PORT} 是否被占用，或内核程序是否异常。`
                : `无法启动 OpenClaw 智能体引擎。\n\n错误信息：${err.message}\n\n请检查内核程序或端口占用情况。`;
            dialog.showErrorBox(`${APP_NAME} - 启动失败`, msg);
        }
    });
    app.on('window-all-closed', () => {
        if (isQuitting || !keepRunningInBackground) {
            stopGateway();
            app.quit();
        }
    });
    app.on('before-quit', () => {
        isQuitting = true;
        stopGateway();
    });
    app.on('activate', () => {
        if (!mainWindow) {
            createWindow();
        }
        else {
            showMainWindow();
        }
    });
}
//# sourceMappingURL=index.js.map