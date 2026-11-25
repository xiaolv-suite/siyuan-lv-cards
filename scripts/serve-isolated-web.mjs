/**
 * 小驴闪卡 · 隔离环境独立网页服务脚本 (serve-isolated-web.mjs)
 *
 * 全链路 Fail-Closed 归属围栏：
 * 1. 强制固定受管沙箱根目录（os.tmpdir()/lv-cards-isolated-sandbox），禁止外部路径与符号链接/重解析点逃逸；
 * 2. 专属 owner marker 文件（.lv-cards-isolated-sandbox.json），绑定 owner / pid / workspace / canonicalWorkspace / port / startedAt；
 * 3. --clean 删除前严格核验：受管沙箱根内 + 合法 owner marker + 受管内核确认停止，任一不满足即 fail-closed 拒绝；
 * 4. --reload 部署前严格核验：真实监听 PID + 进程映像为 SiYuan-Kernel.exe + 精确解析 --workspace/--port + owner marker 匹配；
 * 5. stopRunningKernel 采用命令行词法分词精确参数解析（非子串匹配），无法核验即拒绝终止。
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const DIST = path.join(REPO_ROOT, "dist");
export const PLUGIN_ID = "siyuan-lv-cards";
export const DEFAULT_PORT = 43930;
export const MANAGED_SANDBOX_ROOT = path.join(os.tmpdir(), "lv-cards-isolated-sandbox");
export const DEFAULT_WORKSPACE = path.join(MANAGED_SANDBOX_ROOT, "default");
export const OWNER_MARKER_FILE = ".lv-cards-isolated-sandbox.json";
export const OWNER_MARKER_NAME = "siyuan-lv-cards-serve-isolated";
export const INSTANCE_META_FILE = "instance.json";
const SLEEP = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class OwnershipViolationError extends Error {
    constructor(message, options) {
        super(message, options);
        this.name = "OwnershipViolationError";
        this.isOwnershipViolation = true;
    }
}

export function isOwnershipViolationError(err) {
    return Boolean(
        err &&
        (err instanceof OwnershipViolationError ||
            err.isOwnershipViolation === true ||
            err.name === "OwnershipViolationError"),
    );
}

export const FORBIDDEN_PORTS = new Set([6806, 6807, 6808, 3727, 14680, 2727]);
export const FORBIDDEN_ROOTS = [
    "D:\\SIYUAN",
    "C:\\SIYUAN",
    "D:\\思源插件",
    "D:\\小飞驴的SIYUAN",
    "xiaolv-mobile-review",
];

export function normalizePath(p) {
    return path.resolve(p).toLowerCase().replace(/\\/g, "/");
}

export function isPathInside(parent, child) {
    const p = normalizePath(parent);
    const c = normalizePath(child);
    if (p === c) return true;
    const rel = path.relative(p, c).replace(/\\/g, "/");
    return !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function assertNoReparsePointAncestors(targetPath, fsImpl = fs) {
    let cur = path.resolve(targetPath);
    while (true) {
        if (fsImpl.existsSync(cur)) {
            const st = fsImpl.lstatSync(cur);
            if (st.isSymbolicLink()) {
                throw new Error(`[ISOLATED-SECURITY] 拒绝符号链接或重解析点路径: ${cur}`);
            }
        }
        const parent = path.dirname(cur);
        if (!parent || parent === cur) break;
        cur = parent;
    }
}

function pathExistsIncludingBrokenLink(targetPath, fsImpl = fs) {
    if (fsImpl.existsSync(targetPath)) return true;
    try {
        fsImpl.lstatSync(targetPath);
        return true;
    } catch {
        return false;
    }
}

function findDeepestExistingAncestor(targetPath, fsImpl = fs) {
    let cur = path.resolve(targetPath);
    while (!fsImpl.existsSync(cur)) {
        const parent = path.dirname(cur);
        if (!parent || parent === cur) break;
        cur = parent;
    }
    return cur;
}

function assertSafeExistingTree(dirPath, realWorkspace, fsImpl = fs) {
    if (typeof fsImpl.readdirSync !== "function") return;
    let entries;
    try {
        entries = fsImpl.readdirSync(dirPath);
    } catch (err) {
        if (err && err.code === "ENOENT") return;
        throw err;
    }
    for (const name of entries) {
        const child = path.join(dirPath, name);
        const st = fsImpl.lstatSync(child);
        if (st.isSymbolicLink()) {
            throw new Error(`[ISOLATED-SECURITY] 写入目录内部存在符号链接或重解析点: ${child}`);
        }
        const realChild = fsImpl.realpathSync(child);
        if (!isPathInside(realWorkspace, realChild) || normalizePath(realChild) === normalizePath(realWorkspace)) {
            throw new Error(
                `[ISOLATED-SECURITY] 写入目录内部 realpath 越界受管工作区 (${realWorkspace}): ${realChild}`,
            );
        }
        if (st.isDirectory()) {
            assertSafeExistingTree(child, realWorkspace, fsImpl);
        }
    }
}

export function assertSafeManagedWritePath(
    targetPath,
    canonicalWorkspace,
    { fsImpl = fs, checkExistingTree = false } = {},
) {
    if (!canonicalWorkspace || typeof canonicalWorkspace !== "string" || !canonicalWorkspace.trim() || canonicalWorkspace.includes("\0")) {
        throw new Error("[ISOLATED-SECURITY] 受管工作区路径无效");
    }
    if (!targetPath || typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) {
        throw new Error("[ISOLATED-SECURITY] 写入目标路径无效");
    }
    const resolvedWs = path.resolve(canonicalWorkspace);
    if (!pathExistsIncludingBrokenLink(resolvedWs, fsImpl)) {
        throw new Error(`[ISOLATED-SECURITY] 受管工作区不存在: ${resolvedWs}`);
    }
    const wsStat = fsImpl.lstatSync(resolvedWs);
    if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
        throw new Error(`[ISOLATED-SECURITY] 受管工作区非普通目录或存在重解析点: ${resolvedWs}`);
    }
    const realWs = fsImpl.realpathSync(resolvedWs);
    if (normalizePath(realWs) !== normalizePath(resolvedWs)) {
        throw new Error(`[ISOLATED-SECURITY] 受管工作区非规范实路径 (${realWs} !== ${resolvedWs})`);
    }

    const resolvedTarget = path.resolve(targetPath);
    if (!isPathInside(realWs, resolvedTarget) || normalizePath(resolvedTarget) === normalizePath(realWs)) {
        throw new Error(`[ISOLATED-SECURITY] 写入目标越界受管工作区 (${realWs}): ${resolvedTarget}`);
    }

    const rel = path.relative(realWs, resolvedTarget);
    const segments = rel.split(/[\\/]+/).filter(Boolean);
    if (segments.length === 0) {
        throw new Error(`[ISOLATED-SECURITY] 写入目标不能是受管工作区根目录本身: ${resolvedTarget}`);
    }

    let cur = realWs;
    for (const seg of segments) {
        if (seg === "." || seg === "..") {
            throw new Error(`[ISOLATED-SECURITY] 写入目标包含非法路径片段: ${targetPath}`);
        }
        cur = path.join(cur, seg);
        if (pathExistsIncludingBrokenLink(cur, fsImpl)) {
            const st = fsImpl.lstatSync(cur);
            if (st.isSymbolicLink()) {
                throw new Error(`[ISOLATED-SECURITY] 写入路径包含符号链接或重解析点: ${cur}`);
            }
            const realCur = fsImpl.realpathSync(cur);
            if (!isPathInside(realWs, realCur) || normalizePath(realCur) === normalizePath(realWs)) {
                throw new Error(
                    `[ISOLATED-SECURITY] 写入路径 realpath 越界受管工作区 (${realWs}): ${realCur}`,
                );
            }
        }
    }

    if (checkExistingTree && pathExistsIncludingBrokenLink(resolvedTarget, fsImpl)) {
        const targetStat = fsImpl.lstatSync(resolvedTarget);
        if (targetStat.isDirectory()) {
            assertSafeExistingTree(resolvedTarget, realWs, fsImpl);
        }
    }
    return resolvedTarget;
}

export function assertSafeIsolatedTarget(
    port,
    ws,
    { managedRoot = MANAGED_SANDBOX_ROOT, fsImpl = fs } = {},
) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || FORBIDDEN_PORTS.has(port)) {
        throw new Error(`[ISOLATED-SECURITY] 拒绝危险或宿主保留端口: ${port}`);
    }
    if (!ws || typeof ws !== "string" || !ws.trim() || ws.includes("\0")) {
        throw new Error("[ISOLATED-SECURITY] 隔离工作区路径无效");
    }
    const resolved = path.resolve(ws);
    const resolvedRoot = path.resolve(managedRoot);
    const norm = normalizePath(resolved);
    const normRoot = normalizePath(resolvedRoot);
    const parsed = path.parse(resolved);
    if (norm === normalizePath(parsed.root) || norm === normalizePath(os.homedir())) {
        throw new Error(`[ISOLATED-SECURITY] 拒绝盘符根目录或用户主目录作为隔离工作区: ${resolved}`);
    }
    for (const forb of FORBIDDEN_ROOTS) {
        if (forb.includes(":") || forb.includes("\\")) {
            if (isPathInside(forb, resolved)) {
                throw new Error(`[ISOLATED-SECURITY] 隔离工作区禁止位于受保护路径内 (${forb}): ${resolved}`);
            }
        } else if (norm.includes(forb.toLowerCase())) {
            throw new Error(`[ISOLATED-SECURITY] 隔离工作区禁止命中保留关键字 (${forb}): ${resolved}`);
        }
    }
    if (!isPathInside(resolvedRoot, resolved) || norm === normRoot) {
        throw new Error(
            `[ISOLATED-SECURITY] 隔离工作区必须位于受管沙箱根目录子路径内 (${resolvedRoot}): ${resolved}`,
        );
    }

    assertNoReparsePointAncestors(resolvedRoot, fsImpl);
    assertNoReparsePointAncestors(resolved, fsImpl);

    const existingWs = findDeepestExistingAncestor(resolved, fsImpl);
    if (fsImpl.existsSync(existingWs)) {
        const realWs = fsImpl.realpathSync(existingWs);
        const realWsNorm = normalizePath(realWs);
        for (const forb of FORBIDDEN_ROOTS) {
            if (forb.includes(":") || forb.includes("\\")) {
                const realForb = fsImpl.existsSync(forb) ? fsImpl.realpathSync(forb) : path.resolve(forb);
                if (isPathInside(realForb, realWs)) {
                    throw new Error(`[ISOLATED-SECURITY] realpath 逃逸至受保护路径 (${forb}): ${realWs}`);
                }
            } else if (realWsNorm.includes(forb.toLowerCase())) {
                throw new Error(`[ISOLATED-SECURITY] realpath 命中保留关键字 (${forb}): ${realWs}`);
            }
        }
        const existingRoot = findDeepestExistingAncestor(resolvedRoot, fsImpl);
        if (fsImpl.existsSync(existingRoot)) {
            const realRoot = fsImpl.realpathSync(existingRoot);
            if (!isPathInside(realRoot, realWs)) {
                throw new Error(
                    `[ISOLATED-SECURITY] realpath 逃逸受管沙箱根目录 (${realRoot}): ${realWs}`,
                );
            }
        }
        if (fsImpl.existsSync(resolvedRoot) && fsImpl.existsSync(resolved)) {
            const realManagedRoot = fsImpl.realpathSync(resolvedRoot);
            const realTarget = fsImpl.realpathSync(resolved);
            if (!isPathInside(realManagedRoot, realTarget) || normalizePath(realTarget) === normalizePath(realManagedRoot)) {
                throw new Error(
                    `[ISOLATED-SECURITY] 目标目录 realpath 不在受管沙箱根目录内 (${realManagedRoot}): ${realTarget}`,
                );
            }
        }
    }
    return resolved;
}

export function writeOwnerMarker(
    ws,
    { pid, port, startedAt = new Date().toISOString() },
    { managedRoot = MANAGED_SANDBOX_ROOT, fsImpl = fs, exclusive = false } = {},
) {
    if (!Number.isInteger(pid) || pid <= 0) {
        throw new Error(`[ISOLATED-SECURITY] 写入 owner marker 需要合法正整数 PID: ${pid}`);
    }
    const resolved = assertSafeIsolatedTarget(port, ws, { managedRoot, fsImpl });
    if (!pathExistsIncludingBrokenLink(resolved, fsImpl)) {
        fsImpl.mkdirSync(resolved, { recursive: true });
    }
    assertSafeIsolatedTarget(port, resolved, { managedRoot, fsImpl });
    const canonicalWorkspace = fsImpl.realpathSync(resolved);
    const marker = {
        owner: OWNER_MARKER_NAME,
        pid,
        workspace: resolved,
        canonicalWorkspace,
        port,
        startedAt,
    };
    const markerPath = assertSafeManagedWritePath(
        path.join(resolved, OWNER_MARKER_FILE),
        canonicalWorkspace,
        { fsImpl },
    );
    fsImpl.writeFileSync(markerPath, JSON.stringify(marker, null, 2), {
        encoding: "utf8",
        flag: exclusive ? "wx" : "w",
    });
    return marker;
}

export function verifyOwnerMarker(
    ws,
    { expectedPort = null, managedRoot = MANAGED_SANDBOX_ROOT, fsImpl = fs } = {},
) {
    const portForPathCheck = expectedPort ?? DEFAULT_PORT;
    const resolved = assertSafeIsolatedTarget(portForPathCheck, ws, { managedRoot, fsImpl });
    if (!fsImpl.existsSync(resolved)) {
        throw new Error(`[ISOLATED-SECURITY] 隔离工作区不存在，拒绝未建档操作: ${resolved}`);
    }
    const wsStat = fsImpl.lstatSync(resolved);
    if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
        throw new Error(`[ISOLATED-SECURITY] 工作区非受管普通目录或为符号链接: ${resolved}`);
    }
    const markerPath = path.join(resolved, OWNER_MARKER_FILE);
    if (!fsImpl.existsSync(markerPath)) {
        throw new Error(`[ISOLATED-SECURITY] 缺少专属 owner marker (${OWNER_MARKER_FILE})，拒绝操作: ${resolved}`);
    }
    const markerStat = fsImpl.lstatSync(markerPath);
    if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
        throw new Error(`[ISOLATED-SECURITY] owner marker 非普通文件或为符号链接: ${markerPath}`);
    }
    let marker;
    try {
        marker = JSON.parse(fsImpl.readFileSync(markerPath, "utf8"));
    } catch (err) {
        throw new Error(
            `[ISOLATED-SECURITY] owner marker JSON 解析失败 (${markerPath}): ${err instanceof Error ? err.message : String(err)}`,
        );
    }
    if (!marker || typeof marker !== "object" || Array.isArray(marker)) {
        throw new Error(`[ISOLATED-SECURITY] owner marker 结构无效: ${markerPath}`);
    }
    if (marker.owner !== OWNER_MARKER_NAME) {
        throw new Error(`[ISOLATED-SECURITY] owner marker 归属不匹配 (${String(marker.owner)} !== ${OWNER_MARKER_NAME})`);
    }
    if (!Number.isInteger(marker.pid) || marker.pid <= 0) {
        throw new Error(`[ISOLATED-SECURITY] owner marker 缺少合法 pid: ${String(marker.pid)}`);
    }
    if (typeof marker.workspace !== "string" || normalizePath(marker.workspace) !== normalizePath(resolved)) {
        throw new Error(
            `[ISOLATED-SECURITY] owner marker workspace 不匹配 (${String(marker.workspace)} !== ${resolved})`,
        );
    }
    const actualCanonical = fsImpl.realpathSync(resolved);
    if (
        typeof marker.canonicalWorkspace !== "string"
        || normalizePath(marker.canonicalWorkspace) !== normalizePath(actualCanonical)
    ) {
        throw new Error(
            `[ISOLATED-SECURITY] owner marker canonicalWorkspace 不匹配 (${String(marker.canonicalWorkspace)} !== ${actualCanonical})`,
        );
    }
    if (!Number.isInteger(marker.port) || marker.port < 1024 || marker.port > 65535 || FORBIDDEN_PORTS.has(marker.port)) {
        throw new Error(`[ISOLATED-SECURITY] owner marker port 非法: ${String(marker.port)}`);
    }
    if (expectedPort !== null && expectedPort !== undefined && marker.port !== expectedPort) {
        throw new Error(`[ISOLATED-SECURITY] owner marker port (${marker.port}) 与目标端口 (${expectedPort}) 不一致`);
    }
    if (typeof marker.startedAt !== "string" || Number.isNaN(Date.parse(marker.startedAt))) {
        throw new Error(`[ISOLATED-SECURITY] owner marker startedAt 无效: ${String(marker.startedAt)}`);
    }
    return marker;
}

function parseCliArgs(argv) {
    const getArg = (flag) => {
        const idx = argv.indexOf(flag);
        return idx >= 0 ? argv[idx + 1] : undefined;
    };
    const hasFlag = (flag) => argv.includes(flag);
    return {
        PORT: Number(getArg("--port") || process.env.TEST_ISOLATED_PORT || DEFAULT_PORT),
        WORKSPACE: path.resolve(getArg("--workspace") || process.env.SIYUAN_ISOLATED_WS || DEFAULT_WORKSPACE),
        STOP_ONLY: hasFlag("--stop"),
        STATUS_ONLY: hasFlag("--status"),
        RELOAD_ONLY: hasFlag("--reload"),
        CLEAN_BOOT: hasFlag("--clean"),
    };
}

function checkPortFree(port) {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once("error", reject);
        srv.listen({ host: "127.0.0.1", port, exclusive: true }, () => srv.close((e) => (e ? reject(e) : resolve())));
    });
}

function resolveKernel() {
    const candidates = [
        process.env.SIYUAN_KERNEL,
        "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
        path.join(process.env.ProgramFiles || "C:\\Program Files", "SiYuan", "resources", "kernel", "SiYuan-Kernel.exe"),
    ].filter(Boolean);
    const kernel = candidates.find((c) => fs.existsSync(c));
    if (!kernel) throw new Error("未找到 SiYuan-Kernel.exe，可通过环境变量 SIYUAN_KERNEL 指定路径");
    const appDir = path.resolve(path.dirname(kernel), "..");
    for (const req of ["stage", "appearance"]) {
        if (!fs.existsSync(path.join(appDir, req))) throw new Error(`思源 resources 目录缺少 ${req}: ${appDir}`);
    }
    return { kernel, appDir };
}

function saveInstanceMeta(ws, meta, { managedRoot = MANAGED_SANDBOX_ROOT, fsImpl = fs } = {}) {
    const resolved = assertSafeIsolatedTarget(meta?.port ?? DEFAULT_PORT, ws, { managedRoot, fsImpl });
    verifyOwnerMarker(resolved, { expectedPort: meta?.port ?? DEFAULT_PORT, managedRoot, fsImpl });
    const canonicalWorkspace = fsImpl.realpathSync(resolved);
    const metaPath = assertSafeManagedWritePath(
        path.join(resolved, INSTANCE_META_FILE),
        canonicalWorkspace,
        { fsImpl },
    );
    fsImpl.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
}

function readToken(ws, { fsImpl = fs } = {}) {
    try {
        const resolved = path.resolve(ws);
        if (!pathExistsIncludingBrokenLink(resolved, fsImpl)) return "";
        const wsStat = fsImpl.lstatSync(resolved);
        if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) return "";
        const canonicalWorkspace = fsImpl.realpathSync(resolved);
        const confPath = assertSafeManagedWritePath(
            path.join(resolved, "conf", "conf.json"),
            canonicalWorkspace,
            { fsImpl },
        );
        if (fsImpl.existsSync(confPath)) {
            const conf = JSON.parse(fsImpl.readFileSync(confPath, "utf8"));
            return conf?.api?.token || "";
        }
    } catch { /* ignore */ }
    return "";
}

