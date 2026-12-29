/**
 * Anki M2：导入预览（docs/39 §3 M2）。
 * 纯模块：包（M1 解析产物）+ 每模型映射计划（M2 映射）+ 字段清洗（M2 清洗）+ 指纹查重
 * → 可导入卡清单 + 损失报告 + 包内重复组 + 统计。
 * 原则：映射/清洗不可逆处全部进 losses；媒体引用缺文件如实标注；绝不静默丢弃。
 */
import type { AnkiPackage } from "./anki-package";
import { cleanAnkiField } from "./anki-clean";
import { cardFingerprint, findInPackageDuplicates } from "./anki-dedupe";
import { planForModel } from "./anki-map";
import { hasMarkedAnswer, validateQaDraft } from "./flashcard-quality";

export interface PreviewCard {
    guid: string;
    deckId: string;
    deckName?: string;
    modelName: string;
    question: string;
    answer: string;
    tags: string[];
    mediaRefs: string[];
    fingerprint: string;
    /** 完形填空卡（语法已剥壳，损失报告有对应记录） */
    cloze: boolean;
    /** 附加字段并入答案尾部的内容（模型第 3+ 字段） */
    extraAnswer: string;
    /** 反向卡标记（双面卡拆出的第 2 张） */
    isReversed?: boolean;
    /** 完形拆分序号 */
    clozeOrdinal?: number;
}

export interface PreviewLoss {
    guid: string;
    reason: string;
}

export interface ImportPreview {
    cards: PreviewCard[];
    losses: PreviewLoss[];
    /** 包内重复组（归一化问面相同）；M3 导入时可选择跳过后续张 */
    duplicates: { fingerprint: string; guids: string[] }[];
    stats: {
        models: number;
        notes: number;
        cards: number;
        importable: number;
        lost: number;
        duplicateGroups: number;
        mediaMissing: number;
    };
    /** 含完形填空语法的 note guid（语法已剥壳） */
    clozeGuids: string[];
}

export interface BuildImportPreviewOptions {
    /** 将包含多个完形序号（c1/c2/...）的单卡按序号拆分为多张独立挖空卡 */
    splitMultiCloze?: boolean;
    /** 将双面/正反模板卡拆分为正向卡 + 反向卡（默认 true） */
    splitReversed?: boolean;
}

