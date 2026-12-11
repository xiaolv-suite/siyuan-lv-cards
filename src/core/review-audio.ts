/**
 * 专注复习音频与语音朗读服务（Web Audio 评分音效合成 + Web Speech TTS，纯逻辑，带防御式降级）
 */

export type Rating = 1 | 2 | 3 | 4;
export type SfxStyle = "chime" | "wood" | "bell";

export interface SfxConfig {
    sfxEnabled: boolean;
    sfxStyle?: SfxStyle;
}

export interface TtsConfig {
    ttsEnabled: boolean;
    ttsRate?: number;
    ttsVoice?: string;
}

/**
 * 评分音效合成参数
 */
export interface SfxTonePlan {
    style: SfxStyle;
    type: OscillatorType;
    frequencies: { freq: number; timeOffset: number }[];
    gainPeak: number;
    decayDuration: number;
}

/**
 * 计算音效频率与波形计划（纯函数，支持无 AudioContext 单测）
 */
export function planSfxTone(rating: Rating, style: SfxStyle = "chime"): SfxTonePlan {
    if (style === "wood") {
        return {
            style: "wood",
            type: "triangle",
            frequencies: [{ freq: 600 + rating * 45, timeOffset: 0 }],
            gainPeak: 0.2,
            decayDuration: 0.1,
        };
    }

    const freqs: Record<number, number[]> = {
        1: [220],
        2: [330, 392],
        3: [440, 554],
        4: [523, 659],
    };

    const notes = (freqs[rating] ?? [440]).map(f => (style === "bell" ? f * 2 : f));
    const step = 0.08;
    const tail = style === "bell" ? 0.45 : 0.1;

    return {
        style,
        type: "sine",
        frequencies: notes.map((freq, i) => ({ freq, timeOffset: i * step })),
        gainPeak: 0.15,
        decayDuration: notes.length * step + tail,
    };
}

/**
 * 播放评分音效（Web Audio API）
 */
export function playReviewSfx(
    rating: Rating,
    config: SfxConfig,
    existingCtx: AudioContext | null = null,
    AudioContextClass: typeof AudioContext | undefined = typeof window !== "undefined" ? (window.AudioContext || (window as any).webkitAudioContext) : undefined,
): AudioContext | null {
    if (!config.sfxEnabled || (!existingCtx && !AudioContextClass)) {
        return existingCtx;
    }

    let ctx = existingCtx;
    if (!ctx && AudioContextClass) {
        try {
            ctx = new AudioContextClass();
        } catch {
            return null;
        }
    }
    if (!ctx) return null;

    try {
        const plan = planSfxTone(rating, config.sfxStyle || "chime");
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);

        const now = ctx.currentTime;
        osc.type = plan.type;

        for (const note of plan.frequencies) {
            osc.frequency.setValueAtTime(note.freq, now + note.timeOffset);
        }

        gain.gain.setValueAtTime(plan.gainPeak, now);
        gain.gain.exponentialRampToValueAtTime(0.005, now + plan.decayDuration);

        osc.start(now);
        osc.stop(now + plan.decayDuration);
    } catch {
        // 音频上下文受浏览器自动播放策略限制时防御式旁路
    }

    return ctx;
}

/**
 * 语言自适应识别（中文使用 zh-CN，其余回退 en-US）
 */
export function detectLanguage(text: string): "zh-CN" | "en-US" {
    return /[\u4e00-\u9fa5]/.test(text) ? "zh-CN" : "en-US";
}

/**
 * 净化待朗读文本：剥离 KaTeX MathML 隐藏层、HTML 标签、LaTeX 公式源码与 Markdown 符号，
 * 防止 TTS 朗读公式源码（如 dollar backslash frac）或重复朗读公式。
 */