async function isKernelAlive(port, token = "", fetchFn = globalThis.fetch) {
    try {
        const headers = { "Content-Type": "application/json" };
        if (token) headers.Authorization = `Token ${token}`;
        const res = await fetchFn(`http://127.0.0.1:${port}/api/system/version`, {
            method: "POST",
            headers,
            body: "{}",
            signal: AbortSignal.timeout(2000),
        });
        if (res.status === 200) {
            const json = await res.json();
            return { alive: true, version: json.data || "unknown" };
        }
    } catch { /* not alive */ }
    return { alive: false };
}

export function tokenizeCommandLine(commandLine) {
    if (typeof commandLine !== "string" || !commandLine.trim()) return [];
    const tokens = [];
    let current = "";
    let inDouble = false;
    let inSingle = false;
    let hasToken = false;

    for (let i = 0; i < commandLine.length; i++) {
        const ch = commandLine[i];
        if (ch === "\\" && inDouble && commandLine[i + 1] === '"') {
            current += '"';
            i += 1;
            hasToken = true;
            continue;
        }
        if (ch === '"' && !inSingle) {
            inDouble = !inDouble;
            hasToken = true;
            continue;
        }
        if (ch === "'" && !inDouble) {
            inSingle = !inSingle;
            hasToken = true;
            continue;
        }
        if (/\s/.test(ch) && !inDouble && !inSingle) {
            if (hasToken) {
                tokens.push(current);
                current = "";
                hasToken = false;
            }
            continue;
        }
        current += ch;
        hasToken = true;
    }
    if (inDouble || inSingle) {
        return [];
    }
    if (hasToken) {
        tokens.push(current);
    }
    return tokens;
}

