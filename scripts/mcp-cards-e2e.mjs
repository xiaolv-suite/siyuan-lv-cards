/**
 * 小驴闪卡 MCP 隔离真机 E2E（思源 3.9.1 内核，临时工作区 + 重定向 HOME/APPDATA + 独立端口）。
 *
 * 不触碰真实工作区（D:\SIYUAN / workspace-demo）；结束强杀内核并清理临时目录。
 * 运行：
 *   node scripts/mcp-poc-cards-e2e.mjs
 * 可用环境变量：
 *   SIYUAN_KERNEL   思源内核可执行文件路径（默认找 D:\Programs\SiYuan\resources\kernel\SiYuan-Kernel.exe）
 *   SIYUAN_WD       思源 resources 目录（默认由 kernel 路径推导为上一级目录）
 *   LV_CARDS_DIST   插件 dist 目录（默认仓库根 dist，需先 pnpm build）
 *   E2E_OUT_DIR     结果 JSON / 内核日志输出目录（默认系统临时目录）
 *
 * 覆盖：
 *  - 2026-07-28 现代 MCP 协议（server/discover + tools/list + tools/call；无状态、无 Mcp-Session-Id）
 *  - 2025-03-26 兼容协议（initialize + notifications/initialized + Mcp-Session-Id + tools/list + tools/call）
 *  - 5 个只读 action、写开关默认关、dryRun -> confirmToken -> confirm -> 回读 -> 回滚、content 模板/结构化题型/双向多卡
 *  - 入组答案门禁、重复/近似重复、严格目标笔记本
 *  - 写/回滚后授权 RPC WebSocket 收到 broadcast 通知（不刷新页面，读取 action 立即反映新状态）
 *  - exposurePolicy deny/allow、无/错 token 401、只读模式拒绝、禁用插件工具消失、审计不泄 token
 *
 * 输出与日志均不打印 API token / 隔离访问码 / 原始 confirmToken / rollbackToken。
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const DEFAULT_KERNEL_CANDIDATES = [
    process.env.SIYUAN_KERNEL,
    "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
    "D:\\Programs\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
    "/opt/siyuan/resources/kernel/SiYuan-Kernel",
    "/Applications/SiYuan.app/Contents/Resources/kernel/SiYuan-Kernel",
].filter(Boolean);
const KERNEL = DEFAULT_KERNEL_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!KERNEL) {
    console.error("找不到 SiYuan-Kernel.exe，请设置 SIYUAN_KERNEL 环境变量");
    process.exit(2);
}
const WD = process.env.SIYUAN_WD || path.resolve(path.dirname(KERNEL), "..");
const DIST = process.env.LV_CARDS_DIST || path.join(REPO, "dist");
const E2E_OUT_DIR = process.env.E2E_OUT_DIR || path.join(os.tmpdir(), "lv-cards-mcp-e2e-out");
const ACCESS_CODE = "poc-lock-isolated-only"; // 仅隔离实例使用的测试访问码，非真实凭据
const BACKUP_FILE_NAME = "mcp-write-backups.json";
const PLUGIN_NAME = "siyuan-lv-cards";
const TOOL_PREFIX = "plugin__siyuan_lv_cards__lv_cards__";
const MCP_CARDS_CHANGED_EVENT = "siyuan-lv-cards.mcp-cards-changed";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getFreePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            const port = typeof address === "object" && address ? address.port : 0;
            server.close(() => resolve(port));
        });
    });
}

const PORT = Number(process.env.E2E_PORT || await getFreePort());
const root = path.join(os.tmpdir(), "lv-mcp-e2e-" + Date.now());
const ws = path.join(root, "workspace");
const home = path.join(root, "home");
const tmp = path.join(root, "tmp");
const logPath = path.join(root, "kernel.log");

let child = null;
let logFd = null;
let token = "";
let phase = "setup";
let mcpId = 0;
let legacySessionId = "";

const report = {
    startedAt: new Date().toISOString(),
    kernel: KERNEL,
    kernelVersion: "",
    port: PORT,
    isolatedRoot: root,
    checks: [],
    protocol: { legacy: null, modern: {}, initializeUnderModern: null },
    tool: null,
    schema: null,
    results: {},
    e2e: {},
    cleanup: {},
    secretsCheck: {},
    errors: [],
};

const SENSITIVE_TOKEN_RE = /(?:cfm|rb|lvconf|lvrb)_[A-Za-z0-9_]+/g;

function redactSensitiveText(value) {
    return String(value ?? "")
        .replace(SENSITIVE_TOKEN_RE, (match) => (match.startsWith("cfm_") || match.startsWith("lvconf_") ? "cfm_…" : "rb_…"));
}

function check(name, condition, detail = "") {
    const ok = Boolean(condition);
    const safeDetail = redactSensitiveText(detail);
    report.checks.push({ name, ok, detail: safeDetail.slice(0, 600) });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${safeDetail ? " :: " + safeDetail.slice(0, 260) : ""}`);
    if (!ok) throw new Error(`CHECK FAILED: ${name}${safeDetail ? " :: " + safeDetail.slice(0, 400) : ""}`);
}

function isPidAlive(pid) {
    if (!pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function startKernel({ accessCode = "", readonly = false } = {}) {
    const args = [
        "serve",
        "--workspace", ws,
        "--home-dir", home,
        "--wd", WD,
        "--port", String(PORT),
        "--fixed-port=false",
        "--lang", "zh-CN",
    ];
    if (accessCode) args.push("--accessAuthCode", accessCode);
    if (readonly) args.push("--readonly", "true");
    logFd = fs.openSync(logPath, "a");
    child = spawn(KERNEL, args, {
        stdio: ["ignore", logFd, logFd],
        windowsHide: true,
        env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            XDG_CONFIG_HOME: path.join(home, ".config"),
            APPDATA: path.join(home, "AppData", "Roaming"),
            LOCALAPPDATA: path.join(home, "AppData", "Local"),
            TEMP: tmp,
            TMP: tmp,
            TMPDIR: tmp,
            SIYUAN_WORKSPACE_PATH: ws,
        },
    });
}

async function stopKernel() {
    if (!child) return null;
    const pid = child.pid;
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    logFd = null;
    try {
        if (process.platform === "win32") {
            execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
        } else {
            try { process.kill(-pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
        }
    } catch { /* already gone */ }
    child = null;
    for (let i = 0; i < 20; i++) {
        if (!isPidAlive(pid)) break;
        await sleep(100);
    }
    const alive = isPidAlive(pid);
    report.cleanup.lastKilledPid = pid;
    report.cleanup.lastKilledPidAlive = alive;
    await sleep(350);
    return { pid, alive };
}

async function waitReady() {
    for (let i = 0; i < 180; i++) {
        await sleep(350);
        try {
            const confPath = path.join(ws, "conf", "conf.json");
            if (fs.existsSync(confPath)) token = JSON.parse(fs.readFileSync(confPath, "utf8"))?.api?.token || "";
            if (!token) continue;
            const res = await fetch(`http://127.0.0.1:${PORT}/api/system/version`, {
                method: "POST",
                headers: { Authorization: `Token ${token}`, "Content-Type": "application/json" },
                body: "{}",
            });
            if (res.ok) return (await res.json()).data;
        } catch { /* retry */ }
    }
    throw new Error("kernel not ready within timeout");
}