export function sanitizeTextForSpeech(raw: string): string {
    let s = String(raw ?? "");
    if (!s.trim()) return "";

    // 1. 先移除 KaTeX / MathJax / 原生 <math> 隐藏语义层，避免与可视化层混读或重复朗读
    s = s.replace(/<span\b[^>]*class\s*=\s*["'][^"']*katex-mathml[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, " ");
    s = s.replace(/<math\b[\s\S]*?<\/math>/gi, " ");
    s = s.replace(/<annotation\b[\s\S]*?<\/annotation>/gi, " ");
    s = s.replace(/<mjx-assistive-mml\b[\s\S]*?<\/mjx-assistive-mml>/gi, " ");

    // 2. 剥离剩余 HTML 标签并解码常用实体
    s = s
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'");

    // 3. 剥离 LaTeX 数学公式源码（块级 $$...$$ / \[...\] / \begin{...}...\end{...} 与行内 $...$ / \(...\)）
    s = s
        .replace(/\\begin\{[a-zA-Z*]+\}[\s\S]*?\\end\{[a-zA-Z*]+\}/g, " ")
        .replace(/\$\$[\s\S]*?\$\$/g, " ")
        .replace(/\\\[[\s\S]*?\\\]/g, " ")
        .replace(/\\\([\s\S]*?\\\)/g, " ")
        .replace(/(?<!\\)\$(?!\s)([^$\n]*?)(?<!\s|\\)\$/g, " ")
        .replace(/\$[^$\n]+\$/g, " ")
        .replace(/\\[a-zA-Z]+\*?(?:\[[^\]]*\])?(?:\{[^{}]*\})*/g, " ");

    // 4. 剥离 Markdown 符号与思源块引语法
    s = s
        .replace(/```[\w-]*\s*([\s\S]*?)```/g, " $1 ")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\(\(\s*[^\s"')]+\s+["']([^"']+)["']\s*\)\)/g, "$1")
        .replace(/\(\(\s*[^\s)]+\s*\)\)/g, " ")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/==([^=]+)==/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/\*([^*\n]+)\*/g, "$1")
        .replace(/~~([^~]+)~~/g, "$1")
        .replace(/^\s{0,3}#{1,6}\s+/gm, "")
        .replace(/^\s{0,3}(?:>+|[-*+]|\d+\.)\s+/gm, "")
        .replace(/[|*_~`>#]/g, " ")
        .replace(/\s+/g, " ")
        .trim();

    return s;
}

/**
 * TTS 语音朗读文本
 */
export function speakReviewText(
    text: string,
    config: Partial<TtsConfig> = {},
    synth: SpeechSynthesis | undefined = typeof window !== "undefined" ? window.speechSynthesis : undefined,
    UtteranceClass: any = typeof SpeechSynthesisUtterance !== "undefined" ? SpeechSynthesisUtterance : undefined,
): SpeechSynthesisUtterance | null {
    const cleanText = sanitizeTextForSpeech(text);
    if (!synth || !cleanText || !UtteranceClass) {
        return null;
    }

    try {
        const u = new UtteranceClass(cleanText);
        u.lang = detectLanguage(cleanText);
        if (config.ttsRate) {
            u.rate = config.ttsRate;
        }
        if (config.ttsVoice && typeof synth.getVoices === "function") {
            const voice = synth.getVoices().find(v => v.name === config.ttsVoice);
            if (voice) {
                u.voice = voice;
            }
        }
        synth.cancel();
        synth.speak(u);
        return u;
    } catch {
        return null;
    }
}

/**
 * 清洗 HTML 并朗读答案文本
 */
export function speakAnswerText(
    expectedText: string,
    cardHtml: string,
    config: TtsConfig,
    synth?: SpeechSynthesis,
    UtteranceClass?: any,
): SpeechSynthesisUtterance | null {
    if (!config.ttsEnabled) {
        return null;
    }
    const raw = expectedText || cardHtml || "";
    const text = sanitizeTextForSpeech(raw);
    if (!text) {
        return null;
    }
    return speakReviewText(text, config, synth, UtteranceClass);
}

/**
 * 安全销毁 AudioContext
 */
export function closeReviewAudio(ctx: AudioContext | null): void {
    if (!ctx) return;
    try {
        if (ctx.state !== "closed" && typeof ctx.close === "function") {
            void ctx.close();
        }
    } catch {
        // 旁路
    }
}

/**
 * 判定听写模式下是否应当自动朗读答案
 */
export function shouldAutoSpeakDictation(
    typingEnabled: boolean,
    dictationEnabled: boolean,
    expectedText: string
): boolean {
    return Boolean(typingEnabled && dictationEnabled && expectedText?.trim());
}

// ============================================================================
// 分面高级 TTS（3.9 · WO-13 轨 C）
//
// 为什么单独一段：复习卡片的正面/背面/各字段对语速、音高、音色诉求不同，
// 而「朗读」还必须是一个可停止、可销毁、绝不自动播放的会话对象，
// 否则切卡/卸载后会残留后台朗读（浏览器 speechSynthesis 是全局单例）。
// 上面既有的 speakReviewText / speakAnswerText 保持原样，老调用点不受影响。
// 本段零 siyuan 依赖：所有内核能力通过 deps 注入，便于 happy-dom 单测。
// ============================================================================

/** 一层分面 TTS 配置：字段全部可选，非法值在 normalize 时夹紧或回落到上一层/默认 */
export interface TtsFacetConfig {
    language?: string;
    voiceName?: string;
    rate?: number;
    pitch?: number;
    volume?: number;
}

/** 卡面：正面 / 背面 */
export type TtsFacetSide = "front" | "back";

/** 分面档案：按字段覆盖 > 按卡面覆盖 > 兜底 */
export interface TtsFacetProfile {
    fields?: Record<string, TtsFacetConfig>;
    sides?: Partial<Record<TtsFacetSide, TtsFacetConfig>>;
    fallback?: TtsFacetConfig;
}

/** 解析后的完整参数：没有缺省项，可直接落到 utterance 上 */
export interface ResolvedTtsFacet {
    language: string;
    rate: number;
    pitch: number;
    volume: number;
    voiceName?: string;
    fieldKey?: string;
    side?: TtsFacetSide;
}

/** 降级码：调用方据此上报/埋点，绝不静默吞掉失败 */
export type TtsDegradeCode =
    | "no-synthesis"
    | "empty-text"
    | "auto-blocked"
    | "disposed"
    | "speak-failed"
    | "no-voice";

export interface TtsDegradeInfo {
    code: TtsDegradeCode;
    message: string;
    fieldKey?: string;
    side?: TtsFacetSide;
}

export interface TtsSession {
    speak(input: { text: string; fieldKey?: string; side?: TtsFacetSide; trigger?: "user" | "auto" }): boolean;
    stop(reason?: string): void;
    onCardChange(cardID?: string | null): void;
    dispose(): void;
    readonly speaking: boolean;
    readonly current: { fieldKey?: string; side?: TtsFacetSide; text?: string } | null;
    readonly disposed: boolean;
}

/** createTtsSession 的注入依赖（结构与主执行员的调用契约一致） */
export interface TtsSessionDeps {
    profile?: TtsFacetProfile;
    synth?: SpeechSynthesis;
    UtteranceClass?: any;
    onDegrade?: (info: TtsDegradeInfo) => void;
    /** 默认 false：非用户手势一律不发声 */
    allowAutomatic?: boolean;
    sanitize?: (text: string) => string;
}

/** 语言缺省值：交给 detectLanguage 在朗读前判定 */
const AUTO_TTS_LANGUAGE = "auto";
const DEFAULT_TTS_RATE = 1;
const DEFAULT_TTS_PITCH = 1;
const DEFAULT_TTS_VOLUME = 1;

/** 降级文案：给 UI 直接展示，避免调用方各写一套 */
const TTS_DEGRADE_MESSAGES: Record<TtsDegradeCode, string> = {
    "no-synthesis": "当前环境没有可用的语音合成引擎，已跳过朗读",
    "empty-text": "清洗后没有可朗读的文本，已跳过朗读",
    "auto-blocked": "非用户手势触发的朗读被拦截（默认不自动播放）",
    disposed: "朗读会话已销毁，忽略后续朗读请求",
    "speak-failed": "语音合成调用失败，已安全降级",
    "no-voice": "未匹配到指定音色/语言，改用系统默认音色",
};

/**
 * 数值夹紧：只接受有限数字或数字字符串，其余（NaN/Infinity/布尔/对象/空串）返回 null 交给上层回落。
 * 为什么要 parse 字符串：pluginData/模板 JSON 里的数值经常是字符串，直接 Number.isFinite 会误判为非法。
 */
function clampNumberValue(value: unknown, min: number, max: number): number | null {
    let n: number;
    if (typeof value === "number") {
        n = value;
    } else if (typeof value === "string" && value.trim()) {
        n = Number(value.trim());
    } else {
        return null;
    }
    if (!Number.isFinite(n)) return null;
    return Math.min(max, Math.max(min, n));
}

/** 语言/音色名归一：去空白，空串视为未提供（避免 " " 覆盖掉真正有效的上一层配置） */
function normalizeNameValue(raw: unknown): string | undefined {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    return trimmed ? trimmed : undefined;
}

/** BCP-47 风格标签归一：小写 + 下划线转连字符，便于 "ja_JP" 与 "ja-JP" 互认 */
function normalizeLangTag(raw: unknown): string {
    return typeof raw === "string" ? raw.trim().toLowerCase().replace(/_/g, "-") : "";
}

/**
 * 归一化一层分面配置：clamp + 校验，非法值回落 base，再回落默认。
 * rate/pitch/volume 始终产出有限数字（缺省 1/1/1），language/voiceName 只在有效时才出现。
 */
export function normalizeTtsFacetConfig(
    raw: TtsFacetConfig | null | undefined,
    base?: TtsFacetConfig,
): TtsFacetConfig {
    const src: TtsFacetConfig = raw && typeof raw === "object" ? raw : {};
    const inherited: TtsFacetConfig = base && typeof base === "object" ? base : {};

    const language = normalizeNameValue(src.language) ?? normalizeNameValue(inherited.language);
    const voiceName = normalizeNameValue(src.voiceName) ?? normalizeNameValue(inherited.voiceName);
    const rate = clampNumberValue(src.rate, 0.5, 2)
        ?? clampNumberValue(inherited.rate, 0.5, 2)
        ?? DEFAULT_TTS_RATE;
    const pitch = clampNumberValue(src.pitch, 0, 2)
        ?? clampNumberValue(inherited.pitch, 0, 2)
        ?? DEFAULT_TTS_PITCH;
    const volume = clampNumberValue(src.volume, 0, 1)
        ?? clampNumberValue(inherited.volume, 0, 1)
        ?? DEFAULT_TTS_VOLUME;

    const normalized: TtsFacetConfig = { rate, pitch, volume };
    if (language) normalized.language = language;
    if (voiceName) normalized.voiceName = voiceName;
    return normalized;
}

/**
 * 解析分面档案：字段 > 卡面 > fallback > 默认。
 * 逐层用上一层做 base，因此上层没写的键会自然继承，不会被「默认 1」冲掉。
 */
export function resolveTtsFacet(
    profile: TtsFacetProfile | null | undefined,
    fieldKey?: string,
    side?: TtsFacetSide,
): ResolvedTtsFacet {
    const p: TtsFacetProfile = profile && typeof profile === "object" ? profile : {};

    let accumulated: TtsFacetConfig = {};
    accumulated = normalizeTtsFacetConfig(p.fallback, accumulated);
    if (side) {
        accumulated = normalizeTtsFacetConfig(p.sides ? p.sides[side] : undefined, accumulated);
    }
    if (fieldKey) {
        accumulated = normalizeTtsFacetConfig(p.fields ? p.fields[fieldKey] : undefined, accumulated);
    }

    const resolved: ResolvedTtsFacet = {
        language: accumulated.language || AUTO_TTS_LANGUAGE,
        rate: accumulated.rate ?? DEFAULT_TTS_RATE,
        pitch: accumulated.pitch ?? DEFAULT_TTS_PITCH,
        volume: accumulated.volume ?? DEFAULT_TTS_VOLUME,
    };
    if (accumulated.voiceName) resolved.voiceName = accumulated.voiceName;
    if (fieldKey) resolved.fieldKey = fieldKey;
    if (side) resolved.side = side;
    return resolved;
}

/**
 * 选音色：voiceName 精确匹配优先（再退一步忽略大小写），随后按语言前缀匹配，最后 null。
 * 返回原始 voice 对象（而不是拷贝），因为 utterance.voice 必须拿到真实内核对象。
 */
export function pickVoiceForLanguage(
    voices: readonly { name?: string; lang?: string }[] | null | undefined,
    language: string,
    voiceName?: string,
): { name?: string; lang?: string } | null {
    const list = Array.isArray(voices) ? voices.filter(v => v && typeof v === "object") : [];
    if (list.length === 0) return null;

    const wantedName = normalizeNameValue(voiceName);
    if (wantedName) {
        const exact = list.find(v => v.name === wantedName);
        if (exact) return exact;
        const lowered = wantedName.toLowerCase();
        const insensitive = list.find(v => typeof v.name === "string" && v.name.toLowerCase() === lowered);
        if (insensitive) return insensitive;
    }

    const langTag = normalizeLangTag(language);
    if (!langTag || langTag === AUTO_TTS_LANGUAGE) return null;

    const exactLang = list.find(v => normalizeLangTag(v.lang) === langTag);
    if (exactLang) return exactLang;

    // 前缀匹配：用 "base-" 而不是裸 base，避免 "en" 命中 "english" 之类的怪标签
    const base = langTag.split("-")[0];
    const prefixed = list.find(v => {
        const tag = normalizeLangTag(v.lang);
        return tag === base || tag.startsWith(`${base}-`);
    });
    return prefixed ?? null;
}

/**
 * 创建一次朗读会话（不自动播放 / 可停止 / 可销毁 / 内核异常不冒泡）。
 * 所有内核能力由 deps 注入：单测用假 synth，生产由调用方传 window.speechSynthesis。
 */
export function createTtsSession(deps: TtsSessionDeps = {}): TtsSession {
    const options: TtsSessionDeps = deps && typeof deps === "object" ? deps : {};
    const allowAutomatic = options.allowAutomatic === true;
    const sanitize = typeof options.sanitize === "function" ? options.sanitize : sanitizeTextForSpeech;
    const onDegrade = typeof options.onDegrade === "function" ? options.onDegrade : undefined;
    // 注入优先；只有完全没注入时才读全局，避免单测被真实 window.speechSynthesis 干扰
    const synth: SpeechSynthesis | undefined = options.synth !== undefined
        ? options.synth
        : (typeof window !== "undefined" ? window.speechSynthesis : undefined);
    const UtteranceClass: any = options.UtteranceClass !== undefined
        ? options.UtteranceClass
        : (typeof SpeechSynthesisUtterance !== "undefined" ? SpeechSynthesisUtterance : undefined);

    let disposed = false;
    let speaking = false;
    let current: { fieldKey?: string; side?: TtsFacetSide; text?: string } | null = null;
    let currentUtterance: any = null;
    let cardTracked = false;
    let currentCardID: string | null = null;

    function degrade(code: TtsDegradeCode, extra?: { fieldKey?: string; side?: TtsFacetSide }): void {
        if (!onDegrade) return;
        const info: TtsDegradeInfo = { code, message: TTS_DEGRADE_MESSAGES[code] };
        if (extra && extra.fieldKey) info.fieldKey = extra.fieldKey;
        if (extra && extra.side) info.side = extra.side;
        try {
            onDegrade(info);
        } catch {
            // 观察者自己抛错不能影响朗读主流程
        }
    }

    /** 清空当前朗读状态，并摘掉旧 utterance 的回调，防止旧内核事件回来误清新朗读 */
    function clearCurrent(): void {
        const stale = currentUtterance;
        currentUtterance = null;
        speaking = false;
        current = null;
        if (stale && typeof stale === "object") {
            try {
                stale.onend = null;
                stale.onerror = null;
            } catch {
                // 某些内核的 utterance 属性只读，忽略
            }
        }
    }

    function readSynthVoices(): readonly { name?: string; lang?: string }[] {
        if (!synth || typeof synth.getVoices !== "function") return [];
        try {
            const list = synth.getVoices();
            return Array.isArray(list) ? list : [];
        } catch {
            return [];
        }
    }

    /** 真正的停止：只有确实在朗读时才 cancel，保证 stop()/dispose() 反复调用无多余副作用 */
    function stopCurrent(): void {
        if (!speaking && !currentUtterance && !current) return;
        try {
            if (synth && typeof synth.cancel === "function") synth.cancel();
        } catch {
            // 停止失败不冒泡，状态照样清空
        }
        clearCurrent();
    }

    function speak(input: {
        text: string;
        fieldKey?: string;
        side?: TtsFacetSide;
        trigger?: "user" | "auto";
    }): boolean {
        const request: {
            text: string;
            fieldKey?: string;
            side?: TtsFacetSide;
            trigger?: "user" | "auto";
        } = input && typeof input === "object" ? input : { text: "" };
        const fieldKey = typeof request.fieldKey === "string" && request.fieldKey ? request.fieldKey : undefined;
        const side: TtsFacetSide | undefined =
            request.side === "front" || request.side === "back" ? request.side : undefined;

        if (disposed) {
            degrade("disposed", { fieldKey, side });
            return false;
        }
        // 默认不自动播放：只有显式用户手势（trigger === "user"）才放行
        if (request.trigger !== "user" && !allowAutomatic) {
            degrade("auto-blocked", { fieldKey, side });
            return false;
        }

        let clean = "";
        try {
            clean = String(sanitize(String(request.text ?? "")) ?? "").trim();
        } catch {
            degrade("speak-failed", { fieldKey, side });
            return false;
        }
        if (!clean) {
            degrade("empty-text", { fieldKey, side });
            return false;
        }
        if (!synth || typeof synth.speak !== "function" || !UtteranceClass) {
            degrade("no-synthesis", { fieldKey, side });
            return false;
        }

        const facet = resolveTtsFacet(options.profile, fieldKey, side);
        const language = facet.language === AUTO_TTS_LANGUAGE ? detectLanguage(clean) : facet.language;
        const voice = pickVoiceForLanguage(readSynthVoices(), language, facet.voiceName);
        if (!voice) {
            // 匹配不到不是错误：仍用系统默认音色朗读，但必须如实上报
            degrade("no-voice", { fieldKey, side });
        }

        // 先 cancel 上一次，避免新朗读叠在旧朗读上（speechSynthesis 会排队而非替换）
        try {
            if (typeof synth.cancel === "function") synth.cancel();
        } catch {
            clearCurrent();
            degrade("speak-failed", { fieldKey, side });
            return false;
        }
        clearCurrent();

        try {
            const utterance = new UtteranceClass(clean);
            utterance.lang = language;
            utterance.rate = facet.rate;
            utterance.pitch = facet.pitch;
            utterance.volume = facet.volume;
            if (voice) utterance.voice = voice;
            try {
                utterance.onend = () => {
                    if (currentUtterance === utterance) clearCurrent();
                };
                utterance.onerror = () => {
                    if (currentUtterance === utterance) clearCurrent();
                };
            } catch {
                // 只读实现不影响朗读
            }

            const nextCurrent: { fieldKey?: string; side?: TtsFacetSide; text?: string } = { text: clean };
            if (fieldKey) nextCurrent.fieldKey = fieldKey;
            if (side) nextCurrent.side = side;
            currentUtterance = utterance;
            speaking = true;
            current = nextCurrent;

            synth.speak(utterance);
            return true;
        } catch {
            clearCurrent();
            degrade("speak-failed", { fieldKey, side });
            return false;
        }
    }

    function stop(_reason?: string): void {
        stopCurrent();
    }

    /** 切卡即停：首次调用只登记卡片，之后换卡才打断（首卡不该被误判为切卡） */
    function onCardChange(cardID?: string | null): void {
        const nextID = typeof cardID === "string" && cardID ? cardID : null;
        if (!cardTracked) {
            cardTracked = true;
            currentCardID = nextID;
            return;
        }
        if (nextID === currentCardID) return;
        currentCardID = nextID;
        stopCurrent();
    }

    function dispose(): void {
        if (disposed) return;
        disposed = true;
        stopCurrent();
    }

    return {
        speak,
        stop,
        onCardChange,
        dispose,
        get speaking(): boolean {
            return speaking;
        },
        get current(): { fieldKey?: string; side?: TtsFacetSide; text?: string } | null {
            return current ? { ...current } : null;
        },
        get disposed(): boolean {
            return disposed;
        },
    };
}