export function parseKernelCliArgs(commandLine) {
    const tokens = tokenizeCommandLine(commandLine);
    if (tokens.length < 2) {
        return { executable: tokens[0] || "", subcommand: "", workspace: "", port: "", ambiguous: true };
    }
    const executable = tokens[0];
    const args = tokens.slice(1);
    let subcommand = "";
    const workspaces = [];
    const ports = [];
    let ambiguous = false;

    for (let i = 0; i < args.length; i++) {
        const tok = args[i];
        if (!subcommand && !tok.startsWith("-")) {
            subcommand = tok;
            continue;
        }
        if (tok === "--workspace" || tok === "-w") {
            const val = args[i + 1];
            if (val === undefined) {
                ambiguous = true;
            } else {
                workspaces.push(val);
                i += 1;
            }
            continue;
        }
        if (tok.startsWith("--workspace=")) {
            workspaces.push(tok.slice("--workspace=".length));
            continue;
        }
        if (tok.startsWith("-w=")) {
            workspaces.push(tok.slice("-w=".length));
            continue;
        }
        if (tok === "--port" || tok === "-p") {
            const val = args[i + 1];
            if (val === undefined) {
                ambiguous = true;
            } else {
                ports.push(val);
                i += 1;
            }
            continue;
        }
        if (tok.startsWith("--port=")) {
            ports.push(tok.slice("--port=".length));
            continue;
        }
        if (tok.startsWith("-p=")) {
            ports.push(tok.slice("-p=".length));
            continue;
        }
    }

    if (workspaces.length !== 1 || ports.length !== 1) {
        ambiguous = true;
    }
    return {
        executable,
        subcommand,
        workspace: workspaces[0] || "",
        port: ports[0] || "",
        ambiguous,
    };
}

export function inspectProcessIdentity(pid, { execSyncFn = execFileSync } = {}) {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const cmd = `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction Stop; if ($null -eq $p) { "NULL" } else { [pscustomobject]@{ ProcessId = [int]$p.ProcessId; Name = [string]$p.Name; ExecutablePath = [string]$p.ExecutablePath; CommandLine = [string]$p.CommandLine } | ConvertTo-Json -Compress }`;
    let out = "";
    try {
        out = execSyncFn("powershell.exe", ["-NoProfile", "-Command", cmd], {
            encoding: "utf8",
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
        }).trim();
    } catch (err) {
        throw new Error(
            `[ISOLATED-PROC-INSPECT-FAILED] 无法核验 PID ${pid} 进程身份: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
    if (!out || out === "NULL") return null;
    try {
        return JSON.parse(out);
    } catch (err) {
        throw new Error(
            `[ISOLATED-PROC-INSPECT-FAILED] PID ${pid} 进程信息 JSON 无效: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
}

export function isOwnedIsolatedKernelProcess(proc, ws, port, { fsImpl = fs } = {}) {
    if (!proc || typeof proc !== "object") return false;
    const exe = String(proc.ExecutablePath || "").trim();
    const name = String(proc.Name || "").trim().toLowerCase();
    if (!exe) return false;
    const exeBase = path.win32.basename(exe).toLowerCase();
    if (exeBase !== "siyuan-kernel.exe") return false;
    if (name && name !== "siyuan-kernel.exe") return false;

    const parsed = parseKernelCliArgs(String(proc.CommandLine || ""));
    if (parsed.ambiguous || parsed.subcommand !== "serve") return false;
    if (!/^\d+$/.test(parsed.port) || Number(parsed.port) !== port) return false;
    if (!parsed.workspace) return false;

    const resolvedTarget = path.resolve(ws);
    const resolvedArgWs = path.resolve(parsed.workspace);
    if (normalizePath(resolvedArgWs) !== normalizePath(resolvedTarget)) {
        return false;
    }
    if (fsImpl.existsSync(resolvedTarget) && fsImpl.existsSync(resolvedArgWs)) {
        if (normalizePath(fsImpl.realpathSync(resolvedArgWs)) !== normalizePath(fsImpl.realpathSync(resolvedTarget))) {
            return false;
        }
    }
    return true;
}

export function getListeningPidsForPort(port, { execSyncFn = execFileSync } = {}) {
    if (!Number.isInteger(port) || port <= 0) {
        throw new Error(`[ISOLATED-PROBE-FAILED] 非法端口号: ${port}`);
    }
    let output = "";
    try {
        output = execSyncFn("netstat", ["-ano", "-p", "tcp"], {
            encoding: "utf8",
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
        });
    } catch (err) {
        throw new Error(
            `[ISOLATED-PROBE-FAILED] 端口 ${port} 监听探测失败: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
    if (typeof output !== "string" || !output.trim()) {
        throw new Error(`[ISOLATED-PROBE-FAILED] 端口 ${port} netstat 输出为空`);
    }
    const pids = new Set();
    const portPattern = new RegExp(`(?:127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::\\]|\\[::1\\]|\\*):${port}\\b`);
    for (const line of output.split(/\r?\n/)) {
        if (!portPattern.test(line) || !/\bLISTEN(?:ING)?\b/i.test(line)) continue;
        const m = line.trim().match(/(\d+)\s*$/);
        if (m && m[1]) {
            const pid = Number(m[1]);
            if (Number.isInteger(pid) && pid > 0) pids.add(pid);
        }
    }
    return [...pids];
}

function defaultTerminatePid(pid) {
    execFileSync("powershell.exe", [
        "-NoProfile",
        "-Command",
        `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`,
    ], { stdio: "ignore", windowsHide: true });
}

function stopVerifiedKernelPid(
    pid,
    ws,
    port,
    expectedMarkerPid,
    {
        fsImpl = fs,
        inspectProcessFn = inspectProcessIdentity,
        terminatePidFn = defaultTerminatePid,
    } = {},
) {
    const proc = inspectProcessFn(pid);
    if (!proc) return false;
    if (expectedMarkerPid !== null && expectedMarkerPid !== undefined && pid !== expectedMarkerPid) {
        throw new Error(
            `[ISOLATED-SECURITY] 拒绝终止与 owner marker PID (${expectedMarkerPid}) 不一致的进程 (pid=${pid})`,
        );
    }
    if (!isOwnedIsolatedKernelProcess(proc, ws, port, { fsImpl })) {
        throw new Error(
            `[ISOLATED-SECURITY] 拒绝终止非本隔离工作区进程 (pid=${pid}, exe=${proc.ExecutablePath || proc.Name || "unknown"})`,
        );
    }
    terminatePidFn(pid);
    return true;
}

export async function stopRunningKernel(ws, port, deps = {}) {
    const {
        managedRoot = MANAGED_SANDBOX_ROOT,
        fsImpl = fs,
        inspectProcessFn = inspectProcessIdentity,
        getListeningPidsFn = getListeningPidsForPort,
        terminatePidFn = defaultTerminatePid,
        fetchFn = globalThis.fetch,
        sleepFn = SLEEP,
    } = deps;

    const resolvedWs = assertSafeIsolatedTarget(port, ws, { managedRoot, fsImpl });
    const listeningPids = getListeningPidsFn(port);

    if (!fsImpl.existsSync(resolvedWs)) {
        if (listeningPids.length > 0) {
            throw new Error(
                `[ISOLATED-SECURITY] 端口 ${port} 被未知进程占用 (${listeningPids.join(",")}) 且工作区未建档，拒绝终止`,
            );
        }
        return false;
    }

    const marker = verifyOwnerMarker(resolvedWs, { expectedPort: port, managedRoot, fsImpl });
    let stopped = false;

    for (const pid of listeningPids) {
        const proc = inspectProcessFn(pid);
        if (!proc || pid !== marker.pid || !isOwnedIsolatedKernelProcess(proc, resolvedWs, port, { fsImpl })) {
            throw new Error(
                `[ISOLATED-SECURITY] 端口 ${port} 监听进程 (pid=${pid}) 未通过归属核验 (expectedPid=${marker.pid})，拒绝停止`,
            );
        }
    }

    if (listeningPids.includes(marker.pid)) {
        try {
            const headers = { "Content-Type": "application/json" };
            const tok = readToken(resolvedWs);
            if (tok) headers.Authorization = `Token ${tok}`;
            await fetchFn(`http://127.0.0.1:${port}/api/system/exit`, {
                method: "POST",
                headers,
                body: "{}",
                signal: AbortSignal.timeout(2500),
            });
            await sleepFn(500);
            stopped = true;
        } catch { /* fallback to verified stop */ }
    }

    for (const pid of getListeningPidsFn(port)) {
        if (stopVerifiedKernelPid(pid, resolvedWs, port, marker.pid, { fsImpl, inspectProcessFn, terminatePidFn })) {
            stopped = true;
        }
    }

    if (stopVerifiedKernelPid(marker.pid, resolvedWs, port, marker.pid, { fsImpl, inspectProcessFn, terminatePidFn })) {
        stopped = true;
    }

    await sleepFn(300);
    const remainingPids = getListeningPidsFn(port);
    if (remainingPids.length > 0) {
        throw new Error(`[ISOLATED-SECURITY] 停止后端口 ${port} 仍被占用 (${remainingPids.join(",")})`);
    }
    const stillAlive = inspectProcessFn(marker.pid);
    if (stillAlive && isOwnedIsolatedKernelProcess(stillAlive, resolvedWs, port, { fsImpl })) {
        throw new Error(`[ISOLATED-SECURITY] 受管内核进程 (pid=${marker.pid}) 未能确认停止`);
    }
    return stopped;
}

