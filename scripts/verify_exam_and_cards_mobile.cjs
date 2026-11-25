/**
 * 移动端（390×844）小驴考试与小驴闪卡联合真核走查脚本（严格接入 Wave 0-B Hermetic Sandbox）
 * - 零宿主路径/零宿主端口：严禁触碰 6806/6807/6808、D:/SIYUAN 或任何外部固定路径；
 * - 严格复用 D:\思源插件\scripts\e2e\shared\hermetic-sandbox.mjs 与本地受管 Chrome。
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
    findChromePidsForProfile,
    runInVerifiedHermeticSandbox,
} = require("./lib/hermetic-sandbox-runner.mjs");

const REPO_ROOT = path.resolve(__dirname, "..");
const CARDS_DIST = path.join(REPO_ROOT, "dist");
const EXAM_DIST = path.resolve(REPO_ROOT, "..", "小驴考试", "dist");

function resolveSafeOutDir() {
    const requested = process.env.MOBILE_VERIFY_OUT_DIR
        ? path.resolve(process.env.MOBILE_VERIFY_OUT_DIR)
        : path.join(os.tmpdir(), "xiaolv-mobile-verify-artifacts");
    const norm = requested.toLowerCase().replace(/\\/g, "/");
    for (const forbidden of ["d:/siyuan", "c:/siyuan", "d:/思源插件配套", "xiaolv-mobile-review"]) {
        if (norm.includes(forbidden)) {
            throw new Error(`[SANDBOX-SECURITY] 拒绝将移动端走查截图输出到受保护或旧固定路径: ${requested}`);
        }
    }
    fs.mkdirSync(requested, { recursive: true });
    return requested;
}

function installPluginsToSandbox(ws) {
    const pluginsDir = path.join(ws, "data", "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    if (!fs.existsSync(path.join(CARDS_DIST, "index.js"))) {
        throw new Error("缺少小驴闪卡 dist/index.js，请先执行 pnpm run build");
    }
    fs.cpSync(CARDS_DIST, path.join(pluginsDir, "siyuan-lv-cards"), { recursive: true });
    const installed = ["siyuan-lv-cards"];
    if (fs.existsSync(path.join(EXAM_DIST, "index.js"))) {
        fs.cpSync(EXAM_DIST, path.join(pluginsDir, "siyuan-exam"), { recursive: true });
        installed.push("siyuan-exam");
    }
    const petalsPath = path.join(ws, "data", "storage", "petal", "petals.json");
    fs.mkdirSync(path.dirname(petalsPath), { recursive: true });
    fs.writeFileSync(
        petalsPath,
        JSON.stringify(
            installed.map((name) => ({
                name,
                enabled: true,
                incompatible: false,
            })),
            null,
            "\t",
        ),
        "utf8",
    );
}

(async () => {
    const outDir = resolveSafeOutDir();
    const sharedPath = path.resolve(REPO_ROOT, "..", "scripts", "e2e", "shared", "hermetic-sandbox.mjs");
    const shared = await import(pathToFileURL(sharedPath).href);
    const { chromium } = shared.loadPlaywright();

    await runInVerifiedHermeticSandbox(
        {
            runId: `cards-exam-mobile-${Date.now()}-${process.pid}`,
            prepareWorkspace: async (run) => {
                installPluginsToSandbox(run.workspaceDir);
            },
        },
        async ({
            run,
            kernel,
            markBrowserLaunchStarted,
            markBrowserCloseError,
            registerBrowserPid,
        }) => {
            const errors = [];
            let context = null;
            markBrowserLaunchStarted();
            try {
                context = await chromium.launchPersistentContext(run.browserProfileDir, {
                    executablePath: shared.CHROME_PATH,
                    headless: true,
                    viewport: { width: 390, height: 844 },
                    args: [
                        "--no-first-run",
                        "--no-default-browser-check",
                        "--disable-background-networking",
                    ],
                });
                const pids = findChromePidsForProfile(run.browserProfileDir, { chromePath: shared.CHROME_PATH });
                for (const pid of pids) registerBrowserPid(pid);

                const page = context.pages()[0] || (await context.newPage());
                page.on("pageerror", (err) => errors.push(err.message));

                const mobileUrl = `${kernel.base}/stage/build/mobile/`;
                console.log(`Connecting to isolated mobile sandbox: ${mobileUrl}`);
                await page.goto(mobileUrl, { waitUntil: "networkidle" });
                await page.waitForTimeout(2000);

                await page.evaluate(() => {
                    document.querySelectorAll("#lv-notice-host, .lv-notice-card").forEach((n) => n.remove());
                });

                const hasExam = await page.evaluate(() => Boolean(window.siyuan?.ws?.app?.plugins?.find((x) => x.name === "siyuan-exam")));
                if (hasExam) {
                    console.log("\n=== 1. 小驴考试：首页大盘与按钮完整性 ===");
                    await page.evaluate(() => {
                        const p = window.siyuan.ws.app.plugins.find((x) => x.name === "siyuan-exam");
                        p.isMobile = true;
                        p?.openPractice?.();
                    });
                    await page.waitForTimeout(1500);
                    await page.evaluate(() => document.querySelectorAll("#lv-notice-host, .lv-notice-card").forEach((n) => n.remove()));
                    await page.screenshot({ path: path.join(outDir, "exam_entry_dashboard.png") });
                    console.log("Captured exam_entry_dashboard.png");

                    const resumeOrStartBtn = page.locator('button:has-text("继续上次练习"), button:has-text("快速自测")').first();
                    if ((await resumeOrStartBtn.count()) > 0) {
                        await resumeOrStartBtn.click({ force: true });
                        await page.waitForTimeout(1000);
                        const exitBtn = page.locator('.lv-session-exit-btn, button:has-text("结束练习")').first();
                        if ((await exitBtn.count()) > 0) {
                            await exitBtn.click({ force: true });
                            await page.waitForTimeout(800);
                            await page.screenshot({ path: path.join(outDir, "exam_exit_dialog.png") });
                            console.log("Captured exam_exit_dialog.png");
                            const cancelBtn = page.locator('.b3-button--cancel, button:has-text("继续做题")').first();
                            if ((await cancelBtn.count()) > 0) {
                                await cancelBtn.click({ force: true });
                                await page.waitForTimeout(500);
                            }
                        }
                    }
                    await page.evaluate(() => {
                        document.querySelectorAll(".lv-exam-mobile-dialog, .b3-dialog").forEach((d) => d.remove());
                    });
                    await page.waitForTimeout(600);
                } else {
                    console.log("\n=== 1. 小驴考试 dist 未就绪，跳过考试移动面板走查 ===");
                }

                console.log("\n=== 2. 小驴闪卡：复习卡面与输入排版 ===");
                await page.evaluate(() => {
                    const p = window.siyuan.ws.app.plugins.find((x) => x.name === "siyuan-lv-cards");
                    p.isMobile = true;
                    p?.openTabOf?.("review");
                });
                await page.waitForTimeout(1500);
                await page.evaluate(() => document.querySelectorAll("#lv-notice-host, .lv-notice-card").forEach((n) => n.remove()));
                await page.screenshot({ path: path.join(outDir, "cards_mobile_review.png") });
                console.log(`Captured cards_mobile_review.png -> ${outDir}`);
                console.log("\nVerification run finished! Runtime errors:", errors.length);
                if (errors.length > 0) {
                    throw new Error(`Mobile walkthrough detected page errors: ${errors.join("; ")}`);
                }
            } finally {
                if (context) {
                    try {
                        await context.close();
                    } catch (e) {
                        markBrowserCloseError(e);
                    }
                }
            }
        },
    );
})().catch((err) => {
    console.error("❌ 移动端联合走查失败:", err?.stack || err);
    process.exitCode = 1;
});
