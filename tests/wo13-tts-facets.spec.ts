import { describe, expect, it, vi } from "vitest";
import {
    createTtsSession,
    detectLanguage,
    normalizeTtsFacetConfig,
    pickVoiceForLanguage,
    resolveTtsFacet,
    type TtsDegradeInfo,
} from "../src/core/review-audio";

// 全部用手写假 synth / 假 Utterance：真实 window.speechSynthesis 在 happy-dom 与 CI 上不可靠，
// 且必须断言 cancel→构造→speak 的调用顺序、参数与清理。

interface FakeVoice {
    name?: string;
    lang?: string;
}

const ZH_VOICE: FakeVoice = { name: "Ting-Ting", lang: "zh-CN" };
const JA_VOICE: FakeVoice = { name: "Kyoko", lang: "ja-JP" };
const EN_VOICE: FakeVoice = { name: "Samantha", lang: "en-US" };

/** 假 synth：把 cancel/speak 的调用顺序与参数记在共享 events 数组里，可选抛错 */
function createFakeSynth(
    events: string[],
    options: { voices?: FakeVoice[]; speakThrows?: boolean; cancelThrows?: boolean } = {},
) {
    const spoken: any[] = [];
    const synth = {
        spoken,
        speak: vi.fn((utterance: any) => {
            events.push("speak");
            spoken.push(utterance);
            if (options.speakThrows) throw new Error("speak exploded");
        }),
        cancel: vi.fn(() => {
            events.push("cancel");
            if (options.cancelThrows) throw new Error("cancel exploded");
        }),
        getVoices: vi.fn(() => options.voices ?? []),
    };
    return synth;
}

/** 假 Utterance：记录属性与构造时机，可选构造即抛错 */
function createUtteranceRecorder(events: string[], options: { throwOnConstruct?: boolean } = {}) {
    const created: any[] = [];
    class FakeUtterance {
        text: string;
        lang = "";
        rate = 1;
        pitch = 1;
        volume = 1;
        voice: any = null;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;

        constructor(text: string) {
            if (options.throwOnConstruct) throw new Error("utterance exploded");
            this.text = text;
            events.push("utterance");
            created.push(this);
        }
    }
    return { UtteranceClass: FakeUtterance as any, created };
}

function collectDegrades() {
    const infos: TtsDegradeInfo[] = [];
    return {
        infos,
        onDegrade: (info: TtsDegradeInfo) => {
            infos.push(info);
        },
        codes: () => infos.map(info => info.code),
    };
}

/** 常规会话夹具：默认中文音色、自动清洗、记录降级 */
function makeSession(overrides: {
    profile?: any;
    voices?: FakeVoice[];
    synth?: any;
    allowAutomatic?: boolean;
    sanitize?: (text: string) => string;
    onDegrade?: (info: TtsDegradeInfo) => void;
} = {}) {
    const events: string[] = [];
    const synth = overrides.synth ?? createFakeSynth(events, { voices: overrides.voices ?? [ZH_VOICE] });
    const utterance = createUtteranceRecorder(events);
    const degrades = collectDegrades();
    const session = createTtsSession({
        profile: overrides.profile,
        synth: synth as any,
        UtteranceClass: utterance.UtteranceClass,
        onDegrade: overrides.onDegrade ?? degrades.onDegrade,
        allowAutomatic: overrides.allowAutomatic,
        sanitize: overrides.sanitize,
    });
    return { session, synth, events, utterances: utterance.created, degrades };
}