export async function cleanIsolatedWorkspace(ws, port, deps = {}) {
    const {
        managedRoot = MANAGED_SANDBOX_ROOT,
        fsImpl = fs,
        inspectProcessFn = inspectProcessIdentity,
        getListeningPidsFn = getListeningPidsForPort,
        terminatePidFn = defaultTerminatePid,
        fetchFn = globalThis.fetch,
        sleepFn = SLEEP,
    } = deps;

    const resolvedWs = assertSafeIsolatedTarget(port, ws, { managedRoot, fsImpl });
    if (!fsImpl.existsSync(resolvedWs)) {
        const listeningPids = getListeningPidsFn(port);
        if (listeningPids.length > 0) {
            throw new Error(
                `[ISOLATED-SECURITY] 端口 ${port} 被未知进程占用 (${listeningPids.join(",")}) 且工作区不存在，拒绝 --clean`,
            );
        }
        return { deleted: false, reason: "workspace_not_found" };
    }

    verifyOwnerMarker(resolvedWs, { expectedPort: port, managedRoot, fsImpl });
    await stopRunningKernel(resolvedWs, port, {
        managedRoot,
        fsImpl,
        inspectProcessFn,
        getListeningPidsFn,
        terminatePidFn,
        fetchFn,
        sleepFn,
    });
    assertSafeIsolatedTarget(port, resolvedWs, { managedRoot, fsImpl });
    const st = fsImpl.lstatSync(resolvedWs);
    if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`[ISOLATED-SECURITY] 删除前复核失败，目标非受管普通目录: ${resolvedWs}`);
    }
    fsImpl.rmSync(resolvedWs, { recursive: true, force: true });
    return { deleted: true, workspace: resolvedWs };
}

export async function reloadIsolatedPlugin(ws, port, deps = {}) {
    const {
        managedRoot = MANAGED_SANDBOX_ROOT,
        fsImpl = fs,
        inspectProcessFn = inspectProcessIdentity,
        getListeningPidsFn = getListeningPidsForPort,
        deployFn = deployPluginPackage,
    } = deps;

    const resolvedWs = assertSafeIsolatedTarget(port, ws, { managedRoot, fsImpl });
    const marker = verifyOwnerMarker(resolvedWs, { expectedPort: port, managedRoot, fsImpl });
    const listeningPids = getListeningPidsFn(port);
    if (listeningPids.length === 0) {
        throw new Error(`[ISOLATED-SECURITY] 端口 ${port} 未检测到受管内核监听，拒绝 --reload 写入`);
    }
    for (const pid of listeningPids) {
        const proc = inspectProcessFn(pid);
        if (!proc) {
            throw new Error(`[ISOLATED-SECURITY] 端口 ${port} 监听 PID ${pid} 无法核验，拒绝 --reload 写入`);
        }
        if (pid !== marker.pid) {
            throw new Error(
                `[ISOLATED-SECURITY] 端口 ${port} 监听 PID (${pid}) 与 owner marker PID (${marker.pid}) 不匹配，拒绝 --reload 写入`,
            );
        }
        if (!isOwnedIsolatedKernelProcess(proc, resolvedWs, port, { fsImpl })) {
            throw new Error(
                `[ISOLATED-SECURITY] 端口 ${port} 监听进程 (pid=${pid}) 非本隔离工作区 SiYuan-Kernel.exe，拒绝 --reload 写入`,
            );
        }
    }

    assertSafeManagedWritePath(path.join(resolvedWs, "data", "plugins", PLUGIN_ID), marker.canonicalWorkspace, {
        fsImpl,
        checkExistingTree: true,
    });
    assertSafeManagedWritePath(path.join(resolvedWs, "data", "storage", "petal", "petals.json"), marker.canonicalWorkspace, {
        fsImpl,
    });
    assertSafeManagedWritePath(path.join(resolvedWs, "conf", "conf.json"), marker.canonicalWorkspace, {
        fsImpl,
    });

    const version = deployFn === deployPluginPackage
        ? deployFn(resolvedWs, { fsImpl, managedRoot, canonicalWorkspace: marker.canonicalWorkspace, port })
        : deployFn(resolvedWs);
    return { reloaded: true, pid: marker.pid, port, workspace: resolvedWs, version };
}

export function deployPluginPackage(
    ws,
    {
        fsImpl = fs,
        distDir = DIST,
        managedRoot = MANAGED_SANDBOX_ROOT,
        canonicalWorkspace = null,
        port = DEFAULT_PORT,
    } = {},
) {
    if (!fsImpl.existsSync(path.join(distDir, "index.js"))) {
        throw new Error("dist/index.js 不存在，请先执行 pnpm run build");
    }
    const resolvedWs = assertSafeIsolatedTarget(port, ws, { managedRoot, fsImpl });
    const canonicalWs = canonicalWorkspace || fsImpl.realpathSync(resolvedWs);

    const pluginDst = assertSafeManagedWritePath(
        path.join(resolvedWs, "data", "plugins", PLUGIN_ID),
        canonicalWs,
        { fsImpl, checkExistingTree: true },
    );
    fsImpl.mkdirSync(pluginDst, { recursive: true });
    assertSafeManagedWritePath(pluginDst, canonicalWs, { fsImpl, checkExistingTree: true });

    // 拷贝核心产物与 chunk 模块
    fsImpl.cpSync(distDir, pluginDst, { recursive: true });

    // 写入 petals.json 确保冷启动时思源内核与网页端直接加载插件
    const manifest = JSON.parse(fsImpl.readFileSync(path.join(distDir, "plugin.json"), "utf8"));
    const petalsPath = assertSafeManagedWritePath(
        path.join(resolvedWs, "data", "storage", "petal", "petals.json"),
        canonicalWs,
        { fsImpl },
    );
    fsImpl.mkdirSync(path.dirname(petalsPath), { recursive: true });
    assertSafeManagedWritePath(petalsPath, canonicalWs, { fsImpl });

    const petals = [
        {
            name: PLUGIN_ID,
            displayName: manifest.displayName?.["zh-CN"] || manifest.displayName?.default || "小驴闪卡（内测版）",
            version: manifest.version || "0.225.0",
            enabled: true,
            incompatible: false,
            disabledInPublish: true,
            userDisabledInPublish: false,
            disallowInstall: false,
            js: "",
            css: "",
            i18n: null,
            kernel: { js: "", existed: false, incompatible: false },
        },
    ];
    fsImpl.writeFileSync(petalsPath, JSON.stringify(petals, null, "\t"), "utf8");

    // 若已有 conf/conf.json 则确保 bazaar.trust = true
    const confPath = assertSafeManagedWritePath(
        path.join(resolvedWs, "conf", "conf.json"),
        canonicalWs,
        { fsImpl },
    );
    if (pathExistsIncludingBrokenLink(confPath, fsImpl)) {
        assertSafeManagedWritePath(confPath, canonicalWs, { fsImpl });
        try {
            const conf = JSON.parse(fsImpl.readFileSync(confPath, "utf8"));
            conf.bazaar = { ...conf.bazaar, trust: true, petalDisabled: false };
            assertSafeManagedWritePath(confPath, canonicalWs, { fsImpl });
            fsImpl.writeFileSync(confPath, JSON.stringify(conf, null, "\t"), "utf8");
        } catch { /* ignore */ }
    }

    return manifest.version || "0.225.0";
}

