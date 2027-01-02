import { describe, expect, it, vi } from "vitest";
import {
    PALETTE_COMMAND_KEYS,
    REGISTERED_COMMAND_KEYS,
    TOP_LEVEL_COMMAND_KEYS,
    collectLegacyBoundCommandKeys,
    paletteCommandSpecs,
    registerPluginCommands,
    type CommandHost,
} from "../src/bootstrap/commands";

function makeHost(overrides: Partial<CommandHost> = {}) {
    const registered: any[] = [];
    const host: CommandHost = {
        addCommand: vi.fn((cmd) => registered.push(cmd)),
        i18n: {
            cmdOpenDashboard: "打开仪表盘",
            cmdOpenManager: "打开管理器",
            cmdStartReview: "开始复习",
            cmdQuickCard: "快速制卡",
            cmdOpenAIWizard: "AI 制卡向导",
            cmdDrill: "错题重练",
            cmdPalette: "命令面板",
            cmdOpenExam: "考试计划",
            cmdCramNew: "睡前巩固新卡",
            cmdDiagnostics: "复制诊断信息",
            cmdChallenge: "限时挑战",
            cmdMarkerCards: "扫描制卡",
            cmdPairing: "配对复习",
            cmdOpenHelp: "打开帮助",
            cmdSampleWorkspace: "生成示例工作区",
            cmdDynamicBoard: "动态看板与错题本",
            cmdSetCardQuestion: "编辑卡片问题",
            cmdBlockActionCenter: "打开块助手操作中心",
            cmdDocMicroReview: "文档内微复习",
            cmdAnkiExport: "导出 Anki 卡包",
            cmdPrintSheet: "导出打印复习卷",
            cmdTemplateEditor: "卡模板设计器",
            cmdExternalImport: "外部导入",
            cmdRepairLegacyExamCards: "修复旧版考试联动卡",
            menuPresentationPrivacy: "演示私密模式",
        },
        openDashboard: vi.fn(),
        openReview: vi.fn(),
        openManager: vi.fn(),
        openQuickCard: vi.fn(),
        openAIWizard: vi.fn(),
        openRepairDrill: vi.fn(),
        openPalette: vi.fn(),
        copyDiagnostics: vi.fn().mockResolvedValue(undefined),
        openChallenge: vi.fn().mockResolvedValue(undefined),
        openMarkerCards: vi.fn(),
        openPairing: vi.fn().mockResolvedValue(undefined),
        openHelpDoc: vi.fn(),
        createSampleWorkspace: vi.fn().mockResolvedValue(undefined),
        openDynamicBoard: vi.fn(),
        togglePresentationPrivacy: vi.fn(),
        openAnkiExport: vi.fn(),
        openPrintSheet: vi.fn(),
        openTemplateEditor: vi.fn(),
        openExternalImport: vi.fn(),
        repairLegacyExamCards: vi.fn(),
        openCurrentBlockQuestionDialog: vi.fn(),
        openBlockActionCenter: vi.fn(),
        openDocMicroReview: vi.fn(),
        ...overrides,
    };
    return { host, registered };
}