describe("WO-13 轨 C：分面 TTS 与生命周期", () => {
    describe("normalizeTtsFacetConfig 参数夹紧与回落", () => {
        it("空配置回落到 1/1/1，且不臆造语言与音色", () => {
            expect(normalizeTtsFacetConfig(undefined)).toEqual({ rate: 1, pitch: 1, volume: 1 });
            expect(normalizeTtsFacetConfig(null)).toEqual({ rate: 1, pitch: 1, volume: 1 });
            expect(normalizeTtsFacetConfig({})).toEqual({ rate: 1, pitch: 1, volume: 1 });
        });

        it("rate 夹紧到 0.5–2，pitch 夹紧到 0–2，volume 夹紧到 0–1", () => {
            expect(normalizeTtsFacetConfig({ rate: 5 }).rate).toBe(2);
            expect(normalizeTtsFacetConfig({ rate: 0.1 }).rate).toBe(0.5);
            expect(normalizeTtsFacetConfig({ rate: 1.25 }).rate).toBe(1.25);
            expect(normalizeTtsFacetConfig({ pitch: 3 }).pitch).toBe(2);
            expect(normalizeTtsFacetConfig({ pitch: -0.4 }).pitch).toBe(0);
            expect(normalizeTtsFacetConfig({ volume: 9 }).volume).toBe(1);
            expect(normalizeTtsFacetConfig({ volume: -2 }).volume).toBe(0);
        });

        it("NaN / 数字字符串 / 负数 / 垃圾值都安全", () => {
            expect(normalizeTtsFacetConfig({ rate: Number.NaN })).toEqual({ rate: 1, pitch: 1, volume: 1 });
            expect(normalizeTtsFacetConfig({ rate: "1.5" as any }).rate).toBe(1.5);
            expect(normalizeTtsFacetConfig({ rate: "abc" as any }).rate).toBe(1);
            expect(normalizeTtsFacetConfig({ rate: -3 }).rate).toBe(0.5);
            expect(normalizeTtsFacetConfig({ pitch: Number.POSITIVE_INFINITY as any }).pitch).toBe(1);
            expect(normalizeTtsFacetConfig({ volume: {} as any }).volume).toBe(1);
            expect(() => normalizeTtsFacetConfig("oops" as any)).not.toThrow();
            expect(normalizeTtsFacetConfig("oops" as any)).toEqual({ rate: 1, pitch: 1, volume: 1 });
        });

        it("非法值先回落 base 再回落默认，language/voiceName 去空白", () => {
            expect(normalizeTtsFacetConfig({ rate: "abc" as any }, { rate: 1.4 }).rate).toBe(1.4);
            expect(normalizeTtsFacetConfig(undefined, { language: "ja-JP", voiceName: "Kyoko" })).toMatchObject({
                language: "ja-JP",
                voiceName: "Kyoko",
            });
            expect(normalizeTtsFacetConfig({ language: "  ja-JP  ", voiceName: "  Kyoko " })).toMatchObject({
                language: "ja-JP",
                voiceName: "Kyoko",
            });
            expect(normalizeTtsFacetConfig({ language: "   " }, { language: "en-US" }).language).toBe("en-US");
            expect(normalizeTtsFacetConfig({ voiceName: "" }).voiceName).toBeUndefined();
        });
    });

    describe("resolveTtsFacet 分面优先级（字段 > 卡面 > 兜底 > 默认）", () => {
        it("空档案给出默认值，且不伪造 fieldKey/side", () => {
            const resolved = resolveTtsFacet(undefined);
            expect(resolved).toEqual({ language: "auto", rate: 1, pitch: 1, volume: 1 });
            expect("fieldKey" in resolved).toBe(false);
            expect("side" in resolved).toBe(false);
        });

        it("字段覆盖卡面、卡面覆盖兜底，并回显 fieldKey/side", () => {
            const resolved = resolveTtsFacet(
                {
                    fallback: { language: "en-US", rate: 1.1, voiceName: "Samantha" },
                    sides: { back: { language: "ja-JP", rate: 1.5 } },
                    fields: { answer: { rate: 1.8, volume: 0.6 } },
                },
                "answer",
                "back",
            );
            expect(resolved).toMatchObject({
                language: "ja-JP",
                rate: 1.8,
                pitch: 1,
                volume: 0.6,
                voiceName: "Samantha",
                fieldKey: "answer",
                side: "back",
            });
        });

        it("未知字段或未给卡面时沿用上一层", () => {
            const profile = { fallback: { rate: 1.3 }, sides: { back: { pitch: 1.7 } } };
            expect(resolveTtsFacet(profile, "missing", "back")).toMatchObject({ rate: 1.3, pitch: 1.7, language: "auto" });
            expect(resolveTtsFacet(profile, "missing", undefined)).toMatchObject({ rate: 1.3, pitch: 1, language: "auto" });
            expect(resolveTtsFacet(null, "answer", "front")).toEqual({
                language: "auto",
                rate: 1,
                pitch: 1,
                volume: 1,
                fieldKey: "answer",
                side: "front",
            });
        });

        it("档案里的非法数值被夹紧，不会把 NaN 带到 utterance", () => {
            const resolved = resolveTtsFacet(
                { fields: { a: { rate: 99, pitch: Number.NaN, volume: -1 } } },
                "a",
                "front",
            );
            expect(resolved.rate).toBe(2);
            expect(resolved.pitch).toBe(1);
            expect(resolved.volume).toBe(0);
        });
    });

    describe("pickVoiceForLanguage 音色匹配", () => {
        const voices = [ZH_VOICE, JA_VOICE, EN_VOICE];

        it("空列表或未提供列表返回 null", () => {
            expect(pickVoiceForLanguage(null, "zh-CN")).toBeNull();
            expect(pickVoiceForLanguage(undefined, "zh-CN", "Ting-Ting")).toBeNull();
            expect(pickVoiceForLanguage([], "zh-CN")).toBeNull();
        });

        it("voiceName 精确匹配优先于语言匹配", () => {
            expect(pickVoiceForLanguage(voices, "zh-CN", "Kyoko")).toBe(JA_VOICE);
            expect(pickVoiceForLanguage(voices, "ja-JP", "Ting-Ting")).toBe(ZH_VOICE);
        });

        it("voiceName 未命中时退回语言前缀匹配，不是直接放弃", () => {
            expect(pickVoiceForLanguage(voices, "ja-JP", "NoSuchVoice")).toBe(JA_VOICE);
        });

        it("语言标签大小写与下划线归一，匹配不到返回 null", () => {
            expect(pickVoiceForLanguage([{ name: "X", lang: "ja_JP" }], "ja-JP")).toEqual({ name: "X", lang: "ja_JP" });
            expect(pickVoiceForLanguage([{ name: "Y", lang: "en-GB" }], "en")).toEqual({ name: "Y", lang: "en-GB" });
            expect(pickVoiceForLanguage([{ name: "Z", lang: "en-US" }], "ja-JP")).toBeNull();
            expect(pickVoiceForLanguage(voices, "auto")).toBeNull();
        });
    });

    describe("createTtsSession 绝不自动播放", () => {
        it("未带 trigger 或 trigger=auto 时拒绝发声并报 auto-blocked", () => {
            const { session, synth, events, degrades } = makeSession();
            expect(session.speak({ text: "你好" })).toBe(false);
            expect(session.speak({ text: "你好", trigger: "auto" })).toBe(false);
            // 连 cancel 都不该发生：拒绝时必须零副作用
            expect(events).toEqual([]);
            expect(synth.speak).not.toHaveBeenCalled();
            expect(degrades.codes()).toEqual(["auto-blocked", "auto-blocked"]);
            expect(degrades.infos[0].message).toContain("自动播放");
            expect(session.speaking).toBe(false);
        });

        it("allowAutomatic=true 才放行非用户手势", () => {
            const { session, synth, events } = makeSession({ allowAutomatic: true });
            expect(session.speak({ text: "你好", trigger: "auto" })).toBe(true);
            expect(synth.speak).toHaveBeenCalledTimes(1);
            expect(events).toEqual(["cancel", "utterance", "speak"]);
        });

        it("trigger=user 是正常路径；空文本仍按 empty-text 处理而不是 auto-blocked", () => {
            const { session, synth, degrades } = makeSession({ allowAutomatic: true });
            expect(session.speak({ text: "你好", trigger: "user" })).toBe(true);
            expect(session.speak({ text: "   ", trigger: "user" })).toBe(false);
            expect(synth.speak).toHaveBeenCalledTimes(1);
            expect(degrades.codes()).toEqual(["empty-text"]);
        });
    });

    describe("语言与音色解析落到 utterance", () => {
        it("language=auto 时用 detectLanguage 识别中英文", () => {
            const { session, utterances } = makeSession({ voices: [ZH_VOICE, EN_VOICE] });
            session.speak({ text: "光合作用", trigger: "user" });
            expect(utterances[0].lang).toBe("zh-CN");
            expect(utterances[0].lang).toBe(detectLanguage("光合作用"));
            session.speak({ text: "photosynthesis", trigger: "user" });
            expect(utterances[1].lang).toBe("en-US");
            expect(utterances[1].lang).toBe(detectLanguage("photosynthesis"));
        });

        it("配置语言优先于自动识别，并按语言前缀取音色", () => {
            const { session, utterances } = makeSession({
                profile: { fallback: { language: "ja-JP" } },
                voices: [ZH_VOICE, JA_VOICE],
            });
            expect(session.speak({ text: "光合作用", trigger: "user" })).toBe(true);
            expect(utterances[0].lang).toBe("ja-JP");
            expect(utterances[0].voice).toBe(JA_VOICE);
        });

        it("voiceName 精确匹配优先（即使语言是别的）", () => {
            const { session, utterances } = makeSession({
                profile: { fallback: { voiceName: "Samantha" } },
                voices: [ZH_VOICE, EN_VOICE],
            });
            session.speak({ text: "hello", trigger: "user" });
            expect(utterances[0].voice).toBe(EN_VOICE);
        });

        it("匹配不到音色时仍朗读并报 no-voice", () => {
            const { session, synth, utterances, degrades } = makeSession({
                voices: [{ name: "OnlyJapanese", lang: "ja-JP" }],
            });
            expect(session.speak({ text: "光合作用", trigger: "user" })).toBe(true);
            expect(synth.speak).toHaveBeenCalledTimes(1);
            expect(utterances[0].voice).toBeNull();
            expect(degrades.codes()).toEqual(["no-voice"]);
        });
    });

    describe("参数落盘与调用顺序", () => {
        it("分面参数（lang/rate/pitch/volume/voice）逐层落到 utterance", () => {
            const { session, utterances } = makeSession({
                voices: [JA_VOICE],
                profile: {
                    fallback: { language: "ja-JP", rate: 1.1 },
                    sides: { back: { pitch: 1.6, volume: 0.7 } },
                    fields: { answer: { rate: 1.75, voiceName: "Kyoko" } },
                },
            });
            expect(
                session.speak({ text: "こんにちは", fieldKey: "answer", side: "back", trigger: "user" }),
            ).toBe(true);
            const utterance = utterances[0];
            expect(utterance.lang).toBe("ja-JP");
            expect(utterance.rate).toBe(1.75);
            expect(utterance.pitch).toBe(1.6);
            expect(utterance.volume).toBe(0.7);
            expect(utterance.voice).toBe(JA_VOICE);
        });

        it("先 cancel 再构造再 speak，重复朗读不叠加", () => {
            const { session, synth, events, utterances } = makeSession({ voices: [ZH_VOICE] });
            session.speak({ text: "第一段", trigger: "user" });
            expect(events).toEqual(["cancel", "utterance", "speak"]);
            session.speak({ text: "第二段", trigger: "user" });
            expect(synth.cancel).toHaveBeenCalledTimes(2);
            expect(utterances).toHaveLength(2);
            expect(utterances[1].text).toBe("第二段");
            expect(events).toEqual(["cancel", "utterance", "speak", "cancel", "utterance", "speak"]);
        });

        it("越界参数在落到 utterance 前被夹紧", () => {
            const { session, utterances } = makeSession({
                profile: { fallback: { rate: 99, pitch: -5, volume: 4 } },
                voices: [ZH_VOICE],
            });
            session.speak({ text: "你好", trigger: "user" });
            expect(utterances[0].rate).toBe(2);
            expect(utterances[0].pitch).toBe(0);
            expect(utterances[0].volume).toBe(1);
        });
    });

    describe("生命周期：状态、切卡、停止、销毁", () => {
        it("speaking/current 跟随朗读，onend 后自动清理", () => {
            const { session, utterances } = makeSession({ voices: [ZH_VOICE] });
            session.speak({ text: "答案", fieldKey: "answer", side: "back", trigger: "user" });
            expect(session.speaking).toBe(true);
            expect(session.current).toEqual({ text: "答案", fieldKey: "answer", side: "back" });
            utterances[0].onend?.();
            expect(session.speaking).toBe(false);
            expect(session.current).toBeNull();
        });

        it("onCardChange：首卡只登记，切到不同卡立刻停止（同卡不打断）", () => {
            const { session, synth } = makeSession({ voices: [ZH_VOICE] });
            session.onCardChange("card-a");
            expect(synth.cancel).not.toHaveBeenCalled();
            session.speak({ text: "你好", trigger: "user" });
            expect(session.speaking).toBe(true);
            session.onCardChange("card-a");
            expect(session.speaking).toBe(true);
            expect(synth.cancel).toHaveBeenCalledTimes(1);
            session.onCardChange("card-b");
            expect(session.speaking).toBe(false);
            expect(session.current).toBeNull();
            expect(synth.cancel).toHaveBeenCalledTimes(2);
            // 切卡后还能继续朗读新卡
            expect(session.speak({ text: "新卡", trigger: "user" })).toBe(true);
        });

        it("stop 幂等：反复 stop 只 cancel 一次，之后还能继续朗读", () => {
            const { session, synth } = makeSession({ voices: [ZH_VOICE] });
            session.speak({ text: "你好", trigger: "user" });
            session.stop("manual");
            session.stop("manual");
            expect(synth.cancel).toHaveBeenCalledTimes(2); // speak 前 1 次 + stop 1 次
            expect(session.speaking).toBe(false);
            expect(session.current).toBeNull();
            expect(session.speak({ text: "再来", trigger: "user" })).toBe(true);
        });

        it("dispose 停止 + 幂等 + 之后 speak 返回 false 且报 disposed", () => {
            const { session, synth, degrades } = makeSession({ voices: [ZH_VOICE] });
            session.speak({ text: "你好", trigger: "user" });
            expect(session.disposed).toBe(false);
            session.dispose();
            expect(session.disposed).toBe(true);
            expect(session.speaking).toBe(false);
            expect(synth.cancel).toHaveBeenCalledTimes(2); // speak 前 1 次 + dispose 1 次
            session.dispose();
            expect(synth.cancel).toHaveBeenCalledTimes(2); // 第二次 dispose 不再 cancel
            expect(session.speak({ text: "你好", trigger: "user" })).toBe(false);
            expect(synth.speak).toHaveBeenCalledTimes(1);
            expect(degrades.codes()).toEqual(["disposed"]);
        });
    });

    describe("内核异常与缺失的防御式降级", () => {
        it("synth.speak 抛错：不冒泡、报 speak-failed、状态清空", () => {
            const events: string[] = [];
            const synth = createFakeSynth(events, { voices: [ZH_VOICE], speakThrows: true });
            const utterance = createUtteranceRecorder(events);
            const degrades = collectDegrades();
            const session = createTtsSession({
                synth: synth as any,
                UtteranceClass: utterance.UtteranceClass,
                onDegrade: degrades.onDegrade,
            });
            let result = true;
            expect(() => {
                result = session.speak({ text: "你好", trigger: "user" });
            }).not.toThrow();
            expect(result).toBe(false);
            expect(degrades.codes()).toEqual(["speak-failed"]);
            expect(session.speaking).toBe(false);
            expect(session.current).toBeNull();
        });

        it("Utterance 构造抛错：不冒泡、报 speak-failed、不调用 speak", () => {
            const events: string[] = [];
            const synth = createFakeSynth(events, { voices: [ZH_VOICE] });
            const utterance = createUtteranceRecorder(events, { throwOnConstruct: true });
            const degrades = collectDegrades();
            const session = createTtsSession({
                synth: synth as any,
                UtteranceClass: utterance.UtteranceClass,
                onDegrade: degrades.onDegrade,
            });
            expect(session.speak({ text: "你好", trigger: "user" })).toBe(false);
            expect(degrades.codes()).toEqual(["speak-failed"]);
            expect(synth.speak).not.toHaveBeenCalled();
            expect(session.speaking).toBe(false);
        });

        it("synth.cancel 抛错也降级而不是冒泡", () => {
            const events: string[] = [];
            const synth = createFakeSynth(events, { voices: [ZH_VOICE], cancelThrows: true });
            const utterance = createUtteranceRecorder(events);
            const degrades = collectDegrades();
            const session = createTtsSession({
                synth: synth as any,
                UtteranceClass: utterance.UtteranceClass,
                onDegrade: degrades.onDegrade,
            });
            expect(session.speak({ text: "你好", trigger: "user" })).toBe(false);
            expect(degrades.codes()).toEqual(["speak-failed"]);
            expect(synth.speak).not.toHaveBeenCalled();
        });

        it("没有合成引擎 / 没有 Utterance 构造器时报 no-synthesis", () => {
            const noSynth = collectDegrades();
            const withoutSynth = createTtsSession({
                synth: null as any,
                UtteranceClass: class {},
                onDegrade: noSynth.onDegrade,
            });
            expect(withoutSynth.speak({ text: "你好", trigger: "user" })).toBe(false);
            expect(noSynth.codes()).toEqual(["no-synthesis"]);

            const events: string[] = [];
            const synth = createFakeSynth(events);
            const noUtterance = collectDegrades();
            const withoutUtterance = createTtsSession({
                synth: synth as any,
                UtteranceClass: null,
                onDegrade: noUtterance.onDegrade,
            });
            expect(withoutUtterance.speak({ text: "你好", trigger: "user" })).toBe(false);
            expect(noUtterance.codes()).toEqual(["no-synthesis"]);
            expect(synth.speak).not.toHaveBeenCalled();
        });

        it("onDegrade 自己抛错不影响朗读主流程", () => {
            const events: string[] = [];
            // 故意用不匹配的音色，让 no-voice 降级被触发
            const synth = createFakeSynth(events, { voices: [{ name: "OnlyJapanese", lang: "ja-JP" }] });
            const utterance = createUtteranceRecorder(events);
            const session = createTtsSession({
                synth: synth as any,
                UtteranceClass: utterance.UtteranceClass,
                onDegrade: () => {
                    throw new Error("observer exploded");
                },
            });
            expect(() => session.speak({ text: "你好", trigger: "user" })).not.toThrow();
            expect(synth.speak).toHaveBeenCalledTimes(1);
            expect(session.speaking).toBe(true);
        });
    });

    describe("文本清洗", () => {
        it("清洗后为空报 empty-text，且不 cancel 不发声", () => {
            const { session, synth, events, degrades } = makeSession();
            expect(session.speak({ text: "   ", trigger: "user" })).toBe(false);
            expect(
                session.speak({ text: '<span class="katex-mathml">E=mc^2</span>', trigger: "user" }),
            ).toBe(false);
            expect(events).toEqual([]);
            expect(synth.speak).not.toHaveBeenCalled();
            expect(degrades.codes()).toEqual(["empty-text", "empty-text"]);
        });

        it("可注入清洗器，清洗结果为空同样 empty-text", () => {
            const custom = makeSession({
                voices: [ZH_VOICE],
                sanitize: (text: string) => text.replace(/[#*]/g, "").trim(),
            });
            expect(custom.session.speak({ text: "## 标题", trigger: "user" })).toBe(true);
            expect(custom.utterances[0].text).toBe("标题");
            expect(custom.degrades.codes()).toEqual([]);

            const emptied = makeSession({ sanitize: () => "   " });
            expect(emptied.session.speak({ text: "你好", trigger: "user" })).toBe(false);
            expect(emptied.degrades.codes()).toEqual(["empty-text"]);
            expect(emptied.synth.speak).not.toHaveBeenCalled();
        });

        it("清洗器抛错不冒泡，报 speak-failed", () => {
            const { session, synth, degrades } = makeSession({
                sanitize: () => {
                    throw new Error("sanitizer exploded");
                },
            });
            let result = true;
            expect(() => {
                result = session.speak({ text: "你好", trigger: "user" });
            }).not.toThrow();
            expect(result).toBe(false);
            expect(degrades.codes()).toEqual(["speak-failed"]);
            expect(synth.speak).not.toHaveBeenCalled();
        });
    });
});