async function waitKernelReady(base, { fetchFn = globalThis.fetch, sleepFn = SLEEP } = {}) {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
        try {
            const res = await fetchFn(`${base}/api/system/bootProgress`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: "{}",
                signal: AbortSignal.timeout(2000),
            });
            if (res.status === 200) {
                const j = await res.json();
                if (j?.code === 0 && Number(j?.data?.progress) >= 100) return true;
            }
        } catch { /* kernel is still booting */ }
        await sleepFn(400);
    }
    throw new Error(`隔离思源内核启动超时: ${base}`);
}

async function fetchRealToken(ws, { fsImpl = fs, sleepFn = SLEEP } = {}) {
    const resolvedWs = path.resolve(ws);
    const canonicalWs = fsImpl.realpathSync(resolvedWs);
    const confPath = assertSafeManagedWritePath(
        path.join(resolvedWs, "conf", "conf.json"),
        canonicalWs,
        { fsImpl },
    );
    for (let i = 0; i < 40; i++) {
        await sleepFn(500);
        try {
            assertSafeManagedWritePath(confPath, canonicalWs, { fsImpl });
            if (fsImpl.existsSync(confPath)) {
                const conf = JSON.parse(fsImpl.readFileSync(confPath, "utf8"));
                if (conf?.api?.token) return conf.api.token;
            }
        } catch (err) {
            if (isOwnershipViolationError(err) || (err instanceof Error && err.message.includes("[ISOLATED-SECURITY]"))) {
                throw err;
            }
            /* file write in flight */
        }
    }
    return "";
}

