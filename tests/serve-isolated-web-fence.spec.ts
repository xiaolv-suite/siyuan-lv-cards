import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    OWNER_MARKER_FILE,
    OWNER_MARKER_NAME,
    OwnershipViolationError,
    PLUGIN_ID,
    assertSafeIsolatedTarget,
    assertSafeManagedWritePath,
    cleanIsolatedWorkspace,
    deployPluginPackage,
    finalizeBootedKernel,
    isOwnedIsolatedKernelProcess,
    isOwnershipViolationError,
    parseKernelCliArgs,
    prepareIsolatedWorkspace,
    reloadIsolatedPlugin,
    stopRunningKernel,
    tokenizeCommandLine,
    verifyOwnerMarker,
    verifySpawnedKernelListener,
    writeOwnerMarker,
} from "../scripts/serve-isolated-web.mjs";

const tempRoots: string[] = [];

function makeTempManagedRoot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lv-cards-fence-test-"));
    tempRoots.push(root);
    return root;
}

describe("serve-isolated-web 全链路 fail-closed 归属围栏", () => {
    afterEach(() => {
        for (const dir of tempRoots.splice(0)) {
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                // ignore cleanup errors in test teardown
            }
        }
    });

    it("路径围栏：拒绝受管根目录之外的路径、受保护目录、根本身以及重解析点/软链逃逸", () => {
        const managedRoot = makeTempManagedRoot();
        const validWs = path.join(managedRoot, "ws-1");

        expect(assertSafeIsolatedTarget(43930, validWs, { managedRoot })).toBe(path.resolve(validWs));

        // 拒绝受管根之外的路径与宿主保护路径
        expect(() => assertSafeIsolatedTarget(43930, "D:\\siyuan-isolated-lv-cards", { managedRoot })).toThrow(/ISOLATED-SECURITY/);
        expect(() => assertSafeIsolatedTarget(43930, "D:\\SIYUAN", { managedRoot })).toThrow(/ISOLATED-SECURITY/);
        expect(() => assertSafeIsolatedTarget(43930, managedRoot, { managedRoot })).toThrow(/ISOLATED-SECURITY/);
        expect(() => assertSafeIsolatedTarget(6806, validWs, { managedRoot })).toThrow(/ISOLATED-SECURITY/);

        // 模拟重解析点/软链逃逸（lstatSync 标为符号链接或 realpathSync 解析到受管根外）
        const escapedDir = path.join(os.tmpdir(), "escaped-outside-target");
        const symlinkFs = {
            ...fs,
            existsSync: (p: fs.PathLike) => String(p) === validWs || fs.existsSync(p),
            lstatSync: (p: fs.PathLike) => {
                if (path.resolve(String(p)) === path.resolve(validWs)) {
                    return { isSymbolicLink: () => true, isDirectory: () => true, isFile: () => false } as fs.Stats;
                }
                return fs.lstatSync(p);
            },
        } as unknown as typeof fs;
        expect(() => assertSafeIsolatedTarget(43930, validWs, { managedRoot, fsImpl: symlinkFs })).toThrow(/符号链接|重解析点/);

        const realpathEscapeFs = {
            ...fs,
            existsSync: (p: fs.PathLike) => path.resolve(String(p)) === path.resolve(validWs) || fs.existsSync(p),
            lstatSync: (p: fs.PathLike) => {
                if (path.resolve(String(p)) === path.resolve(validWs)) {
                    return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false } as fs.Stats;
                }
                return fs.lstatSync(p);
            },
            realpathSync: (p: fs.PathLike) => {
                if (path.resolve(String(p)) === path.resolve(validWs)) {
                    return escapedDir;
                }
                return fs.realpathSync(p);
            },
        } as unknown as typeof fs;
        expect(() => assertSafeIsolatedTarget(43930, validWs, { managedRoot, fsImpl: realpathEscapeFs })).toThrow(/realpath/);
    });

    it("命令行精确参数解析：拒绝子串误匹配（前缀路径与端口前缀均被拦截）", () => {
        const ws = "C:\\tmp\\lv-sandbox\\ws";
        const tokens = tokenizeCommandLine(`"D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe" serve --workspace "${ws}" --port 43930`);
        expect(tokens).toEqual([
            "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
            "serve",
            "--workspace",
            ws,
            "--port",
            "43930",
        ]);

        const parsed = parseKernelCliArgs(`"D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe" serve --workspace="${ws}" --port=43930`);
        expect(parsed).toMatchObject({ subcommand: "serve", workspace: ws, port: "43930", ambiguous: false });

        // 正例
        expect(
            isOwnedIsolatedKernelProcess(
                {
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe" serve --workspace "${ws}" --port 43930`,
                },
                ws,
                43930,
            ),
        ).toBe(true);

        // 负例：workspace 前缀扩展（ws-other 包含 ws 子串）
        expect(
            isOwnedIsolatedKernelProcess(
                {
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe" serve --workspace "${ws}-other" --port 43930`,
                },
                ws,
                43930,
            ),
        ).toBe(false);

        // 负例：端口前缀扩展（439301 包含 43930 子串）
        expect(
            isOwnedIsolatedKernelProcess(
                {
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe" serve --workspace "${ws}" --port 439301`,
                },
                ws,
                43930,
            ),
        ).toBe(false);

        // 负例：非 SiYuan-Kernel.exe
        expect(
            isOwnedIsolatedKernelProcess(
                {
                    Name: "node.exe",
                    ExecutablePath: "C:\\Program Files\\nodejs\\node.exe",
                    CommandLine: `"node.exe" serve --workspace "${ws}" --port 43930`,
                },
                ws,
                43930,
            ),
        ).toBe(false);

        // 负例：重复 --workspace 参数造成歧义
        expect(
            isOwnedIsolatedKernelProcess(
                {
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"SiYuan-Kernel.exe" serve --workspace "${ws}" --workspace "D:\\SIYUAN" --port 43930`,
                },
                ws,
                43930,
            ),
        ).toBe(false);
    });

    it("--clean 负例与正例：普通目录、伪造 marker 及未确认停止均 fail-closed 拒绝删除", async () => {
        const managedRoot = makeTempManagedRoot();

        // 1. 普通目录（无 owner marker）拒绝 --clean，且目录内容保持完整
        const ordinaryDir = path.join(managedRoot, "ordinary-user-dir");
        fs.mkdirSync(ordinaryDir, { recursive: true });
        const keepFile = path.join(ordinaryDir, "important.txt");
        fs.writeFileSync(keepFile, "do-not-delete", "utf8");

        await expect(
            cleanIsolatedWorkspace(ordinaryDir, 43930, {
                managedRoot,
                getListeningPidsFn: () => [],
                inspectProcessFn: () => null,
            }),
        ).rejects.toThrow(/owner marker/i);
        expect(fs.existsSync(keepFile)).toBe(true);

        // 2. 伪造 owner marker（owner 不匹配）拒绝 --clean
        const forgedDir = path.join(managedRoot, "forged-dir");
        fs.mkdirSync(forgedDir, { recursive: true });
        fs.writeFileSync(
            path.join(forgedDir, OWNER_MARKER_FILE),
            JSON.stringify({
                owner: "someone-else",
                pid: 4242,
                workspace: forgedDir,
                canonicalWorkspace: fs.realpathSync(forgedDir),
                port: 43930,
                startedAt: new Date().toISOString(),
            }),
            "utf8",
        );
        await expect(
            cleanIsolatedWorkspace(forgedDir, 43930, {
                managedRoot,
                getListeningPidsFn: () => [],
                inspectProcessFn: () => null,
            }),
        ).rejects.toThrow(/归属不匹配/);
        expect(fs.existsSync(forgedDir)).toBe(true);

        // 3. 合法 marker 但受管内核未停止（停止后仍存活），拒绝删除
        const stuckDir = path.join(managedRoot, "stuck-dir");
        writeOwnerMarker(stuckDir, { pid: 9001, port: 43930 }, { managedRoot });
        await expect(
            cleanIsolatedWorkspace(stuckDir, 43930, {
                managedRoot,
                getListeningPidsFn: () => [9001],
                inspectProcessFn: () => ({
                    ProcessId: 9001,
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe" serve --workspace "${stuckDir}" --port 43930`,
                }),
                terminatePidFn: vi.fn(),
                fetchFn: vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
                sleepFn: async () => {},
            }),
        ).rejects.toThrow(/仍被占用|未能确认停止/);
        expect(fs.existsSync(stuckDir)).toBe(true);

        // 4. 正例：合法 marker 且受管内核停止并释放端口后允许删除
        const cleanDir = path.join(managedRoot, "clean-ok");
        writeOwnerMarker(cleanDir, { pid: 9002, port: 43930 }, { managedRoot });
        let alive = true;
        const terminatePidFn = vi.fn(() => {
            alive = false;
        });
        const res = await cleanIsolatedWorkspace(cleanDir, 43930, {
            managedRoot,
            getListeningPidsFn: () => (alive ? [9002] : []),
            inspectProcessFn: () => (alive
                ? {
                    ProcessId: 9002,
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe" serve --workspace "${cleanDir}" --port 43930`,
                }
                : null),
            terminatePidFn,
            fetchFn: vi.fn(async () => {
                alive = false;
                return new Response("{}", { status: 200 });
            }) as unknown as typeof fetch,
            sleepFn: async () => {},
        });
        expect(res).toEqual({ deleted: true, workspace: path.resolve(cleanDir) });
        expect(fs.existsSync(cleanDir)).toBe(false);
    });

    it("--reload 负例与正例：无/伪造 marker、无监听 PID、进程映像或 --workspace 不匹配时绝不部署", async () => {
        const managedRoot = makeTempManagedRoot();
        const ws = path.join(managedRoot, "reload-ws");
        fs.mkdirSync(ws, { recursive: true });
        const deployFn = vi.fn(() => "0.233.6");

        // 1. 无 marker 拒绝 --reload（即便端口活跃也不允许凭 HTTP 200 写入）
        await expect(
            reloadIsolatedPlugin(ws, 43930, {
                managedRoot,
                getListeningPidsFn: () => [7001],
                inspectProcessFn: () => ({
                    ProcessId: 7001,
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"SiYuan-Kernel.exe" serve --workspace "${ws}" --port 43930`,
                }),
                deployFn,
            }),
        ).rejects.toThrow(/owner marker/i);
        expect(deployFn).not.toHaveBeenCalled();

        // 2. 写入合法 marker (pid=7001)
        const marker = writeOwnerMarker(ws, { pid: 7001, port: 43930 }, { managedRoot });
        expect(marker.owner).toBe(OWNER_MARKER_NAME);
        expect(verifyOwnerMarker(ws, { expectedPort: 43930, managedRoot }).pid).toBe(7001);

        // 3. 端口无监听 PID -> 拒绝 --reload
        await expect(
            reloadIsolatedPlugin(ws, 43930, {
                managedRoot,
                getListeningPidsFn: () => [],
                inspectProcessFn: () => null,
                deployFn,
            }),
        ).rejects.toThrow(/未检测到受管内核监听/);
        expect(deployFn).not.toHaveBeenCalled();

        // 4. 监听 PID 与 marker.pid 不匹配 -> 拒绝 --reload
        await expect(
            reloadIsolatedPlugin(ws, 43930, {
                managedRoot,
                getListeningPidsFn: () => [8888],
                inspectProcessFn: () => ({
                    ProcessId: 8888,
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"SiYuan-Kernel.exe" serve --workspace "${ws}" --port 43930`,
                }),
                deployFn,
            }),
        ).rejects.toThrow(/不匹配/);
        expect(deployFn).not.toHaveBeenCalled();

        // 5. 进程映像或 --workspace 不匹配 -> 拒绝 --reload
        await expect(
            reloadIsolatedPlugin(ws, 43930, {
                managedRoot,
                getListeningPidsFn: () => [7001],
                inspectProcessFn: () => ({
                    ProcessId: 7001,
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"SiYuan-Kernel.exe" serve --workspace "D:\\SIYUAN" --port 43930`,
                }),
                deployFn,
            }),
        ).rejects.toThrow(/非本隔离工作区/);
        expect(deployFn).not.toHaveBeenCalled();

        // 6. 正例：全部核验通过后才调用 deployFn
        const okRes = await reloadIsolatedPlugin(ws, 43930, {
            managedRoot,
            getListeningPidsFn: () => [7001],
            inspectProcessFn: () => ({
                ProcessId: 7001,
                Name: "SiYuan-Kernel.exe",
                ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                CommandLine: `"D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe" serve --workspace "${ws}" --port 43930`,
            }),
            deployFn,
        });
        expect(okRes).toMatchObject({ reloaded: true, pid: 7001, port: 43930, version: "0.233.6" });
        expect(deployFn).toHaveBeenCalledTimes(1);
    });

    it("stopRunningKernel 负例：非匹配 PID 或外部进程绝不发 HTTP exit、绝不调用终止", async () => {
        const managedRoot = makeTempManagedRoot();
        const ws = path.join(managedRoot, "stop-ws");
        writeOwnerMarker(ws, { pid: 5001, port: 43930 }, { managedRoot });

        const terminatePidFn = vi.fn();
        const fetchFn = vi.fn();

        // 1. 端口上监听的是外部非匹配进程 (pid=5002 或命令行指向其他目录)
        await expect(
            stopRunningKernel(ws, 43930, {
                managedRoot,
                getListeningPidsFn: () => [5002],
                inspectProcessFn: () => ({
                    ProcessId: 5002,
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"SiYuan-Kernel.exe" serve --workspace "D:\\SIYUAN" --port 6806`,
                }),
                terminatePidFn,
                fetchFn: fetchFn as unknown as typeof fetch,
                sleepFn: async () => {},
            }),
        ).rejects.toThrow(/未通过归属核验/);

        expect(fetchFn).not.toHaveBeenCalled();
        expect(terminatePidFn).not.toHaveBeenCalled();

        // 2. 端口监听 PID 与 marker.pid 相同但命令行 --workspace 不匹配 -> 拒杀
        await expect(
            stopRunningKernel(ws, 43930, {
                managedRoot,
                getListeningPidsFn: () => [5001],
                inspectProcessFn: () => ({
                    ProcessId: 5001,
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"SiYuan-Kernel.exe" serve --workspace "${ws}-evil" --port 43930`,
                }),
                terminatePidFn,
                fetchFn: fetchFn as unknown as typeof fetch,
                sleepFn: async () => {},
            }),
        ).rejects.toThrow(/未通过归属核验/);

        expect(fetchFn).not.toHaveBeenCalled();
        expect(terminatePidFn).not.toHaveBeenCalled();
    });

    it("默认启动目录围栏：受管根下无 marker 普通目录直接 fail-closed 拒绝写，新建目录原子创建并先落 marker 再部署", () => {
        const managedRoot = makeTempManagedRoot();

        // 1. 受管根下已存在普通未登记目录（无 owner marker）-> 拒绝启动写与接管
        const ordinaryBootWs = path.join(managedRoot, "ordinary-boot-ws");
        fs.mkdirSync(ordinaryBootWs, { recursive: true });
        const keepFile = path.join(ordinaryBootWs, "user-note.txt");
        fs.writeFileSync(keepFile, "important-user-data", "utf8");
        const deployFn = vi.fn(() => "0.233.6");

        expect(() =>
            prepareIsolatedWorkspace(ordinaryBootWs, 43930, {
                managedRoot,
                deployFn,
                bootstrapPid: 4321,
            }),
        ).toThrow(/owner marker/i);

        expect(deployFn).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(ordinaryBootWs, OWNER_MARKER_FILE))).toBe(false);
        expect(fs.existsSync(path.join(ordinaryBootWs, ".sandbox-home"))).toBe(false);
        expect(fs.existsSync(path.join(ordinaryBootWs, ".sandbox-tmp"))).toBe(false);
        expect(fs.existsSync(path.join(ordinaryBootWs, "data"))).toBe(false);
        expect(fs.existsSync(keepFile)).toBe(true);

        // 2. 不存在的目录 -> 仅在受管根内原子新建并第一时间写入 owner marker 后，才允许创建子目录与部署
        const freshWs = path.join(managedRoot, "fresh-boot-ws");
        let markerVerifiedBeforeDeploy = false;
        const orderDeployFn = vi.fn((targetWs: string) => {
            const m = verifyOwnerMarker(targetWs, { expectedPort: 43930, managedRoot });
            markerVerifiedBeforeDeploy = m.pid === 4322;
            return "0.233.6";
        });

        const prep = prepareIsolatedWorkspace(freshWs, 43930, {
            managedRoot,
            deployFn: orderDeployFn,
            bootstrapPid: 4322,
        });
        expect(markerVerifiedBeforeDeploy).toBe(true);
        expect(orderDeployFn).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(path.join(freshWs, OWNER_MARKER_FILE))).toBe(true);
        expect(fs.existsSync(prep.sandboxHome)).toBe(true);
        expect(fs.existsSync(prep.sandboxTmp)).toBe(true);
    });

    it("全部写目的地重解析点围栏：沙箱内 data/plugins、conf、petals、隔离 HOME 与日志指向外部 junction 时绝不写入", async () => {
        const managedRoot = makeTempManagedRoot();
        const ws = path.join(managedRoot, "junction-ws");
        writeOwnerMarker(ws, { pid: 7100, port: 43930 }, { managedRoot });
        const canonicalWs = fs.realpathSync(ws);
        const outsideTarget = path.join(os.tmpdir(), "outside-junction-escape");

        const createJunctionMockFs = (trapPaths: string[]) => {
            const normalizedTraps = new Set(trapPaths.map((p) => path.resolve(p).toLowerCase()));
            return {
                ...fs,
                existsSync: (p: fs.PathLike) => normalizedTraps.has(path.resolve(String(p)).toLowerCase()) || fs.existsSync(p),
                lstatSync: (p: fs.PathLike) => {
                    if (normalizedTraps.has(path.resolve(String(p)).toLowerCase())) {
                        return { isSymbolicLink: () => true, isDirectory: () => true, isFile: () => false } as fs.Stats;
                    }
                    return fs.lstatSync(p);
                },
                realpathSync: (p: fs.PathLike) => {
                    if (normalizedTraps.has(path.resolve(String(p)).toLowerCase())) {
                        return outsideTarget;
                    }
                    return fs.realpathSync(p);
                },
            } as unknown as typeof fs;
        };

        // 1. assertSafeManagedWritePath 拦截 data/plugins、data/storage/petal、conf、.sandbox-home、kernel.log 及目录内子文件重解析点
        const pluginParentTrapFs = createJunctionMockFs([path.join(ws, "data", "plugins")]);
        expect(() =>
            assertSafeManagedWritePath(path.join(ws, "data", "plugins", PLUGIN_ID), canonicalWs, {
                fsImpl: pluginParentTrapFs,
            }),
        ).toThrow(/ISOLATED-SECURITY/);

        const confTrapFs = createJunctionMockFs([path.join(ws, "conf")]);
        expect(() =>
            assertSafeManagedWritePath(path.join(ws, "conf", "conf.json"), canonicalWs, {
                fsImpl: confTrapFs,
            }),
        ).toThrow(/ISOLATED-SECURITY/);

        const homeTrapFs = createJunctionMockFs([path.join(ws, ".sandbox-home")]);
        expect(() =>
            assertSafeManagedWritePath(path.join(ws, ".sandbox-home", "AppData", "Roaming"), canonicalWs, {
                fsImpl: homeTrapFs,
            }),
        ).toThrow(/ISOLATED-SECURITY/);

        const logTrapFs = createJunctionMockFs([path.join(ws, "kernel.log")]);
        expect(() =>
            assertSafeManagedWritePath(path.join(ws, "kernel.log"), canonicalWs, {
                fsImpl: logTrapFs,
            }),
        ).toThrow(/ISOLATED-SECURITY/);

        // 已存在目录内部嵌套的 symlink 文件（checkExistingTree）
        const existingPluginDir = path.join(ws, "data", "plugins", PLUGIN_ID);
        fs.mkdirSync(existingPluginDir, { recursive: true });
        const innerFile = path.join(existingPluginDir, "index.js");
        fs.writeFileSync(innerFile, "// ok", "utf8");
        const innerTrapFs = createJunctionMockFs([innerFile]);
        expect(() =>
            assertSafeManagedWritePath(existingPluginDir, canonicalWs, {
                fsImpl: innerTrapFs,
                checkExistingTree: true,
            }),
        ).toThrow(/ISOLATED-SECURITY/);

        // 2. --reload 场景：marker 与监听 PID 均合法，但 data/plugins 或 conf 指向外部 junction -> 拒绝部署
        const deployFn = vi.fn(() => "0.233.6");
        await expect(
            reloadIsolatedPlugin(ws, 43930, {
                managedRoot,
                fsImpl: pluginParentTrapFs,
                getListeningPidsFn: () => [7100],
                inspectProcessFn: () => ({
                    ProcessId: 7100,
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"SiYuan-Kernel.exe" serve --workspace "${ws}" --port 43930`,
                }),
                deployFn,
            }),
        ).rejects.toThrow(/ISOLATED-SECURITY/);
        expect(deployFn).not.toHaveBeenCalled();

        await expect(
            reloadIsolatedPlugin(ws, 43930, {
                managedRoot,
                fsImpl: confTrapFs,
                getListeningPidsFn: () => [7100],
                inspectProcessFn: () => ({
                    ProcessId: 7100,
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"SiYuan-Kernel.exe" serve --workspace "${ws}" --port 43930`,
                }),
                deployFn,
            }),
        ).rejects.toThrow(/ISOLATED-SECURITY/);
        expect(deployFn).not.toHaveBeenCalled();

        // 3. 启动阶段 deployPluginPackage 直接调用时遇到 conf junction 同样拒绝写
        const fakeDist = path.join(managedRoot, "fake-dist");
        fs.mkdirSync(fakeDist, { recursive: true });
        fs.writeFileSync(path.join(fakeDist, "index.js"), "console.log(1);", "utf8");
        fs.writeFileSync(path.join(fakeDist, "plugin.json"), JSON.stringify({ version: "0.233.6" }), "utf8");
        expect(() =>
            deployPluginPackage(ws, {
                fsImpl: confTrapFs,
                distDir: fakeDist,
                managedRoot,
                canonicalWorkspace: canonicalWs,
                port: 43930,
            }),
        ).toThrow(/ISOLATED-SECURITY/);
    });

    it("启动后 HTTP 写入围栏：探活 bootProgress 后监听 PID !== spawnedChild.pid 或进程身份不匹配时绝不发任何 HTTP 写入", async () => {
        const managedRoot = makeTempManagedRoot();
        const ws = path.join(managedRoot, "boot-listener-ws");
        const startedAt = new Date().toISOString();
        const spawnedPid = 8123;
        writeOwnerMarker(ws, { pid: spawnedPid, port: 43930, startedAt }, { managedRoot });

        // 1. 监听 PID (9999) !== spawnedChild.pid (8123)
        const httpCalls: string[] = [];
        const mockFetch = vi.fn(async (url: string) => {
            httpCalls.push(String(url));
            if (String(url).endsWith("/api/system/bootProgress")) {
                return new Response(JSON.stringify({ code: 0, data: { progress: 100 } }), { status: 200 });
            }
            return new Response(JSON.stringify({ code: 0, data: null }), { status: 200 });
        });

        await expect(
            finalizeBootedKernel(ws, 43930, spawnedPid, "0.233.6", startedAt, {
                managedRoot,
                fetchFn: mockFetch as unknown as typeof fetch,
                sleepFn: async () => {},
                getListeningPidsFn: () => [9999],
                inspectProcessFn: () => ({
                    ProcessId: 9999,
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"SiYuan-Kernel.exe" serve --workspace "${ws}" --port 43930`,
                }),
                fetchRealTokenFn: async () => "test-token",
            }),
        ).rejects.toThrow(/不匹配/);

        expect(httpCalls).toEqual(["http://127.0.0.1:43930/api/system/bootProgress"]);
        expect(fs.existsSync(path.join(ws, "instance.json"))).toBe(false);

        // 2. 监听 PID === spawnedPid，但进程映像/工作区命令行不匹配 -> 同样拒绝一切 HTTP 写入
        httpCalls.length = 0;
        expect(() =>
            verifySpawnedKernelListener(ws, 43930, spawnedPid, {
                managedRoot,
                getListeningPidsFn: () => [spawnedPid],
                inspectProcessFn: () => ({
                    ProcessId: spawnedPid,
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"SiYuan-Kernel.exe" serve --workspace "D:\\SIYUAN" --port 43930`,
                }),
            }),
        ).toThrow(/非本隔离工作区/);

        await expect(
            finalizeBootedKernel(ws, 43930, spawnedPid, "0.233.6", startedAt, {
                managedRoot,
                fetchFn: mockFetch as unknown as typeof fetch,
                sleepFn: async () => {},
                getListeningPidsFn: () => [spawnedPid],
                inspectProcessFn: () => ({
                    ProcessId: spawnedPid,
                    Name: "SiYuan-Kernel.exe",
                    ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                    CommandLine: `"SiYuan-Kernel.exe" serve --workspace "D:\\SIYUAN" --port 43930`,
                }),
                fetchRealTokenFn: async () => "test-token",
            }),
        ).rejects.toThrow(/非本隔离工作区/);

        expect(httpCalls).toEqual(["http://127.0.0.1:43930/api/system/bootProgress"]);
    });

    it("场景 A（纯 mock 负测）：初始监听为 spawnedPid，在 fetchRealToken 期间端口更换归属 -> 0 次设置写/启用/seed 并显式抛错", async () => {
        const managedRoot = makeTempManagedRoot();
        const ws = path.join(managedRoot, "toktou-token-ws");
        const startedAt = new Date().toISOString();
        const spawnedPid = 8201;
        const hijackedPid = 9201;
        writeOwnerMarker(ws, { pid: spawnedPid, port: 43930, startedAt }, { managedRoot });

        let currentListeningPid = spawnedPid;
        const getListeningPidsFn = vi.fn(() => [currentListeningPid]);
        const inspectProcessFn = vi.fn((pid: number) => ({
            ProcessId: pid,
            Name: "SiYuan-Kernel.exe",
            ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
            CommandLine:
                pid === spawnedPid
                    ? `"SiYuan-Kernel.exe" serve --workspace "${ws}" --port 43930`
                    : `"SiYuan-Kernel.exe" serve --workspace "D:\\SIYUAN" --port 43930`,
        }));

        const httpCalls: string[] = [];
        const mockFetch = vi.fn(async (url: string) => {
            httpCalls.push(String(url));
            if (String(url).endsWith("/api/system/bootProgress")) {
                return new Response(JSON.stringify({ code: 0, data: { progress: 100 } }), { status: 200 });
            }
            return new Response(JSON.stringify({ code: 0, data: null }), { status: 200 });
        });

        let caught: unknown;
        try {
            await finalizeBootedKernel(ws, 43930, spawnedPid, "0.233.6", startedAt, {
                managedRoot,
                fetchFn: mockFetch as unknown as typeof fetch,
                sleepFn: async () => {},
                getListeningPidsFn,
                inspectProcessFn,
                fetchRealTokenFn: async () => {
                    // 模拟等待 token 期间端口监听被外部内核接管
                    currentListeningPid = hijackedPid;
                    return "mock-token-after-hijack";
                },
            });
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeInstanceOf(OwnershipViolationError);
        expect(isOwnershipViolationError(caught)).toBe(true);
        expect((caught as Error).message).toMatch(/不匹配/);
        // 仅允许探活 bootProgress；0 次设置写、0 次启用、0 次 seed
        expect(httpCalls).toEqual(["http://127.0.0.1:43930/api/system/bootProgress"]);
        expect(getListeningPidsFn.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(fs.existsSync(path.join(ws, "instance.json"))).toBe(false);
    });

    it("场景 B（纯 mock 负测）：连续两次 HTTP 写之间及重试期间端口更换归属 -> 下一次写/重试前拦截且严禁被 try/catch 吞掉", async () => {
        const managedRoot = makeTempManagedRoot();

        // B-1：setBazaar 成功后、setPetalEnabled 写入前端口更换归属
        {
            const ws = path.join(managedRoot, "toktou-between-writes-ws");
            const startedAt = new Date().toISOString();
            const spawnedPid = 8202;
            const hijackedPid = 9202;
            writeOwnerMarker(ws, { pid: spawnedPid, port: 43930, startedAt }, { managedRoot });

            let currentListeningPid = spawnedPid;
            const httpCalls: string[] = [];
            const mockFetch = vi.fn(async (url: string) => {
                const target = String(url);
                httpCalls.push(target);
                if (target.endsWith("/api/system/bootProgress")) {
                    return new Response(JSON.stringify({ code: 0, data: { progress: 100 } }), { status: 200 });
                }
                if (target.endsWith("/api/setting/setBazaar")) {
                    // 第 1 次 mutating 写完成后端口换主
                    currentListeningPid = hijackedPid;
                    return new Response(JSON.stringify({ code: 0, data: null }), { status: 200 });
                }
                return new Response(JSON.stringify({ code: 0, data: null }), { status: 200 });
            });

            let caught: unknown;
            try {
                await finalizeBootedKernel(ws, 43930, spawnedPid, "0.233.6", startedAt, {
                    managedRoot,
                    fetchFn: mockFetch as unknown as typeof fetch,
                    sleepFn: async () => {},
                    getListeningPidsFn: () => [currentListeningPid],
                    inspectProcessFn: (pid: number) => ({
                        ProcessId: pid,
                        Name: "SiYuan-Kernel.exe",
                        ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                        CommandLine:
                            pid === spawnedPid
                                ? `"SiYuan-Kernel.exe" serve --workspace "${ws}" --port 43930`
                                : `"SiYuan-Kernel.exe" serve --workspace "D:\\SIYUAN" --port 43930`,
                    }),
                    fetchRealTokenFn: async () => "mock-token",
                });
            } catch (err) {
                caught = err;
            }

            expect(caught).toBeInstanceOf(OwnershipViolationError);
            expect((caught as Error).message).toMatch(/不匹配/);
            expect(httpCalls).toEqual([
                "http://127.0.0.1:43930/api/system/bootProgress",
                "http://127.0.0.1:43930/api/setting/setBazaar",
            ]);
            expect(fs.existsSync(path.join(ws, "instance.json"))).toBe(false);
        }

        // B-2：apiCall 重试前端口更换归属 -> 0 次重试写入，显式抛错不被吞掉
        {
            const ws = path.join(managedRoot, "toktou-retry-ws");
            const startedAt = new Date().toISOString();
            const spawnedPid = 8203;
            writeOwnerMarker(ws, { pid: spawnedPid, port: 43930, startedAt }, { managedRoot });

            let ownedWorkspace = ws;
            const httpCalls: string[] = [];
            const mockFetch = vi.fn(async (url: string) => {
                const target = String(url);
                httpCalls.push(target);
                if (target.endsWith("/api/system/bootProgress")) {
                    return new Response(JSON.stringify({ code: 0, data: { progress: 100 } }), { status: 200 });
                }
                if (target.endsWith("/api/setting/setBazaar")) {
                    // 触发重试，同时模拟监听进程工作区已漂移到宿主目录
                    ownedWorkspace = "D:\\SIYUAN";
                    return new Response(JSON.stringify({ code: -1, msg: "not ready" }), { status: 200 });
                }
                return new Response(JSON.stringify({ code: 0, data: null }), { status: 200 });
            });

            let caught: unknown;
            try {
                await finalizeBootedKernel(ws, 43930, spawnedPid, "0.233.6", startedAt, {
                    managedRoot,
                    fetchFn: mockFetch as unknown as typeof fetch,
                    sleepFn: async () => {},
                    getListeningPidsFn: () => [spawnedPid],
                    inspectProcessFn: () => ({
                        ProcessId: spawnedPid,
                        Name: "SiYuan-Kernel.exe",
                        ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                        CommandLine: `"SiYuan-Kernel.exe" serve --workspace "${ownedWorkspace}" --port 43930`,
                    }),
                    fetchRealTokenFn: async () => "mock-token",
                });
            } catch (err) {
                caught = err;
            }

            expect(caught).toBeInstanceOf(OwnershipViolationError);
            expect((caught as Error).message).toMatch(/非本隔离工作区/);
            expect(httpCalls).toEqual([
                "http://127.0.0.1:43930/api/system/bootProgress",
                "http://127.0.0.1:43930/api/setting/setBazaar",
            ]);
            expect(fs.existsSync(path.join(ws, "instance.json"))).toBe(false);
        }

        // B-3：seed 连续写入之间端口更换归属 -> 第 2 次 seed 写前拦截且不被 seedTestFixtureData 的 catch 吞掉
        {
            const ws = path.join(managedRoot, "toktou-seed-ws");
            const startedAt = new Date().toISOString();
            const spawnedPid = 8204;
            const hijackedPid = 9204;
            writeOwnerMarker(ws, { pid: spawnedPid, port: 43930, startedAt }, { managedRoot });

            let currentListeningPid = spawnedPid;
            const httpCalls: string[] = [];
            const mockFetch = vi.fn(async (url: string) => {
                const target = String(url);
                httpCalls.push(target);
                if (target.endsWith("/api/system/bootProgress")) {
                    return new Response(JSON.stringify({ code: 0, data: { progress: 100 } }), { status: 200 });
                }
                if (target.endsWith("/api/notebook/lsNotebooks")) {
                    // seed 首次查询后、createNotebook 写之前换主
                    currentListeningPid = hijackedPid;
                    return new Response(JSON.stringify({ code: 0, data: { notebooks: [] } }), { status: 200 });
                }
                return new Response(JSON.stringify({ code: 0, data: null }), { status: 200 });
            });

            let caught: unknown;
            try {
                await finalizeBootedKernel(ws, 43930, spawnedPid, "0.233.6", startedAt, {
                    managedRoot,
                    fetchFn: mockFetch as unknown as typeof fetch,
                    sleepFn: async () => {},
                    getListeningPidsFn: () => [currentListeningPid],
                    inspectProcessFn: (pid: number) => ({
                        ProcessId: pid,
                        Name: "SiYuan-Kernel.exe",
                        ExecutablePath: "D:\\RJ\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
                        CommandLine:
                            pid === spawnedPid
                                ? `"SiYuan-Kernel.exe" serve --workspace "${ws}" --port 43930`
                                : `"SiYuan-Kernel.exe" serve --workspace "D:\\SIYUAN" --port 43930`,
                    }),
                    fetchRealTokenFn: async () => "mock-token",
                });
            } catch (err) {
                caught = err;
            }

            expect(caught).toBeInstanceOf(OwnershipViolationError);
            expect((caught as Error).message).toMatch(/不匹配/);
            expect(httpCalls).toEqual([
                "http://127.0.0.1:43930/api/system/bootProgress",
                "http://127.0.0.1:43930/api/setting/setBazaar",
                "http://127.0.0.1:43930/api/petal/setPetalEnabled",
                "http://127.0.0.1:43930/api/notebook/lsNotebooks",
            ]);
            expect(fs.existsSync(path.join(ws, "instance.json"))).toBe(false);
        }
    });
});