export function buildImportPreview(pkg: AnkiPackage, options: BuildImportPreviewOptions = {}): ImportPreview {
    const cards: PreviewCard[] = [];
    const losses: PreviewLoss[] = [];
    const mediaSet = new Set(pkg.media);
    let mediaMissing = 0;
    const clozeGuids = new Set<string>();

    const modelsById = new Map(pkg.models.map((m) => [m.id, m]));
    const deckNameById = new Map((pkg.decks ?? []).map((d) => [d.id, d.name]));
    const cardsByGuid = new Map<string, typeof pkg.cards>();
    for (const card of pkg.cards) {
        const list = cardsByGuid.get(card.noteGuid) ?? [];
        list.push(card);
        cardsByGuid.set(card.noteGuid, list);
    }

    const pushClozeSplits = (
        note: AnkiPackage["notes"][number],
        model: AnkiPackage["models"][number],
        plan: ReturnType<typeof planForModel>,
        sameField: boolean,
        ordinals: number[],
        deckId: string,
        mediaRefs: string[],
        extraAnswer: string,
    ) => {
        let addedAny = false;
        for (const ord of ordinals) {
            const qOrd = cleanAnkiField(note.fields[plan.questionField] ?? "", { targetOrdinal: ord });
            const aOrd = sameField ? qOrd : cleanAnkiField(note.fields[plan.answerField] ?? "", { targetOrdinal: ord });
            const ordAnswer = sameField
                ? extraAnswer
                : [aOrd.text, extraAnswer].filter(Boolean).join("\n\n");
            if (!qOrd.text.trim() || (!hasMarkedAnswer(qOrd.text) && !hasMarkedAnswer(ordAnswer))) {
                losses.push({ guid: `${note.guid}:c${ord}`, reason: `完形 c${ord} 清洗后无有效挖空，已跳过` });
                continue;
            }
            if (ord === ordinals[0]) {
                losses.push(...qOrd.losses.map((reason) => ({ guid: note.guid, reason: `问面：${reason}` })));
                if (!sameField) {
                    losses.push(...aOrd.losses.map((reason) => ({ guid: note.guid, reason: `答面：${reason}` })));
                }
            }
            cards.push({
                guid: `${note.guid}:c${ord}`,
                deckId,
                deckName: deckNameById.get(deckId) ?? "",
                modelName: model.name,
                question: qOrd.text,
                answer: ordAnswer,
                tags: note.tags,
                mediaRefs,
                fingerprint: cardFingerprint(qOrd.text),
                cloze: true,
                extraAnswer,
                clozeOrdinal: ord,
            });
            addedAny = true;
        }
        if (addedAny) clozeGuids.add(note.guid);
    };

    for (const note of pkg.notes) {
        const noteCards = cardsByGuid.get(note.guid) ?? [];
        const generatedCardCount = noteCards.length;
        if (generatedCardCount === 0) {
            losses.push({ guid: note.guid, reason: "该笔记没有生成的 Anki 卡片，已跳过" });
            continue;
        }
        const model = modelsById.get(note.modelId);
        if (!model) {
            losses.push({ guid: note.guid, reason: `引用未知模型 ${note.modelId}（无法映射字段）` });
            continue;
        }
        const plan = planForModel(model);
        if (!plan.ok) {
            losses.push({ guid: note.guid, reason: plan.issue ?? "模型无法映射" });
            continue;
        }

        const cleanQ = cleanAnkiField(note.fields[plan.questionField] ?? "");
        const sameField = Boolean(plan.singleField) || plan.answerField === plan.questionField || plan.answerField < 0;
        const answerClean = sameField ? cleanQ : cleanAnkiField(note.fields[plan.answerField] ?? "");
        const isCloze = cleanQ.cloze || (!sameField && answerClean.cloze);
        const ordinals = [...new Set([...cleanQ.clozeOrdinals, ...(sameField ? [] : answerClean.clozeOrdinals)])];
        if (plan.singleField && !isCloze) {
            losses.push({ guid: note.guid, reason: "暂不支持单字段非完形卡" });
            continue;
        }

        let extraAnswer = "";
        for (const idx of plan.extraFields) {
            const extra = cleanAnkiField(note.fields[idx] ?? "");
            losses.push(...extra.losses.map((reason) => ({ guid: note.guid, reason: `附加字段「${model.fieldNames[idx]}」：${reason}` })));
            if (extra.text) extraAnswer += (extraAnswer ? "\n" : "") + `${model.fieldNames[idx]}：${extra.text}`;
        }
        const answer = sameField
            ? extraAnswer
            : [answerClean.text, extraAnswer].filter(Boolean).join("\n\n");

        const mediaRefs = [...new Set([...cleanQ.mediaRefs, ...(sameField ? [] : answerClean.mediaRefs)])];
        const deckId = noteCards[0]?.deckId ?? "";

        if (generatedCardCount > 1) {
            if (isCloze && ordinals.length >= 2) {
                for (const ref of mediaRefs) {
                    if (!mediaSet.has(ref)) {
                        mediaMissing += 1;
                        losses.push({ guid: note.guid, reason: `媒体缺失：包内无「${ref}」（导入后将以占位文本呈现）` });
                    }
                }
                pushClozeSplits(note, model, plan, sameField, ordinals, deckId, mediaRefs, extraAnswer);
                continue;
            }
            const looksReversedModel = !isCloze && !sameField && options.splitReversed !== false
                && generatedCardCount === 2 && model.templateNames.length <= 2;
            if (looksReversedModel) {
                losses.push(...cleanQ.losses.map((reason) => ({ guid: note.guid, reason: `问面：${reason}` })));
                losses.push(...answerClean.losses.map((reason) => ({ guid: note.guid, reason: `答面：${reason}` })));
                for (const ref of mediaRefs) {
                    if (!mediaSet.has(ref)) {
                        mediaMissing += 1;
                        losses.push({ guid: note.guid, reason: `媒体缺失：包内无「${ref}」（导入后将以占位文本呈现）` });
                    }
                }
                if (validateQaDraft(cleanQ.text, answer).length === 0) {
                    cards.push({
                        guid: note.guid,
                        deckId: noteCards[0]?.deckId ?? deckId,
                        deckName: deckNameById.get(noteCards[0]?.deckId ?? deckId) ?? "",
                        modelName: model.name,
                        question: cleanQ.text,
                        answer,
                        tags: note.tags,
                        mediaRefs,
                        fingerprint: cardFingerprint(cleanQ.text),
                        cloze: false,
                        extraAnswer,
                    });
                } else {
                    losses.push({ guid: note.guid, reason: "双面卡正向清洗后不完整，已跳过" });
                }
                const revAnswer = [cleanQ.text, extraAnswer].filter(Boolean).join("\n\n");
                if (validateQaDraft(answerClean.text, revAnswer).length === 0) {
                    const revDeckId = noteCards[1]?.deckId ?? deckId;
                    cards.push({
                        guid: `${note.guid}:rev`,
                        deckId: revDeckId,
                        deckName: deckNameById.get(revDeckId) ?? "",
                        modelName: `${model.name} (反向)`,
                        question: answerClean.text,
                        answer: revAnswer,
                        tags: note.tags,
                        mediaRefs,
                        fingerprint: cardFingerprint(answerClean.text),
                        cloze: false,
                        extraAnswer,
                        isReversed: true,
                    });
                } else {
                    losses.push({ guid: `${note.guid}:rev`, reason: "双面卡反向清洗后不完整，已跳过" });
                }
                continue;
            }
            losses.push({ guid: note.guid, reason: `该笔记生成了 ${generatedCardCount} 张 Anki 卡（不同模板或完形序号）；当前无法忠实拆分，已跳过` });
            continue;
        }

        losses.push(...cleanQ.losses.map((reason) => ({ guid: note.guid, reason: `问面：${reason}` })));
        if (!sameField) {
            losses.push(...answerClean.losses.map((reason) => ({ guid: note.guid, reason: `答面：${reason}` })));
        }

        // 媒体核对：引用了包里不存在的文件 → 损失（卡保留但标注）
        for (const ref of mediaRefs) {
            if (!mediaSet.has(ref)) {
                mediaMissing += 1;
                losses.push({ guid: note.guid, reason: `媒体缺失：包内无「${ref}」（导入后将以占位文本呈现）` });
            }
        }

        if (!cleanQ.text.trim()) {
            losses.push({ guid: note.guid, reason: "清洗后问面为空（无法成卡）" });
            continue;
        }
        if (isCloze) {
            if (!hasMarkedAnswer(cleanQ.text) && !hasMarkedAnswer(answer)) {
                losses.push({ guid: note.guid, reason: "完形填空没有可遮挡的非空答案（无法成卡）" });
                continue;
            }
            if (ordinals.length > 1) {
                if (options.splitMultiCloze) {
                    pushClozeSplits(note, model, plan, sameField, ordinals, deckId, mediaRefs, extraAnswer);
                    continue;
                }
                losses.push({ guid: note.guid, reason: `多个完形删除序号 ${ordinals.join(", ")} 无法忠实拆分，已跳过` });
                continue;
            }
            if (extraAnswer || (answer && (sameField || !answerClean.cloze))) {
                losses.push({ guid: note.guid, reason: "完形卡的背面字段将与挖空答案一起隐藏" });
            }
            clozeGuids.add(note.guid);
        } else {
            const issues = validateQaDraft(cleanQ.text, answer);
            if (issues.length > 0) {
                losses.push({ guid: note.guid, reason: issues.includes("empty-answer") ? "清洗后答面为空（无法成卡）" : "问答包含保留的挖空标记（无法安全序列化）" });
                continue;
            }
        }

        cards.push({
            guid: note.guid,
            deckId,
            deckName: deckNameById.get(deckId) ?? "",
            modelName: model.name,
            question: cleanQ.text,
            answer,
            tags: note.tags,
            mediaRefs,
            fingerprint: cardFingerprint(cleanQ.text),
            cloze: isCloze,
            extraAnswer,
        });
    }

    const duplicates = findInPackageDuplicates(cards.map((c) => ({ guid: c.guid, question: c.question })));

    return {
        cards,
        losses,
        duplicates,
        clozeGuids: [...clozeGuids],
        stats: {
            models: pkg.models.length,
            notes: pkg.notes.length,
            cards: pkg.cards.length,
            importable: cards.length,
            lost: losses.length,
            duplicateGroups: duplicates.length,
            mediaMissing,
        },
    };
}