async function apiCall(
    base,
    token,
    route,
    body = {},
    { fetchFn = globalThis.fetch, sleepFn = SLEEP, verifyListenerFn = null } = {},
) {
    for (let i = 0; i < 15; i++) {
        if (verifyListenerFn) {
            verifyListenerFn();
        }
        try {
            const res = await fetchFn(`${base}${route}`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Token ${token}`,
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(10000),
            });
            const data = await res.json();
            if (data.code === 0) return data.data;
            if (/not ready|Access is denied/i.test(String(data.msg)) && i < 14) {
                await sleepFn(800);
                continue;
            }
            throw new Error(`${route} failed: ${data.msg || JSON.stringify(data)}`);
        } catch (e) {
            if (isOwnershipViolationError(e)) {
                throw e;
            }
            if (i >= 14) throw e;
            await sleepFn(800);
        }
    }
}

async function seedTestFixtureData(base, token, opts = {}) {
    console.log("  [数据装载] 检查并装载演练笔记本、演示闪卡与原生动态看板...");
    try {
        const ls = await apiCall(base, token, "/api/notebook/lsNotebooks", {}, opts);
        const notebooks = ls?.notebooks || [];
        let nb = notebooks.find((n) => n.name === "小驴闪卡演练本");
        let nbId = nb?.id;

        if (!nbId) {
            const created = await apiCall(base, token, "/api/notebook/createNotebook", { name: "小驴闪卡演练本" }, opts);
            nbId = created?.notebook?.id || created?.id || (typeof created === "string" ? created : "");
        }

        if (!nbId) {
            console.log("  [数据装载] 笔记本 ID 获取跳过，稍后可在界面自行建卡。");
            return;
        }

        // 1. 创建《闪卡动态看板与错题本》活文档
        const boardPath = "/闪卡动态看板与错题本";
        const boardMarkdown = [
            `# ⚡ 小驴闪卡 · 动态看板与错题本`,
            ``,
            `> 💡 **思源原生动态看板**：本文档通过思源笔记原生 SQL 嵌入块动态汇总全库闪卡，无需打开插件面板即可在思源笔记中一览疑难卡、星标卡与近期制卡。`,
            ``,
            `## ⚠️ 疑难错题卡（水蛭卡 · 遗忘 ≥ 4 次）`,
            `{{SELECT * FROM blocks WHERE (ial LIKE '%custom-lv-leech="true"%' OR ial LIKE '%custom-lv-lapses="%') ORDER BY updated DESC LIMIT 50}}`,
            ``,
            `## ⭐ 重点星标卡`,
            `{{SELECT * FROM blocks WHERE ial LIKE '%custom-lv-starred="true"%' ORDER BY updated DESC LIMIT 50}}`,
            ``,
            `## ❌ 认知错因归因卡`,
            `{{SELECT * FROM blocks WHERE ial LIKE '%custom-lv-error-reason="%' ORDER BY updated DESC LIMIT 50}}`,
            ``,
            `## 🆕 近期制作闪卡`,
            `{{SELECT * FROM blocks WHERE (ial LIKE '%custom-riff-decks%' OR ial LIKE '%custom-lv-%') ORDER BY created DESC LIMIT 50}}`,
        ].join("\n");

        await apiCall(base, token, "/api/filetree/createDocWithMd", {
            notebook: nbId,
            path: boardPath,
            markdown: boardMarkdown,
        }, opts).catch((err) => {
            if (isOwnershipViolationError(err)) throw err;
            /* 若已存在则忽略 */
        });

        // 2. 创建《生物与英语闪卡》
        const sampleDocPath = "/生物与英语闪卡";
        const sampleDoc = await apiCall(base, token, "/api/filetree/createDocWithMd", {
            notebook: nbId,
            path: sampleDocPath,
            markdown: "# 快速体验 · 闪卡原位制卡与复习走查\n\n> 提示：本页包含预先制备的挖空卡、问答卡与错题卡，已关联到小驴闪卡复习系统。",
        }, opts).catch((err) => {
            if (isOwnershipViolationError(err)) throw err;
            return null;
        });

        const sampleDocID = sampleDoc?.id || (typeof sampleDoc === "string" ? sampleDoc : "");

        if (sampleDocID) {
            // 追加测试卡块
            const blocks = [
                { md: "线粒体是细胞进行 ==有氧呼吸== 的主要场所，被誉为细胞的 ==能量工厂==。", attrs: { "custom-lv-starred": "true" } },
                { md: "核糖体是合成 ==蛋白质== 的机器，由 ==rRNA== 和蛋白质组成。", attrs: {} },
                { md: "问：思源笔记与传统双链笔记的核心区别是什么？\n\n答：思源以「块（Block）」为最小粒度组织内容，所有标题、段落、列表均拥有独立 ID 与 IAL 属性。", attrs: { "custom-lv-starred": "true" } },
                { md: "⚠️ 典型水蛭错题：人类基因组中大约包含 ==30 亿== 对碱基，编码蛋白质的基因约有 ==2 万== 个。", attrs: { "custom-lv-leech": "true", "custom-lv-lapses": "5", "custom-lv-error-reason": "concept-confused" } },
                { md: "认知错因示例：FSRS 调度模型中的 S 表示 ==稳定性（Stability）==，D 表示 ==难度（Difficulty）==，R 表示 ==可提取性（Retrievability）==。", attrs: { "custom-lv-error-reason": "unfamiliar-material" } },
            ];

            const createdBlockIds = [];
            for (const b of blocks) {
                const res = await apiCall(base, token, "/api/block/appendBlock", {
                    dataType: "markdown",
                    data: b.md,
                    parentID: sampleDocID,
                }, opts);
                const id = res?.[0]?.doOperations?.[0]?.id;
                if (id) {
                    createdBlockIds.push(id);
                    if (Object.keys(b.attrs).length > 0) {
                        await apiCall(base, token, "/api/attr/setBlockAttrs", { id, attrs: b.attrs }, opts).catch((err) => {
                            if (isOwnershipViolationError(err)) throw err;
                        });
                    }
                }
            }

            // 3. 加入 Riff 卡组以便打开复习时立即可复习
            const decks = (await apiCall(base, token, "/api/riff/getRiffDecks", {}, opts)) || [];
            let demoDeck = decks.find((d) => d.name === "小驴闪卡演练组");
            let deckID = demoDeck?.id;
            if (!deckID) {
                const cDeck = await apiCall(base, token, "/api/riff/createRiffDeck", { name: "小驴闪卡演练组" }, opts);
                deckID = cDeck?.id || cDeck?.deck?.id;
            }

            if (deckID && createdBlockIds.length > 0) {
                await apiCall(base, token, "/api/riff/addRiffCards", { deckID, blockIDs: createdBlockIds }, opts).catch((err) => {
                    if (isOwnershipViolationError(err)) throw err;
                });
            }
        }

        // 4. 《闪卡类型全覆盖示例》：把插件支持的每一类卡面形态各造一张演示卡
        await seedAllCardTypesDemo(base, token, nbId, opts);
        console.log("  [数据装载] 演示卡片与动态看板配置完成。");
    } catch (e) {
        if (isOwnershipViolationError(e)) {
            throw e;
        }
        console.log(`  [数据装载提示] 预置数据生成跳过或部分完成: ${e.message}`);
    }
}

/**
 * 全卡型示例装载（R57）：问答 / 挖空 / 超级块 / 双向 / 分隔符 / 图片遮挡 /
 * 单选 / 多选 / 判断 / 填空 / 代码 / 公式 / 表格 / 图片 —— 每类至少一张。
 * 只新增不删除：重复运行时按文档存在性跳过。
 */
async function seedAllCardTypesDemo(base, token, nbId, opts = {}) {
    const { fetchFn = globalThis.fetch, sleepFn = SLEEP, verifyListenerFn = null } = opts;
    const docPath = "/闪卡类型全覆盖示例";
    const existing = await apiCall(base, token, "/api/filetree/getHPathByPath", {
        notebook: nbId,
        path: docPath,
    }, opts).catch((err) => {
        if (isOwnershipViolationError(err)) throw err;
        return null;
    });
    if (existing?.id) {
        console.log("  [数据装载] 《闪卡类型全覆盖示例》已存在，跳过。");
        return;
    }

    const doc = await apiCall(base, token, "/api/filetree/createDocWithMd", {
        notebook: nbId,
        path: docPath,
        markdown: [
            "# 闪卡类型全覆盖示例",
            "",
            "> 本文档由隔离环境自动生成，把小驴闪卡支持的每一类卡面形态各造一张演示卡，",
            "> 全部收录于卡组「全部卡型示例组」，供走查复习端对不同卡型的渲染与交互。",
            "",
            "## 卡型清单",
            "",
            "1. 标准问答题（题面 + ==答案== 高亮标记）",
            "2. 挖空题（一段话多处 ==关键词== 挖空）",
            "3. 超级块多段问答（一题多问自动拆分）",
            "4. 双向卡（互为问答的两张卡）",
            "5. 分隔符问答（`::` 冒号语法快速制卡）",
            "6. 图片遮挡卡（lv-occlusion 归一化遮挡框）",
            "7. 单选题（custom-exam-type=single）",
            "8. 多选题（custom-exam-type=multiple）",
            "9. 判断题（custom-exam-type=judge）",
            "10. 填空题（custom-exam-type=fill 打字作答）",
            "11. 代码卡（卡面含代码块）",
            "12. 公式卡（KaTeX 数学公式）",
            "13. 表格卡（卡面含 Markdown 表格）",
            "14. 图片卡（普通含图卡面）",
            "",
        ].join("\n"),
    }, opts).catch((err) => {
        if (isOwnershipViolationError(err)) throw err;
        return null;
    });

    const docID = typeof doc === "string" ? doc : doc?.id;
    if (!docID) {
        console.log("  [数据装载] 全卡型示例文档创建失败，跳过。");
        return;
    }

    const blocks = [
        {
            title: "1 · 标准问答题",
            md: "FSRS 调度模型中的 R 代表什么？ ==可提取性（Retrievability）==，即当前记忆的可提取强度。",
            attrs: {},
        },
        {
            title: "2 · 挖空题（多挖空）",
            md: "HTTP 状态码中 ==200== 表示请求成功，==404== 表示资源不存在，==500== 表示服务器内部错误。",
            attrs: {},
        },
        {
            title: "3 · 超级块多段问答",
            md: "{{{col\n细胞呼吸的三个阶段分别是什么？\n\n糖酵解、柠檬酸循环（三羧酸循环）、氧化磷酸化。\n\n糖酵解发生的场所是哪里？\n\n细胞质基质。\n\n氧化磷酸化发生的场所是哪里？\n\n线粒体内膜。\n}}}",
            attrs: {},
        },
        {
            title: "4 · 双向卡（A↔B 互为问答）",
            md: "「小驴闪卡」的英文插件名是什么？ ==siyuan-lv-cards==",
            attrs: {},
        },
        {
            title: "4 · 双向卡（反向）",
            md: "siyuan-lv-cards 对应的中文插件名是什么？ ==小驴闪卡==",
            attrs: {},
        },
        {
            title: "5 · 分隔符问答（:: 语法）",
            md: "TCP 三次握手的第一个报文是什么 :: SYN（同步序列号请求）",
            attrs: {},
        },
        {
            // 注意：思源 appendBlock 遇空行会拆成多个块——选项必须与题干同块（软换行）才能组成一张选择题
            title: "7 · 单选题",
            md: "地球绕太阳公转一周大约需要多长时间？\nA. 1 天\nB. 30 天\nC. 365 天\nD. 10 年",
            attrs: {
                "custom-exam-type": "single",
                "custom-exam-answer": "C",
                "custom-exam-analysis": "地球公转周期约为一年（365.25 天），即我们所说的一岁。",
            },
        },
        {
            title: "8 · 多选题",
            md: "下列哪些属于哺乳动物？（多选）\nA. 蝙蝠\nB. 鲸鱼\nC. 鳄鱼\nD. 鸭嘴兽",
            attrs: {
                "custom-exam-type": "multiple",
                "custom-exam-answer": "ABD",
                "custom-exam-analysis": "蝙蝠和鲸鱼是哺乳动物，鸭嘴兽是卵生哺乳动物；鳄鱼是爬行动物。",
            },
        },
        {
            title: "9 · 判断题",
            md: "【判断题】FSRS 是一个基于现代记忆研究、可自学习参数的调度算法，优于固定间隔的 SM-2。",
            attrs: {
                "custom-exam-type": "judge",
                "custom-exam-answer": "对",
                "custom-exam-analysis": "FSRS 使用可优化的参数拟合记忆模型，间隔安排比固定参数的 SM-2 更贴合个人记忆曲线。",
            },
        },
        {
            title: "10 · 填空题（打字作答）",
            md: "思源笔记本地存储使用的开源数据库是 ____。",
            attrs: {
                "custom-exam-type": "fill",
                "custom-exam-answer": "SQLite",
            },
        },
        {
            title: "11 · 代码卡（行内代码）",
            md: "下面这段 JavaScript 的输出是什么？\n`console.log(typeof null);`\n\n==\"object\"==（历史遗留 bug，null 被判定为 object）。",
            attrs: {},
        },
        {
            title: "12 · 公式卡（行内 KaTeX）",
            md: "正态分布的概率密度函数是 $f(x) = \\frac{1}{\\sigma\\sqrt{2\\pi}} e^{-\\frac{(x-\\mu)^2}{2\\sigma^2}}$，其中 $\\mu$ 是 ==均值==，$\\sigma$ 是 ==标准差==。",
            attrs: {},
        },
        {
            title: "13 · 表格卡（整表即卡面）",
            md: "| 变量 | 全称 | 含义 |\n| --- | --- | --- |\n| D | Difficulty | 难度 |\n| S | Stability | 稳定性 |\n| R | Retrievability | 可提取性 |\n\n上表是 FSRS 的三大核心变量：==D=难度、S=稳定性、R=可提取性==。",
            attrs: {},
        },
    ];

    const createdIds = [];
    for (const b of blocks) {
        const res = await apiCall(base, token, "/api/block/appendBlock", {
            dataType: "markdown",
            data: b.md,
            parentID: docID,
        }, opts);
        const id = res?.[0]?.doOperations?.[0]?.id;
        if (id) {
            createdIds.push(id);
            if (Object.keys(b.attrs).length > 0) {
                await apiCall(base, token, "/api/attr/setBlockAttrs", { id, attrs: b.attrs }, opts).catch((err) => {
                    if (isOwnershipViolationError(err)) throw err;
                });
            }
        }
    }

    // 6 · 图片遮挡卡：上传插件图标并写入两处归一化遮挡框
    try {
        const iconPath = path.resolve(REPO_ROOT, "icon.png");
        if (fs.existsSync(iconPath)) {
            const form = new FormData();
            form.append("assetsDirPath", "/assets/");
            form.append("file[]", new Blob([fs.readFileSync(iconPath)], { type: "image/png" }), "all-card-types-occlusion.png");
            if (verifyListenerFn) {
                verifyListenerFn();
            }
            const up = await fetchFn(base + "/api/asset/upload", {
                method: "POST",
                headers: { Authorization: `Token ${token}` },
                body: form,
            }).then((r) => r.json());
            const assetPath = Object.values(up.data.succMap ?? {})[0];
            if (assetPath) {
                const imgRes = await apiCall(base, token, "/api/block/appendBlock", {
                    dataType: "markdown",
                    data: `![遮挡示例（点击块菜单可编辑遮挡框）](${assetPath})`,
                    parentID: docID,
                }, opts);
                const imgId = imgRes?.[0]?.doOperations?.[0]?.id;
                if (imgId) {
                    const occl = JSON.stringify({
                        v: 1,
                        rects: [
                            { x: 0.12, y: 0.18, w: 0.34, h: 0.26 },
                            { x: 0.55, y: 0.55, w: 0.3, h: 0.24 },
                        ],
                    });
                    await apiCall(base, token, "/api/attr/setBlockAttrs", { id: imgId, attrs: { "lv-occlusion": occl } }, opts);
                    createdIds.push(imgId);
                }

                // 14 · 普通图片卡（软换行让题面与图片同块，无遮挡属性）
                const picRes = await apiCall(base, token, "/api/block/appendBlock", {
                    dataType: "markdown",
                    data: `下面这张图是哪个插件的图标？ ==小驴闪卡==\n![](${assetPath})`,
                    parentID: docID,
                }, opts);
                const picId = picRes?.[0]?.doOperations?.[0]?.id;
                if (picId) createdIds.push(picId);
            }
        }
    } catch (err) {
        if (isOwnershipViolationError(err)) throw err;
        /* 遮挡/图片卡失败不阻塞其余卡型 */
    }

    // 收录进独立卡组「全部卡型示例组」
    if (createdIds.length > 0) {
        const decks = (await apiCall(base, token, "/api/riff/getRiffDecks", {}, opts)) || [];
        let deckID = decks.find((d) => d.name === "全部卡型示例组")?.id;
        if (!deckID) {
            const cDeck = await apiCall(base, token, "/api/riff/createRiffDeck", { name: "全部卡型示例组" }, opts);
            deckID = cDeck?.id || cDeck?.deck?.id;
        }
        if (deckID) {
            for (let retry = 0; retry < 5; retry++) {
                const added = await apiCall(base, token, "/api/riff/addRiffCards", { deckID, blockIDs: createdIds }, opts).catch((err) => {
                    if (isOwnershipViolationError(err)) throw err;
                    return null;
                });
                if (added) break;
                await sleepFn(700);
            }
        }
        console.log(`  [数据装载] 全卡型示例：${createdIds.length} 张卡已入组「全部卡型示例组」。`);
    }
}

export function prepareIsolatedWorkspace(ws, port, deps = {}) {
    const {
        managedRoot = MANAGED_SANDBOX_ROOT,
        fsImpl = fs,
        distDir = DIST,
        deployFn = deployPluginPackage,
        startedAt = new Date().toISOString(),
        bootstrapPid = process.pid,
    } = deps;

    const resolvedWs = assertSafeIsolatedTarget(port, ws, { managedRoot, fsImpl });
    const resolvedRoot = path.resolve(managedRoot);

    if (pathExistsIncludingBrokenLink(resolvedWs, fsImpl)) {
        // 已存在目录：在任何写子目录/部署/写 marker 之前先核验合法 owner marker，普通未登记目录直接 fail-closed 拒绝
        verifyOwnerMarker(resolvedWs, { expectedPort: port, managedRoot, fsImpl });
    } else {
        assertNoReparsePointAncestors(resolvedRoot, fsImpl);
        if (!pathExistsIncludingBrokenLink(resolvedRoot, fsImpl)) {
            fsImpl.mkdirSync(resolvedRoot, { recursive: true });
        }
        const rootStat = fsImpl.lstatSync(resolvedRoot);
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
            throw new Error(`[ISOLATED-SECURITY] 受管沙箱根目录非普通目录或存在重解析点: ${resolvedRoot}`);
        }
        const realRoot = fsImpl.realpathSync(resolvedRoot);

        // 若目标位于受管根的多级子目录内，逐层安全创建父目录
        const parentDir = path.dirname(resolvedWs);
        if (normalizePath(parentDir) !== normalizePath(resolvedRoot)) {
            const relParent = path.relative(resolvedRoot, parentDir);
            let cur = resolvedRoot;
            for (const seg of relParent.split(/[\\/]+/).filter(Boolean)) {
                cur = path.join(cur, seg);
                if (!pathExistsIncludingBrokenLink(cur, fsImpl)) {
                    try {
                        fsImpl.mkdirSync(cur, { recursive: false });
                    } catch (err) {
                        if (err?.code !== "EEXIST") throw err;
                    }
                }
                const st = fsImpl.lstatSync(cur);
                if (st.isSymbolicLink() || !st.isDirectory()) {
                    throw new Error(`[ISOLATED-SECURITY] 受管父目录非普通目录或存在重解析点: ${cur}`);
                }
                const realCur = fsImpl.realpathSync(cur);
                if (!isPathInside(realRoot, realCur)) {
                    throw new Error(`[ISOLATED-SECURITY] 受管父目录 realpath 越界 (${realRoot}): ${realCur}`);
                }
            }
        }

        let createdNow = false;
        try {
            fsImpl.mkdirSync(resolvedWs, { recursive: false });
            createdNow = true;
        } catch (err) {
            if (err?.code === "EEXIST") {
                // 并发或抢先出现：立即走先验属核验
                verifyOwnerMarker(resolvedWs, { expectedPort: port, managedRoot, fsImpl });
            } else {
                throw err;
            }
        }
        assertSafeIsolatedTarget(port, resolvedWs, { managedRoot, fsImpl });
        if (createdNow) {
            writeOwnerMarker(resolvedWs, { pid: bootstrapPid, port, startedAt }, {
                managedRoot,
                fsImpl,
                exclusive: true,
            });
        }
    }

    const canonicalWorkspace = fsImpl.realpathSync(resolvedWs);
    const sandboxHome = assertSafeManagedWritePath(path.join(resolvedWs, ".sandbox-home"), canonicalWorkspace, { fsImpl });
    const homeConfig = assertSafeManagedWritePath(path.join(sandboxHome, ".config"), canonicalWorkspace, { fsImpl });
    const homeRoaming = assertSafeManagedWritePath(path.join(sandboxHome, "AppData", "Roaming"), canonicalWorkspace, { fsImpl });
    const homeLocal = assertSafeManagedWritePath(path.join(sandboxHome, "AppData", "Local"), canonicalWorkspace, { fsImpl });
    const sandboxTmp = assertSafeManagedWritePath(path.join(resolvedWs, ".sandbox-tmp"), canonicalWorkspace, { fsImpl });
    const logFile = assertSafeManagedWritePath(path.join(resolvedWs, "kernel.log"), canonicalWorkspace, { fsImpl });
    assertSafeManagedWritePath(path.join(resolvedWs, INSTANCE_META_FILE), canonicalWorkspace, { fsImpl });

    for (const dir of [sandboxHome, homeConfig, homeRoaming, homeLocal, sandboxTmp]) {
        assertSafeManagedWritePath(dir, canonicalWorkspace, { fsImpl });
        fsImpl.mkdirSync(dir, { recursive: true });
        assertSafeManagedWritePath(dir, canonicalWorkspace, { fsImpl });
    }

    assertSafeManagedWritePath(path.join(resolvedWs, "data", "plugins", PLUGIN_ID), canonicalWorkspace, {
        fsImpl,
        checkExistingTree: true,
    });
    assertSafeManagedWritePath(path.join(resolvedWs, "data", "storage", "petal", "petals.json"), canonicalWorkspace, {
        fsImpl,
    });
    assertSafeManagedWritePath(path.join(resolvedWs, "conf", "conf.json"), canonicalWorkspace, {
        fsImpl,
    });

    const version = deployFn === deployPluginPackage
        ? deployFn(resolvedWs, { fsImpl, distDir, managedRoot, canonicalWorkspace, port })
        : deployFn(resolvedWs);

    return {
        workspace: resolvedWs,
        canonicalWorkspace,
        sandboxHome,
        sandboxTmp,
        logFile,
        version,
    };
}

