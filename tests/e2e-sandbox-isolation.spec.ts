import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    assertSelfStartedSandboxOnly,
    findChromePidsForProfile,
    hasSharedSandbox,
    loadSharedSandbox,
    performEmergencyCleanup,
    runInVerifiedHermeticSandbox,
} from "../scripts/lib/hermetic-sandbox-runner.mjs";

const tempDirs: string[] = [];

function makeFakeRun(port = 32456) {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "lv-sandbox-spec-"));
    tempDirs.push(runDir);
    const wsDir = path.join(runDir, "ws");
    const homeDir = path.join(runDir, "home");
    const tmpDir = path.join(runDir, "tmp");
    const browserProfileDir = path.join(runDir, "browser-profile");
    fs.mkdirSync(wsDir);
    fs.mkdirSync(homeDir);
    fs.mkdirSync(tmpDir);
    fs.mkdirSync(browserProfileDir);
    fs.writeFileSync(path.join(runDir, ".xiaolv-sandbox.json"), JSON.stringify({
        marker: "xiaolv-wave0-sandbox",
        runId: path.basename(runDir),
        port,
    }), "utf8");
    return {
        runId: path.basename(runDir),
        port,
        runDir,
        canonicalRealpath: fs.realpathSync(runDir),
        wsDir,
        homeDir,
        tmpDir,
        browserProfileDir,
        baseURL: `http://127.0.0.1:${port}`,
    };
}

