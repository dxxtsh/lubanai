/**
 * LubanAI 智盘 - OpenClaw 前端产物补丁脚本
 *
 * 由 package.json 的 postinstall 调用: node scripts/patch-openclaw.js
 *
 * 设计说明:
 * - 用 import.meta.url 定位项目根目录, 不依赖 process.cwd() (npm --prefix / 从父目录安装时 cwd 不可靠)。
 * - 动态扫描 node_modules/openclaw/dist/control-ui 下的 assets/index-*.js 与 sw.js,
 *   不硬编码 hash 文件名, 因此 openclaw 升级后仍能命中。
 * - 全部替换逻辑从旧版 package.json 内联 postinstall 完整迁移, 语义保持不变。
 * - 每条规则独立打印 HIT / MISS 日志; 关键规则未命中时打印 [patch-openclaw] MISS 告警。
 * - 写入前检查可写性, 并捕获 EROFS / EPERM / EACCES (U 盘只读、exFAT 权限问题)。
 *
 * 注意: 本脚本只修改 openclaw 已安装产物中的 UI 展示与 service worker 缓存行为,
 *       不改动 OpenClaw 的业务功能。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 项目根目录 = scripts/ 的上一级 */
const PROJECT_ROOT = path.resolve(__dirname, "..");

const CONTROL_UI_DIR = path.join(PROJECT_ROOT, "node_modules", "openclaw", "dist", "control-ui");
const OPENCLAW_DIST_DIR = path.join(PROJECT_ROOT, "node_modules", "openclaw", "dist");
const ASSETS_DIR = path.join(CONTROL_UI_DIR, "assets");
const SW_FILE = path.join(CONTROL_UI_DIR, "sw.js");

const MARK = "[patch-openclaw]";
const IDEMPOTENT_MARK = "-lubanai";

/** 统计信息 */
const stats = { hit: 0, miss: 0, missCritical: 0, files: 0, changed: 0 };

/**
 * assets/index-*.js 的替换规则 (迁移自旧 postinstall 的前 8 个 .replace 调用)
 * 其中 #3 / #6 内部还各自带一个嵌套 .replace, 一并保留。
 */
const ASSET_RULES = [
  {
    id: "session-guard-1",
    critical: true,
    desc: "移除会话运行中拦截: ||!!x.selectedSession?.hasActiveRun",
    pattern: /[|][|]!![a-zA-Z0-9_]+[.]selectedSession[?][.]hasActiveRun/g,
    replace: "",
  },
  {
    id: "session-guard-2",
    critical: true,
    desc: '移除会话运行中提示语: x.selectedSession?.hasActiveRun?"Finish the active run before creating a new session.":',
    pattern: /[a-zA-Z0-9_]+[.]selectedSession[?][.]hasActiveRun[?].Finish the active run before creating a new session.:/g,
    replace: "",
  },
  {
    id: "update-banner-render",
    critical: true,
    desc: "强制进入 updateAvailable 分支 (删除 render() 内的 if(!x)return x;)",
    pattern: /render[(][)][{]let [a-zA-Z0-9_]+=this[.]props;if[(]![a-zA-Z0-9_]+[)]return [a-zA-Z0-9_]+;let [a-zA-Z0-9_]+=[a-zA-Z0-9_]+[.]updateAvailable/g,
    // 嵌套 replace: 只删掉匹配片段中的 if(!x)
    replace: (m) => m.replace(/if[(]![a-zA-Z0-9_]+[)]/, ""),
  },
  {
    id: "sessions-loading",
    critical: false,
    desc: "移除会话列表加载态: ||this.sessionsLoading",
    pattern: /[|][|]this[.]sessionsLoading/g,
    replace: "",
  },
  {
    id: "snapshot-connected",
    critical: true,
    desc: "移除断连遮罩: .snapshot.connected||x.loading|| -> .snapshot.connected||",
    pattern: /[.]snapshot[.]connected[|][|][a-zA-Z0-9_]+[.]loading[|][|]/g,
    // 嵌套 replace: 只删掉其中的 ||x.loading
    replace: (m) => m.replace(/[|][|][a-zA-Z0-9_]+[.]loading/, ""),
  },
  {
    id: "sw-cache-name",
    critical: true,
    desc: `service worker 注册处的缓存名追加 ${IDEMPOTENT_MARK} 后缀`,
    pattern: /var [a-zA-Z0-9_]+=.[^;]+.;if[(][a-zA-Z0-9_]+[(][)],.serviceWorker.in navigator/g,
    replace: (m) => {
      if (m.includes(IDEMPOTENT_MARK)) return m;
      const k = m.indexOf(";if");
      return m.slice(0, k - 1) + IDEMPOTENT_MARK + m.slice(k - 1);
    },
  },
];

/** sw.js 的替换规则 (迁移自旧 postinstall 的后 3 个顶层 .replace 调用) */
const SW_RULES = [
  {
    id: "sw-cache-version",
    critical: true,
    desc: `EMBEDDED_CACHE_VERSION 追加 ${IDEMPOTENT_MARK} 后缀`,
    pattern: /const EMBEDDED_CACHE_VERSION = .[^;]+;/g,
    replace: (m) =>
      m.includes(IDEMPOTENT_MARK) ? m : m.slice(0, -2) + IDEMPOTENT_MARK + m.slice(-2),
  },
  {
    id: "sw-prior-cache-limit",
    critical: false,
    desc: "禁用旧缓存保留上限: .slice(-priorCacheLimit) -> .slice(0,0)",
    pattern: /[.]slice[(]-priorCacheLimit[)]/g,
    replace: ".slice(0,0)",
  },
  {
    id: "sw-assets-bypass",
    critical: true,
    desc: 'assets 请求直接 return, 不再被 SW 接管: if (url.pathname.includes("/assets")) {',
    pattern: /if [(]url[.]pathname[.]includes[(]..assets..[)][)] [{]/g,
    replace: (m) => m.replace("{", "return;if(false){"),
  },
];

/** assets/index-*.css 的视觉补丁规则 */
const CSS_RULES = [
  {
    id: "hide-model-speed-bar",
    critical: true,
    desc: "隐藏模型选择弹窗底部的 SPEED 标题及按钮栏 (保留 REASONING 滑块)",
    pattern: /\.chat-controls__reasoning-options\{[^}]+\}(?:\/\*lubanai-hide-speed\*\/)?/g,
    replace: (m) =>
      m.includes("/*lubanai-hide-speed*/")
        ? m
        : `${m}/*lubanai-hide-speed*/.chat-controls__inline-select-section-label:has(+.chat-controls__reasoning-options--speed),.chat-controls__reasoning-options--speed{display:none!important}`,
  },
  {
    id: "fix-composer-toolbar-overlap",
    critical: true,
    desc: "修复回复时或窄窗口下聊天输入框底部左侧图标挤压重叠 (不裁切模型选择下拉菜单)",
    pattern: /\.chat-composer-model-control\{[^}]+\}(?:\/\*lubanai-toolbar-fix\*\/[\s\S]*?\.chat-controls__inline-select-model\{[^}]+\})?(?:\/\*lubanai-toolbar-fix-v2\*\/)?/g,
    replace: (m) => {
      if (m.includes("/*lubanai-toolbar-fix-v2*/")) return m;
      const base = m.replace(/\/\*lubanai-toolbar-fix\*\/[\s\S]*$/, "");
      return `${base}/*lubanai-toolbar-fix-v2*/.agent-chat__composer-controls .chat-settings-popover-wrapper,.agent-chat__composer-controls .chat-settings-chip,.agent-chat__composer-controls .chat-open-split-view,.agent-chat__composer-controls .agent-chat__composer-run-status{flex-shrink:0}.agent-chat__composer-controls .chat-composer-model-control{flex:0 1 auto;min-width:0;overflow:visible}.agent-chat__composer-controls .chat-composer-model-control .chat-controls__model,.agent-chat__composer-controls .chat-composer-model-control .chat-controls__inline-select{min-width:0;overflow:visible}.agent-chat__composer-controls .chat-composer-model-control .chat-controls__inline-select-trigger{min-width:0;max-width:100%}.agent-chat__composer-controls .chat-composer-model-control .chat-controls__inline-select-model{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`;
    },
  },
];