export function verifySpawnedKernelListener(ws, port, spawnedPid, deps = {}) {
    const {
        managedRoot = MANAGED_SANDBOX_ROOT,
        fsImpl = fs,
        inspectProcessFn = inspectProcessIdentity,
        getListeningPidsFn = getListeningPidsForPort,
    } = deps;

    try {
        if (!Number.isInteger(spawnedPid) || spawnedPid <= 0) {
            throw new OwnershipViolationError(`[ISOLATED-SECURITY] 本次启动内核 PID 无效 (${spawnedPid})，拒绝后续 HTTP 写入`);
        }
        const resolvedWs = assertSafeIsolatedTarget(port, ws, { managedRoot, fsImpl });
        const marker = verifyOwnerMarker(resolvedWs, { expectedPort: port, managedRoot, fsImpl });
        if (marker.pid !== spawnedPid) {
            throw new OwnershipViolationError(
                `[ISOLATED-SECURITY] owner marker PID (${marker.pid}) 与本次启动内核 PID (${spawnedPid}) 不一致，拒绝后续 HTTP 写入`,
            );
        }
        const listeningPids = getListeningPidsFn(port);
        if (listeningPids.length === 0) {
            throw new OwnershipViolationError(
                `[ISOLATED-SECURITY] 端口 ${port} 未检测到本次启动内核 (pid=${spawnedPid}) 监听，拒绝后续 HTTP 写入`,
            );
        }
        for (const pid of listeningPids) {
            if (pid !== spawnedPid) {
                throw new OwnershipViolationError(
                    `[ISOLATED-SECURITY] 端口 ${port} 监听 PID (${pid}) 与本次启动内核 PID (${spawnedPid}) 不匹配，拒绝后续 HTTP 写入`,
                );
            }
            const proc = inspectProcessFn(pid);
            if (!proc) {
                throw new OwnershipViolationError(
                    `[ISOLATED-SECURITY] 端口 ${port} 监听 PID (${pid}) 进程身份无法核验，拒绝后续 HTTP 写入`,
                );
            }
            if (!isOwnedIsolatedKernelProcess(proc, resolvedWs, port, { fsImpl })) {
                throw new OwnershipViolationError(
                    `[ISOLATED-SECURITY] 端口 ${port} 监听进程 (pid=${pid}) 非本隔离工作区 SiYuan-Kernel.exe，拒绝后续 HTTP 写入`,
                );
            }
        }
        return {
            pid: spawnedPid,
            port,
            workspace: resolvedWs,
            canonicalWorkspace: marker.canonicalWorkspace,
        };
    } catch (err) {
        if (isOwnershipViolationError(err)) {
            throw err;
        }
        throw new OwnershipViolationError(
            err instanceof Error ? err.message : String(err),
            { cause: err },
        );
    }
}

