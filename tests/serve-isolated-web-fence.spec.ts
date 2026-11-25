import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    OWNER_MARKER_FILE,
    OWNER_MARKER_NAME,
    assertSafeIsolatedTarget,
    cleanIsolatedWorkspace,
    isOwnedIsolatedKernelProcess,
    parseKernelCliArgs,
    reloadIsolatedPlugin,
    stopRunningKernel,
    tokenizeCommandLine,
    verifyOwnerMarker,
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
});