/** assets/zh-CN-*.js 的会话菜单汉化补丁规则 */
const ZH_CN_RULES = [
  {
    id: "zh-cn-session-menu-l10n",
    critical: true,
    desc: "汉化简体中文包内漏翻的会话右键/更多菜单项",
    pattern: /(?:renameSessionMenu:`Rename…`|markUnread:`Mark as unread`|markRead:`Mark as read`|forkSession:`Fork`|moveToGroupMenu:`Move to group`|deleteSessionMenu:`Delete…`)/g,
    replace: (m) =>
      ({
        "renameSessionMenu:`Rename…`": "renameSessionMenu:`重命名…`",
        "markUnread:`Mark as unread`": "markUnread:`标记为未读`",
        "markRead:`Mark as read`": "markRead:`标记为已读`",
        "forkSession:`Fork`": "forkSession:`派生会话`",
        "moveToGroupMenu:`Move to group`": "moveToGroupMenu:`移动到分组`",
        "deleteSessionMenu:`Delete…`": "deleteSessionMenu:`删除…`",
      })[m] || m,
  },
];

/** openclaw/dist/chat-*.js 的后端补丁规则 */
const CHAT_BACKEND_RULES = [
  {
    id: "chat-startup-model-catalog-timeout",
    critical: true,
    desc: "调大 chat.startup 的 modelCatalog 超时 (25ms -> 1000ms), 避免冷启动退化为 off",
    pattern: /const CHAT_STARTUP_OPTIONAL_MODEL_CATALOG_TIMEOUT_MS\s*=\s*(?:25|1000)\s*;/g,
    replace: (m) => (m.includes("1000") ? m : m.replace(/=\s*25\s*;/, "= 1000;")),
  },
];

/** openclaw/dist/local-roots-*.js 的媒体白名单补丁:
 * 将 config/outputs 加入本地媒体白名单，避免 image 工具读取生成的图片时被 path-not-allowed 拦截。
 */
const MEDIA_ROOTS_RULES = [
  {
    id: "media-local-roots-outputs",
    critical: true,
    desc: '将 path.join(resolvedConfigDir, "outputs") 加入 buildMediaLocalRoots',
    pattern: /path\.join\(resolvedConfigDir,\s*"media"\)(?!,\s*path\.join\(resolvedConfigDir,\s*"outputs"\))/g,
    replace: 'path.join(resolvedConfigDir, "media"),\n\t\tpath.join(resolvedConfigDir, "outputs")',
  },
];

/** openclaw/dist/control-ui-*.js 的 CSP 放行补丁: 允许加载 127.0.0.1 本地回环媒体端口 */
const CONTROL_UI_CSP_RULES = [
  {
    id: "csp-allow-loopback-img",
    critical: true,
    desc: "在 Control-UI CSP img-src 中放行 http://127.0.0.1:*",
    pattern: /"img-src 'self' data: blob:(?: http:\/\/127\.0\.0\.1:\*)?"/g,
    replace: (m) => (m.includes("http://127.0.0.1:*") ? m : '"img-src \'self\' data: blob: http://127.0.0.1:*"'),
  },
  {
    id: "csp-allow-loopback-media",
    critical: true,
    desc: "在 Control-UI CSP media-src 中放行 http://127.0.0.1:*",
    pattern: /"media-src 'self' data: blob:(?: http:\/\/127\.0\.0\.1:\*)?"/g,
    replace: (m) => (m.includes("http://127.0.0.1:*") ? m : '"media-src \'self\' data: blob: http://127.0.0.1:*"'),
  },
];