export async function finalizeBootedKernel(ws, port, spawnedPid, version, startedAt, deps = {}) {
    const {
        managedRoot = MANAGED_SANDBOX_ROOT,
        fsImpl = fs,
        inspectProcessFn = inspectProcessIdentity,
        getListeningPidsFn = getListeningPidsForPort,
        fetchFn = globalThis.fetch,
        sleepFn = SLEEP,
        waitKernelReadyFn = waitKernelReady,
        fetchRealTokenFn = fetchRealToken,
        seedFixtureFn = seedTestFixtureData,
    } = deps;

    const verifyListener = () =>
        verifySpawnedKernelListener(ws, port, spawnedPid, {
            managedRoot,
            fsImpl,
            inspectProcessFn,
            getListeningPidsFn,
        });

    const base = `http://127.0.0.1:${port}`;
    await waitKernelReadyFn(base, { fetchFn, sleepFn });

    verifyListener();

    const token = await fetchRealTokenFn(ws, { fsImpl, sleepFn });
    // 取 token 期间可能耗时数秒乃至 20s，取完 token 后必须再次核验回环监听归属
    verifyListener();
    console.log(`      内核已成功应答！Token: ${token ? token.slice(0, 6) + "..." : "自动生成"}`);

    const apiOpts = { fetchFn, sleepFn, verifyListenerFn: verifyListener };

    // 确保集市信任与插件启用生效（归属校验失败必须直接上抛终止，严禁被吞掉）
    try {
        await apiCall(base, token, "/api/setting/setBazaar", { trust: true, petal: true }, apiOpts);
        await apiCall(base, token, "/api/petal/setPetalEnabled", { frontend: "desktop", packageName: PLUGIN_ID, enabled: true }, apiOpts);
    } catch (err) {
        if (isOwnershipViolationError(err)) {
            throw err;
        }
        /* ignore non-security transient setting errors */
    }

    // 装载测试演练卡与动态看板
    console.log(`[4/4] 灌入走查演练卡与《闪卡动态看板与错题本》...`);
    verifyListener();
    await seedFixtureFn(base, token, apiOpts);

    // 保存运行时元数据
    const appUrl = `${base}/stage/build/desktop/`;
    saveInstanceMeta(ws, {
        pid: spawnedPid,
        port,
        workspace: ws,
        url: appUrl,
        token,
        version,
        startedAt,
    }, { managedRoot, fsImpl });

    return { base, appUrl, token };
}

async function main() {
    const {
        PORT,
        WORKSPACE,
        STOP_ONLY,
        STATUS_ONLY,
        RELOAD_ONLY,
        CLEAN_BOOT,
    } = parseCliArgs(process.argv.slice(2));

    assertSafeIsolatedTarget(PORT, WORKSPACE);

    console.log("==================================================================");
    console.log("🚀 小驴闪卡 (siyuan-lv-cards) · 隔离环境独立网页启动器");
    console.log("==================================================================");

    // 1. 检查状态（严格校验归属与监听 PID，绝不将外部进程误报为受管隔离内核）
    if (STATUS_ONLY) {
        let verifiedAlive = false;
        if (fs.existsSync(WORKSPACE)) {
            try {
                const marker = verifyOwnerMarker(WORKSPACE, { expectedPort: PORT });
                const listeningPids = getListeningPidsForPort(PORT);
                const matched = listeningPids.length > 0 && listeningPids.every((pid) => {
                    if (pid !== marker.pid) return false;
                    const proc = inspectProcessIdentity(pid);
                    return isOwnedIsolatedKernelProcess(proc, WORKSPACE, PORT);
                });
                if (matched) {
                    const aliveCheck = await isKernelAlive(PORT, readToken(WORKSPACE));
                    verifiedAlive = aliveCheck.alive;
                }
            } catch {
                verifiedAlive = false;
            }
        }
        if (verifiedAlive) {
            console.log(`✅ 隔离内核正在运行中！`);
            console.log(`   网页体验地址: http://127.0.0.1:${PORT}/stage/build/desktop/`);
            console.log(`   工作区目录:   ${WORKSPACE}`);
            console.log(`   端口:         ${PORT}`);
        } else {
            console.log(`⚪ 隔离内核未在端口 ${PORT} 运行。`);
        }
        return;
    }

    // 2. 停止命令
    if (STOP_ONLY) {
        console.log(`正在停止端口 ${PORT} 上的隔离内核...`);
        const stopped = await stopRunningKernel(WORKSPACE, PORT);
        console.log(stopped ? `✅ 隔离环境已安全停止！` : `⚪ 隔离环境未在运行。`);
        return;
    }

    // 3. 清理重置（Fail-Closed：核验受管沙箱根 + owner marker + 内核停止后方可删除）
    if (CLEAN_BOOT) {
        console.log(`[--clean] 正在核验受管沙箱归属并重置工作区: ${WORKSPACE}...`);
        await cleanIsolatedWorkspace(WORKSPACE, PORT);
    }

    // 4. 重载已有运行实例（Fail-Closed：先核验监听 PID + SiYuan-Kernel.exe + --workspace + owner marker）
    if (RELOAD_ONLY) {
        console.log(`[--reload] 正在核验端口 ${PORT} 监听进程与 owner marker...`);
        await reloadIsolatedPlugin(WORKSPACE, PORT);
        console.log(`✅ 插件已更新至最新构建！请直接在网页端按 Ctrl+F5 刷新即可：`);
        console.log(`   👉 http://127.0.0.1:${PORT}/stage/build/desktop/`);
        return;
    }

    // 5. 若端口被占，仅停止已核验的本隔离工作区残留内核；外部进程绝不强杀并阻断启动
    try {
        await checkPortFree(PORT);
    } catch {
        console.log(`⚠️ 端口 ${PORT} 被占用，核验归属后仅清理本隔离工作区残留内核...`);
        await stopRunningKernel(WORKSPACE, PORT);
        await checkPortFree(PORT);
    }

    // 6. 准备工作区与部署插件（已有目录先验 owner marker；新建目录原子创建并立即写 marker）
    console.log(`[1/4] 初始化受管隔离工作区: ${WORKSPACE}`);
    const startedAt = new Date().toISOString();
    const prep = prepareIsolatedWorkspace(WORKSPACE, PORT, { startedAt });
    console.log(`      已部署插件产物: ${PLUGIN_ID} v${prep.version}`);

    // 7. 解析内核执行文件
    const { kernel, appDir } = resolveKernel();
    console.log(`[2/4] 启动独立思源内核 (端口: ${PORT})`);
    console.log(`      Kernel 路径: ${kernel}`);
    console.log(`      静态资源 wd: ${appDir}`);

    const logFile = assertSafeManagedWritePath(prep.logFile, prep.canonicalWorkspace);
    const outLog = fs.openSync(logFile, "a");

    const kproc = spawn(kernel, [
        "serve",
        "--workspace", prep.workspace,
        "--home-dir", prep.sandboxHome,
        "--wd", appDir,
        "--port", String(PORT),
        "--fixed-port=false",
        "--lang", "zh-CN",
    ], {
        detached: true,
        stdio: ["ignore", outLog, outLog],
        windowsHide: true,
        env: {
            ...process.env,
            HOME: prep.sandboxHome,
            USERPROFILE: prep.sandboxHome,
            XDG_CONFIG_HOME: path.join(prep.sandboxHome, ".config"),
            APPDATA: path.join(prep.sandboxHome, "AppData", "Roaming"),
            LOCALAPPDATA: path.join(prep.sandboxHome, "AppData", "Local"),
            TEMP: prep.sandboxTmp,
            TMP: prep.sandboxTmp,
            TMPDIR: prep.sandboxTmp,
            SIYUAN_WORKSPACE_PATH: prep.workspace,
        },
    });
    if (!kproc.pid) {
        throw new Error("[ISOLATED-BOOT-FAILED] 隔离内核未返回有效 PID");
    }
    writeOwnerMarker(prep.workspace, { pid: kproc.pid, port: PORT, startedAt });
    kproc.unref();

    console.log(`      内核后台启动中，PID: ${kproc.pid}，日志: ${logFile}`);

    // 8-10. 等待内核就绪 -> 核验回环监听 PID === kproc.pid -> 仅核验通过后才发配置/fixture HTTP 写入
    console.log(`[3/4] 等待内核就绪与回环监听归属核验...`);
    const { appUrl } = await finalizeBootedKernel(prep.workspace, PORT, kproc.pid, prep.version, startedAt);

    console.log("==================================================================");
    console.log("🎉 小驴闪卡隔离环境已成功启动！");
    console.log("==================================================================");
    console.log(`🌐 浏览器访问链接：`);
    console.log(`   👉 \x1b[36m\x1b[4m${appUrl}\x1b[0m`);
    console.log(``);
    console.log(`📌 核心信息备忘：`);
    console.log(`   - 隔离端口：   ${PORT}（区别于小驴管家 43919 与系统日常 6806）`);
    console.log(`   - 受管工作区： ${prep.workspace}`);
    console.log(`   - 内核 PID：   ${kproc.pid}`);
    console.log(`   - 插件版本：   v${prep.version}`);
    console.log(``);
    console.log(`💡 测试操作指引：`);
    console.log(`   1. 用 Chrome / Edge 浏览器直接打开上面的链接；`);
    console.log(`   2. 页面加载完成后，顶栏会出现「小驴闪卡」图标；`);
    console.log(`   3. 文档树中已预置《小驴闪卡演练本》，点击《闪卡动态看板与错题本》可查看原生 SQL 嵌入块动态汇总；`);
    console.log(`   4. 点击顶栏小驴闪卡进入复习，卡片已加入《小驴闪卡演练组》可直接开始点击评分与星标/错因走查；`);
    console.log(`   5. 随时告诉我你在网页中看到的具体效果与调整需求！`);
    console.log("==================================================================");
}

const isMainEntry = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMainEntry) {
    main().catch((err) => {
        console.error("\n❌ 隔离环境启动失败:", err?.stack || err);
        process.exitCode = 1;
    });
}
