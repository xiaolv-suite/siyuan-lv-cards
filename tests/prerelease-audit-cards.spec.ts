import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("prerelease audit: 小驴闪卡 UX/CSS/terminology hygiene", () => {
    it("removes user-facing developer jargon from Cram, Review, Studio, Marketplace, and Settings UI", () => {
        const cramModal = read("src/ui/review/ReviewCramModal.svelte");
        expect(cramModal).not.toContain("due/stability/difficulty");
        expect(cramModal).not.toContain("revlog");
        expect(cramModal).not.toContain("lapses ≥ 5");

        const progressHeader = read("src/ui/review/ReviewProgressHeader.svelte");
        expect(progressHeader).not.toContain("不写 revlog");

        const readyDash = read("src/ui/review/ReviewReadyDashboard.svelte");
        expect(readyDash).not.toContain("开启 Cram");

        const actionModals = read("src/ui/review/ReviewActionModals.svelte");
        expect(actionModals).not.toContain("FSRS 进度");

        const cardBody = read("src/ui/review/ReviewCardBody.svelte");
        expect(cardBody).not.toContain("(custom-riff-title)");

        const docCanvas = read("src/ui/review/ReviewDocumentCanvas.svelte");
        expect(docCanvas).not.toContain("Protyle 引擎");

        const settings = read("src/ui/settings.svelte");
        expect(settings).not.toContain("(Action Store)");
        expect(settings).not.toContain('label="Flashcard V2"');

        const aiWizard = read("src/ui/ai-wizard.svelte");
        expect(aiWizard).not.toContain("FSRS模型");

        const marketplace = read("src/ui/marketplace-studio.svelte");
        expect(marketplace).not.toContain("FSRS/卡型");
        expect(marketplace).not.toContain("FSRS 推荐难度");
        expect(marketplace).not.toContain("FSRS 记忆参数");

        const quickCard = read("src/ui/quick-card.svelte");
        expect(quickCard).not.toContain("FSRS 调度模型");

        const zh = JSON.parse(read("public/i18n/zh-CN.json"));
        expect(zh.personaExam_desc).not.toContain("cram");
        expect(zh.modules.stats_desc).not.toContain("（V2）");
        expect(zh.modules.gateway_desc).not.toContain("riff/V2");
        expect(zh.review.startCram).not.toContain("Cram");
    });

    it("enforces zero :has() and zero blur(>=15px) across active UI styles", () => {
        const files = [
            "src/index.scss",
            "src/ui/review.svelte",
            "src/ui/review/ReviewZenIsland.svelte",
            "src/ui/settings.svelte",
            "src/ui/hub.svelte",
        ];
        for (const rel of files) {
            const content = read(rel);
            expect(content, `${rel} must not contain :has(`).not.toMatch(/(?<!\/\/.*):has\(/);
            const blurMatches = [...content.matchAll(/blur\((\d+(?:\.\d+)?)px\)/g)];
            for (const m of blurMatches) {
                expect(Number(m[1]), `${rel} blur(${m[1]}px) must be < 15px`).toBeLessThan(15);
            }
        }
    });

    it("keeps README, README.en.md, CHANGELOG.md, and plugin.json aligned at v0.233.6", () => {
        const plugin = JSON.parse(read("plugin.json"));
        const pkg = JSON.parse(read("package.json"));
        expect(plugin.version).toBe(pkg.version);
        expect(read("README.md")).toContain(`v${plugin.version}`);
        expect(read("README.en.md")).toContain(`v${plugin.version}`);
        expect(read("CHANGELOG.md")).toContain(`## v${plugin.version}`);
        expect(read("README.md")).toContain(".lv-ai-thinking");
        expect(read("README.en.md")).toContain(".lv-ai-thinking");
    });
});