async function apiPost(pathname, body = {}, { expectedCode = 0 } = {}) {
    const res = await fetch(`http://127.0.0.1:${PORT}${pathname}`, {
        method: "POST",
        headers: { Authorization: `Token ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${pathname}`);
    if (expectedCode !== null && json && typeof json.code === "number" && json.code !== expectedCode) {
        throw new Error(`API ${pathname} code=${json.code} msg=${String(json.msg || "").slice(0, 200)}`);
    }
    return json;
}

// ---- Modern MCP 2026-07-28 (stateless; handshake = server/discover) ----
async function modernRequest(method, params = {}, { withToken = true } = {}) {
    const headers = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
    };
    if (withToken) headers.Authorization = `Token ${token}`;
    if (method === "tools/call" && typeof params?.name === "string") headers["Mcp-Name"] = params.name;
    const body = {
        jsonrpc: "2.0",
        id: ++mcpId,
        method,
        params: {
            ...(params || {}),
            _meta: {
                ...(params?._meta || {}),
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
            },
        },
    };
    const res = await fetch(`http://127.0.0.1:${PORT}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return {
        status: res.status,
        text,
        json,
        sessionId: res.headers.get("mcp-session-id") || "",
        headers: Object.fromEntries(res.headers.entries()),
    };
}

async function modernDiscover() {
    const res = await modernRequest("server/discover", {});
    return res;
}

async function modernToolsList() {
    const res = await modernRequest("tools/list", {});
    return { res, tools: Array.isArray(res.json?.result?.tools) ? res.json.result.tools : [] };
}

function parseToolResult(res) {
    const result = res?.json?.result;
    let parsed = null;
    if (result && typeof result.structuredContent === "object" && result.structuredContent !== null) {
        parsed = result.structuredContent;
    } else if (Array.isArray(result?.content)) {
        const textItem = result.content.find((item) => item && item.type === "text" && typeof item.text === "string");
        if (textItem) {
            try { parsed = JSON.parse(textItem.text); } catch { parsed = null; }
        }
    }
    return { result, parsed };
}

async function modernCallTool(toolName, args) {
    const res = await modernRequest("tools/call", { name: toolName, arguments: args });
    const { result, parsed } = parseToolResult(res);
    return { status: res.status, raw: res.json, result, parsed };
}

function findPluginTool(tools, prefix = TOOL_PREFIX) {
    return (tools || []).find((tool) => String(tool?.name || "").startsWith(prefix)) || null;
}

async function pollPluginTool({ present, timeoutMs = 20000 }) {
    const start = Date.now();
    let lastTools = [];
    while (Date.now() - start < timeoutMs) {
        const list = await modernToolsList();
        lastTools = list.tools;
        const tool = findPluginTool(lastTools);
        if (present ? Boolean(tool) : !tool) return { ok: true, tool, tools: lastTools };
        await sleep(350);
    }
    return { ok: false, tool: findPluginTool(lastTools), tools: lastTools };
}

// ---- Legacy MCP 2025-03-26 (initialize + Mcp-Session-Id) ----
async function legacyRequest(method, params = {}, { withToken = true, includeId = true, useSession = true } = {}) {
    const headers = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-03-26",
    };
    if (useSession && legacySessionId) headers["Mcp-Session-Id"] = legacySessionId;
    if (withToken) headers.Authorization = `Token ${token}`;
    const body = { jsonrpc: "2.0", method, params: params || {} };
    if (includeId) body.id = ++mcpId;
    const res = await fetch(`http://127.0.0.1:${PORT}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
    const sid = res.headers.get("mcp-session-id");
    if (sid) legacySessionId = sid;
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {
        const match = /data: (\{.*\})/.exec(text);
        if (match) { try { json = JSON.parse(match[1]); } catch { /* ignore */ } }
    }
    return { status: res.status, text, json, sessionId: sid || legacySessionId };
}

async function legacyFullFlow() {
    legacySessionId = "";
    const init = await legacyRequest("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "lv-cards-mcp-poc-e2e-legacy", version: "2.0.0" },
    }, { useSession: false });
    check("legacy initialize 200 negotiates 2025-03-26", init.status === 200 && init.json?.result?.protocolVersion === "2025-03-26" && Boolean(init.sessionId), `status=${init.status} session=${Boolean(init.sessionId)}`);
    const initialized = await legacyRequest("notifications/initialized", {}, { includeId: false });
    check("legacy notifications/initialized accepted (202)", initialized.status === 202, `status=${initialized.status}`);
    const list = await legacyRequest("tools/list", {});
    const tools = Array.isArray(list.json?.result?.tools) ? list.json.result.tools : [];
    check("legacy tools/list contains plugin tool", list.status === 200 && Boolean(findPluginTool(tools)), `tools=${tools.length}`);
    return { init: init.json, tools };
}

async function legacyCallTool(toolName, args) {
    const res = await legacyRequest("tools/call", { name: toolName, arguments: args });
    const { result, parsed } = parseToolResult(res);
    return { status: res.status, raw: res.json, result, parsed };
}

// ---- Real frontend RPC WebSocket (same /ws/plugin/rpc path the plugin frontend uses) ----
function connectRpcSocket(appId) {
    return new Promise((resolve, reject) => {
        const url = `ws://127.0.0.1:${PORT}/ws/plugin/rpc?name=${PLUGIN_NAME}&appId=${encodeURIComponent(appId)}`;
        const socket = new WebSocket(url);
        const messages = [];
        let cursor = 0;
        let opened = false;
        let closed = false;
        const timer = setTimeout(() => {
            if (!opened) {
                try { socket.close(); } catch { /* ignore */ }
                reject(new Error("RPC WebSocket open timeout"));
            }
        }, 8000);
        const api = {
            url,
            messages,
            get isOpen() { return opened && !closed; },
            get pendingCount() { return messages.length - cursor; },
            async waitForNotice(action, timeoutMs = 5000) {
                const start = Date.now();
                while (Date.now() - start < timeoutMs) {
                    while (cursor < messages.length) {
                        const notice = messages[cursor++];
                        if (!action || notice?.action === action) return notice;
                    }
                    await sleep(50);
                }
                return null;
            },
            async waitForCountAbove(count, timeoutMs = 1500) {
                const start = Date.now();
                while (Date.now() - start < timeoutMs) {
                    if (messages.length > count) return messages[messages.length - 1];
                    await sleep(50);
                }
                return null;
            },
            async close() {
                try { socket.close(); } catch { /* ignore */ }
                await sleep(100);
            },
        };
        socket.addEventListener("open", async () => {
            clearTimeout(timer);
            opened = true;
            await sleep(250); // 等内核 TrackRpcSocket 完成
            resolve(api);
        });
        socket.addEventListener("message", (event) => {
            try {
                const data = JSON.parse(String(event.data));
                if (data?.method === MCP_CARDS_CHANGED_EVENT && data.params && typeof data.params === "object") {
                    messages.push(data.params);
                }
            } catch { /* ignore non-JSON frames */ }
        });
        socket.addEventListener("error", () => {
            clearTimeout(timer);
            if (!opened) reject(new Error("RPC WebSocket error"));
        });
        socket.addEventListener("close", () => {
            closed = true;
            clearTimeout(timer);
            if (!opened) reject(new Error("RPC WebSocket closed before open"));
        });
    });
}

// ---- Seed helpers ----
async function createDocWithMdRetry(notebook, docPath, markdown) {
    for (let i = 0; i < 80; i++) {
        const res = await apiPost("/api/filetree/createDocWithMd", { notebook, path: docPath, markdown }, { expectedCode: null });
        if (res?.code === 0 && typeof res.data === "string" && res.data) return res.data;
        const msg = String(res?.msg || "");
        if (!/metadata is not ready/i.test(msg)) throw new Error(`createDocWithMd failed: ${msg}`);
        await sleep(350);
    }
    throw new Error("createDocWithMd metadata not ready timeout");
}

async function firstBlockOf(docId) {
    const res = await apiPost("/api/block/getChildBlocks", { id: docId });
    const blocks = Array.isArray(res?.data) ? res.data : [];
    const block = blocks.find((item) => item && (item.type === "p" || item.type === "l" || item.type === "h" || item.type === "s")) || blocks[0];
    if (!block?.id) throw new Error(`no block under doc ${docId}`);
    return block.id;
}

async function createNotebook(name) {
    const res = await apiPost("/api/notebook/createNotebook", { name });
    const notebook = res?.data?.notebook ?? res?.data;
    const id = typeof notebook === "string" ? notebook : String(notebook?.id ?? "");
    if (!id) throw new Error("createNotebook returned no id");
    return id;
}

async function createDeck(name) {
    const id = `20000101000000-${Math.random().toString(36).slice(2, 9)}`;
    const now = Date.now();
    const res = await apiPost("/api/flashcard/mutateEntities", {
        operationID: `op-deck-${now}`,
        mutations: [{
            entityType: "reviewSet",
            entityID: id,
            requireAbsent: true,
            updatedAt: now,
            deleted: false,
            payload: { id, name, order: { mode: "priorityDue" }, newLimit: 20, reviewLimit: 200, defaultReviewMode: "normal" },
        }],
    }, { expectedCode: null });
    if (res?.code !== 0) throw new Error(`createDeck failed: ${res?.msg}`);
    return id;
}

async function cardsForBlock(blockId) {
    const res = await apiPost("/api/flashcard/queryCards", {
        query: { version: 1, root: { operator: "predicate", field: "blockID", comparator: "equal", value: blockId } },
        options: { now: Date.now(), includeInactive: false, includeSuspended: true, includeBuried: true, includePaused: true, includeConflicts: true, groupBySource: false, limit: 20, offset: 0 },
    });
    return Array.isArray(res?.data?.cards) ? res.data.cards : [];
}

async function deckSummary(deckId) {
    const res = await apiPost("/api/flashcard/summarizeReviewSets", { reviewSetIDs: [deckId], now: Date.now() });
    return res?.data?.summaries?.[deckId] || null;
}

async function statistics() {
    const res = await apiPost("/api/flashcard/getStatistics", {
        now: Date.now(),
        futureDays: 30,
        timezoneOffsetMinutes: -new Date().getTimezoneOffset(),
        dashboard: true,
    });
    return res?.data || {};
}

async function blockAttrs(id) {
    const res = await apiPost("/api/attr/getBlockAttrs", { id });
    return res?.data && typeof res.data === "object" ? res.data : {};
}

function localDateKey(ts = Date.now()) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function readJsonFile(filePath) {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJsonFile(filePath, value) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

function cardPath(cardStorage) {
    return path.join(cardStorage, BACKUP_FILE_NAME);
}

async function main() {
    if (!fs.existsSync(path.join(DIST, "kernel.js"))) {
        throw new Error(`dist/kernel.js not found under ${DIST}; run pnpm build first`);
    }
    const pluginDir = path.join(ws, "data", "plugins", PLUGIN_NAME);
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.mkdirSync(path.join(home, ".config", "siyuan"), { recursive: true });
    fs.mkdirSync(tmp, { recursive: true });
    fs.cpSync(DIST, pluginDir, { recursive: true });

    // 首次启动生成 conf.json，再配置隔离工作区 trust + petal
    phase = "bootstrap";
    startKernel();
    report.kernelVersion = await waitReady();
    await stopKernel();
    const confPath = path.join(ws, "conf", "conf.json");
    const conf = readJsonFile(confPath);
    conf.bazaar = conf.bazaar || {};
    conf.bazaar.trust = true;
    conf.bazaar.petalDisabled = false;
    writeJsonFile(confPath, conf);
    const petalRoot = path.join(ws, "data", "storage", "petal");
    const cardStorage = path.join(petalRoot, PLUGIN_NAME);
    fs.mkdirSync(cardStorage, { recursive: true });
    writeJsonFile(path.join(petalRoot, "petals.json"), [{ name: PLUGIN_NAME, enabled: true }]);
    const now = Date.now();
    const today = localDateKey(now);
    const yesterday = localDateKey(now - 86400000);
    writeJsonFile(path.join(cardStorage, "revlog.json"), {
        version: 1,
        entries: [],
        days: {
            [today]: { new: 2, review: 3, forget: 1 },
            [yesterday]: { new: 1, review: 0, forget: 0 },
        },
    });
    writeJsonFile(path.join(cardStorage, "settings.json"), { version: 1, mcpWritesEnabled: false, targetNotebookId: "" });

    // 主阶段（无访问码，带 Token；启用现代 MCP 2026-07-28）
    phase = "main";
    startKernel();
    report.kernelVersion = await waitReady();
    await sleep(800);

    const rpcSocket = await connectRpcSocket("lv-cards-mcp-poc-e2e");
    check("frontend RPC WebSocket listener connected for broadcast checks", rpcSocket.isOpen, rpcSocket.url.replace(/\?.*/, "?name=…&appId=…"));

    const discover = await modernDiscover();
    const discoverResult = discover.json?.result || {};
    report.protocol.modern.discover = {
        status: discover.status,
        supportedVersions: discoverResult.supportedVersions,
        serverInfo: discoverResult._meta?.["io.modelcontextprotocol/serverInfo"] || null,
        sessionId: discover.sessionId || null,
        resultType: discoverResult.resultType || null,
        cacheScope: discoverResult.cacheScope || null,
    };
    check("modern 2026-07-28 server/discover 200 lists 2026-07-28", discover.status === 200 && Array.isArray(discoverResult.supportedVersions) && discoverResult.supportedVersions.includes("2026-07-28"), JSON.stringify(discoverResult).slice(0, 260));
    check("modern 2026-07-28 handshake is stateless (no Mcp-Session-Id)", !discover.sessionId, `sessionId=${discover.sessionId || "none"}`);

    const initUnderModern = await modernRequest("initialize", {
        protocolVersion: "2026-07-28",
        capabilities: {},
        clientInfo: { name: "probe-legacy-initialize", version: "1.0.0" },
    });
    report.protocol.initializeUnderModern = {
        status: initUnderModern.status,
        error: initUnderModern.json?.error || null,
    };
    check("modern 2026-07-28 rejects legacy initialize (stateless SEP-2575 server/discover handshake)", initUnderModern.status === 404 && initUnderModern.json?.error?.code === -32601, `status=${initUnderModern.status} code=${initUnderModern.json?.error?.code}`);

    const firstList = await modernToolsList();
    let tool = findPluginTool(firstList.tools);
    if (!tool) {
        const polled = await pollPluginTool({ present: true, timeoutMs: 20000 });
        tool = polled.tool;
        if (!polled.ok) throw new Error("plugin tool did not appear in modern tools/list");
    }
    check("modern tools/list contains plugin__siyuan_lv_cards__lv_cards__*", Boolean(tool), tool?.name || "");
    report.tool = tool.name;
    report.schema = { title: tool.title, description: tool.description, inputSchema: tool.inputSchema };
    const props = tool.inputSchema?.properties || {};
    check("tool schema action enum includes 5 read + create_card + rollback_create_card",
        JSON.stringify(props.action?.enum) === JSON.stringify(["stats", "due_summary", "list_decks", "search_cards", "daily_task_markdown", "create_card", "rollback_create_card"]),
        JSON.stringify(props.action?.enum));
    check("tool schema additionalProperties=false", tool.inputSchema?.additionalProperties === false);
    check("tool schema v2 fields present (template/notebookId/examType/options/judgeAnswer/attrSubtype)",
        Array.isArray(props.template?.enum) && props.notebookId?.type === "string" && Array.isArray(props.examType?.enum)
            && props.options?.type === "array" && Array.isArray(props.judgeAnswer?.type) && Array.isArray(props.attrSubtype?.enum),
        `template=${(props.template?.enum || []).join(",")} examType=${(props.examType?.enum || []).join(",")}`);
    check("tool description marks [read]/[write] and v2 safety guards", /\[read\]/.test(tool.description) && /\[write\]/.test(tool.description)
        && /targetNotebookId/.test(tool.description) && /validateCardEntry/.test(tool.description), tool.description.slice(0, 200));
    report.e2e.toolsCount = firstList.tools.length;
    report.e2e.pluginTools = firstList.tools.filter((item) => String(item?.name || "").startsWith("plugin__")).map((item) => item.name);

    // Seed notebooks / docs / deck / existing card
    const notebookId = await createNotebook("mcp-poc-cards");
    const otherNotebookId = await createNotebook("mcp-poc-other");
    check("created isolated test notebooks (allowed + other)", Boolean(notebookId && otherNotebookId && notebookId !== otherNotebookId), `${notebookId},${otherNotebookId}`);
    const seedQuestion = "弗洛伊德提出的精神分析学派核心观点是什么？";
    const docA = await createDocWithMdRetry(notebookId, "/seed-card-doc", `${seedQuestion}:: 潜意识、人格结构理论`);
    const blockA = await firstBlockOf(docA);
    const docB = await createDocWithMdRetry(notebookId, "/write-target-doc", "MCP 写入测试题:: 答案是 B");
    const blockB = await firstBlockOf(docB);
    const docNoAnswer = await createDocWithMdRetry(notebookId, "/no-answer-doc", "这块内容没有答案标记");
    const blockNoAnswer = await firstBlockOf(docNoAnswer);
    check("seeded source blocks A/B/no-answer", Boolean(blockA && blockB && blockNoAnswer), `${blockA},${blockB},${blockNoAnswer}`);
    const deckId = await createDeck("MCP测试卡组");
    const seedCreate = await apiPost("/api/flashcard/createQuickSources", { operationID: `op-seed-${Date.now()}`, blockIDs: [blockA], createdAt: Date.now() });
    const seedSourceId = seedCreate?.data?.sourceIDs?.[0];
    const seedCardId = seedCreate?.data?.cardIDs?.[0];
    check("native createQuickSources seeded card", Boolean(seedSourceId && seedCardId), `${seedSourceId}/${seedCardId}`);
    await apiPost("/api/flashcard/setReviewSetMemberships", {
        operationID: `op-seed-mem-${Date.now()}`,
        reviewSetID: deckId,
        cardIDs: [seedCardId],
        mode: "include",
        changedAt: Date.now(),
    });
    check("seed card enrolled in test deck", (await cardsForBlock(blockA)).length === 1);

    // ---- Read actions (modern) ----
    const stats = await modernCallTool(tool.name, { action: "stats" });
    check("modern stats ok", stats.status === 200 && stats.parsed?.ok === true, JSON.stringify(stats.parsed).slice(0, 220));
    check("stats reads revlog + native overview",
        stats.parsed.data.todayNew === 2 && stats.parsed.data.todayReviews === 3 && stats.parsed.data.todayForget === 1
            && stats.parsed.data.streak === 2 && stats.parsed.data.historyDays === 2 && stats.parsed.data.dueCount >= 1 && stats.parsed.data.totalCards === 1,
        JSON.stringify(stats.parsed.data));
    report.results.stats = stats.parsed.data;

    const due = await modernCallTool(tool.name, { action: "due_summary" });
    check("modern due_summary ok", due.status === 200 && due.parsed?.ok === true, JSON.stringify(due.parsed).slice(0, 220));
    check("due_summary counts",
        due.parsed.data.unreviewedCount >= 1 && due.parsed.data.unreviewedNewCardCount >= 1 && due.parsed.data.todayReviewedCount === 5 && due.parsed.data.totalCards === 1,
        JSON.stringify(due.parsed.data));
    report.results.due_summary = due.parsed.data;

    const decks = await modernCallTool(tool.name, { action: "list_decks" });
    const testDeck = (decks.parsed?.data?.decks || []).find((item) => item.id === deckId);
    check("modern list_decks returns test deck with card/due counts", decks.parsed?.ok === true && testDeck && testDeck.cards === 1 && testDeck.due >= 1, JSON.stringify(testDeck));
    report.results.list_decks = decks.parsed.data;

    const search = await modernCallTool(tool.name, { action: "search_cards", query: "弗洛伊德", page: 1, pageSize: 10 });
    const foundSeed = (search.parsed?.data?.cards || []).find((item) => item.cardID === seedCardId);
    check("modern search_cards query finds seeded card read-only", search.parsed?.ok === true && foundSeed && foundSeed.blockID === blockA, JSON.stringify(search.parsed?.data?.total));
    const searchDeck = await modernCallTool(tool.name, { action: "search_cards", deckId, pageSize: 10 });
    check("search_cards deckId returns seeded card", searchDeck.parsed?.ok === true && (searchDeck.parsed.data.cards || []).some((item) => item.cardID === seedCardId), JSON.stringify(searchDeck.parsed?.data?.total));
    const searchTag = await modernCallTool(tool.name, { action: "search_cards", tag: "nonexistent-tag" });
    check("search_cards tag returns empty", searchTag.parsed?.ok === true && searchTag.parsed.data.total === 0);
    report.results.search_cards = { query: { total: search.parsed.data.total, firstTitle: foundSeed?.title }, deckId: searchDeck.parsed.data.total, tag: searchTag.parsed.data.total };

    const daily = await modernCallTool(tool.name, { action: "daily_task_markdown" });
    check("modern daily_task_markdown pending checkbox", daily.parsed?.ok === true && daily.parsed.data.dueCount >= 1 && daily.parsed.data.markdown === `- [ ] 记忆复习：今日待复习 ${daily.parsed.data.dueCount} 张闪卡`, JSON.stringify(daily.parsed.data));
    report.results.daily_task_markdown = daily.parsed.data;

    // ---- Write switch default off ----
    const disabledRes = await modernCallTool(tool.name, { action: "create_card", sourceBlockId: blockB, deckId, dryRun: true });
    check("create_card rejected while writes disabled", disabledRes.parsed?.ok === false && disabledRes.parsed?.error?.code === "MCP_WRITES_DISABLED", JSON.stringify(disabledRes.parsed).slice(0, 240));
    check("disabled rejection explains how to enable", /mcpWritesEnabled=true/.test(String(disabledRes.parsed?.error?.message || "")), String(disabledRes.parsed?.error?.message || "").slice(0, 160));
    await sleep(300);
    check("no card/backup/broadcast when writes disabled", (await cardsForBlock(blockB)).length === 0 && !fs.existsSync(cardPath(cardStorage)) && rpcSocket.messages.length === 0, `broadcasts=${rpcSocket.messages.length}`);
    report.results.create_disabled = disabledRes.parsed;

    // Enable writes; strict target notebook = seeded notebook
    const setSettings = (patch = {}) => writeJsonFile(path.join(cardStorage, "settings.json"), {
        version: 1,
        mcpWritesEnabled: true,
        targetNotebookId: notebookId,
        ...patch,
    });
    setSettings();

    // ---- Strict target notebook policy ----
    const mismatch = await modernCallTool(tool.name, { action: "create_card", content: "独有题目甲:: 独有答案甲", notebookId: otherNotebookId, dryRun: true });
    check("content rejects notebookId conflicting with configured targetNotebookId", mismatch.parsed?.ok === false && mismatch.parsed?.error?.code === "notebook_not_allowed", JSON.stringify(mismatch.parsed).slice(0, 220));

    setSettings({ targetNotebookId: "" });
    const missingNotebook = await modernCallTool(tool.name, { action: "create_card", content: "独有题目甲:: 独有答案甲", dryRun: true });
    check("content without targetNotebookId/notebookId is rejected (notebook_required)", missingNotebook.parsed?.ok === false && missingNotebook.parsed?.error?.code === "notebook_required", JSON.stringify(missingNotebook.parsed).slice(0, 220));
    const explicitNotebook = await modernCallTool(tool.name, { action: "create_card", content: "独有题目甲:: 独有答案甲", notebookId, dryRun: true });
    check("content with explicit notebookId previews without writing", explicitNotebook.parsed?.ok === true && explicitNotebook.parsed.data.preview.plan.notebookId === notebookId && explicitNotebook.parsed.data.preview.plan.notebookSource === "explicit"
        && (await cardsForBlock(blockB)).length === 0, JSON.stringify(explicitNotebook.parsed?.data?.preview?.plan?.notebookSource));
    setSettings();
    check("no broadcast for notebook/gate dryRun rejections", rpcSocket.messages.length === 0, `broadcasts=${rpcSocket.messages.length}`);

    // ---- Entry gate on source blocks ----
    const plainGate = await modernCallTool(tool.name, { action: "create_card", sourceBlockId: blockNoAnswer, deckId, dryRun: true });
    check("source block without answer marker/attr rejected by entry gate", plainGate.parsed?.ok === false && plainGate.parsed?.error?.code === "invalid_card", JSON.stringify(plainGate.parsed).slice(0, 260));
    const existingBlock = await modernCallTool(tool.name, { action: "create_card", sourceBlockId: blockA, deckId, dryRun: true });
    check("source block already having card rejected (already_has_card)", existingBlock.parsed?.ok === false && existingBlock.parsed?.error?.code === "already_has_card", JSON.stringify(existingBlock.parsed).slice(0, 220));
    const templateWithBlock = await modernCallTool(tool.name, { action: "create_card", sourceBlockId: blockB, deckId, template: "qa", dryRun: true });
    check("template args rejected on sourceBlockId path", templateWithBlock.parsed?.ok === false && templateWithBlock.parsed?.error?.code === "invalid_arguments", JSON.stringify(templateWithBlock.parsed).slice(0, 220));

    // ---- Duplicate / near-duplicate checks ----
    const dupExact = await modernCallTool(tool.name, { action: "create_card", content: `${seedQuestion} :: 潜意识、人格结构理论！`, deckId, dryRun: true });
    const dupExactCode = dupExact.parsed?.error?.code;
    check("duplicate card rejected before preview (duplicate_card or near_duplicate)",
        dupExact.parsed?.ok === false && (dupExactCode === "duplicate_card" || dupExactCode === "near_duplicate"),
        `code=${dupExactCode}`);
    const dupNear = await modernCallTool(tool.name, { action: "create_card", content: `${seedQuestion}:: 潜意识与人格结构学说`, deckId, dryRun: true });
    check("near-duplicate card rejected before preview (near_duplicate)", dupNear.parsed?.ok === false && dupNear.parsed?.error?.code === "near_duplicate", JSON.stringify(dupNear.parsed).slice(0, 260));
    check("gate/duplicate checks wrote nothing and sent no broadcast", (await cardsForBlock(blockB)).length === 0 && !fs.existsSync(cardPath(cardStorage)) && rpcSocket.messages.length === 0, `broadcasts=${rpcSocket.messages.length}`);
    report.results.duplicates = { exactCode: dupExactCode, nearCode: dupNear.parsed?.error?.code };

    // ---- Source block write flow (legacy E2E scenario, now gate + duplicate checked + broadcast) ----
    const preview = await modernCallTool(tool.name, { action: "create_card", sourceBlockId: blockB, deckId, dryRun: true });
    check("create_card dryRun preview ok", preview.parsed?.ok === true && preview.parsed.data?.dryRun === true, JSON.stringify(preview.parsed).slice(0, 260));
    check("dryRun preview has template/plan/validation/confirmToken",
        /^cfm_/.test(String(preview.parsed?.data?.confirmToken || "")) && preview.parsed.data.preview.plan.sourceType === "block"
            && preview.parsed.data.preview.plan.template === "source_block" && preview.parsed.data.preview.plan.deck.id === deckId
            && preview.parsed.data.preview.plan.validation?.entryGate === "passed" && preview.parsed.data.preview.plan.validation?.duplicateCheck?.scanned >= 1,
        JSON.stringify(preview.parsed?.data?.preview?.plan?.validation));
    check("dryRun performs no write (block B still 0 cards, no backup, no broadcast)",
        (await cardsForBlock(blockB)).length === 0 && !fs.existsSync(cardPath(cardStorage)) && rpcSocket.messages.length === 0,
        `cards=${(await cardsForBlock(blockB)).length} broadcasts=${rpcSocket.messages.length}`);
    report.results.create_preview = { dryRun: preview.parsed.data?.dryRun, tokenPrefix: String(preview.parsed.data.confirmToken).slice(0, 7), plan: preview.parsed.data.preview.plan };

    const noToken = await modernCallTool(tool.name, { action: "create_card", sourceBlockId: blockB, deckId, dryRun: false });
    check("create_card dryRun:false without confirmToken rejected", noToken.parsed?.ok === false && noToken.parsed?.error?.code === "CONFIRM_REQUIRED" && (await cardsForBlock(blockB)).length === 0, JSON.stringify(noToken.parsed).slice(0, 200));

    const confirm = await modernCallTool(tool.name, { action: "create_card", sourceBlockId: blockB, deckId, dryRun: false, confirmToken: preview.parsed.data.confirmToken });
    check("create_card confirm writes card", confirm.parsed?.ok === true && confirm.parsed?.data?.result?.writesEnabled === true && confirm.parsed.data.result.created.cardIDs.length === 1, JSON.stringify(confirm.parsed).slice(0, 280));
    const newCardId = confirm.parsed.data.result.created.cardIDs[0];
    const newSourceId = confirm.parsed.data.result.created.sourceIDs[0];
    check("confirm readback found card", confirm.parsed.data.readback.cards.every((item) => item.found === true));
    check("confirm native readback sees new card + membership", (await cardsForBlock(blockB)).length === 1 && (await deckSummary(deckId)).cards === 2 && (await statistics()).overview.currentCards === 2, JSON.stringify(await deckSummary(deckId)));
    const journalPath = cardPath(cardStorage);
    check("backup journal recorded status done + template", fs.existsSync(journalPath) && readJsonFile(journalPath).entries.some((entry) => entry.id === confirm.parsed.data.result.backupId && entry.status === "done" && entry.template === "source_block"), "");
    check("confirm reports broadcast sent", confirm.parsed.data.result.broadcast?.event === MCP_CARDS_CHANGED_EVENT && confirm.parsed.data.result.broadcast?.sent === true, JSON.stringify(confirm.parsed.data.result.broadcast));
    const createNotice = await rpcSocket.waitForNotice("create_card", 4000);
    check("frontend RPC WebSocket received create_card broadcast notice",
        Boolean(createNotice) && createNotice.source === "mcp" && createNotice.cardIDs.includes(newCardId) && createNotice.deckID === deckId && createNotice.blockIDs.includes(blockB),
        JSON.stringify(createNotice).slice(0, 300));
    report.results.broadcast_create = createNotice;
    const afterCreateList = await modernCallTool(tool.name, { action: "list_decks" });
    check("post-write read tool immediately reflects updated deck/count (no page reload)",
        (afterCreateList.parsed?.data?.decks || []).find((item) => item.id === deckId)?.cards === 2, JSON.stringify((afterCreateList.parsed?.data?.decks || []).find((item) => item.id === deckId)));
    report.results.create_confirm = {
        cardIDs: confirm.parsed.data.result.created.cardIDs,
        sourceIDs: confirm.parsed.data.result.created.sourceIDs,
        rollbackTokenPrefix: String(confirm.parsed.data.rollbackToken || "").slice(0, 5),
        backupId: confirm.parsed.data.result.backupId,
        broadcast: confirm.parsed.data.result.broadcast,
    };

    const replay = await modernCallTool(tool.name, { action: "create_card", sourceBlockId: blockB, deckId, dryRun: false, confirmToken: preview.parsed.data.confirmToken });
    check("confirmToken cannot be replayed", replay.parsed?.ok === false && replay.parsed?.error?.code === "CONFIRM_TOKEN_INVALID", JSON.stringify(replay.parsed).slice(0, 180));

    const rollback = await modernCallTool(tool.name, { action: "rollback_create_card", rollbackToken: confirm.parsed.data.rollbackToken });
    check("rollback_create_card ok", rollback.parsed?.ok === true && rollback.parsed.data.rolledBack === true && rollback.parsed.data.result.readback.cardsGone === true, JSON.stringify(rollback.parsed).slice(0, 240));
    check("rollback removes active card/membership and restores active deck count",
        (await cardsForBlock(blockB)).length === 0 && (await deckSummary(deckId)).cards === 1,
        JSON.stringify({ activeCards: (await cardsForBlock(blockB)).length, deck: await deckSummary(deckId) }));
    check("rollback journal updated", readJsonFile(journalPath).entries.some((entry) => entry.id === confirm.parsed.data.result.backupId && entry.status === "rolledBack"));
    check("rollback reports broadcast sent", rollback.parsed.data.result.broadcast?.sent === true, JSON.stringify(rollback.parsed.data.result.broadcast));
    const rollbackNotice = await rpcSocket.waitForNotice("rollback_create_card", 4000);
    check("frontend RPC WebSocket received rollback_create_card broadcast notice",
        Boolean(rollbackNotice) && rollbackNotice.cardIDs.includes(newCardId) && rollbackNotice.deckID === deckId, JSON.stringify(rollbackNotice).slice(0, 260));
    report.results.broadcast_rollback = rollbackNotice;
    const afterRollbackList = await modernCallTool(tool.name, { action: "list_decks" });
    check("post-rollback read tool immediately reflects restored deck count (no page reload)",
        (afterRollbackList.parsed?.data?.decks || []).find((item) => item.id === deckId)?.cards === 1, JSON.stringify((afterRollbackList.parsed?.data?.decks || []).find((item) => item.id === deckId)));
    report.results.create_rollback = {
        removedCardIDs: rollback.parsed.data.result.removedCardIDs,
        removedSourceIDs: rollback.parsed.data.result.removedSourceIDs,
        attrsRestored: rollback.parsed.data.result.attrsRestored,
        newCardId,
        newSourceId,
    };
    const msgsBeforeIdempotent = rpcSocket.messages.length;
    const rollbackAgain = await modernCallTool(tool.name, { action: "rollback_create_card", rollbackToken: confirm.parsed.data.rollbackToken });
    await sleep(250);
    check("rollback token is single-use and rejects replay without re-broadcast", rollbackAgain.parsed?.ok === false && rollbackAgain.parsed?.error?.code === "ROLLBACK_TOKEN_INVALID" && rpcSocket.messages.length === msgsBeforeIdempotent, `broadcasts=${rpcSocket.messages.length}`);

    // ---- Structured exam card content path ----
    const invalidMatrix = [
        [{ examType: "single", content: "题干", options: ["仅一个"], answerKeys: "A" }, "choice_options_required"],
        [{ examType: "single", content: "题干", options: Array.from({ length: 11 }, (_, i) => `选项${i}`), answerKeys: "A" }, "choice_options_too_many"],
        [{ examType: "single", content: "题干", options: ["甲", "乙"], answerKeys: "AB" }, "single_choice_needs_one_key"],
        [{ examType: "single", content: "题干", options: ["甲", "乙"], answerKeys: "C" }, "answer_key_out_of_range"],
        [{ examType: "multiple", content: "题干", options: ["甲", "乙", "丙"], answerKeys: "A" }, "multiple_choice_needs_two_keys"],
        [{ examType: "judge", content: "判断题", judgeAnswer: "不确定" }, "invalid_judge_answer"],
        [{ examType: "judge", content: "判断题", judgeAnswer: true, options: ["甲"] }, "options_not_allowed"],
        [{ examType: "fill", content: "填空题", answerKeys: "   " }, "missing_answer"],
    ];
    const msgsBeforeStructured = rpcSocket.messages.length;
    const invalidResults = {};
    for (const [extra, code] of invalidMatrix) {
        const res = await modernCallTool(tool.name, { action: "create_card", ...extra, deckId, dryRun: true });
        invalidResults[code] = res.parsed?.error?.code;
        check(`structured invalid rejected with ${code}`, res.parsed?.ok === false && res.parsed?.error?.code === code, JSON.stringify(res.parsed).slice(0, 200));
    }
    await sleep(250);
    report.results.structured_invalid = invalidResults;
    check("structured invalid matrix wrote nothing and sent no broadcast",
        (await cardsForBlock(blockB)).length === 0 && (await deckSummary(deckId)).cards === 1 && rpcSocket.messages.length === msgsBeforeStructured,
        `broadcasts=${rpcSocket.messages.length}`);
    const choiceArgs = {
        action: "create_card",
        template: "choice",
        examType: "single",
        content: "地球绕太阳公转一周大约需要多长时间？",
        options: ["A. 1 天", "B. 365 天", "C. 10 年"],
        answerKeys: "答案：b",
        analysis: "公转周期约一年",
        deckId,
        dryRun: true,
    };
    const choicePreview = await modernCallTool(tool.name, choiceArgs);
    check("structured single choice preview ok with normalized answer/attrs", choicePreview.parsed?.ok === true
        && choicePreview.parsed.data.preview.plan.template === "choice" && choicePreview.parsed.data.preview.plan.examType === "single"
        && choicePreview.parsed.data.preview.plan.normalized?.answer === "B" && choicePreview.parsed.data.preview.plan.blocks?.[0]?.attrs?.["custom-exam-answer"] === "B"
        && choicePreview.parsed.data.preview.plan.notebookSource === "configured-target", JSON.stringify(choicePreview.parsed).slice(0, 600));
    const choiceConfirmArgs = { ...choiceArgs };
    delete choiceConfirmArgs.dryRun;
    const choiceConfirm = await modernCallTool(tool.name, { ...choiceConfirmArgs, dryRun: false, confirmToken: choicePreview.parsed.data.confirmToken });
    const choiceCreated = choiceConfirm.parsed?.data?.result?.created;
    check("structured choice confirm creates card with persisted custom-exam-* attrs", choiceConfirm.parsed?.ok === true && Boolean(choiceCreated?.docID && choiceCreated?.blockID && choiceCreated?.cardIDs?.length === 1)
        && choiceConfirm.parsed.data.readback.blocks?.[0]?.attrs?.["custom-exam-type"] === "single"
        && choiceConfirm.parsed.data.readback.blocks?.[0]?.attrs?.["custom-exam-answer"] === "B",
        JSON.stringify(choiceConfirm.parsed?.data?.readback).slice(0, 260));
    const choiceAttrs = await blockAttrs(choiceCreated.blockID);
    check("native block attrs persisted before card creation", choiceAttrs["custom-exam-type"] === "single" && choiceAttrs["custom-exam-answer"] === "B" && choiceAttrs["custom-exam-analysis"] === "公转周期约一年", JSON.stringify(choiceAttrs).slice(0, 220));
    check("structured choice card readable via native + MCP search", (await cardsForBlock(choiceCreated.blockID)).length === 1 && (await deckSummary(deckId)).cards === 2, JSON.stringify(await deckSummary(deckId)));
    const choiceSearch = await modernCallTool(tool.name, { action: "search_cards", query: "地球绕太阳", pageSize: 10 });
    check("search_cards finds newly created structured choice card", choiceSearch.parsed?.ok === true && (choiceSearch.parsed.data.cards || []).some((item) => item.cardID === choiceCreated.cardIDs[0]), JSON.stringify(choiceSearch.parsed?.data?.total));
    const choiceNotice = await rpcSocket.waitForNotice("create_card", 4000);
    check("structured choice write broadcasts notice", Boolean(choiceNotice) && choiceNotice.cardIDs.includes(choiceCreated.cardIDs[0]) && choiceNotice.docID === choiceCreated.docID, JSON.stringify(choiceNotice).slice(0, 240));
    report.results.create_choice = {
        created: { docID: choiceCreated.docID, blockID: choiceCreated.blockID, cardIDs: choiceCreated.cardIDs },
        normalized: choiceConfirm.parsed.data.result.normalized,
        broadcast: choiceConfirm.parsed.data.result.broadcast,
    };
    const choiceRollback = await modernCallTool(tool.name, { action: "rollback_create_card", rollbackToken: choiceConfirm.parsed.data.rollbackToken });
    check("structured choice rollback deletes document/card and restores deck count", choiceRollback.parsed?.ok === true
        && choiceRollback.parsed.data.result.deletedDocID === choiceCreated.docID && (await cardsForBlock(choiceCreated.blockID)).length === 0 && (await deckSummary(deckId)).cards === 1,
        JSON.stringify(choiceRollback.parsed).slice(0, 240));
    const choiceRollbackNotice = await rpcSocket.waitForNotice("rollback_create_card", 4000);
    check("structured choice rollback broadcasts notice", Boolean(choiceRollbackNotice) && choiceRollbackNotice.cardIDs.includes(choiceCreated.cardIDs[0]), JSON.stringify(choiceRollbackNotice).slice(0, 220));

    // ---- Frontend template qa (attribute Q&A) + cloze preview ----
    const qaArgs = { action: "create_card", template: "qa", content: "什么是哈希表？", back: "通过散列函数把键映射到值的数据结构。", deckId, dryRun: true };
    const qaPreview = await modernCallTool(tool.name, qaArgs);
    check("template qa preview mirrors frontend serializer", qaPreview.parsed?.ok === true && qaPreview.parsed.data.preview.plan.template === "qa"
        && qaPreview.parsed.data.preview.plan.blocks?.[0]?.attrs?.["custom-riff-title"] === "什么是哈希表？"
        && qaPreview.parsed.data.preview.plan.blocks?.[0]?.attrs?.["custom-lv-card-type"] === "qa", JSON.stringify(qaPreview.parsed?.data?.preview?.plan).slice(0, 240));
    const qaConfirmArgs = { ...qaArgs };
    delete qaConfirmArgs.dryRun;
    const qaConfirm = await modernCallTool(tool.name, { ...qaConfirmArgs, dryRun: false, confirmToken: qaPreview.parsed.data.confirmToken });
    check("template qa confirm creates attribute-QA card with title attr", qaConfirm.parsed?.ok === true && Boolean(qaConfirm.parsed.data.result.created?.blockID)
        && qaConfirm.parsed.data.readback.blocks?.[0]?.attrs?.["custom-riff-title"] === "什么是哈希表？", JSON.stringify(qaConfirm.parsed).slice(0, 280));
    await rpcSocket.waitForNotice("create_card", 4000);
    const qaRollback = await modernCallTool(tool.name, { action: "rollback_create_card", rollbackToken: qaConfirm.parsed.data.rollbackToken });
    check("template qa rollback deletes doc/card", qaRollback.parsed?.ok === true && qaRollback.parsed.data.result.deletedDocID === qaConfirm.parsed.data.result.created.docID && (await deckSummary(deckId)).cards === 1, JSON.stringify(qaRollback.parsed).slice(0, 220));
    await rpcSocket.waitForNotice("rollback_create_card", 4000);
    report.results.create_qa = { created: qaConfirm.parsed.data.result.created, attrs: qaConfirm.parsed.data.readback.blocks?.[0]?.attrs };

    const clozePreview = await modernCallTool(tool.name, { action: "create_card", template: "cloze", content: "细胞有氧呼吸的主要场所是____。", back: "线粒体", deckId, dryRun: true });
    check("template cloze preview fills ____ with ==answer==", clozePreview.parsed?.ok === true && clozePreview.parsed.data.preview.plan.blocks?.[0]?.preview === "细胞有氧呼吸的主要场所是==线粒体==。", JSON.stringify(clozePreview.parsed?.data?.preview?.plan).slice(0, 220));
    const seqPreview = await modernCallTool(tool.name, { action: "create_card", template: "sequence", content: "敏捷价值观", back: "个体和互动\n工作的软件\n响应变化", deckId, dryRun: true });
    check("template sequence preview includes custom-lv-card-type/attrs", seqPreview.parsed?.ok === true && seqPreview.parsed.data.preview.plan.blocks?.[0]?.attrs?.["custom-lv-card-type"] === "sequence", JSON.stringify(seqPreview.parsed?.data?.preview?.plan).slice(0, 220));

    // ---- Template dual（双向多卡）----
    const dualArgs = { action: "create_card", template: "dual", content: "HTTP ::: 超文本传输协议", deckId, dryRun: true };
    const dualPreview = await modernCallTool(tool.name, dualArgs);
    check("template dual preview produces 2 blocks with dual attrs", dualPreview.parsed?.ok === true && dualPreview.parsed.data.preview.plan.cardKind === "dual"
        && dualPreview.parsed.data.preview.plan.cardCount === 2 && dualPreview.parsed.data.preview.plan.blocks?.length === 2
        && dualPreview.parsed.data.preview.plan.blocks[0]?.attrs?.["custom-lv-dual-direction"] === "forward"
        && dualPreview.parsed.data.preview.plan.blocks[1]?.attrs?.["custom-lv-dual-direction"] === "reverse", JSON.stringify(dualPreview.parsed?.data?.preview?.plan?.blocks).slice(0, 260));
    const dualConfirmArgs = { ...dualArgs };
    delete dualConfirmArgs.dryRun;
    const dualConfirm = await modernCallTool(tool.name, { ...dualConfirmArgs, dryRun: false, confirmToken: dualPreview.parsed.data.confirmToken });
    const dualCreated = dualConfirm.parsed?.data?.result?.created;
    check("template dual confirm creates 2 cards in 1 document/enrolls both", dualConfirm.parsed?.ok === true && dualCreated?.cardIDs?.length === 2 && dualCreated?.blockIDs?.length === 2
        && Boolean(dualCreated?.docID) && (await cardsForBlock(dualCreated.blockIDs[0])).length === 1 && (await cardsForBlock(dualCreated.blockIDs[1])).length === 1
        && (await deckSummary(deckId)).cards === 3, JSON.stringify({ created: dualCreated, deck: await deckSummary(deckId) }));
    const dualAttrs0 = await blockAttrs(dualCreated.blockIDs[0]);
    const dualAttrs1 = await blockAttrs(dualCreated.blockIDs[1]);
    check("template dual persisted dual attrs on both blocks", dualAttrs0["custom-lv-dual-direction"] === "forward" && dualAttrs1["custom-lv-dual-direction"] === "reverse"
        && dualAttrs0["custom-lv-dual-card"] === "true" && dualAttrs1["custom-lv-dual-card"] === "true", JSON.stringify({ dualAttrs0, dualAttrs1 }).slice(0, 260));
    const dualNotice = await rpcSocket.waitForNotice("create_card", 4000);
    check("template dual write broadcasts both card IDs and block IDs", Boolean(dualNotice) && dualNotice.cardIDs.length >= 2 && dualNotice.blockIDs.length === 2 && dualNotice.docID === dualCreated.docID, JSON.stringify(dualNotice).slice(0, 250));
    const dualRollback = await modernCallTool(tool.name, { action: "rollback_create_card", rollbackToken: dualConfirm.parsed.data.rollbackToken });
    check("template dual rollback deletes document and both cards", dualRollback.parsed?.ok === true && dualRollback.parsed.data.result.deletedDocID === dualCreated.docID
        && (await cardsForBlock(dualCreated.blockIDs[0])).length === 0 && (await cardsForBlock(dualCreated.blockIDs[1])).length === 0 && (await deckSummary(deckId)).cards === 1, JSON.stringify(dualRollback.parsed).slice(0, 260));
    const dualRollbackNotice = await rpcSocket.waitForNotice("rollback_create_card", 4000);
    check("template dual rollback broadcasts notice", Boolean(dualRollbackNotice) && dualRollbackNotice.cardIDs.length >= 2, JSON.stringify(dualRollbackNotice).slice(0, 220));
    report.results.create_dual = { created: dualCreated, broadcast: dualConfirm.parsed.data.result.broadcast, rollback: { deletedDocID: dualRollback.parsed.data.result.deletedDocID } };

    // ---- Legacy 2025-03-26 compatibility full flow ----
    const legacy = await legacyFullFlow();
    report.protocol.legacy = { initProtocol: legacy.init?.result?.protocolVersion, toolsCount: legacy.tools.length, session: true };
    const legacyStats = await legacyCallTool(tool.name, { action: "stats" });
    // 3.9 的 getStatistics.overview.currentCards 会把已删除卡（generationStatus=deleted）计入，
    // 因此这里断言今天流水与 due 仍正确、总卡数≥1；精确活跃卡数由 list_decks/search_cards 校验。
    check("legacy tools/call stats returns current state", legacyStats.status === 200 && legacyStats.parsed?.ok === true && legacyStats.parsed.data.totalCards >= 1 && legacyStats.parsed.data.dueCount >= 1 && legacyStats.parsed.data.todayNew === 2, JSON.stringify(legacyStats.parsed?.data));
    const legacyDeck = await legacyCallTool(tool.name, { action: "list_decks" });
    check("legacy tools/call list_decks sees test deck 1 card", legacyDeck.status === 200 && legacyDeck.parsed?.ok === true && (legacyDeck.parsed.data.decks || []).find((item) => item.id === deckId)?.cards === 1, JSON.stringify((legacyDeck.parsed?.data?.decks || []).find((item) => item.id === deckId)));
    const legacyPreview = await legacyCallTool(tool.name, { action: "create_card", sourceBlockId: blockB, deckId, dryRun: true });
    check("legacy tools/call create_card dryRun preview works", legacyPreview.status === 200 && legacyPreview.parsed?.ok === true && legacyPreview.parsed.data.preview.plan.template === "source_block", JSON.stringify(legacyPreview.parsed).slice(0, 220));

    await rpcSocket.close();
    report.results.broadcast_total = rpcSocket.messages.length;
    await stopKernel();

    // ---- exposurePolicy deny / allow（现代协议）----
    phase = "exposure-deny";
    const conf2 = readJsonFile(confPath);
    conf2.ai = conf2.ai || {};
    conf2.ai.mcp = conf2.ai.mcp || { servers: [] };
    conf2.ai.mcp.exposurePolicy = { default: "deny", overrides: {} };
    writeJsonFile(confPath, conf2);
    startKernel();
    await waitReady();
    await sleep(900);
    const denyDiscover = await modernDiscover();
    const denyList = await modernToolsList();
    check("exposurePolicy default=deny hides plugin tool under modern protocol", denyDiscover.status === 200 && denyList.res.status === 200 && !findPluginTool(denyList.tools), `tools=${denyList.tools.length}`);
    report.results.exposureDeny = { toolsCount: denyList.tools.length, pluginToolPresent: Boolean(findPluginTool(denyList.tools)) };
    await stopKernel();

    phase = "exposure-allow";
    const conf3 = readJsonFile(confPath);
    conf3.ai.mcp.exposurePolicy = { default: "deny", overrides: { "plugin/backend/siyuan-lv-cards/lv_cards": "allow" } };
    writeJsonFile(confPath, conf3);
    startKernel();
    await waitReady();
    await sleep(900);
    const allowList = await modernToolsList();
    const allowTool = findPluginTool(allowList.tools);
    check("exposurePolicy allowlist override exposes plugin tool under modern protocol", allowList.res.status === 200 && Boolean(allowTool),
        allowTool?.name || `tools=${allowList.tools.length}`);
    report.results.exposureAllow = { toolsCount: allowList.tools.length, pluginTool: allowTool?.name || null };
    await stopKernel();

    // ---- Readonly + auth (isolated accessAuthCode) ----
    phase = "readonly-auth";
    startKernel({ accessCode: ACCESS_CODE, readonly: true });
    await waitReady();
    await sleep(700);
    legacySessionId = "";
    const cardsBefore = (await apiPost("/api/flashcard/queryCards", {
        query: { version: 1, root: { operator: "matchAll" } },
        options: { now: Date.now(), includeInactive: false, includeSuspended: true, includeBuried: true, includePaused: true, includeConflicts: true, groupBySource: false, limit: 20, offset: 0 },
    }))?.data?.cards?.length ?? -1;
    const unauthLegacy = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9901, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "noauth", version: "1" } } }),
    });
    check("MCP without token returns 401 (isolated accessAuthCode)", unauthLegacy.status === 401, `status=${unauthLegacy.status}`);
    const unauthModern = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2026-07-28",
            "Mcp-Method": "tools/list",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9902, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }),
    });
    check("modern MCP without token returns 401", unauthModern.status === 401, `status=${unauthModern.status}`);
    const badToken = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26", Authorization: "Token definitely-invalid-token" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9903, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "bad", version: "1" } } }),
    });
    check("MCP with invalid token returns 401", badToken.status === 401, `status=${badToken.status}`);
    const roRes = await modernToolsList();
    const roJson = roRes.res.json || {};
    check("readonly mode blocks POST /mcp before tool execution", roRes.res.status === 200 && roJson?.code === -1, `status=${roRes.res.status} body=${JSON.stringify(roJson).slice(0, 180)}`);
    const cardsAfter = (await apiPost("/api/flashcard/queryCards", {
        query: { version: 1, root: { operator: "matchAll" } },
        options: { now: Date.now(), includeInactive: false, includeSuspended: true, includeBuried: true, includePaused: true, includeConflicts: true, groupBySource: false, limit: 20, offset: 0 },
    }))?.data?.cards?.length ?? -2;
    check("readonly/auth rejected calls did not modify cards", cardsBefore === cardsAfter && cardsAfter === 1, `before=${cardsBefore} after=${cardsAfter}`);
    report.results.readonlyAuth = {
        noTokenLegacyStatus: unauthLegacy.status,
        noTokenModernStatus: unauthModern.status,
        invalidTokenStatus: badToken.status,
        readonlyResponse: roJson,
        cardsBefore,
        cardsAfter,
    };
    await stopKernel();

    // ---- Disabled plugin removes tool ----
    phase = "disabled-restart";
    const conf4 = readJsonFile(confPath);
    conf4.ai.mcp.exposurePolicy = { default: "allow", overrides: {} };
    writeJsonFile(confPath, conf4);
    writeJsonFile(path.join(petalRoot, "petals.json"), [{ name: PLUGIN_NAME, enabled: false }]);
    startKernel();
    await waitReady();
    await sleep(900);
    const offList = await modernToolsList();
    check("disabled plugin removes tool from tools/list (restart)", offList.res.status === 200 && !findPluginTool(offList.tools), `tools=${offList.tools.length}`);
    report.results.disabledRestart = { toolsCount: offList.tools.length, pluginToolPresent: Boolean(findPluginTool(offList.tools)) };
    await stopKernel();

    // ---- Secret leak check ----
    const artifacts = [];
    for (const artifactPath of [logPath, journalPath]) {
        if (fs.existsSync(artifactPath)) artifacts.push({ path: artifactPath, text: fs.readFileSync(artifactPath, "utf8") });
    }
    artifacts.push({ path: "report", text: JSON.stringify(report) });
    const leaked = artifacts.filter((artifact) => token && artifact.text.includes(token)).map((artifact) => artifact.path);
    const accessLeaked = artifacts.filter((artifact) => artifact.text.includes(ACCESS_CODE)).map((artifact) => artifact.path);
    check("no API token string in kernel log/journal/report", leaked.length === 0, leaked.join(","));
    check("no access code string in kernel log/journal/report", accessLeaked.length === 0, accessLeaked.join(","));
    const rawTokenPattern = /(?:cfm|rb|lvconf|lvrb)_[A-Za-z0-9_]{8,}/;
    const reportText = JSON.stringify(report);
    const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    check("no raw confirmToken/rollbackToken printed into report/kernel log",
        !rawTokenPattern.test(reportText) && !rawTokenPattern.test(logText),
        `report=${rawTokenPattern.test(reportText)} log=${rawTokenPattern.test(logText)}`);
    report.secretsCheck = { tokenLeaked: leaked, accessCodeLeaked: accessLeaked, rawTokenPatternClean: true };

    report.finishedAt = new Date().toISOString();
    report.ok = report.checks.every((item) => item.ok);
    console.log(`ALL_E2E_CHECKS_OK=${report.ok} checks=${report.checks.length}`);
}

