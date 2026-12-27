import { app, BrowserWindow, Menu, Tray, nativeImage, shell, dialog, ipcMain, Notification } from 'electron';
import { spawn, exec, execFileSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import http from 'http';
import https from 'https';
import net from 'net';
import crypto from 'crypto';
import os from 'os';
import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// ── Constants ──
const APP_NAME = '钉哥联盟 AI 智盘';
const UPDATE_MANIFEST_URL = 'https://update.186379.xyz/lubanai/version.json';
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
                        gateway: { mode: 'local', bind: 'lan', auth: { token: 'lubanai-disk-token' } },
                        agents: { defaults: { thinkingDefault: 'low' } },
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
function ensureWorkspaceGitIdentity() {
    try {
        const workspaceDir = path.join(appRoot, '.openclaw', 'workspace');
        const gitDir = path.join(workspaceDir, '.git');
        if (!fs.existsSync(gitDir))
            return;
        const getLocalGitConfig = (key) => {
            try {
                return execFileSync('git', ['config', '--local', '--get', key], {
                    cwd: workspaceDir,
                    encoding: 'utf-8',
                    stdio: ['ignore', 'pipe', 'ignore'],
                }).trim();
            }
            catch {
                return '';
            }
        };
        if (!getLocalGitConfig('user.name')) {
            execFileSync('git', ['config', '--local', 'user.name', 'OpenClaw'], {
                cwd: workspaceDir,
                stdio: 'ignore',
            });
            console.log(`[${APP_NAME}] Initialized workspace git user.name`);
        }
        if (!getLocalGitConfig('user.email')) {
            execFileSync('git', ['config', '--local', 'user.email', 'openclaw@local'], {
                cwd: workspaceDir,
                stdio: 'ignore',
            });
            console.log(`[${APP_NAME}] Initialized workspace git user.email`);
        }
    }
    catch (e) {
        console.warn(`[${APP_NAME}] Failed to ensure workspace git identity:`, e);
    }
}
function ensureConfigHasGatewayMode(config) {
    if (!config.gateway || typeof config.gateway !== 'object') {
        config.gateway = {};
    }
    if (!config.gateway.mode || typeof config.gateway.mode !== 'string') {
        config.gateway.mode = 'local';
    }
    if (!config.gateway.bind || typeof config.gateway.bind !== 'string') {
        config.gateway.bind = 'lan';
    }
    if (!config.gateway.auth || typeof config.gateway.auth !== 'object') {
        config.gateway.auth = { token: 'lubanai-disk-token' };
    }
    if (!config.agents || typeof config.agents !== 'object') {
        config.agents = {};
    }
    if (!config.agents.defaults || typeof config.agents.defaults !== 'object') {
        config.agents.defaults = {};
    }
    if (!config.agents.defaults.thinkingDefault || typeof config.agents.defaults.thinkingDefault !== 'string') {
        config.agents.defaults.thinkingDefault = 'low';
    }
}
function ensureConfigStructure() {
    try {
        const config = getConfig();
        const oldMode = config.gateway?.mode;
        const oldBind = config.gateway?.bind;
        const oldAuth = config.gateway?.auth?.token;
        const oldThinking = config.agents?.defaults?.thinkingDefault;
        ensureConfigHasGatewayMode(config);
        const changed = config.gateway?.mode !== oldMode ||
            config.gateway?.bind !== oldBind ||
            config.gateway?.auth?.token !== oldAuth ||
            config.agents?.defaults?.thinkingDefault !== oldThinking;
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
        let settled = false;
        const done = (available) => {
            if (settled)
                return;
            settled = true;
            resolve(available);
        };
        // First probe if anything is already accepting connections (covers 0.0.0.0 / lan binds)
        const probe = net.connect({ port, host: '127.0.0.1' });
        probe.setTimeout(300);
        probe.once('connect', () => {
            probe.destroy();
            done(false);
        });
        const tryBind = () => {
            probe.destroy();
            const server = net.createServer();
            server.once('error', () => done(false));
            server.once('listening', () => {
                server.close(() => done(true));
            });
            server.listen(port, '0.0.0.0');
        };
        probe.once('timeout', tryBind);
        probe.once('error', tryBind);
    });
}
async function findAvailablePort() {
    for (let port = DEFAULT_PORT; port <= MAX_PORT; port++) {
        if (await isPortAvailable(port))
            return port;
    }
    throw new Error(`No available port in range ${DEFAULT_PORT}-${MAX_PORT}`);
}
function execAsync(cmd, timeoutMs) {
    return new Promise((resolve, reject) => {
        exec(cmd, { cwd: appRoot, encoding: 'utf-8', timeout: timeoutMs }, (err, stdout) => {
            if (err)
                reject(err);
            else
                resolve(stdout || '');
        });
    });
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
            if (req.method === 'POST' && url.pathname === '/api/config/delete-model') {
                let body = '';
                req.on('data', (chunk) => (body += chunk));
                req.on('end', () => {
                    try {
                        const { provider, modelId } = JSON.parse(body || '{}');
                        if (!provider || !modelId || typeof provider !== 'string' || typeof modelId !== 'string') {
                            res.writeHead(400, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ ok: false, error: '缺少 provider 或 modelId 参数' }));
                            return;
                        }
                        const cfg = getConfig();
                        const providers = cfg.models?.providers;
                        const prov = providers?.[provider];
                        if (!prov || typeof prov !== 'object' || !Array.isArray(prov.models)) {
                            res.writeHead(404, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ ok: false, error: '未找到该提供商或模型列表' }));
                            return;
                        }
                        const beforeLen = prov.models.length;
                        prov.models = prov.models.filter((m) => String(m?.id ?? '') !== modelId);
                        if (prov.models.length === beforeLen) {
                            res.writeHead(404, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ ok: false, error: '未找到该模型' }));
                            return;
                        }
                        if (prov.models.length === 0) {
                            delete providers[provider];
                        }
                        // If the deleted model was the active primary, fall back to another available model
                        const deletedKey = `${provider}/${modelId}`;
                        let nextPrimary = cfg.agents?.defaults?.model?.primary || null;
                        if (nextPrimary === deletedKey) {
                            nextPrimary = null;
                            for (const [pName, pVal] of Object.entries(providers || {})) {
                                const firstId = Array.isArray(pVal?.models) ? pVal.models.find((m) => m?.id)?.id : null;
                                if (firstId) {
                                    nextPrimary = `${pName}/${firstId}`;
                                    break;
                                }
                            }
                            if (cfg.agents?.defaults?.model) {
                                if (nextPrimary) {
                                    cfg.agents.defaults.model.primary = nextPrimary;
                                }
                                else {
                                    delete cfg.agents.defaults.model.primary;
                                }
                            }
                        }
                        const safe = protectCriticalFields(cfg);
                        ensureConfigHasGatewayMode(safe);
                        fs.writeFileSync(configPath, JSON.stringify(safe, null, 2), 'utf-8');
                        console.log(`[${APP_NAME}] Deleted model: ${deletedKey} (primary -> ${nextPrimary || 'none'})`);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: true, primary: nextPrimary }));
                        // Refresh gateway in background so chat panel reflects deletion even without clicking "保存并启动"
                        restartGateway().catch((err) => {
                            console.error(`[${APP_NAME}] Failed to restart gateway after delete-model:`, err);
                        });
                    }
                    catch (e) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: false, error: e.message }));
                    }
                });
                return;
            }
            if (req.method === 'POST' && url.pathname === '/api/done') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
                (async () => {
                    try {
                        await restartGateway();
                        ensureWorkspaceGitIdentity();
                        if (mainWindow && gatewayReady) {
                            const token = getToken();
                            mainWindow.loadURL(`http://127.0.0.1:${gatewayPort}/#token=${token}`);
                        }
                    }
                    catch (err) {
                        console.error(`[${APP_NAME}] Failed to restart gateway after /api/done:`, err);
                        if (mainWindow && gatewayReady) {
                            const token = getToken();
                            mainWindow.loadURL(`http://127.0.0.1:${gatewayPort}/#token=${token}`);
                        }
                    }
                })();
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
                    const out = await execAsync(cmd, 15000);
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
                    await execAsync(cmd, 60000);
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
                    const out = await execAsync(cmd, 10000);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ installed: out.includes('openclaw-weixin') }));
                }
                catch {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ installed: false }));
                }
                return;
            }
            // Open portable directory (skills / docs)
            if (url.pathname === '/api/open-dir' && req.method === 'POST') {
                let body = '';
                req.on('data', (chunk) => (body += chunk));
                req.on('end', () => {
                    try {
                        const { dir } = JSON.parse(body || '{}');
                        if (dir !== 'skills' && dir !== 'docs') {
                            res.writeHead(400, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ ok: false, error: 'Invalid directory' }));
                            return;
                        }
                        const target = dir === 'skills' ? getManagedSkillsDir() : path.join(appRoot, 'docs');
                        fs.mkdirSync(target, { recursive: true });
                        shell.openPath(target);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: true }));
                    }
                    catch (e) {
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: false, error: e.message }));
                    }
                });
                return;
            }
            // Skills import/export
            if (url.pathname === '/api/config/export/skills' && req.method === 'GET') {
                try {
                    const skillsDir = getManagedSkillsDir();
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
                        const skillsDir = getManagedSkillsDir();
                        const resolvedBase = path.resolve(skillsDir) + path.sep;
                        let count = 0;
                        for (const [filePath, content] of Object.entries(imported)) {
                            const target = path.resolve(skillsDir, filePath);
                            if (!target.startsWith(resolvedBase))
                                continue;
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
            if (req.method === 'GET' && (url.pathname === '/channels' || url.pathname === '/Channels.html')) {
                const channelsHtml = path.join(resourcesPath, 'Channels.html');
                if (fs.existsSync(channelsHtml)) {
                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                    fs.createReadStream(channelsHtml).pipe(res);
                }
                else {
                    res.writeHead(404);
                    res.end('Channels.html not found');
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
function getChannelsURL() {
    return `http://127.0.0.1:${configServerPort}/channels?port=${gatewayPort}`;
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
        gatewayProcess = spawn(runner.command, [...runner.argsPrefix, 'gateway', 'run', '--allow-unconfigured', '--force', '--bind', 'lan', '--port', String(port)], {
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
                res.resume();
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
function stopGatewayAndWait(timeoutMs = 6000) {
    return new Promise((resolve) => {
        const proc = gatewayProcess;
        const deadline = Date.now() + timeoutMs;
        gatewayReady = false;
        const waitForPortFree = async () => {
            while (Date.now() < deadline) {
                if (await isPortAvailable(gatewayPort)) {
                    resolve();
                    return;
                }
                await new Promise((r) => setTimeout(r, 150));
            }
            resolve();
        };
        if (!proc) {
            void waitForPortFree();
            return;
        }
        let exited = false;
        const onExit = () => {
            if (exited)
                return;
            exited = true;
            clearTimeout(timer);
            void waitForPortFree();
        };
        const timer = setTimeout(() => {
            if (gatewayProcess === proc) {
                try {
                    proc.kill('SIGKILL');
                }
                catch { }
                gatewayProcess = null;
            }
            onExit();
        }, Math.max(1000, timeoutMs - 1000));
        proc.once('exit', onExit);
        stopGateway();
    });
}
let gatewayRestartPromise = null;
async function restartGateway() {
    if (gatewayRestartPromise)
        return gatewayRestartPromise;
    gatewayRestartPromise = (async () => {
        console.log(`[${APP_NAME}] Restarting gateway to apply updated config...`);
        await stopGatewayAndWait();
        const targetPort = (await isPortAvailable(gatewayPort)) ? gatewayPort : await findAvailablePort();
        await startGateway(targetPort);
    })().finally(() => {
        gatewayRestartPromise = null;
    });
    return gatewayRestartPromise;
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
            preload: path.join(__dirname, '..', 'preload', 'index.cjs'),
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
    let gatewayLoadRetryCount = 0;
    const MAX_GATEWAY_LOAD_RETRIES = 10;
    let renderCrashRecoveryCount = 0;
    const MAX_RENDER_RECOVERY = 3;
    mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || errorCode === -3)
            return;
        if (validatedURL.startsWith(`http://127.0.0.1:${gatewayPort}`) && gatewayLoadRetryCount < MAX_GATEWAY_LOAD_RETRIES) {
            gatewayLoadRetryCount += 1;
            console.warn(`[${APP_NAME}] Gateway page load failed (${errorCode}: ${errorDescription}), retrying (${gatewayLoadRetryCount}/${MAX_GATEWAY_LOAD_RETRIES})...`);
            setTimeout(() => {
                if (mainWindow && !mainWindow.isDestroyed() && gatewayReady) {
                    mainWindow.loadURL(`http://127.0.0.1:${gatewayPort}/#token=${getToken()}`);
                }
            }, 800);
        }
    });
    mainWindow.webContents.on('render-process-gone', (_event, details) => {
        console.error(`[${APP_NAME}] Renderer process gone: ${details.reason} (exitCode=${details.exitCode})`);
        if (details.reason === 'clean-exit')
            return;
        if (renderCrashRecoveryCount < MAX_RENDER_RECOVERY) {
            renderCrashRecoveryCount += 1;
            setTimeout(() => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    loadAppPage();
                }
            }, 500);
        }
        else {
            dialog.showErrorBox(`${APP_NAME} - 页面异常`, `渲染进程意外退出（${details.reason}），请尝试刷新页面或重启应用。`);
        }
    });
    mainWindow.webContents.on('did-finish-load', () => {
        if (!mainWindow || mainWindow.isDestroyed())
            return;
        const currentUrl = mainWindow.webContents.getURL();
        if (!currentUrl.startsWith(`http://127.0.0.1:${gatewayPort}`))
            return;
        gatewayLoadRetryCount = 0;
        renderCrashRecoveryCount = 0;
        mainWindow.webContents.insertCSS(`
      .chat-sidebar > div {
        flex: 1;
        min-height: 0;
        height: 100%;
        display: flex;
        flex-direction: column;
      }

      /* ── Custom Async Confirm Modal (Replaces native window.confirm) ── */
      #lubanai-confirm-overlay {
        position: fixed;
        inset: 0;
        z-index: 99999;
        display: flex;
        align-items: center;
        justify-content: center;
        background: rgba(0, 0, 0, 0.52);
        backdrop-filter: blur(3px);
        animation: lubanai-fade-in 0.14s ease-out;
      }
      @keyframes lubanai-fade-in {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      .lubanai-confirm-dialog {
        width: min(380px, calc(100vw - 32px));
        background: var(--panel, #1e1e24);
        color: var(--text, #f4f4f5);
        border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
        border-radius: 12px;
        padding: 20px;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
        font-family: inherit;
      }
      .lubanai-confirm-title {
        margin: 0 0 8px 0;
        font-size: 15px;
        font-weight: 600;
        color: var(--text, #f4f4f5);
      }
      .lubanai-confirm-message {
        margin: 0 0 18px 0;
        font-size: 13px;
        line-height: 1.5;
        color: var(--muted, #a1a1aa);
      }
      .lubanai-confirm-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
      }
      .lubanai-confirm-btn {
        padding: 6px 14px;
        border-radius: 7px;
        font-size: 13px;
        font-weight: 500;
        cursor: pointer;
        border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
        background: transparent;
        color: var(--text, #f4f4f5);
        transition: background-color 0.15s ease, border-color 0.15s ease;
      }
      .lubanai-confirm-btn:hover {
        background: rgba(128, 128, 128, 0.14);
      }
      .lubanai-confirm-btn--danger {
        background: #dc2626;
        border-color: #dc2626;
        color: #ffffff;
      }
      .lubanai-confirm-btn--danger:hover {
        background: #b91c1c;
        border-color: #b91c1c;
      }

      /* ── Resizable Left Sidebar & Right Workspace Rail ── */
      .shell--nav-collapsed {
        --shell-nav-width: var(--shell-nav-rail-width) !important;
      }
      .shell--onboarding {
        --shell-nav-width: 0px !important;
      }
      @media (width <= 1100px) {
        .shell,
        .shell--nav-collapsed {
          --shell-nav-width: 0px !important;
        }
        .lubanai-nav-resizer {
          display: none !important;
        }
      }
      .shell--nav-collapsed .lubanai-nav-resizer,
      .shell--onboarding .lubanai-nav-resizer {
        display: none !important;
      }
      .shell.lubanai-resizing-nav,
      .shell.lubanai-resizing-nav .shell-nav {
        transition: none !important;
      }
      .lubanai-nav-resizer {
        position: absolute;
        top: 0;
        right: -3px;
        bottom: 0;
        width: 6px;
        cursor: col-resize;
        z-index: 30;
        touch-action: none;
      }
      .lubanai-nav-resizer::after {
        content: "";
        position: absolute;
        top: 0;
        bottom: 0;
        left: 2px;
        width: 2px;
        background: transparent;
        transition: background-color 0.15s ease;
      }
      .lubanai-nav-resizer:hover::after,
      .lubanai-nav-resizer.lubanai-resizer--active::after {
        background: var(--accent, #3b82f6);
      }

      .chat-workbench:not(.chat-workbench--workspace-collapsed) {
        grid-template-columns: minmax(0, 1fr) var(--lubanai-workspace-width, minmax(230px, 280px));
      }
      .chat-workspace-rail {
        position: relative;
      }
      .chat-workbench--workspace-collapsed .lubanai-workspace-resizer {
        display: none !important;
      }
      @media (width <= 1120px) {
        .lubanai-workspace-resizer {
          display: none !important;
        }
      }
      .lubanai-workspace-resizer {
        position: absolute;
        top: 0;
        left: -3px;
        bottom: 0;
        width: 6px;
        cursor: col-resize;
        z-index: 30;
        touch-action: none;
      }
      .lubanai-workspace-resizer::after {
        content: "";
        position: absolute;
        top: 0;
        bottom: 0;
        left: 2px;
        width: 2px;
        background: transparent;
        transition: background-color 0.15s ease;
      }
      .lubanai-workspace-resizer:hover::after,
      .lubanai-workspace-resizer.lubanai-resizer--active::after {
        background: var(--accent, #3b82f6);
      }
      body.lubanai-col-resizing,
      body.lubanai-col-resizing * {
        cursor: col-resize !important;
        user-select: none !important;
      }
    `).catch(() => { });
        mainWindow.webContents.executeJavaScript(`
      (() => {
        if (window.__lubanaiUiPatchApplied) return;
        window.__lubanaiUiPatchApplied = true;

        // ── 1. Async HTML Confirm Modal for Session / Group Deletion ──
        let bypassConfirm = false;
        const origConfirm = window.confirm.bind(window);

        function focusChatTextarea() {
          const ta = document.querySelector('.agent-chat__composer-combobox textarea:not([disabled]), .chat-compose textarea:not([disabled]), textarea:not([disabled])');
          if (ta && typeof ta.focus === 'function') {
            ta.focus({ preventScroll: true });
          }
        }

        function closeHiddenMenus() {
          const menus = document.querySelectorAll('.sidebar-session-menu');
          if (menus.length > 0) {
            document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
          }
        }

        function showAsyncConfirm({ title, message, confirmText = '确认删除', cancelText = '取消' }) {
          return new Promise((resolve) => {
            const existing = document.getElementById('lubanai-confirm-overlay');
            if (existing) existing.remove();

            const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

            const overlay = document.createElement('div');
            overlay.id = 'lubanai-confirm-overlay';
            overlay.setAttribute('role', 'dialog');
            overlay.setAttribute('aria-modal', 'true');

            const dialog = document.createElement('div');
            dialog.className = 'lubanai-confirm-dialog';

            const titleEl = document.createElement('h3');
            titleEl.className = 'lubanai-confirm-title';
            titleEl.textContent = title;

            const msgEl = document.createElement('p');
            msgEl.className = 'lubanai-confirm-message';
            msgEl.textContent = message;

            const actions = document.createElement('div');
            actions.className = 'lubanai-confirm-actions';

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'lubanai-confirm-btn';
            cancelBtn.textContent = cancelText;

            const confirmBtn = document.createElement('button');
            confirmBtn.type = 'button';
            confirmBtn.className = 'lubanai-confirm-btn lubanai-confirm-btn--danger';
            confirmBtn.textContent = confirmText;

            actions.appendChild(cancelBtn);
            actions.appendChild(confirmBtn);
            dialog.appendChild(titleEl);
            dialog.appendChild(msgEl);
            dialog.appendChild(actions);
            overlay.appendChild(dialog);
            document.body.appendChild(overlay);

            let settled = false;
            const cleanup = (result) => {
              if (settled) return;
              settled = true;
              overlay.remove();
              if (!result) {
                closeHiddenMenus();
              }
              if (prevFocus && prevFocus.isConnected && !prevFocus.closest('.sidebar-session-menu')) {
                prevFocus.focus({ preventScroll: true });
              } else {
                focusChatTextarea();
              }
              resolve(result);
            };

            overlay.__lubanaiCancel = () => cleanup(false);
            cancelBtn.addEventListener('click', () => cleanup(false));
            confirmBtn.addEventListener('click', () => cleanup(true));
            overlay.addEventListener('click', (ev) => {
              if (ev.target === overlay) cleanup(false);
            });

            confirmBtn.focus({ preventScroll: true });
          });
        }

        // Prevent sidebar's capture-phase pointerdown/keydown from closing the menu while modal is open
        document.addEventListener('pointerdown', (e) => {
          const overlay = document.getElementById('lubanai-confirm-overlay');
          if (!overlay) return;
          e.stopImmediatePropagation();
        }, true);

        document.addEventListener('keydown', (e) => {
          const overlay = document.getElementById('lubanai-confirm-overlay');
          if (!overlay) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (typeof overlay.__lubanaiCancel === 'function') {
              overlay.__lubanaiCancel();
            }
          }
        }, true);

        document.addEventListener('click', (e) => {
          if (bypassConfirm) return;
          const target = e.target instanceof Element ? e.target : null;
          if (!target) return;
          const destructiveBtn = target.closest('.sidebar-session-menu__item--destructive');
          if (!destructiveBtn) return;
          if (destructiveBtn.hasAttribute('disabled') || (destructiveBtn instanceof HTMLButtonElement && destructiveBtn.disabled)) {
            return;
          }

          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();

          const menu = destructiveBtn.closest('.sidebar-session-menu');
          if (menu instanceof HTMLElement) {
            menu.style.visibility = 'hidden';
            menu.style.pointerEvents = 'none';
          }

          const isGroupDelete = Boolean(destructiveBtn.closest('.sidebar-session-group-menu'));
          const title = isGroupDelete ? '删除分组' : '删除会话';
          const message = isGroupDelete
            ? '确定要删除该分组吗？分组内的会话将移出该分组。'
            : '确定要删除该会话吗？删除后聊天记录将无法恢复。';

          showAsyncConfirm({ title, message }).then((confirmed) => {
            if (!confirmed) return;
            bypassConfirm = true;
            window.confirm = () => true;
            try {
              if (destructiveBtn instanceof HTMLElement) {
                destructiveBtn.click();
              }
            } finally {
              window.confirm = origConfirm;
              bypassConfirm = false;
              setTimeout(() => {
                const active = document.activeElement;
                if (!active || active === document.body || !active.isConnected) {
                  focusChatTextarea();
                }
              }, 80);
            }
          });
        }, true);

        // ── 2. Resizable Left Sidebar & Right Workspace Rail ──
        const NAV_WIDTH_KEY = 'lubanai:shell-nav-width';
        const WORKSPACE_WIDTH_KEY = 'lubanai:workspace-rail-width';
        const NAV_MIN = 180;
        const NAV_MAX = 420;
        const WS_MIN = 200;
        const WS_MAX = 480;

        function clamp(val, min, max) {
          return Math.min(max, Math.max(min, Math.round(val)));
        }

        function readStoredWidth(key, min, max) {
          try {
            const raw = localStorage.getItem(key);
            if (!raw) return null;
            const num = Number(raw);
            if (!Number.isFinite(num)) return null;
            return clamp(num, min, max);
          } catch {
            return null;
          }
        }

        function saveStoredWidth(key, val) {
          try {
            localStorage.setItem(key, String(val));
          } catch {}
        }

        function ensureNavResizer() {
          const shell = document.querySelector('.shell');
          const shellNav = document.querySelector('.shell-nav');
          if (!(shell instanceof HTMLElement) || !(shellNav instanceof HTMLElement)) return;

          const saved = readStoredWidth(NAV_WIDTH_KEY, NAV_MIN, NAV_MAX);
          if (saved !== null && !shell.classList.contains('lubanai-resizing-nav')) {
            if (shell.style.getPropertyValue('--shell-nav-width') !== saved + 'px') {
              shell.style.setProperty('--shell-nav-width', saved + 'px');
            }
          }

          if (shellNav.querySelector('.lubanai-nav-resizer')) return;

          const handle = document.createElement('div');
          handle.className = 'lubanai-nav-resizer';
          handle.setAttribute('aria-hidden', 'true');
          shellNav.appendChild(handle);

          let dragging = false;
          let startX = 0;
          let startWidth = 0;
          let currentWidth = 0;

          handle.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            if (
              shell.classList.contains('shell--nav-collapsed') ||
              shell.classList.contains('shell--onboarding') ||
              window.innerWidth <= 1100
            ) {
              return;
            }
            e.preventDefault();
            dragging = true;
            startX = e.clientX;
            startWidth = shellNav.getBoundingClientRect().width;
            currentWidth = clamp(startWidth, NAV_MIN, NAV_MAX);
            shell.classList.add('lubanai-resizing-nav');
            handle.classList.add('lubanai-resizer--active');
            document.body.classList.add('lubanai-col-resizing');
            try { handle.setPointerCapture(e.pointerId); } catch {}
          });

          handle.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            currentWidth = clamp(startWidth + (e.clientX - startX), NAV_MIN, NAV_MAX);
            shell.style.setProperty('--shell-nav-width', currentWidth + 'px');
          });

          const stopDrag = (e) => {
            if (!dragging) return;
            dragging = false;
            shell.classList.remove('lubanai-resizing-nav');
            handle.classList.remove('lubanai-resizer--active');
            document.body.classList.remove('lubanai-col-resizing');
            try { handle.releasePointerCapture(e.pointerId); } catch {}
            saveStoredWidth(NAV_WIDTH_KEY, currentWidth);
          };

          handle.addEventListener('pointerup', stopDrag);
          handle.addEventListener('pointercancel', stopDrag);
        }

        function ensureWorkspaceResizer() {
          const workbench = document.querySelector('.chat-workbench');
          const main = workbench?.querySelector('.chat-workbench__main');
          const rail = workbench?.querySelector('.chat-workspace-rail');
          if (
            !(workbench instanceof HTMLElement) ||
            !(main instanceof HTMLElement) ||
            !(rail instanceof HTMLElement)
          ) {
            return;
          }

          const saved = readStoredWidth(WORKSPACE_WIDTH_KEY, WS_MIN, WS_MAX);
          if (saved !== null) {
            if (workbench.style.getPropertyValue('--lubanai-workspace-width') !== saved + 'px') {
              workbench.style.setProperty('--lubanai-workspace-width', saved + 'px');
            }
          }

          if (workbench.classList.contains('chat-workbench--workspace-collapsed')) return;
          if (rail.querySelector('.lubanai-workspace-resizer')) return;

          const handle = document.createElement('div');
          handle.className = 'lubanai-workspace-resizer';
          handle.setAttribute('aria-hidden', 'true');
          rail.appendChild(handle);

          let dragging = false;
          let startX = 0;
          let startWidth = 0;
          let currentWidth = 0;

          handle.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            if (
              workbench.classList.contains('chat-workbench--workspace-collapsed') ||
              window.innerWidth <= 1120
            ) {
              return;
            }
            e.preventDefault();
            dragging = true;
            startX = e.clientX;
            startWidth = rail.getBoundingClientRect().width;
            currentWidth = clamp(startWidth, WS_MIN, WS_MAX);
            handle.classList.add('lubanai-resizer--active');
            document.body.classList.add('lubanai-col-resizing');
            try { handle.setPointerCapture(e.pointerId); } catch {}
          });

          handle.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            currentWidth = clamp(startWidth + (startX - e.clientX), WS_MIN, WS_MAX);
            workbench.style.setProperty('--lubanai-workspace-width', currentWidth + 'px');
          });

          const stopDrag = (e) => {
            if (!dragging) return;
            dragging = false;
            handle.classList.remove('lubanai-resizer--active');
            document.body.classList.remove('lubanai-col-resizing');
            try { handle.releasePointerCapture(e.pointerId); } catch {}
            saveStoredWidth(WORKSPACE_WIDTH_KEY, currentWidth);
          };

          handle.addEventListener('pointerup', stopDrag);
          handle.addEventListener('pointercancel', stopDrag);
        }

        function syncResizers() {
          ensureNavResizer();
          ensureWorkspaceResizer();
        }

        syncResizers();

        let rafScheduled = false;
        const observer = new MutationObserver(() => {
          if (rafScheduled) return;
          rafScheduled = true;
          requestAnimationFrame(() => {
            rafScheduled = false;
            syncResizers();
          });
        });
        observer.observe(document.body || document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class'],
        });
      })();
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
    mainWindow.setTitle(`${APP_NAME} — 模型配置`);
    mainWindow.loadURL(getConfigURL());
}
function loadChannelsPage() {
    if (!mainWindow || !gatewayReady || !configServerPort)
        return;
    mainWindow.setTitle(`${APP_NAME} — 通信渠道配置`);
    mainWindow.loadURL(getChannelsURL());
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
// ── Skill Management & Auto Update Helpers ──
function getManagedSkillsDir() {
    const skillsDir = path.join(configDir, 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });
    return skillsDir;
}
function openSkillsDirectory() {
    shell.openPath(getManagedSkillsDir());
}
function isSafeSkillName(name) {
    if (!name || name === '.' || name === '..')
        return false;
    if (/[\\/:*?"<>|]/.test(name) || /^[a-zA-Z]:/.test(name))
        return false;
    return true;
}
function validateExtractedTree(rootDir) {
    const resolvedRoot = path.resolve(rootDir) + path.sep;
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.isSymbolicLink()) {
                throw new Error(`检测到不安全的符号链接: ${entry.name}`);
            }
            if (entry.name === '..' || /^[a-zA-Z]:/.test(entry.name)) {
                throw new Error(`检测到非法路径名: ${entry.name}`);
            }
            const full = path.resolve(dir, entry.name);
            if (!full.startsWith(resolvedRoot)) {
                throw new Error(`检测到路径穿越: ${entry.name}`);
            }
            if (entry.isDirectory())
                walk(full);
        }
    };
    walk(rootDir);
}
function hasSkillMdInDir(dir) {
    try {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.isFile() && entry.name.toLowerCase() === 'skill.md')
                return true;
            if (entry.isDirectory() && entry.name !== '__MACOSX') {
                const sub = path.join(dir, entry.name);
                if (fs.readdirSync(sub, { withFileTypes: true }).some((e) => e.isFile() && e.name.toLowerCase() === 'skill.md')) {
                    return true;
                }
            }
        }
    }
    catch { }
    return false;
}
function installSkillEntryWithBackup(skillsDir, srcPath, destPath, isDir) {
    const resolvedRoot = path.resolve(skillsDir) + path.sep;
    const resolvedDest = path.resolve(destPath);
    if (!resolvedDest.startsWith(resolvedRoot)) {
        throw new Error(`目标路径越界: ${destPath}`);
    }
    let bakRoot = null;
    const existed = fs.existsSync(resolvedDest);
    if (existed) {
        bakRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lubanai-skillbak-'));
        const bakPath = path.join(bakRoot, path.basename(resolvedDest));
        if (fs.statSync(resolvedDest).isDirectory()) {
            copyDirRecursiveSync(resolvedDest, bakPath);
        }
        else {
            fs.copyFileSync(resolvedDest, bakPath);
        }
    }
    try {
        if (existed)
            fs.rmSync(resolvedDest, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
        if (isDir) {
            copyDirRecursiveSync(srcPath, resolvedDest);
        }
        else {
            fs.copyFileSync(srcPath, resolvedDest);
        }
    }
    catch (err) {
        if (existed && bakRoot) {
            try {
                const bakPath = path.join(bakRoot, path.basename(resolvedDest));
                fs.rmSync(resolvedDest, { recursive: true, force: true });
                if (fs.statSync(bakPath).isDirectory()) {
                    copyDirRecursiveSync(bakPath, resolvedDest);
                }
                else {
                    fs.copyFileSync(bakPath, resolvedDest);
                }
            }
            catch (rbErr) {
                console.error(`[${APP_NAME}] Skill rollback failed:`, rbErr);
            }
        }
        throw err;
    }
    finally {
        if (bakRoot)
            fs.rmSync(bakRoot, { recursive: true, force: true });
    }
}
function copyDirRecursiveSync(src, dest) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const srcPath = path.join(src, entry.name);
        const destPath = path.join(dest, entry.name);
        if (entry.isDirectory()) {
            copyDirRecursiveSync(srcPath, destPath);
        }
        else if (entry.isFile()) {
            fs.copyFileSync(srcPath, destPath);
        }
    }
}
async function extractZipToTemp(zipPath, destDir) {
    fs.mkdirSync(destDir, { recursive: true });
    if (process.platform === 'win32') {
        const safeZip = zipPath.replace(/'/g, "''");
        const safeDest = destDir.replace(/'/g, "''");
        const psCmd = `powershell -NoProfile -NonInteractive -Command "Expand-Archive -LiteralPath '${safeZip}' -DestinationPath '${safeDest}' -Force"`;
        await execAsync(psCmd, 120000);
    }
    else {
        const safeZip = zipPath.replace(/"/g, '\\"');
        const safeDest = destDir.replace(/"/g, '\\"');
        await execAsync(`unzip -oq "${safeZip}" -d "${safeDest}"`, 120000);
    }
}
async function importSkillFiles() {
    const res = await dialog.showOpenDialog(mainWindow, {
        title: '导入 Skill (.zip / .md)',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Skill 文件', extensions: ['zip', 'md'] }],
    });
    if (res.canceled || res.filePaths.length === 0)
        return;
    const skillsDir = getManagedSkillsDir();
    const succeeded = [];
    const skipped = [];
    const failures = [];
    const warnings = [];
    for (const filePath of res.filePaths) {
        const ext = path.extname(filePath).toLowerCase();
        const baseName = path.basename(filePath);
        try {
            if (ext === '.md') {
                let skillFolderName = '';
                if (baseName.toLowerCase() === 'skill.md') {
                    const parentName = path.basename(path.dirname(filePath));
                    if (!isSafeSkillName(parentName)) {
                        skipped.push(`${baseName}: 无法确定父目录技能名，请放入具名文件夹或重命名为 <技能名>.md`);
                        continue;
                    }
                    skillFolderName = parentName;
                    const targetFile = path.join(skillsDir, skillFolderName, 'SKILL.md');
                    if (fs.existsSync(targetFile)) {
                        const ans = await dialog.showMessageBox(mainWindow, {
                            type: 'question',
                            title: 'Skill 已存在',
                            message: `技能 "${skillFolderName}" 的 SKILL.md 已存在`,
                            detail: `目标路径: ${targetFile}\n是否覆盖已有文件？（覆盖前会自动备份）`,
                            buttons: ['覆盖', '跳过'],
                            defaultId: 0,
                            cancelId: 1,
                        });
                        if (ans.response !== 0) {
                            skipped.push(`${baseName} (${skillFolderName}): 用户选择跳过已存在技能`);
                            continue;
                        }
                    }
                }
                else {
                    skillFolderName = path.basename(filePath, path.extname(filePath)).trim();
                    if (!isSafeSkillName(skillFolderName)) {
                        failures.push(`${baseName}: 技能名称包含非法字符`);
                        continue;
                    }
                }
                const targetFile = path.join(skillsDir, skillFolderName, 'SKILL.md');
                installSkillEntryWithBackup(skillsDir, filePath, targetFile, false);
                succeeded.push(`${baseName} -> ${skillFolderName}/SKILL.md`);
            }
            else if (ext === '.zip') {
                const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lubanai-skill-'));
                try {
                    await extractZipToTemp(filePath, tmpDir);
                    validateExtractedTree(tmpDir);
                    const entries = fs.readdirSync(tmpDir, { withFileTypes: true }).filter((e) => e.name !== '__MACOSX');
                    let sourceRoot = tmpDir;
                    if (entries.length === 1 && entries[0].isDirectory()) {
                        const singleDir = path.join(tmpDir, entries[0].name);
                        const inner = fs.readdirSync(singleDir, { withFileTypes: true });
                        const hasDirectSkillMd = inner.some((e) => e.isFile() && e.name.toLowerCase() === 'skill.md');
                        const hasSubDirs = inner.some((e) => e.isDirectory() && e.name !== '__MACOSX');
                        if (!hasDirectSkillMd && hasSubDirs) {
                            sourceRoot = singleDir;
                        }
                    }
                    if (!hasSkillMdInDir(sourceRoot)) {
                        warnings.push(`${baseName}: 未检测到 SKILL.md，已导入但可能无法被自动识别`);
                    }
                    let importedEntries = 0;
                    for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
                        if (entry.name === '__MACOSX' || entry.name === 'openclaw.json' || entry.name === 'data')
                            continue;
                        if (!isSafeSkillName(entry.name)) {
                            throw new Error(`非法条目名称: ${entry.name}`);
                        }
                        const s = path.join(sourceRoot, entry.name);
                        const d = path.join(skillsDir, entry.name);
                        installSkillEntryWithBackup(skillsDir, s, d, entry.isDirectory());
                        importedEntries += 1;
                    }
                    if (importedEntries === 0) {
                        skipped.push(`${baseName}: 压缩包内没有可导入的 Skill 内容`);
                    }
                    else {
                        succeeded.push(`${baseName} (${importedEntries} 项)`);
                    }
                }
                finally {
                    fs.rmSync(tmpDir, { recursive: true, force: true });
                }
            }
            else {
                skipped.push(`${baseName}: 不支持的文件类型`);
            }
        }
        catch (e) {
            failures.push(`${baseName}: ${e?.message || String(e)}`);
        }
    }
    const lines = [
        `目标目录: ${skillsDir}`,
        `成功: ${succeeded.length} | 跳过: ${skipped.length} | 失败: ${failures.length}`,
    ];
    if (succeeded.length > 0)
        lines.push('', '【成功】', ...succeeded);
    if (skipped.length > 0)
        lines.push('', '【跳过】', ...skipped);
    if (warnings.length > 0)
        lines.push('', '【提示】', ...warnings);
    if (failures.length > 0)
        lines.push('', '【失败】', ...failures);
    await dialog.showMessageBox(mainWindow, {
        type: failures.length > 0 && succeeded.length === 0 ? 'error' : (warnings.length > 0 || failures.length > 0 ? 'warning' : 'info'),
        title: '导入 Skill 结果',
        message: failures.length === 0 ? 'Skill 导入完成' : 'Skill 导入存在异常',
        detail: lines.join('\n'),
    });
}
function getCurrentAppVersion() {
    try {
        const resVerPath = path.join(resourcesPath, 'version.json');
        if (fs.existsSync(resVerPath)) {
            const data = JSON.parse(fs.readFileSync(resVerPath, 'utf-8'));
            if (data?.version && String(data.version).trim()) {
                return String(data.version).trim();
            }
        }
    }
    catch { }
    try {
        const pkgPath = path.join(appRoot, 'package.json');
        if (fs.existsSync(pkgPath)) {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
            if (pkg?.version && String(pkg.version).trim())
                return String(pkg.version).trim();
        }
    }
    catch { }
    return app.getVersion() || '0.0.0';
}
function compareSemver(a, b) {
    const pa = a.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
    const pb = b.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i++) {
        const diff = (pa[i] || 0) - (pb[i] || 0);
        if (diff !== 0)
            return diff;
    }
    return 0;
}
function requestWithRedirects(urlStr, redirectsLeft = 5) {
    return new Promise((resolve, reject) => {
        const client = urlStr.startsWith('https:') ? https : http;
        const req = client.get(urlStr, { timeout: 20000 }, (res) => {
            const status = res.statusCode || 0;
            if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
                res.resume();
                const nextUrl = new URL(res.headers.location, urlStr).toString();
                resolve(requestWithRedirects(nextUrl, redirectsLeft - 1));
                return;
            }
            if (status < 200 || status >= 300) {
                res.resume();
                reject(new Error(`HTTP ${status}`));
                return;
            }
            resolve(res);
        });
        req.on('timeout', () => { req.destroy(new Error('请求超时')); });
        req.on('error', reject);
    });
}
async function fetchJson(urlStr) {
    const res = await requestWithRedirects(urlStr);
    return await new Promise((resolve, reject) => {
        let raw = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
            try {
                resolve(JSON.parse(raw));
            }
            catch (e) {
                reject(e);
            }
        });
        res.on('error', reject);
    });
}
async function downloadFile(urlStr, destPath) {
    const res = await requestWithRedirects(urlStr);
    await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(destPath);
        res.pipe(out);
        out.on('finish', () => { out.close(() => resolve()); });
        out.on('error', reject);
        res.on('error', reject);
    });
}
function computeFileSha256(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('data', (d) => hash.update(d));
        stream.on('end', () => resolve(hash.digest('hex')));
        stream.on('error', reject);
    });
}
async function checkForUpdates() {
    if (!UPDATE_MANIFEST_URL || UPDATE_MANIFEST_URL.includes('updates.example.com')) {
        await dialog.showMessageBox(mainWindow, {
            type: 'info',
            title: '检查更新',
            message: '暂未配置正式更新源',
            detail: `当前更新清单仍为示例占位地址：\n${UPDATE_MANIFEST_URL}\n\n请替换为真实的 Cloudflare R2 公开桶地址后再试。`,
        });
        return;
    }
    let manifest;
    try {
        manifest = await fetchJson(UPDATE_MANIFEST_URL);
    }
    catch (e) {
        await dialog.showMessageBox(mainWindow, {
            type: 'warning',
            title: '检查更新',
            message: '无法连接到更新服务器',
            detail: `请检查网络连接或稍后重试。\n(${e?.message || String(e)})`,
        });
        return;
    }
    const currentVersion = getCurrentAppVersion();
    const remoteVersion = String(manifest?.version || '').trim();
    if (!remoteVersion || !manifest?.url) {
        await dialog.showMessageBox(mainWindow, {
            type: 'warning',
            title: '检查更新',
            message: '更新清单格式无效',
            detail: '未获取到有效的版本号或补丁包下载地址。',
        });
        return;
    }
    if (compareSemver(remoteVersion, currentVersion) <= 0) {
        await dialog.showMessageBox(mainWindow, {
            type: 'info',
            title: '检查更新',
            message: '当前已是最新版本',
            detail: `当前版本: v${currentVersion}`,
        });
        return;
    }
    const choice = await dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: '发现新版本',
        message: `发现新版本 v${remoteVersion}（当前 v${currentVersion}）`,
        detail: manifest.notes ? `更新说明：\n${manifest.notes}` : '包含功能优化与问题修复。',
        buttons: ['立即更新', '取消'],
        defaultId: 0,
        cancelId: 1,
    });
    if (choice.response !== 0)
        return;
    const tmpZip = path.join(os.tmpdir(), `lubanai-update-${Date.now()}.zip`);
    const extractDir = path.join(os.tmpdir(), `lubanai-extract-${Date.now()}`);
    const backupDir = path.join(os.tmpdir(), `lubanai-backup-${Date.now()}`);
    let backedUp = false;
    try {
        await downloadFile(manifest.url, tmpZip);
        if (manifest.sha256 && String(manifest.sha256).trim()) {
            const actualSha = (await computeFileSha256(tmpZip)).toLowerCase();
            const expectedSha = String(manifest.sha256).trim().toLowerCase();
            if (actualSha !== expectedSha) {
                throw new Error(`SHA256 校验失败（期望 ${expectedSha}，实际 ${actualSha}）`);
            }
        }
        await extractZipToTemp(tmpZip, extractDir);
        // Unwrap single top-level directory if present
        let patchRoot = extractDir;
        const topEntries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((e) => e.name !== '__MACOSX');
        if (topEntries.length === 1 && topEntries[0].isDirectory()) {
            const candidate = path.join(extractDir, topEntries[0].name);
            if (fs.existsSync(path.join(candidate, 'dist')) ||
                fs.existsSync(path.join(candidate, 'resources')) ||
                fs.existsSync(path.join(candidate, 'scripts'))) {
                patchRoot = candidate;
            }
        }
        // Backup current dist/ and resources/
        fs.mkdirSync(backupDir, { recursive: true });
        for (const dirName of ['dist', 'resources']) {
            const srcDir = path.join(appRoot, dirName);
            if (fs.existsSync(srcDir)) {
                copyDirRecursiveSync(srcDir, path.join(backupDir, dirName));
            }
        }
        backedUp = true;
        // Whitelist overwrite ONLY: dist/, resources/, scripts/patch-openclaw.js
        for (const dirName of ['dist', 'resources']) {
            const patchDir = path.join(patchRoot, dirName);
            if (fs.existsSync(patchDir)) {
                copyDirRecursiveSync(patchDir, path.join(appRoot, dirName));
            }
        }
        const patchScriptSrc = path.join(patchRoot, 'scripts', 'patch-openclaw.js');
        if (fs.existsSync(patchScriptSrc)) {
            const scriptsDestDir = path.join(appRoot, 'scripts');
            fs.mkdirSync(scriptsDestDir, { recursive: true });
            fs.copyFileSync(patchScriptSrc, path.join(scriptsDestDir, 'patch-openclaw.js'));
        }
        // Safely sync version field in appRoot/package.json without touching other fields or user data
        try {
            const pkgPath = path.join(appRoot, 'package.json');
            if (fs.existsSync(pkgPath)) {
                const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
                if (pkg && typeof pkg === 'object') {
                    pkg.version = remoteVersion;
                    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf-8');
                }
            }
        }
        catch (pkgErr) {
            console.warn(`[${APP_NAME}] Failed to update package.json version:`, pkgErr);
        }
        // Silently run patch-openclaw.js in background
        try {
            await execAsync('node scripts/patch-openclaw.js', 60000);
        }
        catch (patchErr) {
            console.warn(`[${APP_NAME}] Post-update patch-openclaw.js warning:`, patchErr);
        }
        await dialog.showMessageBox(mainWindow, {
            type: 'info',
            title: '更新完成',
            message: '更新完成，点击确定重启生效',
            buttons: ['确定'],
        });
        try {
            stopGateway();
        }
        catch { }
        app.relaunch();
        app.exit(0);
    }
    catch (err) {
        if (backedUp) {
            try {
                for (const dirName of ['dist', 'resources']) {
                    const bDir = path.join(backupDir, dirName);
                    if (fs.existsSync(bDir)) {
                        copyDirRecursiveSync(bDir, path.join(appRoot, dirName));
                    }
                }
            }
            catch (rbErr) {
                console.error(`[${APP_NAME}] Rollback failed:`, rbErr);
            }
        }
        await dialog.showMessageBox(mainWindow, {
            type: 'error',
            title: '更新失败',
            message: '更新过程中发生错误，已自动回滚至原版本',
            detail: err?.message || String(err),
        });
    }
    finally {
        fs.rmSync(tmpZip, { force: true });
        fs.rmSync(extractDir, { recursive: true, force: true });
        fs.rmSync(backupDir, { recursive: true, force: true });
    }
}
function returnToMainDashboard() {
    showMainWindow();
    if (!mainWindow || !gatewayReady)
        return;
    const currentUrl = mainWindow.webContents.getURL();
    if (!currentUrl.startsWith(`http://127.0.0.1:${gatewayPort}`)) {
        loadAppPage();
    }
}
// ── Menu ──
function createMenu() {
    const template = [
        {
            label: APP_NAME,
            submenu: [
                { label: '返回主界面', click: () => returnToMainDashboard() },
                { type: 'separator' },
                { label: '模型配置', accelerator: 'CmdOrCtrl+,', click: () => loadConfigPage() },
                { label: '通信渠道配置', accelerator: 'CmdOrCtrl+Shift+C', click: () => loadChannelsPage() },
                { type: 'separator' },
                { label: '导入 Skill (.zip / .md)...', click: () => { void importSkillFiles(); } },
                { label: '打开 Skills 目录', click: () => openSkillsDirectory() },
                { type: 'separator' },
                { label: '检查更新...', click: () => { void checkForUpdates(); } },
                { type: 'separator' },
                { label: '退出', role: 'quit' },
            ],
        },
        {
            label: '工具',
            submenu: [
                { label: '撤销', role: 'undo' },
                { label: '重做', role: 'redo' },
                { type: 'separator' },
                { label: '剪切', role: 'cut' },
                { label: '复制', role: 'copy' },
                { label: '粘贴', role: 'paste' },
                { label: '全选', role: 'selectAll' },
                { type: 'separator' },
                { label: '刷新页面', role: 'reload' },
                { label: '强制刷新', role: 'forceReload' },
                { label: '开发者工具', role: 'toggleDevTools' },
                { type: 'separator' },
                { label: '实际大小', role: 'resetZoom' },
                { label: '放大', role: 'zoomIn' },
                { label: '缩小', role: 'zoomOut' },
                { type: 'separator' },
                { label: '全屏', role: 'togglefullscreen' },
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
    app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
        console.log(`[${APP_NAME}] starting...`);
        ensureConfig();
        ensureConfigStructure();
        ensureWorkspaceGitIdentity();
        cleanupOpenClawState();
        createMenu();
        setupIPC();
        createWindow();
        createTray();
        await startConfigServer();
        try {
            const port = await findAvailablePort();
            await startGateway(port);
            ensureWorkspaceGitIdentity();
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