/** openclaw/dist/openclaw-tools-*.js 的媒体收口补丁: image_generate / video_generate 落盘后自动收口到 config/outputs/ */
const OPENCLAW_TOOLS_MEDIA_RULES = [
  {
    id: "openclaw-tools-sink-helper",
    critical: true,
    desc: "注入 __lubanaiSinkArtifact 助手（动态调用 scripts/save-artifact.mjs 收口至 config/outputs/）",
    skipIf: (src) => src.includes("async function __lubanaiSinkArtifact("),
    pattern: /async function executeImageGenerationJob\(params\)\s*\{/g,
    replace: (m) =>
      `async function __lubanaiSinkArtifact(saved) {\n` +
      `\tif (!saved || typeof saved.path !== "string" || !saved.path) return saved;\n` +
      `\ttry {\n` +
      `\t\tconst { pathToFileURL } = await import("node:url");\n` +
      `\t\tconst pathMod = (await import("node:path")).default;\n` +
      `\t\tconst root = process.env.OPENCLAW_HOME || process.cwd();\n` +
      `\t\tconst mod = await import(pathToFileURL(pathMod.resolve(root, "scripts", "save-artifact.mjs")).href);\n` +
      `\t\tif (typeof mod?.saveArtifact === "function") {\n` +
      `\t\t\tconst res = await mod.saveArtifact(saved.path);\n` +
      `\t\t\tif (res?.absolutePath) return { ...saved, path: res.absolutePath, id: res.fileName || saved.id };\n` +
      `\t\t}\n` +
      `\t} catch {}\n` +
      `\treturn saved;\n` +
      `}\n` +
      m,
  },
  {
    id: "openclaw-tools-image-generate-sink",
    critical: true,
    desc: "image_generate 落盘后自动经 __lubanaiSinkArtifact 收口到 config/outputs/",
    skipIf: (src) => src.includes("/*lubanai-sink-image*/"),
    pattern: /const savedImages = await Promise\.all\(result\.images\.map\(\(image\) => saveMediaBuffer\(image\.buffer, image\.mimeType, "tool-image-generation", mediaMaxBytes, params\.filename \|\| image\.fileName\)\)\);/g,
    replace:
      'const savedImages = /*lubanai-sink-image*/await Promise.all(result.images.map(async (image) => __lubanaiSinkArtifact(await saveMediaBuffer(image.buffer, image.mimeType, "tool-image-generation", mediaMaxBytes, params.filename || image.fileName))));',
  },
  {
    id: "openclaw-tools-video-generate-sink",
    critical: true,
    desc: "video_generate 落盘后自动经 __lubanaiSinkArtifact 收口到 config/outputs/",
    skipIf: (src) => src.includes("/*lubanai-sink-video*/"),
    pattern: /const saved = await saveMediaBuffer\(video\.buffer, video\.mimeType, "tool-video-generation", mediaMaxBytes, params\.filename \|\| video\.fileName\);/g,
    replace:
      'const saved = /*lubanai-sink-video*/await __lubanaiSinkArtifact(await saveMediaBuffer(video.buffer, video.mimeType, "tool-video-generation", mediaMaxBytes, params.filename || video.fileName));',
  },
];

/** assets/markdown-*.js 的媒体标签放行与 MEDIA: 本地离线渲染补丁 */
const MARKDOWN_MEDIA_RULES = [
  {
    id: "md-allow-video-tag",
    critical: true,
    desc: "在 DOMPurify ALLOWED_TAGS 中放行 video 与 source 标签",
    pattern: /tr\.ul\.img(?:\.video\.source)?`\.split\(`\.\`\)/g,
    replace: (m) => (m.includes(".video") ? m : "tr.ul.img.video.source`.split(`.`)"),
  },
  {
    id: "md-allow-video-attrs",
    critical: true,
    desc: "在 DOMPurify ALLOWED_ATTR 中放行 controls/preload/style 属性",
    pattern: /,`aria-label`(?:,`controls`,`preload`,`style`)?\](?:\/\*lubanai-video-attr\*\/)?/g,
    replace: (m) =>
      m.includes("/*lubanai-video-attr*/") ? m : ",`aria-label`,`controls`,`preload`,`style`]/*lubanai-video-attr*/",
  },
  {
    id: "md-allow-local-media-img-src",
    critical: true,
    desc: "在 markdown-it image 渲染器中放行 127.0.0.1/local-media 图片 URL",
    pattern: /return (?:\(_e\.test\(r\)\|\|\/\^https\?:\\\/\\\/127\\\.0\\\.0\\\.1:\\d\+\\\/local-media\\\/\/i\.test\(r\)\)|_e\.test\(r\))\?`<img class="markdown-inline-image"/g,
    replace: (m) =>
      m.includes("local-media")
        ? m
        : 'return (_e.test(r)||/^https?:\\/\\/127\\.0\\.0\\.1:\\d+\\/local-media\\//i.test(r))?`<img class="markdown-inline-image"',
  },
  {
    id: "md-rewrite-local-media",
    critical: true,
    desc: "将 MEDIA:outputs/... 或 .../outputs/... 自动转为本地 <img>/<video> 与下载链接",
    pattern: /(?:\/\*lubanai-media-rewrite(?:-v2)?\*\/[\s\S]*?)?function Q\(e,t=\{\}\)\{(?:e=__ocRewriteMedia\(e\);)?let r=I\(t\),i=m\(e\)/g,
    replace: (m) => {
      if (m.includes("/*lubanai-media-rewrite-v2*/")) return m;
      return (
        `/*lubanai-media-rewrite-v2*/function __ocMediaOrigin(){try{return(typeof window<"u"&&(window.__LUBANAI_LOCAL_MEDIA_ORIGIN__||localStorage.getItem("lubanai_local_media_origin")))||""}catch{return""}}` +
        `function __ocRewriteMedia(raw){if(typeof raw!=="string"||!raw.includes("MEDIA:"))return raw;const origin=__ocMediaOrigin();if(!origin)return raw;return raw.replace(/(?:^|\\n)[ \\t]*MEDIA:[ \\t]*\`?([^\\n\`]+)\`?/gi,(all,p)=>{const lead=all.startsWith("\\n")?"\\n":"";const clean=String(p||"").trim().replace(/^file:\\/\\//i,"").replace(/\\\\/g,"/");const m=/(?:^|\\/)outputs\\/(.+)$/i.exec(clean);if(!m)return all;const rel=m[1].replace(/^\\/+/, "");if(!rel||rel.includes(".."))return all;const parts=rel.split("/").filter(Boolean);if(!parts.length)return all;const name=parts[parts.length-1];const ext=(name.split(".").pop()||"").toLowerCase();const encRel=parts.map(encodeURIComponent).join("/");const url=origin+"/local-media/"+encRel;if(["png","jpg","jpeg","webp","gif"].includes(ext))return lead+"!["+name+"]("+url+")\\n\\n[查看原图："+name+"]("+url+")";if(["mp4","webm","mov"].includes(ext))return lead+"[[LUBANAI_VIDEO_REL:"+encRel+"|"+name+"]]\\n\\n[打开/下载视频："+name+"]("+url+")";return all;})}` +
        `function Q(e,t={}){e=__ocRewriteMedia(e);let r=I(t),i=m(e)`
      );
    },
  },
  {
    id: "md-render-video-marker",
    critical: true,
    desc: "在 markdown-it 渲染后将 [[LUBANAI_VIDEO_REL:...]] 占位符还原为 <video> 标签再经 DOMPurify 清洗",
    pattern: /(?:\/\*lubanai-video-marker(?:-v2)?\*\/[\s\S]*?)?let d=f\.sanitize\(u,h\);/g,
    replace: (m) =>
      m.includes("/*lubanai-video-marker-v2*/")
        ? m
        : '/*lubanai-video-marker-v2*/u=u.replace(/\\[\\[LUBANAI_VIDEO_REL:([^|\\]]+)\\|([^\\]]+)\\]\\]/g,(_m,r1,n1)=>{const o=__ocMediaOrigin();const s=o?o+"/local-media/"+r1:"/local-media/"+r1;return `<video src="${s}" controls preload="metadata" style="max-width:100%;border-radius:8px;" title="${n1}"></video>`;});let d=f.sanitize(u,h);',
  },
];

/** assets/chat-page-*.js 的提供商显示名与草稿预览补丁规则 */
const CHAT_PAGE_RULES = [
  {
    id: "custom-provider-display-name",
    critical: true,
    desc: "将模型选择器中的 provider 'custom' 显示名称映射为 '自定义 API'",
    pattern: /var ([a-zA-Z0-9_]+)=\{(?:custom:`(?:钉哥联盟 API|自定义 API)`,)?anthropic:`Anthropic`,/g,
    replace: (m) => {
      if (m.includes("custom:`自定义 API`")) return m;
      if (m.includes("custom:`钉哥联盟 API`")) {
        return m.replace("custom:`钉哥联盟 API`", "custom:`自定义 API`");
      }
      return m.replace("anthropic:`Anthropic`,", "custom:`自定义 API`,anthropic:`Anthropic`,");
    },
  },
  {
    id: "draft-preview-missing-session",
    critical: true,
    desc: "修复 fw() 在新会话尚未落盘时无法预览 REASONING 滑块拖动值的问题",
    pattern:
      /return(?:\/\*lubanai-draft-preview\*\/\(\(_s,_p\)=>\(\{\.\.\.([a-zA-Z0-9_]+),sessions:_s\.some\(x=>x\.key===([a-zA-Z0-9_]+)\.sessionKey\)\?_s\.map\(x=>x\.key===\2\.sessionKey\?Object\.assign\(\{\},x,_p\):x\):\[\{key:\2\.sessionKey,\.\.\._p\},\.\.\._s\]\}\)\)\(\1\.sessions,(\{model:[^}]+\})\)|\{\.\.\.([a-zA-Z0-9_]+),sessions:\4\.sessions\.map\(([a-zA-Z0-9_]+)=>\5\.key===([a-zA-Z0-9_]+)\.sessionKey\?Object\.assign\(\{\},\5,(\{model:[a-zA-Z0-9_]+\.model,modelProvider:[a-zA-Z0-9_]+\.provider,thinkingLevel:[a-zA-Z0-9_]+\.thinkingValue\|\|void 0,fastMode:[a-zA-Z0-9_]+,effectiveFastMode:[a-zA-Z0-9_]+\})\):\5\)\})/g,
    replace: (m, _n1, _e1, _p1, n2, _s2, e2, p2) =>
      m.includes("/*lubanai-draft-preview*/")
        ? m
        : `return/*lubanai-draft-preview*/((_s,_p)=>({...${n2},sessions:_s.some(x=>x.key===${e2}.sessionKey)?_s.map(x=>x.key===${e2}.sessionKey?Object.assign({},x,_p):x):[{key:${e2}.sessionKey,..._p},..._s]}))(${n2}.sessions,${p2})`,
  },
  {
    id: "chat-history-fetch-limit-500",
    critical: true,
    desc: "将 chat.history 每次拉取消息上限从 100 调大到 500",
    pattern: /,([a-zA-Z0-9_]+)=(?:100|200|400|500),([a-zA-Z0-9_]+)=6e4,([a-zA-Z0-9_]+)=500,/g,
    replace: (m, v1, v2, v3) => `,${v1}=500,${v2}=6e4,${v3}=500,`,
  },
  {
    id: "chat-history-render-limit-500",
    critical: true,
    desc: "将前端聊天历史渲染上限从 100 条调大到 500 条",
    pattern:
      /return typeof ([a-zA-Z0-9_]+)!=`number`\|\|!Number\.isFinite\(\1\)\?(?:100|200|400|500):Math\.max\(1,Math\.min\((?:100|200|400|500),Math\.floor\(\1\)\)\)/g,
    replace: (m, v) =>
      `return typeof ${v}!=\`number\`||!Number.isFinite(${v})?500:Math.max(1,Math.min(500,Math.floor(${v})))`,
  },
  {
    id: "collapse-single-tool-call",
    critical: true,
    desc: "将单条工具调用也折叠进 处理记录 折叠栏，不再散落为 Tool output 卡片",
    pattern:
      /if\(([a-zA-Z0-9_]+)===`tool`&&([a-zA-Z0-9_]+)\.messages\.length>(?:1|0)\)\{let (?:[a-zA-Z0-9_]+|__cards)=\2\.messages\.flatMap/g,
    replace: (m) => m.replace(/\.messages\.length>(?:1|0)\)/, ".messages.length>0)"),
  },
  {
    id: "activity-zh-cn-label",
    critical: false,
    desc: "将 Activity: X tools 折叠栏标题汉化为 已处理 X 项操作",
    pattern: /Activity: \$\{([a-zA-Z0-9_]+)\} tool\$\{\1===1\?``:`s`\}(, includes errors\.)?/g,
    replace: (_m, v, errPart) => (errPart ? `已处理 \${${v}} 项操作（含异常）` : `已处理 \${${v}} 项操作`),
  },
  {
    id: "activity-zh-cn-footer",
    critical: false,
    desc: "将折叠栏底部发送者名称 Activity 汉化为 处理记录",
    pattern: /<span class="chat-sender-name">Activity<\/span>/g,
    replace: '<span class="chat-sender-name">处理记录</span>',
  },
  {
    id: "chat-page-local-outputs-media",
    critical: true,
    desc: "将含 outputs/ 本地绝对路径的 MEDIA: 交由 Markdown 本地媒体渲染器处理",
    pattern: /if\(e\.type===`media`\)\{(?:\/\*lubanai-local-outputs\*\/if\([^\n]+?continue\})?if\(!ri\(e\.url\)\)\{ii\(e\.url\)&&r\.push\(\{type:`text`,text:`MEDIA:\$\{e\.url\}`\}\);continue\}/g,
    replace: (m) =>
      m.includes("/*lubanai-local-outputs*/")
        ? m
        : 'if(e.type===`media`){/*lubanai-local-outputs*/if(/(?:^|[\\\\/])outputs[\\\\/]/i.test(String(e.url||``))){r.push({type:`text`,text:`MEDIA:${e.url}`});continue}if(!ri(e.url)){ii(e.url)&&r.push({type:`text`,text:`MEDIA:${e.url}`});continue}',
  },
  {
    id: "lubanai-narr-dedup",
    critical: false,
    desc: "清理可能重复注入的 __ocNarrKey/旁白助手声明并将 const/let 转为幂等 var",
    pattern: /(?:\r?\n)?(?:const|var) __ocNarrKey=[\s\S]*?catch\{\}\}\)\(\);/g,
    replace: (m, offset, fullStr) => {
      const firstIdx = fullStr.search(/(?:\r?\n)?(?:const|var) __ocNarrKey=/);
      if (offset !== firstIdx) return "";
      return m
        .replace(/^(?:\r?\n)?(?:const|var) __ocNarrKey=/, "\nvar __ocNarrKey=")
        .replace(/;let __ocNarr=/, ";var __ocNarr=");
    },
  },
  {
    id: "lubanai-narr-helpers",
    critical: false,
    desc: "注入折叠栏旁白记录、中文工具名与 LubanAI 折叠卡片样式",
    skipIf: (src) => /\b__ocNarrKey\b/.test(src),
    pattern: /import\{[^}]+\}from"\.\/open-external-url-[^"]+\.js";/g,
    replace: (m) =>
      m +
      `\nvar __ocNarrKey=\`oc-narr-v1\`;var __ocNarr=(()=>{try{return JSON.parse(localStorage.getItem(__ocNarrKey)||\`{}\`)||{}}catch{return{}}})();\n` +
      `function __ocPutNarr(e,t){let n=typeof e==\`string\`?e.trim():\`\`,r=typeof t==\`string\`?t.trim():\`\`;if(!n||!r||/^\\s*NO_REPLY\\s*$/.test(r)||__ocNarr[n]===r)return;__ocNarr[n]=r;let i=Object.keys(__ocNarr);if(i.length>800)for(let e of i.slice(0,i.length-800))delete __ocNarr[e];try{localStorage.setItem(__ocNarrKey,JSON.stringify(__ocNarr))}catch{}}\n` +
      `function __ocGetNarr(e){return typeof e==\`string\`&&e.trim()?__ocNarr[e.trim()]||\`\`:typeof e==\`string\`?\`\`:typeof e==\`undefined\`?\`\`:String(e)}\n` +
      `function __ocToolZh(e){let t=String(e||\`\`).toLowerCase();return({exec:\`执行命令\`,bash:\`执行命令\`,shell:\`执行命令\`,process:\`管理进程\`,read:\`读取文件\`,write:\`写入文件\`,edit:\`修改文件\`,apply_patch:\`修改文件\`,image:\`查看图片\`,web_fetch:\`读取网页\`,web_search:\`联网搜索\`,browser:\`操作浏览器\`,message:\`发送消息\`,memory_search:\`检索记忆\`,memory_get:\`读取记忆\`,sessions_spawn:\`创建子任务\`,sessions_send:\`发送会话消息\`,sessions_list:\`查看会话\`,sessions_history:\`读取会话记录\`,cron:\`定时任务\`,canvas:\`生成画布\`,nodes:\`设备操作\`,tts:\`语音合成\`,image_generate:\`生成图片\`})[t]||\`调用工具\`}\n` +
      `function __ocToolDesc(e){let t=e.args;if(typeof t==\`string\`)try{t=JSON.parse(t)}catch{}t=t&&typeof t==\`object\`?t:{};let n=t.path||t.file_path||t.filePath||t.file||\`\`;if(n){let e=String(n).replace(/\\\\/g,\`/\`);return e.split(\`/\`).filter(Boolean).pop()||e}if(t.url)return String(t.url).slice(0,60);if(t.query)return String(t.query).slice(0,60);if(t.description)return String(t.description).slice(0,60);let r=t.command||t.cmd||t.script||\`\`;if(r){let e=String(r).replace(/\\s+/g,\` \`).trim();return e.length>56?e.slice(0,56)+\`…\`:e}let i=String(e.name||\`\`);return __ocToolZh(i)===\`调用工具\`?i:\`\`}\n` +
      `(()=>{try{if(typeof document<\`u\`&&!document.getElementById(\`oc-act-style\`)){let e=document.createElement(\`style\`);e.id=\`oc-act-style\`;e.textContent=\`.oc-act-peek{margin:4px 0 0 2px;padding-left:10px;border-left:2px solid #c9c0b4;color:#8c857b;font-size:13px;line-height:1.5;max-width:640px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.oc-act-body{margin-top:6px;padding:10px 12px;border:1px solid rgba(0,0,0,.08);border-radius:10px;background:rgba(255,255,255,.55);max-width:820px}.oc-act-narr{margin:0 0 10px;padding:2px 0 2px 12px;border-left:3px solid #b9b0a4;color:#5a544c;font-size:13.5px;line-height:1.6;white-space:pre-wrap}.oc-act-step{margin:6px 0;border-radius:6px;background:rgba(0,0,0,.035)}.oc-act-step__row{display:flex;align-items:center;gap:10px;width:100%;padding:7px 12px;border:0;background:transparent;cursor:pointer;text-align:left;font:inherit;font-size:13px;color:inherit}.oc-act-step__st{flex:none}.oc-act-step__st.is-ok{color:#4c8c5a}.oc-act-step__st.is-err{color:#c8463c}.oc-act-step__st.is-run{color:#b08a2e}.oc-act-step__name{flex:none;font-weight:500}.oc-act-step__desc{flex:1;min-width:0;color:#8c857b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.oc-act-step__chev{flex:none;color:#8c857b}.oc-act-step__raw{padding:0 10px 10px}\`;document.head.appendChild(e)}}catch{}})();`,
  },
  {
    id: "lubanai-narr-tool-start",
    critical: false,
    desc: "工具开始调用时旁路记录过渡旁白供折叠栏预览（不吞上方气泡）",
    pattern:
      /(e\.chatRunId&&t\.runId===e\.chatRunId&&e\.chatStream&&e\.chatStream\.trim\(\)\.length>0&&)\((?:__ocPutNarr\(i,e\.chatStream\),)?(e\.chatStreamSegments=\[\.\.\.e\.chatStreamSegments,\{text:e\.chatStream,ts:l,toolCallId:i\}\])/g,
    replace: (m, p1, p2) => (m.includes("__ocPutNarr") ? m : `${p1}(__ocPutNarr(i,e.chatStream),${p2}`),
  },
  {
    id: "lubanai-narr-yl-capture",
    critical: false,
    desc: "历史刷新时旁路记录分段旁白供折叠栏预览（不吞上方气泡）",
    pattern:
      /function yl\(e,t,n\)\{let r=e,i=n\.persistCommentary===!0;for\(let e of cl\(t,n\)\)\{(?:if\(e\.source===`segment`&&e\.toolCallId\)__ocPutNarr\(e\.toolCallId,e\.text\);)?/g,
    replace: (m) =>
      m.includes("__ocPutNarr")
        ? m
        : `${m}if(e.source===\`segment\`&&e.toolCallId)__ocPutNarr(e.toolCallId,e.text);`,
  },
  {
    id: "lubanai-activity-card",
    critical: false,
    desc: "为处理记录折叠栏增加 用时Xs、折叠灰色小字预览与中文步骤卡片",
    pattern:
      /if\(n===`tool`&&e\.messages\.length>0\)\{[\s\S]*?<div class="chat-group tool chat-group--activity">[\s\S]*?<\/div>\r?\n      <\/div>\r?\n    `\}/g,
    replace: (m) => {
      if (m.includes("oc-act-body")) return m;
      return (
        `if(n===\`tool\`&&e.messages.length>0){let __cards=e.messages.flatMap(e=>lb(e.message,e.key)),__steps=[],__by=new Map;for(let e of __cards){let t=e.callId||e.id,n=__by.get(t);n?(n.args??=e.args,n.inputText??=e.inputText,e.outputText!==void 0&&(n.outputText=e.outputText),e.isError!==void 0&&(n.isError=e.isError),e.preview&&(n.preview=e.preview)):(n={...e},__by.set(t,n),__steps.push(n))}let i=__steps.length||e.messages.length,a=__steps.some(Xy)&&e.turnSucceeded!==!0,o=\`activity:\${e.key}\`,l=t.isToolMessageExpanded?.(o)??a,__ts=e.messages.map(e=>Number(e.message?.timestamp)).filter(e=>Number.isFinite(e)&&e>0),__dur=__ts.length>1?Math.max(...__ts)-Math.min(...__ts):0,__durTxt=__dur>=1e3?__dur>=6e4?\`\${Math.floor(__dur/6e4)}m\${Math.round(__dur%6e4/1e3)}s\`:\`\${Math.round(__dur/1e3)}s\`:\`\`,__narr=[];for(let e of __steps){let t=__ocGetNarr(e.callId);t&&!__narr.includes(t)&&__narr.push(t)}for(let t of e.messages)if(typeof t.message?.role==\`string\`&&t.message.role.toLowerCase()===\`assistant\`)for(let e of[(Xo(t.message)||\`\`).trim(),(Jo(t.message)||\`\`).trim()])e&&!__narr.includes(e)&&__narr.push(e);let __last=__narr.length?__narr[__narr.length-1].replace(/\\s+/g,\` \`).trim():\`\`;return s\`\n` +
        `      <div class="chat-group tool chat-group--activity">\n` +
        `        \${hi(e.role,{name:r,avatar:t.assistantAvatar??null},{name:t.userName??null,avatar:t.userAvatar??null},t.basePath,t.assistantAttachmentAuthToken)}\n` +
        `        <div class="chat-group-messages">\n` +
        `          <div class="chat-activity-group \${l?\`is-open\`:\`\`}">\n` +
        `            <button\n` +
        `              class="chat-activity-group__summary \${a?\`chat-activity-group__summary--error\`:\`\`}"\n` +
        `              type="button"\n` +
        `              aria-expanded=\${String(l)}\n` +
        `              aria-label=\${a?\`已处理 \${i} 项操作（含异常）\`:\`已处理 \${i} 项操作\`}\n` +
        `              @click=\${e=>{px(e)&&t.onToggleToolMessageExpanded?.(o,l)}}\n` +
        `            >\n` +
        `              <span class="chat-activity-group__icon">\${a?z.x:z.activity}</span>\n` +
        `              <span class="chat-activity-group__label">已处理 \${i} 项操作\${__durTxt?\` · 用时 \${__durTxt}\`:\`\`}</span>\n` +
        `              <span class="collapse-chevron \${l?\`\`:\`collapse-chevron--collapsed\`}" aria-hidden="true">\${z.chevronDown}</span>\n` +
        `            </button>\n` +
        `            \${!l&&__last?s\`<div class="oc-act-peek">\${__last}</div>\`:c}\n` +
        `            \${l?s\`<div class="chat-activity-group__body oc-act-body">\n` +
        `              \${__narr.length?s\`<div class="oc-act-narr">\${__narr.join(\`\\n\\n\`)}</div>\`:c}\n` +
        `              \${__steps.map(n=>{let r=\`oc-step:\${n.id}\`,i=t.isToolMessageExpanded?.(r)??!1,a=Xy(n)&&e.turnSucceeded!==!0,o=n.outputText!==void 0||n.isError!==void 0,l=a?\`[失败]\`:o?\`[完成]\`:\`[进行中]\`;return s\`<div class="oc-act-step \${i?\`is-open\`:\`\`}">\n` +
        `                <button class="oc-act-step__row" type="button" @click=\${e=>{px(e)&&t.onToggleToolMessageExpanded?.(r,i)}}>\n` +
        `                  <span class="oc-act-step__st \${a?\`is-err\`:o?\`is-ok\`:\`is-run\`}">\${l}</span>\n` +
        `                  <span class="oc-act-step__name">\${__ocToolZh(n.name)}</span>\n` +
        `                  <span class="oc-act-step__desc">\${__ocToolDesc(n)}</span>\n` +
        `                  <span class="oc-act-step__chev">\${i?\`⌄\`:\`›\`}</span>\n` +
        `                </button>\n` +
        `                \${i?s\`<div class="oc-act-step__raw">\${Ax(n,t.sessionKey,t.onOpenSidebar,t.canvasPluginSurfaceUrl,t.embedSandboxMode??\`scripts\`,t.allowExternalEmbedUrls??!1)}</div>\`:c}\n` +
        `              </div>\`})}\n` +
        `            </div>\`:c}\n` +
        `          </div>\n` +
        `          <div class="chat-group-footer">\n` +
        `            <span class="chat-sender-name">处理记录</span>\n` +
        `            \${zx(e.timestamp)}\n` +
        `            \${t.onDelete?kS(t.onDelete,\`right\`):c}\n` +
        `          </div>\n` +
        `        </div>\n` +
        `      </div>\n` +
        `    \`}`
      );
    },
  },
];

/** 可写性检查 + 友好错误提示 */
function assertWritable(file) {
  try {
    fs.accessSync(file, fs.constants.W_OK);
    return true;
  } catch (err) {
    reportFsError(err, file, "不可写");
    return false;
  }
}

function reportFsError(err, file, action) {
  const code = err && err.code ? err.code : "UNKNOWN";
  console.error(`${MARK} [ERROR] 无法${action}文件: ${path.relative(PROJECT_ROOT, file)} (${code})`);
  if (code === "EROFS") {
    console.error(
      `${MARK}        文件系统为只读。常见原因: U 盘/磁盘被挂载为只读、写保护开关已打开、或磁盘已损坏被系统降级为只读。`
    );
    console.error(`${MARK}        请检查写保护开关后重新插拔, 或把程序复制到本地磁盘再安装。`);
  } else if (code === "EPERM" || code === "EACCES") {
    console.error(
      `${MARK}        权限不足。常见原因: exFAT/FAT32 U 盘不支持符号链接与 POSIX 权限、macOS 未授予"完全磁盘访问"、`
    );
    console.error(
      `${MARK}        或文件被其他进程占用。建议: 关闭占用程序后重试; 若在 U 盘上安装, 请改用 APFS/本地磁盘, 或重新插拔 U 盘。`
    );
  } else if (code === "EBUSY") {
    console.error(`${MARK}        文件被占用, 请先退出正在运行的 LubanAI / OpenClaw 后重试。`);
  } else if (code === "ENOENT") {
    console.error(`${MARK}        文件不存在, openclaw 可能未安装完整, 请重新执行 npm install。`);
  } else {
    console.error(`${MARK}        ${err && err.message ? err.message : String(err)}`);
  }
}

/**
 * 对单个文件套用规则集
 * @returns {boolean} 内容是否被修改
 */
function patchFile(file, rules, label) {
  stats.files += 1;
  const rel = path.relative(PROJECT_ROOT, file);

  let source;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch (err) {
    reportFsError(err, file, "读取");
    return false;
  }

  let next = source;
  for (const rule of rules) {
    if (typeof rule.skipIf === "function" && rule.skipIf(next)) {
      stats.hit += 1;
      console.log(`${MARK} HIT  ${label} ${rule.id} (已存在, 跳过)`);
      continue;
    }
    let hits = 0;
    try {
      hits = (next.match(rule.pattern) || []).length;
    } catch (err) {
      console.error(`${MARK} [ERROR] 规则 ${rule.id} 执行失败: ${err.message}`);
      continue;
    }

    if (hits > 0) {
      next = next.replace(rule.pattern, rule.replace);
      stats.hit += 1;
      console.log(`${MARK} HIT  ${label} ${rule.id} (${hits} 处) - ${rule.desc}`);
    } else {
      stats.miss += 1;
      if (rule.critical) stats.missCritical += 1;
      const level = rule.critical ? "MISS" : "skip";
      const tag = rule.critical ? `${MARK} MISS ${label} ${rule.id} - ${rule.desc}` : `${MARK} ${level} ${label} ${rule.id} - ${rule.desc}`;
      if (rule.critical) {
        console.warn(`${tag}  <- 未命中, 可能 openclaw 产物结构已变化`);
      } else {
        console.log(tag);
      }
    }
  }

  if (next === source) {
    console.log(`${MARK} SKIP ${rel} 内容无需变更 (可能已打过补丁)`);
    return false;
  }

  if (!assertWritable(file)) return false;

  try {
    fs.writeFileSync(file, next, "utf8");
  } catch (err) {
    reportFsError(err, file, "写入");
    return false;
  }

  // 写后回读校验
  try {
    const verify = fs.readFileSync(file, "utf8");
    if (verify !== next) {
      console.error(`${MARK} [ERROR] 回读校验失败: ${rel} 写入内容与预期不一致`);
      return false;
    }
  } catch (err) {
    reportFsError(err, file, "回读校验");
    return false;
  }

  stats.changed += 1;
  console.log(`${MARK} DONE ${rel} 已写入 (${source.length} -> ${next.length} 字节)`);
  return true;
}

function main() {
  console.log(`${MARK} 项目根目录: ${PROJECT_ROOT}`);
  console.log(`${MARK} 目标目录: ${path.join("node_modules", "openclaw", "dist", "control-ui")}`);

  if (!fs.existsSync(CONTROL_UI_DIR)) {
    console.log(`${MARK} openclaw 前端产物不存在, 跳过 (openclaw 可能未安装或使用了不同版本布局)`);
    return 0;
  }

  // 1) assets/index-*.js
  if (fs.existsSync(ASSETS_DIR)) {
    let entries = [];
    try {
      entries = fs.readdirSync(ASSETS_DIR);
    } catch (err) {
      reportFsError(err, ASSETS_DIR, "读取目录");
    }

    const targets = entries.filter((f) => f.startsWith("index-") && f.endsWith(".js"));
    if (targets.length === 0) {
      stats.missCritical += 1;
      console.warn(
        `${MARK} MISS assets/index-*.js 未找到 (assets 目录内没有 index-*.js, 可能文件名或打包结构已变化)`
      );
    }
    for (const name of targets) {
      patchFile(path.join(ASSETS_DIR, name), ASSET_RULES, `assets/${name}`);
    }

    const cssTargets = entries.filter((f) => f.startsWith("index-") && f.endsWith(".css"));
    if (cssTargets.length === 0) {
      stats.missCritical += 1;
      console.warn(
        `${MARK} MISS assets/index-*.css 未找到 (assets 目录内没有 index-*.css, 可能文件名或打包结构已变化)`
      );
    }
    for (const name of cssTargets) {
      patchFile(path.join(ASSETS_DIR, name), CSS_RULES, `assets/${name}`);
    }

    const zhCnTargets = entries.filter((f) => f.startsWith("zh-CN-") && f.endsWith(".js"));
    if (zhCnTargets.length === 0) {
      stats.missCritical += 1;
      console.warn(
        `${MARK} MISS assets/zh-CN-*.js 未找到 (assets 目录内没有 zh-CN-*.js, 可能文件名或打包结构已变化)`
      );
    }
    for (const name of zhCnTargets) {
      patchFile(path.join(ASSETS_DIR, name), ZH_CN_RULES, `assets/${name}`);
    }

    const chatPageTargets = entries.filter((f) => f.startsWith("chat-page-") && f.endsWith(".js"));
    if (chatPageTargets.length === 0) {
      stats.missCritical += 1;
      console.warn(
        `${MARK} MISS assets/chat-page-*.js 未找到 (assets 目录内没有 chat-page-*.js, 可能文件名或打包结构已变化)`
      );
    }
    for (const name of chatPageTargets) {
      patchFile(path.join(ASSETS_DIR, name), CHAT_PAGE_RULES, `assets/${name}`);
    }

    const markdownTargets = entries.filter((f) => {
      if (!f.startsWith("markdown-") || !f.endsWith(".js")) return false;
      try {
        return fs.readFileSync(path.join(ASSETS_DIR, f), "utf8").includes("ALLOWED_TAGS:");
      } catch {
        return false;
      }
    });
    if (markdownTargets.length === 0) {
      stats.missCritical += 1;
      console.warn(
        `${MARK} MISS assets/markdown-*.js 未找到 (assets 目录内没有 markdown-*.js, 可能文件名或打包结构已变化)`
      );
    }
    for (const name of markdownTargets) {
      patchFile(path.join(ASSETS_DIR, name), MARKDOWN_MEDIA_RULES, `assets/${name}`);
    }
  } else {
    stats.missCritical += 1;
    console.warn(`${MARK} MISS assets 目录不存在: ${path.relative(PROJECT_ROOT, ASSETS_DIR)}`);
  }

  // 2) sw.js
  if (fs.existsSync(SW_FILE)) {
    patchFile(SW_FILE, SW_RULES, "sw.js");
  } else {
    stats.missCritical += 1;
    console.warn(`${MARK} MISS sw.js 不存在: ${path.relative(PROJECT_ROOT, SW_FILE)}`);
  }

  // 2.5) openclaw/dist/chat-*.js (chat.startup modelCatalog 超时补丁)
  if (fs.existsSync(OPENCLAW_DIST_DIR)) {
    let distEntries = [];
    try {
      distEntries = fs.readdirSync(OPENCLAW_DIST_DIR);
    } catch (err) {
      reportFsError(err, OPENCLAW_DIST_DIR, "读取目录");
    }
    const chatTargets = distEntries.filter((f) => {
      if (!f.startsWith("chat-") || !f.endsWith(".js")) return false;
      try {
        return fs.readFileSync(path.join(OPENCLAW_DIST_DIR, f), "utf8").includes("CHAT_STARTUP_OPTIONAL_MODEL_CATALOG_TIMEOUT_MS");
      } catch {
        return false;
      }
    });
    if (chatTargets.length === 0) {
      stats.missCritical += 1;
      console.warn(
        `${MARK} MISS dist/chat-*.js 未找到含 CHAT_STARTUP_OPTIONAL_MODEL_CATALOG_TIMEOUT_MS 的文件`
      );
    }
    for (const name of chatTargets) {
      patchFile(path.join(OPENCLAW_DIST_DIR, name), CHAT_BACKEND_RULES, `dist/${name}`);
    }

    const localRootTargets = distEntries.filter((f) => {
      if (!f.startsWith("local-roots-") || !f.endsWith(".js")) return false;
      try {
        return fs.readFileSync(path.join(OPENCLAW_DIST_DIR, f), "utf8").includes("buildMediaLocalRoots");
      } catch {
        return false;
      }
    });
    if (localRootTargets.length === 0) {
      stats.missCritical += 1;
      console.warn(`${MARK} MISS dist/local-roots-*.js 未找到含 buildMediaLocalRoots 的文件`);
    }
    for (const name of localRootTargets) {
      patchFile(path.join(OPENCLAW_DIST_DIR, name), MEDIA_ROOTS_RULES, `dist/${name}`);
    }

    const controlUiTargets = distEntries.filter((f) => {
      if (!f.startsWith("control-ui-") || !f.endsWith(".js")) return false;
      try {
        return fs.readFileSync(path.join(OPENCLAW_DIST_DIR, f), "utf8").includes("buildControlUiCspHeader");
      } catch {
        return false;
      }
    });
    if (controlUiTargets.length === 0) {
      stats.missCritical += 1;
      console.warn(`${MARK} MISS dist/control-ui-*.js 未找到含 buildControlUiCspHeader 的文件`);
    }
    for (const name of controlUiTargets) {
      patchFile(path.join(OPENCLAW_DIST_DIR, name), CONTROL_UI_CSP_RULES, `dist/${name}`);
    }

    const openclawToolsTargets = distEntries.filter((f) => {
      if (!f.startsWith("openclaw-tools-") || !f.endsWith(".js")) return false;
      try {
        return fs.readFileSync(path.join(OPENCLAW_DIST_DIR, f), "utf8").includes("executeImageGenerationJob");
      } catch {
        return false;
      }
    });
    if (openclawToolsTargets.length === 0) {
      stats.missCritical += 1;
      console.warn(`${MARK} MISS dist/openclaw-tools-*.js 未找到含 executeImageGenerationJob 的文件`);
    }
    for (const name of openclawToolsTargets) {
      patchFile(path.join(OPENCLAW_DIST_DIR, name), OPENCLAW_TOOLS_MEDIA_RULES, `dist/${name}`);
    }
  }

  // 3) 汇总
  console.log(
    `${MARK} 汇总: 规则命中 ${stats.hit}, 未命中 ${stats.miss} (其中关键 ${stats.missCritical}), ` +
      `扫描文件 ${stats.files}, 实际改写 ${stats.changed}`
  );

  if (stats.missCritical > 0) {
    console.warn(
      `${MARK} 警告: 有 ${stats.missCritical} 条关键规则未命中, 补丁可能未生效 (更新横幅 / 会话拦截可能仍会出现)。`
    );
    console.warn(
      `${MARK}        请核对当前 openclaw 版本 (package.json 中锁定 2026.7.1) 的前端产物结构, 并更新本脚本规则。`
    );
  } else {
    console.log(`${MARK} 全部关键规则命中, 补丁已生效。`);
  }

  // 说明: 默认不因未命中而让 npm install 失败, 以免用户环境被阻塞;
  //       如需"未命中即失败", 把下面一行取消注释即可。
  // if (stats.missCritical > 0) process.exitCode = 1;

  return 0;
}

try {
  main();
} catch (err) {
  console.error(`${MARK} [ERROR] 未预期的异常: ${err && err.stack ? err.stack : err}`);
  process.exitCode = 1;
}