main().catch((error) => {
    report.failedPhase = phase;
    const safeError = redactSensitiveText(error?.stack || error);
    report.errors.push(safeError);
    console.error("E2E_ERROR", safeError);
}).finally(async () => {
    await stopKernel();
    try {
        fs.mkdirSync(E2E_OUT_DIR, { recursive: true });
        if (fs.existsSync(logPath)) fs.copyFileSync(logPath, path.join(E2E_OUT_DIR, "mcp-e2e-cards-kernel.log"));
        // 备份日志含 rollbackToken（可撤销已建卡），不复制到输出目录；临时工作区结束即删除。
        report.cleanup.tempRoot = root;
        report.cleanup.tempRootRemoved = false;
        fs.writeFileSync(path.join(E2E_OUT_DIR, "mcp-e2e-cards-results.json"), JSON.stringify(report, null, 2), "utf8");
    } catch (error) {
        console.log("failed writing artifacts", String(error?.message || error));
    }
    try {
        fs.rmSync(root, { recursive: true, force: true });
        report.cleanup.tempRootRemoved = !fs.existsSync(root);
        console.log("cleaned temp root:", !fs.existsSync(root));
    } catch (error) {
        console.log("failed to clean temp root:", String(error?.message || error));
    }
    try {
        // rewrite cleanup flags after removal (report JSON on disk stays current)
        fs.writeFileSync(path.join(E2E_OUT_DIR, "mcp-e2e-cards-results.json"), JSON.stringify(report, null, 2), "utf8");
    } catch { /* ignore */ }
    console.log("RESULTS_FILE=" + path.join(E2E_OUT_DIR, "mcp-e2e-cards-results.json"));
    console.log("KERNEL_LOG_FILE=" + path.join(E2E_OUT_DIR, "mcp-e2e-cards-kernel.log"));
    process.exitCode = report.ok ? 0 : 1;
});