describe("registerPluginCommands 命令注册（T-P0-06 25→8 收敛）", () => {
    it("新用户顶层只注册 8 个高频命令，快捷键条目下降 68%", () => {
        const { host, registered } = makeHost();
        registerPluginCommands(host);

        expect(host.addCommand).toHaveBeenCalledTimes(8);
        expect(registered.map((c) => c.langKey)).toEqual([...TOP_LEVEL_COMMAND_KEYS]);
        expect(REGISTERED_COMMAND_KEYS).toEqual(TOP_LEVEL_COMMAND_KEYS);
        expect(TOP_LEVEL_COMMAND_KEYS).toEqual([
            "setCardQuestion",
            "palette",
            "startReview",
            "quickCard",
            "microReviewCurrentDoc",
            "openDashboard",
            "openManager",
            "openAIWizard",
        ]);
        expect(PALETTE_COMMAND_KEYS).toHaveLength(17);
        expect(PALETTE_COMMAND_KEYS).toEqual([
            "blockActionCenter",
            "drill",
            "openExam",
            "cramNew",
            "challenge",
            "markerCards",
            "pairing",
            "dynamicBoard",
            "ankiExport",
            "printSheet",
            "templateEditor",
            "externalImport",
            "presentationPrivacy",
            "sampleWorkspace",
            "openHelp",
            "diagnostics",
            "repairLegacyExamCards",
        ]);
        // 25 → 8 = −68%
        expect(Math.round((1 - registered.length / 25) * 100)).toBe(68);

        // 仅保留 ⌥K / ⌥Q 两个顶层热键
        expect(registered.find((c) => c.langKey === "palette")?.hotkey).toBe("⌥K");
        expect(registered.find((c) => c.langKey === "setCardQuestion")?.hotkey).toBe("⌥Q");
        for (const cmd of registered) {
            if (cmd.langKey === "palette" || cmd.langKey === "setCardQuestion") continue;
            expect(cmd.hotkey).toBe("");
        }
    });

    it("顶层命令回调全部指向原动作", () => {
        const { host, registered } = makeHost();
        registerPluginCommands(host);
        const byKey = (key: string) => registered.find((c) => c.langKey === key)!;

        byKey("setCardQuestion").callback();
        expect(host.openCurrentBlockQuestionDialog).toHaveBeenCalledTimes(1);
        byKey("palette").callback();
        expect(host.openPalette).toHaveBeenCalledTimes(1);
        byKey("startReview").callback();
        expect(host.openReview).toHaveBeenCalledTimes(1);
        byKey("quickCard").callback();
        expect(host.openQuickCard).toHaveBeenCalledTimes(1);
        byKey("microReviewCurrentDoc").callback();
        expect(host.openDocMicroReview).toHaveBeenCalledTimes(1);
        byKey("openDashboard").callback();
        expect(host.openDashboard).toHaveBeenCalledWith();
        byKey("openManager").callback();
        expect(host.openManager).toHaveBeenCalledTimes(1);
        byKey("openAIWizard").callback();
        expect(host.openAIWizard).toHaveBeenCalledTimes(1);
    });

    it("旧用户自配过快捷键的 17 个命令按绑定动态补注册并保留原动作", () => {
        const boundKeys = [
            "blockActionCenter",
            "drill",
            "openExam",
            "cramNew",
            "challenge",
            "markerCards",
            "pairing",
            "dynamicBoard",
            "ankiExport",
            "printSheet",
            "templateEditor",
            "externalImport",
            "presentationPrivacy",
            "sampleWorkspace",
            "openHelp",
            "diagnostics",
            "repairLegacyExamCards",
        ];
        const { host, registered } = makeHost({
            listLegacyHotkeyBindings: (keys) => keys.filter((k) => boundKeys.includes(k)),
        });
        registerPluginCommands(host);

        expect(host.addCommand).toHaveBeenCalledTimes(8 + 17);
        for (const key of boundKeys) {
            const cmd = registered.find((c) => c.langKey === key);
            expect(cmd, `missing legacy command ${key}`).toBeTruthy();
            expect(cmd.langText).toBeTruthy();
            // 空 hotkey：思源保留 keymap 中旧 custom 绑定
            expect(cmd.hotkey).toBe("");
        }

        const byKey = (key: string) => registered.find((c) => c.langKey === key)!;
        byKey("blockActionCenter").callback();
        expect(host.openBlockActionCenter).toHaveBeenCalledTimes(1);
        byKey("drill").callback();
        expect(host.openRepairDrill).toHaveBeenCalledTimes(1);
        byKey("openExam").callback();
        expect(host.openDashboard).toHaveBeenCalledWith("exam");
        byKey("cramNew").callback();
        expect(host.openReview).toHaveBeenCalledWith({ scope: "new" });
        byKey("challenge").callback();
        expect(host.openChallenge).toHaveBeenCalledTimes(1);
        byKey("markerCards").callback();
        expect(host.openMarkerCards).toHaveBeenCalledTimes(1);
        byKey("pairing").callback();
        expect(host.openPairing).toHaveBeenCalledTimes(1);
        byKey("dynamicBoard").callback();
        expect(host.openDynamicBoard).toHaveBeenCalledTimes(1);
        byKey("ankiExport").callback();
        expect(host.openAnkiExport).toHaveBeenCalledTimes(1);
        byKey("printSheet").callback();
        expect(host.openPrintSheet).toHaveBeenCalledTimes(1);
        byKey("templateEditor").callback();
        expect(host.openTemplateEditor).toHaveBeenCalledTimes(1);
        byKey("externalImport").callback();
        expect(host.openExternalImport).toHaveBeenCalledTimes(1);
        byKey("presentationPrivacy").callback();
        expect(host.togglePresentationPrivacy).toHaveBeenCalledTimes(1);
        byKey("sampleWorkspace").callback();
        expect(host.createSampleWorkspace).toHaveBeenCalledTimes(1);
        byKey("openHelp").callback();
        expect(host.openHelpDoc).toHaveBeenCalledTimes(1);
        byKey("diagnostics").callback();
        expect(host.copyDiagnostics).toHaveBeenCalledTimes(1);
        byKey("repairLegacyExamCards").callback();
        expect(host.repairLegacyExamCards).toHaveBeenCalledTimes(1);
    });

    it("只补注册真正有自定义绑定的旧键，不把未绑定的旧命令重新暴露", () => {
        const { host, registered } = makeHost({
            listLegacyHotkeyBindings: () => ["presentationPrivacy"],
        });
        registerPluginCommands(host);
        expect(registered.map((c) => c.langKey)).toContain("presentationPrivacy");
        expect(registered.map((c) => c.langKey)).not.toContain("blockActionCenter");
        expect(registered).toHaveLength(9);
    });

    it("collectLegacyBoundCommandKeys 读取思源 keymap 插件的 custom/bindings 绑定", () => {
        const keymap = {
            blockActionCenter: { custom: "⌥B", default: "" },
            palette: { custom: "Ctrl+K", default: "⌥K" },
            openExam: { custom: "", default: "" },
            challenge: { custom: "  ", default: "" },
            diagnostics: { custom: "", default: "", bindings: ["⌥⇧D"] },
            drill: null,
        };
        expect(collectLegacyBoundCommandKeys(keymap)).toEqual(["blockActionCenter", "diagnostics"]);
        expect(collectLegacyBoundCommandKeys(null)).toEqual([]);
        expect(collectLegacyBoundCommandKeys(keymap, ["openExam", "challenge"])).toEqual([]);
    });

    it("paletteCommandSpecs 覆盖全部 17 个面板命令并遵循块助手开关", () => {
        let assistantEnabled = false;
        const { host } = makeHost({ isBlockAssistantEnabled: () => assistantEnabled });
        const specs = paletteCommandSpecs(host);
        expect(specs.map((s) => s.langKey)).toEqual([...PALETTE_COMMAND_KEYS]);
        expect(specs.every((s) => s.langText)).toBe(true);

        const blockAction = specs.find((s) => s.langKey === "blockActionCenter")!;
        blockAction.callback();
        expect(host.openBlockActionCenter).not.toHaveBeenCalled();
        assistantEnabled = true;
        blockAction.callback();
        expect(host.openBlockActionCenter).toHaveBeenCalledTimes(1);
    });

    it("缺少文档微复习能力的老宿主不注册 microReviewCurrentDoc", () => {
        const { host, registered } = makeHost({ openDocMicroReview: undefined });
        registerPluginCommands(host);
        expect(registered.map((c) => c.langKey)).not.toContain("microReviewCurrentDoc");
        expect(registered).toHaveLength(7);
    });
});