describe("e2e-isolated Wave 0-B 沙箱守卫与 fail-closed 清理负例", () => {
    afterEach(() => {
        for (const d of tempDirs.splice(0)) {
            try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
        }
    });

    it("拒绝通过 --base/--token 或环境变量附着外部实例（--scratch 不可覆盖）", () => {
        expect(() => assertSelfStartedSandboxOnly({ argv: ["--scratch", "--base", "http://127.0.0.1:6806"], env: {} })).toThrow(/SANDBOX-ONLY/);
        expect(() => assertSelfStartedSandboxOnly({ argv: ["--token=abc"], env: {} })).toThrow(/SANDBOX-ONLY/);
        expect(() => assertSelfStartedSandboxOnly({ argv: ["--scratch"], env: { SIYUAN_BASE_URL: "http://127.0.0.1:6806" } })).toThrow(/SANDBOX-ONLY/);
        expect(() => assertSelfStartedSandboxOnly({ argv: ["--scratch"], env: { SIYUAN_TOKEN: "tok" } })).toThrow(/SANDBOX-ONLY/);
        expect(() => assertSelfStartedSandboxOnly({ argv: ["--scratch"], env: {} })).not.toThrow();
    });

    it("e2e-isolated.mjs 源码禁止自动附着 instance.json，且 guardScratch 严格先于 sweepOrphans", () => {
        const src = fs.readFileSync(path.resolve(import.meta.dirname, "../scripts/e2e-isolated.mjs"), "utf8");
        expect(src).not.toContain("instance.json");
        expect(src).not.toContain("ISOLATED_META");
        const guardIdx = src.indexOf("await guardScratch(api");
        const sweepIdx = src.indexOf("await sweepOrphans(api)");
        expect(guardIdx).toBeGreaterThan(-1);
        expect(sweepIdx).toBeGreaterThan(guardIdx);
    });

    it("负例：端口被外部进程占用中止时，零连接/零HTTP退出请求/零强杀", async () => {
        const fakeRun = makeFakeRun(32457);
        const stopIsolatedKernel = vi.fn();
        const waitForPortFree = vi.fn();
        const safeDeleteSandboxRun = vi.fn(() => {
            fs.rmSync(fakeRun.runDir, { recursive: true, force: true });
            return true;
        });
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        const shared = {
            assertValidPort: vi.fn(),
            getListeningPids: vi.fn(() => new Set([99999])),
            captureHostConfigHashes: vi.fn(() => ({ workspaceJson: "h1", portJson: "h2" })),
            assertHostUnchanged: vi.fn(() => ({ ok: true })),
            createSandboxRun: vi.fn(() => fakeRun),
            startIsolatedKernel: vi.fn(async () => {
                throw new Error("[SANDBOX-PORT-OCCUPIED] Port 32457 already occupied by PIDs [99999]; refusing to start");
            }),
            cleanupVerifiedBrowserPids: vi.fn(async () => []),
            stopIsolatedKernel,
            inspectProcessIdentity: vi.fn(),
            waitForPortFree,
            safeDeleteSandboxRun,
            emergencyCleanupSandbox: vi.fn(),
        };

        await expect(
            runInVerifiedHermeticSandbox({
                port: 32457,
                shared,
                registerSignals: false,
            }, async () => {}),
        ).rejects.toThrow(/SANDBOX-PORT-OCCUPIED/);

        expect(stopIsolatedKernel).not.toHaveBeenCalled();
        expect(waitForPortFree).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
        fetchSpy.mockRestore();
    });

    it("负例：清理归属或释放不确定（probeError / 端口未释放 / 进程未消失）时严格保留沙箱目录与 marker", async () => {
        // Case A: stopIsolatedKernel 返回 probeError
        const runA = makeFakeRun(32458);
        const safeDeleteA = vi.fn();
        const sharedA = {
            assertValidPort: vi.fn(),
            getListeningPids: vi.fn(() => new Set()),
            captureHostConfigHashes: vi.fn(() => ({ workspaceJson: "h1", portJson: "h2" })),
            assertHostUnchanged: vi.fn(() => ({ ok: true })),
            createSandboxRun: vi.fn(() => runA),
            startIsolatedKernel: vi.fn(async ({ onSpawn }) => {
                const info = { child: null, pid: 12345, port: 32458, expectedMarker: { kernelPid: 12345 } };
                onSpawn?.(info);
                return info;
            }),
            cleanupVerifiedBrowserPids: vi.fn(async () => []),
            stopIsolatedKernel: vi.fn(async () => ({ httpExitSent: false, probeError: "netstat probe failed" })),
            inspectProcessIdentity: vi.fn(() => null),
            waitForPortFree: vi.fn(async () => true),
            safeDeleteSandboxRun: safeDeleteA,
            emergencyCleanupSandbox: vi.fn(),
        };

        await expect(
            runInVerifiedHermeticSandbox({ port: 32458, shared: sharedA, registerSignals: false, releaseWaitMs: 50 }, async () => "ok"),
        ).rejects.toThrow(/netstat probe failed/);
        expect(safeDeleteA).not.toHaveBeenCalled();
        expect(fs.existsSync(runA.runDir)).toBe(true);
        expect(fs.existsSync(path.join(runA.runDir, ".xiaolv-sandbox.json"))).toBe(true);

        // Case B: waitForPortFree 返回 false（端口仍被占用）
        const runB = makeFakeRun(32459);
        const safeDeleteB = vi.fn();
        const sharedB = {
            ...sharedA,
            createSandboxRun: vi.fn(() => runB),
            startIsolatedKernel: vi.fn(async ({ onSpawn }) => {
                const info = { child: null, pid: 22345, port: 32459, expectedMarker: { kernelPid: 22345 } };
                onSpawn?.(info);
                return info;
            }),
            stopIsolatedKernel: vi.fn(async () => ({ httpExitSent: true, probeError: null })),
            waitForPortFree: vi.fn(async () => false),
            safeDeleteSandboxRun: safeDeleteB,
        };

        await expect(
            runInVerifiedHermeticSandbox({ port: 32459, shared: sharedB, registerSignals: false, releaseWaitMs: 50 }, async () => "ok"),
        ).rejects.toThrow(/SANDBOX-CLEANUP-UNVERIFIED/);
        expect(safeDeleteB).not.toHaveBeenCalled();
        expect(fs.existsSync(runB.runDir)).toBe(true);
        expect(fs.existsSync(path.join(runB.runDir, ".xiaolv-sandbox.json"))).toBe(true);
    });

    it("正例：内核退出、端口空闲且浏览器句柄全部释放后安全清理沙箱目录", async () => {
        const run = makeFakeRun(32460);
        const safeDelete = vi.fn(() => {
            fs.rmSync(run.runDir, { recursive: true, force: true });
            return true;
        });
        const shared = {
            assertValidPort: vi.fn(),
            getListeningPids: vi.fn(() => new Set()),
            captureHostConfigHashes: vi.fn(() => ({ workspaceJson: "h1", portJson: "h2" })),
            assertHostUnchanged: vi.fn(() => ({ ok: true })),
            createSandboxRun: vi.fn(() => run),
            startIsolatedKernel: vi.fn(async ({ onSpawn }) => {
                const info = { child: null, pid: 33345, port: 32460, expectedMarker: { kernelPid: 33345 } };
                onSpawn?.(info);
                return info;
            }),
            cleanupVerifiedBrowserPids: vi.fn(async () => [{ pid: 44455, released: true }]),
            stopIsolatedKernel: vi.fn(async () => ({
                httpExitSent: true,
                skippedUnverifiedBarePid: false,
                skippedOnPreKillReverify: false,
                probeError: null,
            })),
            inspectProcessIdentity: vi.fn(() => null),
            waitForPortFree: vi.fn(async () => true),
            safeDeleteSandboxRun: safeDelete,
            emergencyCleanupSandbox: vi.fn(),
        };

        const out = await runInVerifiedHermeticSandbox(
            { port: 32460, shared, registerSignals: false, releaseWaitMs: 50 },
            async () => 42,
        );
        expect(out.result).toBe(42);
        expect(safeDelete).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(run.runDir)).toBe(false);
    });

    it("e2e-isolated.mjs 禁止回退未受管 Playwright Chromium 且不吞 ctx.close() 异常", () => {
        const src = fs.readFileSync(path.resolve(import.meta.dirname, "../scripts/e2e-isolated.mjs"), "utf8");
        expect(src).toContain("executablePath: chromePath");
        expect(src).not.toContain("chromium.launch({");
        expect(src).toContain("markBrowserCloseError");
        expect(src).toContain("throw closeErr");
    });

    it("负例：浏览器 PID 枚举失败抛错，且启动后匹配 0 个 PID 时保留沙箱目录（绝不把 every([]) 当作已释放）", async () => {
        // 1. 枚举命令失败必须 fail-closed 抛错，不可返回 []
        expect(() => findChromePidsForProfile("C:\\tmp\\profile-x", {
            execSyncFn: () => { throw new Error("CIM probe unavailable"); },
        })).toThrow(/SANDBOX-BROWSER-PROBE-FAILED/);

        // 2. 启动尝试已开始但 0 个 PID 登记 -> 严禁删目录
        const run = makeFakeRun(32461);
        const safeDelete = vi.fn();
        const shared = {
            assertValidPort: vi.fn(),
            getListeningPids: vi.fn(() => new Set()),
            captureHostConfigHashes: vi.fn(() => ({ workspaceJson: "h1", portJson: "h2" })),
            assertHostUnchanged: vi.fn(() => ({ ok: true })),
            createSandboxRun: vi.fn(() => run),
            startIsolatedKernel: vi.fn(async ({ onSpawn }) => {
                const info = { child: null, pid: 55501, port: 32461, expectedMarker: { kernelPid: 55501 } };
                onSpawn?.(info);
                return info;
            }),
            cleanupVerifiedBrowserPids: vi.fn(async () => []),
            stopIsolatedKernel: vi.fn(async () => ({ httpExitSent: true, probeError: null })),
            inspectProcessIdentity: vi.fn(() => null),
            waitForPortFree: vi.fn(async () => true),
            safeDeleteSandboxRun: safeDelete,
            emergencyCleanupSandbox: vi.fn(),
        };

        await expect(
            runInVerifiedHermeticSandbox({ port: 32461, shared, registerSignals: false, releaseWaitMs: 50 }, async ({ markBrowserLaunchStarted, markBrowserUnverified }) => {
                markBrowserLaunchStarted();
                markBrowserUnverified("browser_pid_not_found_after_launch");
                throw new Error("browser launch unverified");
            }),
        ).rejects.toThrow(/browser launch unverified/);

        expect(safeDelete).not.toHaveBeenCalled();
        expect(fs.existsSync(run.runDir)).toBe(true);
        expect(fs.existsSync(path.join(run.runDir, ".xiaolv-sandbox.json"))).toBe(true);
    });

    it("负例：浏览器身份登记失败或关窗失败时严格保留沙箱目录与 marker", async () => {
        // Case A: registerBrowserPid 身份核验失败
        const runA = makeFakeRun(32462);
        const safeDeleteA = vi.fn();
        const sharedA = {
            assertValidPort: vi.fn(),
            getListeningPids: vi.fn(() => new Set()),
            captureHostConfigHashes: vi.fn(() => ({ workspaceJson: "h1", portJson: "h2" })),
            assertHostUnchanged: vi.fn(() => ({ ok: true })),
            createSandboxRun: vi.fn(() => runA),
            startIsolatedKernel: vi.fn(async ({ onSpawn }) => {
                const info = { child: null, pid: 55502, port: 32462, expectedMarker: { kernelPid: 55502 } };
                onSpawn?.(info);
                return info;
            }),
            cleanupVerifiedBrowserPids: vi.fn(async () => []),
            stopIsolatedKernel: vi.fn(async () => ({ httpExitSent: true, probeError: null })),
            inspectProcessIdentity: vi.fn((pid) => {
                if (pid === 77777) return { pid: 77777, name: "chrome.exe", creationTimeMs: 1000 };
                return null;
            }),
            verifyBrowserProcessOwnership: vi.fn(() => ({ owned: false, reason: "browser_user_data_dir_mismatch" })),
            waitForPortFree: vi.fn(async () => true),
            safeDeleteSandboxRun: safeDeleteA,
            emergencyCleanupSandbox: vi.fn(),
        };

        await expect(
            runInVerifiedHermeticSandbox({ port: 32462, shared: sharedA, registerSignals: false, releaseWaitMs: 50 }, async ({ markBrowserLaunchStarted, registerBrowserPid }) => {
                markBrowserLaunchStarted();
                registerBrowserPid(77777);
            }),
        ).rejects.toThrow(/SANDBOX-BROWSER-UNVERIFIED/);
        expect(safeDeleteA).not.toHaveBeenCalled();
        expect(fs.existsSync(runA.runDir)).toBe(true);

        // Case B: 浏览器关窗失败 (markBrowserCloseError)
        const runB = makeFakeRun(32463);
        const safeDeleteB = vi.fn();
        const sharedB = {
            ...sharedA,
            createSandboxRun: vi.fn(() => runB),
            startIsolatedKernel: vi.fn(async ({ onSpawn }) => {
                const info = { child: null, pid: 55503, port: 32463, expectedMarker: { kernelPid: 55503 } };
                onSpawn?.(info);
                return info;
            }),
            inspectProcessIdentity: vi.fn((pid) => {
                if (pid === 88888) return { pid: 88888, name: "chrome.exe", creationTimeMs: 1000 };
                return null;
            }),
            verifyBrowserProcessOwnership: vi.fn(() => ({ owned: true, reason: "verified" })),
            cleanupVerifiedBrowserPids: vi.fn(async () => [{ pid: 88888, released: true }]),
            safeDeleteSandboxRun: safeDeleteB,
        };

        await expect(
            runInVerifiedHermeticSandbox({ port: 32463, shared: sharedB, registerSignals: false, releaseWaitMs: 50 }, async ({ markBrowserLaunchStarted, registerBrowserPid, markBrowserCloseError }) => {
                markBrowserLaunchStarted();
                registerBrowserPid(88888);
                markBrowserCloseError(new Error("Target page, context or browser has been closed"));
            }),
        ).rejects.toThrow(/Browser context close failed/);
        expect(safeDeleteB).not.toHaveBeenCalled();
        expect(fs.existsSync(runB.runDir)).toBe(true);
    });

    it.skipIf(!hasSharedSandbox())("负例：浏览器启动已开始但 PID 尚未登记期间触发中断（SIGINT/emergencyCleanup），只停核不删沙箱目录与 marker", async () => {
        const realShared = await loadSharedSandbox();
        const run = makeFakeRun(32464);
        const emergencyReports: any[] = [];
        const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as any);

        const wrappedShared = {
            ...realShared,
            assertValidPort: vi.fn(),
            getListeningPids: vi.fn(() => new Set()),
            captureHostConfigHashes: vi.fn(() => ({ workspaceJson: "h1", portJson: "h2" })),
            assertHostUnchanged: vi.fn(() => ({ ok: true })),
            createSandboxRun: vi.fn(() => run),
            startIsolatedKernel: vi.fn(async ({ onSpawn }) => {
                const info = {
                    child: null,
                    pid: 66601,
                    port: 32464,
                    expectedMarker: { kernelPid: 66601, kernelCreatedAtMs: null },
                };
                onSpawn?.(info);
                return info;
            }),
            cleanupVerifiedBrowserPids: vi.fn(async () => []),
            stopIsolatedKernel: vi.fn(async () => ({ httpExitSent: true, probeError: null })),
            inspectProcessIdentity: vi.fn(() => null),
            waitForPortFree: vi.fn(async () => true),
            emergencyCleanupSandbox: vi.fn((args) => realShared.emergencyCleanupSandbox(args)),
            safeDeleteSandboxRun: vi.fn(() => {
                fs.rmSync(run.runDir, { recursive: true, force: true });
                return true;
            }),
        };

        try {
            await expect(
                runInVerifiedHermeticSandbox(
                    {
                        port: 32464,
                        shared: wrappedShared,
                        registerSignals: true,
                        releaseWaitMs: 50,
                        onEmergencyCleanup: (rep) => emergencyReports.push(rep),
                    },
                    async ({ markBrowserLaunchStarted }) => {
                        // 模拟正在 await launchPersistentContext()：已开始启动，尚未拿到并登记任何 Chrome PID
                        markBrowserLaunchStarted();
                        // 触发真实注册的 SIGINT 中断句柄
                        process.emit("SIGINT", "SIGINT");
                        throw new Error("interrupted during browser launch");
                    },
                ),
            ).rejects.toThrow(/interrupted during browser launch/);

            expect(exitSpy).toHaveBeenCalledWith(130);
            expect(wrappedShared.emergencyCleanupSandbox).toHaveBeenCalledTimes(1);
            // 关键断言：中断清退传给共享 emergencyCleanupSandbox 的 runDir 置空防删，目录与 marker 完整保留！
            expect(wrappedShared.emergencyCleanupSandbox.mock.calls[0][0].run.runDir).toBe("");
            expect(emergencyReports[0]).toMatchObject({
                browsersCleared: false,
                dirDeleted: false,
                preservedForDoctor: true,
                preserveReason: "browser_launch_started_without_verified_pids",
            });
            expect(wrappedShared.safeDeleteSandboxRun).not.toHaveBeenCalled();
            expect(fs.existsSync(run.runDir)).toBe(true);
            expect(fs.existsSync(path.join(run.runDir, ".xiaolv-sandbox.json"))).toBe(true);

            // 直接复测 performEmergencyCleanup：确认即使 kernelCleared=true，也不会删目录
            const directOut = performEmergencyCleanup({
                shared: realShared,
                run,
                spawned: null,
                browserEntries: [],
                browserLaunchStarted: true,
                releaseWaitMs: 50,
            });
            expect(directOut.dirDeleted).toBe(false);
            expect(directOut.preservedForDoctor).toBe(true);
            expect(fs.existsSync(run.runDir)).toBe(true);
        } finally {
            exitSpy.mockRestore();
        }
    });
});
