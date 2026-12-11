import { describe, expect, it, vi } from "vitest";
import {
    GRAPH_DEFAULT_MAX_CARDS,
    GRAPH_DEFAULT_PER_HOP,
    GRAPH_HUB_DEGREE_LIMIT,
    GRAPH_MAX_HOPS,
    GraphDiffusionError,
    buildDiffusionReviewRequest,
    describeDiffusionPath,
    expandGraphDiffusion,
    type GraphDiffusionHit,
    type GraphEdge,
    type GraphNeighborLoader,
} from "@/core/graph-diffusion";

/** 用一张「节点 → 邻居数组」的静态图构造 loader */
function makeLoader(graph: Record<string, GraphEdge[]>): GraphNeighborLoader {
    return nodeID => graph[nodeID] ?? [];
}

/** 构造 n 个邻居，id 为 n01..n35，权重 = 序号（越大越相关） */
function manyNeighbors(count: number): GraphEdge[] {
    return Array.from({ length: count }, (_item, index) => {
        const no = String(index + 1).padStart(2, "0");
        return { id: `n${no}`, kind: "ref" as const, weight: index + 1 };
    });
}

describe("WO-12 知识图谱扩散复习", () => {
    it("常量与默认值：1–2 跳、默认 40 张 / 每层 20 / hub 阈值 30", async () => {
        expect(GRAPH_MAX_HOPS).toBe(2);
        expect(GRAPH_DEFAULT_MAX_CARDS).toBe(40);
        expect(GRAPH_DEFAULT_PER_HOP).toBe(20);
        expect(GRAPH_HUB_DEGREE_LIMIT).toBe(30);

        // 不传 options 时：hops 默认 = 2（能看到二跳），perHop 默认 = 20
        const twoHops = await expandGraphDiffusion([{ id: "seed" }], makeLoader({
            seed: [{ id: "a", kind: "ref", weight: 1 }],
            a: [{ id: "b", kind: "ref", weight: 1 }],
        }));
        expect(twoHops.hits.map(hit => [hit.nodeID, hit.hop])).toEqual([["a", 1], ["b", 2]]);
        expect(twoHops.stats.depthReached).toBe(2);

        const many = await expandGraphDiffusion([{ id: "seed" }], makeLoader({ seed: manyNeighbors(25) }));
        expect(many.hits).toHaveLength(GRAPH_DEFAULT_PER_HOP);
        expect(many.stats.truncated).toBe(true);
    });

    it("1 跳：种子直接邻居逐个命中，path / via / pathLabel 对齐", async () => {
        const loadNeighbors = makeLoader({
            "seed-1": [
                { id: "b2", kind: "ref", weight: 2 },
                { id: "b3", kind: "backlink", weight: 1 },
            ],
        });
        const result = await expandGraphDiffusion([{ id: "seed-1" }], loadNeighbors, { hops: 1 });

        expect(result.hits).toEqual([
            { nodeID: "b2", hop: 1, path: ["seed-1", "b2"], via: ["ref"], pathLabel: "seed-1 →(引用) b2" },
            { nodeID: "b3", hop: 1, path: ["seed-1", "b3"], via: ["backlink"], pathLabel: "seed-1 →(反链) b3" },
        ]);
        expect(result.stats).toEqual({
            seeds: 1,
            visited: 3,
            expanded: 1,
            depthReached: 1,
            truncated: false,
            hubPruned: [],
            perHopCount: [1, 2], // 长度 = hops + 1，index 0 是种子层
        });
    });

    it("2 跳：二跳节点带完整来源路径，loader 收到正确的 hop 参数", async () => {
        const loadNeighbors = vi.fn(makeLoader({
            "seed-1": [{ id: "n1", kind: "ref", weight: 1 }],
            n1: [{ id: "n2", kind: "backlink", weight: 1 }],
        }));
        const result = await expandGraphDiffusion([{ id: "seed-1" }], loadNeighbors, { hops: 2 });

        expect(result.hits).toEqual([
            { nodeID: "n1", hop: 1, path: ["seed-1", "n1"], via: ["ref"], pathLabel: "seed-1 →(引用) n1" },
            {
                nodeID: "n2",
                hop: 2,
                path: ["seed-1", "n1", "n2"],
                via: ["ref", "backlink"],
                pathLabel: "seed-1 →(引用) n1 →(反链) n2",
            },
        ]);
        expect(result.stats).toEqual({
            seeds: 1,
            visited: 3,
            expanded: 2,
            depthReached: 2,
            truncated: false,
            hubPruned: [],
            perHopCount: [1, 1, 1],
        });
        expect(loadNeighbors.mock.calls).toEqual([["seed-1", 1], ["n1", 2]]);
    });

    it("菱形图 A→B、A→C、B→D、C→D：D 只出现一次且取权重和更大的路径", async () => {
        const loadNeighbors = makeLoader({
            A: [
                { id: "B", kind: "backlink", weight: 2 },
                { id: "C", kind: "ref", weight: 1 },
            ],
            B: [{ id: "D", kind: "ref", weight: 5 }],
            C: [{ id: "D", kind: "backlink", weight: 1 }],
        });
        const result = await expandGraphDiffusion([{ id: "A" }], loadNeighbors, { hops: 2 });

        expect(result.hits.map(hit => [hit.nodeID, hit.hop])).toEqual([["B", 1], ["C", 1], ["D", 2]]);
        const diamond = result.hits.filter(hit => hit.nodeID === "D");
        expect(diamond).toHaveLength(1); // 同一 nodeID 只出现一次
        expect(diamond[0]).toEqual({
            nodeID: "D",
            hop: 2,
            path: ["A", "B", "D"], // 权重和 2 + 5 = 7 > 1 + 1 = 2
            via: ["backlink", "ref"],
            pathLabel: "A →(反链) B →(引用) D",
        });
        expect(result.stats.visited).toBe(4);
    });

    it("菱形图等权：权重和相同则取 path 字典序更小的那条", async () => {
        const loadNeighbors = makeLoader({
            A: [{ id: "B", kind: "ref" }, { id: "C", kind: "ref" }],
            B: [{ id: "D", kind: "ref" }],
            C: [{ id: "D", kind: "ref" }],
        });
        const result = await expandGraphDiffusion([{ id: "A" }], loadNeighbors, { hops: 2 });

        expect(result.hits.filter(hit => hit.nodeID === "D")).toEqual([{
            nodeID: "D",
            hop: 2,
            path: ["A", "B", "D"], // ["A","B","D"] < ["A","C","D"]
            via: ["ref", "ref"],
            pathLabel: "A →(引用) B →(引用) D",
        }]);
    });

    it("perHop 裁剪：每层只保留权重最大的前 N 个，其余置 truncated", async () => {
        const loadNeighbors = makeLoader({
            "seed-1": [
                { id: "n1", kind: "ref", weight: 1 },
                { id: "n2", kind: "ref", weight: 5 },
                { id: "n3", kind: "ref", weight: 3 },
                { id: "n4", kind: "ref", weight: 2 },
                { id: "n5", kind: "ref", weight: 4 },
            ],
        });
        const result = await expandGraphDiffusion([{ id: "seed-1" }], loadNeighbors, { hops: 1, perHop: 2 });

        expect(result.hits.map(hit => hit.nodeID)).toEqual(["n2", "n5"]);
        expect(result.stats.truncated).toBe(true);
        expect(result.stats.perHopCount).toEqual([1, 2]);
        expect(result.stats.visited).toBe(3);
    });

    it("maxCards 裁剪：总量上限生效，同权按 nodeID 升序取", async () => {
        const loadNeighbors = makeLoader({
            seed: [
                { id: "c", kind: "ref" },
                { id: "a", kind: "ref" },
                { id: "e", kind: "ref" },
                { id: "b", kind: "ref" },
                { id: "d", kind: "ref" },
            ],
        });
        const result = await expandGraphDiffusion([{ id: "seed" }], loadNeighbors, {
            hops: 1,
            perHop: 10,
            maxCards: 3,
        });

        expect(result.hits.map(hit => hit.nodeID)).toEqual(["a", "b", "c"]);
        expect(result.stats.truncated).toBe(true);
        expect(result.stats.perHopCount).toEqual([1, 3]);
    });

    it("hub 剪枝：35 个邻居只保留权重前 perHop 个，节点进 hubPruned", async () => {
        const loadNeighbors = vi.fn(makeLoader({ seed: manyNeighbors(35) }));
        const result = await expandGraphDiffusion([{ id: "seed" }], loadNeighbors, { hops: 1, perHop: 5 });

        expect(loadNeighbors).toHaveBeenCalledTimes(1); // 只展开种子，没有把整库拉进来
        expect(result.hits.map(hit => hit.nodeID)).toEqual(["n35", "n34", "n33", "n32", "n31"]);
        expect(result.stats.hubPruned).toEqual(["seed"]);
        expect(result.stats.truncated).toBe(true);
        expect(result.stats.perHopCount).toEqual([1, 5]);
        expect(result.stats.visited).toBe(6);
    });

    it("hub 阈值边界：正好 30 个邻居不触发剪枝", async () => {
        const result = await expandGraphDiffusion([{ id: "seed" }], makeLoader({ seed: manyNeighbors(30) }), {
            hops: 1,
            perHop: 50,
        });

        expect(result.hits).toHaveLength(30);
        expect(result.stats.hubPruned).toEqual([]);
        expect(result.stats.truncated).toBe(false);
        expect(result.stats.perHopCount).toEqual([1, 30]);
    });

    it("minEdgeWeight 过滤：低于阈值的边丢弃，缺省 weight 视为 1", async () => {
        const result = await expandGraphDiffusion([{ id: "seed" }], makeLoader({
            seed: [
                { id: "w1", kind: "ref", weight: 0.2 },
                { id: "w2", kind: "ref", weight: 0.6 },
                { id: "w3", kind: "ref" },
            ],
        }), { hops: 1, minEdgeWeight: 0.5 });

        expect(result.hits.map(hit => hit.nodeID)).toEqual(["w3", "w2"]);
        expect(result.hits.map(hit => hit.pathLabel)).toEqual([
            "seed →(引用) w3",
            "seed →(引用) w2",
        ]);
        expect(result.stats.truncated).toBe(false);
    });

    it("自环 / 空 id / 非字符串 id / 非对象条目一律忽略", async () => {
        const dirty = [
            { id: "seed", kind: "ref" }, // 自环
            { id: "", kind: "ref" },
            { id: "   ", kind: "ref" },
            { id: 42, kind: "ref" },
            null,
            "not-an-edge",
            { id: "ok", kind: "ref" },
        ] as unknown as GraphEdge[];
        const result = await expandGraphDiffusion([{ id: "seed" }], makeLoader({ seed: dirty }), { hops: 1 });

        expect(result.hits).toEqual([
            { nodeID: "ok", hop: 1, path: ["seed", "ok"], via: ["ref"], pathLabel: "seed →(引用) ok" },
        ]);
        expect(result.stats.visited).toBe(2);
    });

    it("loader 抛错：该节点视为无邻居，其它分支照常扩散", async () => {
        const loadNeighbors: GraphNeighborLoader = nodeID => {
            if (nodeID === "boom") throw new Error("kernel offline");
            const graph: Record<string, GraphEdge[]> = {
                seed: [{ id: "boom", kind: "ref" }, { id: "safe", kind: "ref" }],
                safe: [{ id: "leaf", kind: "ref" }],
            };
            return graph[nodeID] ?? [];
        };
        const result = await expandGraphDiffusion([{ id: "seed" }], loadNeighbors, { hops: 2 });

        expect(result.hits.map(hit => [hit.nodeID, hit.hop])).toEqual([["boom", 1], ["safe", 1], ["leaf", 2]]);
        expect(result.stats.expanded).toBe(3);
        expect(result.stats.depthReached).toBe(2);
    });

    it("hops: 3 / hops: 0 / hops: 1.5 抛 GraphDiffusionError 且 issues 指明 hops", async () => {
        const loadNeighbors = makeLoader({});
        for (const hops of [3, 0, 1.5, "2"]) {
            await expect(
                expandGraphDiffusion([{ id: "seed" }], loadNeighbors, { hops: hops as unknown as 1 }),
            ).rejects.toBeInstanceOf(GraphDiffusionError);
        }
        try {
            await expandGraphDiffusion([{ id: "seed" }], loadNeighbors, { hops: 3 as unknown as 1 });
            throw new Error("不应走到这里");
        } catch (error) {
            expect(error).toBeInstanceOf(GraphDiffusionError);
            const issues = (error as GraphDiffusionError).issues;
            expect(issues).toHaveLength(1);
            expect(issues[0]).toContain("hops 只允许 1 或 2");
        }
    });

    it("includeSeeds：种子以 hop 0 排在最前，path 只有自己一节、via 为空", async () => {
        const result = await expandGraphDiffusion(
            [
                { id: "seed-1", label: "种子", cardID: "card-seed" },
                { id: "seed-2", cardID: "card-2" },
            ],
            makeLoader({
                "seed-1": [{ id: "n1", kind: "backlink", weight: 1 }],
            }),
            { includeSeeds: true },
        );

        expect(result.hits).toEqual([
            {
                nodeID: "seed-1",
                cardID: "card-seed",
                hop: 0,
                path: ["seed-1"],
                via: [],
                pathLabel: "seed-1",
                label: "种子",
            },
            { nodeID: "seed-2", cardID: "card-2", hop: 0, path: ["seed-2"], via: [], pathLabel: "seed-2" },
            { nodeID: "n1", hop: 1, path: ["seed-1", "n1"], via: ["backlink"], pathLabel: "seed-1 →(反链) n1" },
        ]);
        expect(result.stats.perHopCount).toEqual([2, 1, 0]);
        expect(result.stats.depthReached).toBe(1);
    });

    it("includeSeeds 默认 false，且种子作为邻居不再重复入列", async () => {
        const result = await expandGraphDiffusion([{ id: "seed" }], makeLoader({
            seed: [{ id: "n1", kind: "ref" }],
            n1: [{ id: "seed", kind: "ref" }, { id: "n2", kind: "ref" }],
        }), { hops: 2 });

        expect(result.hits.map(hit => hit.nodeID)).toEqual(["n1", "n2"]);
        expect(result.hits.some(hit => hit.nodeID === "seed")).toBe(false);
        expect(result.stats.visited).toBe(3);
    });

    it("重复种子去重且保持首次出现顺序，每个种子只展开一次", async () => {
        const loadNeighbors = vi.fn(makeLoader({}));
        const result = await expandGraphDiffusion(
            [{ id: "s1" }, { id: "s2" }, { id: "s1" }, { id: "" }, { id: " s2 " }],
            loadNeighbors,
            { hops: 1, includeSeeds: true },
        );

        expect(result.hits.map(hit => hit.nodeID)).toEqual(["s1", "s2"]);
        expect(result.stats.seeds).toBe(2);
        expect(loadNeighbors).toHaveBeenCalledTimes(2);
        expect(result.stats.perHopCount).toEqual([2, 0]);
    });

    it("buildDiffusionReviewRequest：没有可用卡片时抛错，绝不给空复习请求", async () => {
        const result = await expandGraphDiffusion([{ id: "seed-1" }], makeLoader({
            "seed-1": [{ id: "b2", kind: "ref" }],
        }), { hops: 1 });

        expect(() => buildDiffusionReviewRequest(result, "native")).toThrow(GraphDiffusionError);
        expect(() => buildDiffusionReviewRequest(result, "native")).toThrow("扩散集合没有可用卡片");
        try {
            buildDiffusionReviewRequest(result, "workbench");
        } catch (error) {
            expect((error as GraphDiffusionError).issues.length).toBeGreaterThan(0);
        }
    });

    it("buildDiffusionReviewRequest：cardIDs 去重保序，blockIDs 覆盖全部命中", async () => {
        const result = await expandGraphDiffusion(
            [
                { id: "s1", cardID: "c1" },
                { id: "s2", cardID: "c1" },
                { id: "s3", cardID: "c2" },
            ],
            makeLoader({ s1: [{ id: "b1", kind: "ref" }] }),
            { hops: 1, includeSeeds: true },
        );

        expect(buildDiffusionReviewRequest(result, "workbench")).toEqual({
            mode: "workbench",
            cardIDs: ["c1", "c2"],
            blockIDs: ["s1", "s2", "s3", "b1"],
        });
        expect(buildDiffusionReviewRequest(result, "native")).toEqual({
            mode: "native",
            cardIDs: ["c1", "c2"],
            blockIDs: ["s1", "s2", "s3", "b1"],
        });
    });

    it("describeDiffusionPath 与 hit.pathLabel 完全一致，hop 0 只返回节点 id", async () => {
        const result = await expandGraphDiffusion(
            [{ id: "seed-1" }],
            makeLoader({
                "seed-1": [{ id: "n1", kind: "ref" }],
                n1: [{ id: "n2", kind: "backlink" }],
            }),
            { hops: 2, includeSeeds: true },
        );

        const seedHit = result.hits[0];
        expect(seedHit.hop).toBe(0);
        expect(describeDiffusionPath(seedHit)).toBe("seed-1");
        const twoHop = result.hits.find(hit => hit.hop === 2) as GraphDiffusionHit;
        expect(describeDiffusionPath(twoHop)).toBe("seed-1 →(引用) n1 →(反链) n2");
        for (const hit of result.hits) {
            expect(describeDiffusionPath(hit)).toBe(hit.pathLabel);
        }
    });

    it("确定性：同一输入两次扩展结果完全一致（含裁剪与 hub 剪枝）", async () => {
        const graph: Record<string, GraphEdge[]> = {
            seed: manyNeighbors(35),
            n35: [{ id: "deep", kind: "backlink", weight: 1 }],
        };
        const run = () => expandGraphDiffusion([{ id: "seed" }], makeLoader(graph), { hops: 2, perHop: 4 });

        const first = await run();
        const second = await run();
        expect(first).toEqual(second);
        expect(JSON.stringify(first)).toBe(JSON.stringify(second));
        expect(first.hits.map(hit => hit.nodeID)).toEqual(["n35", "n34", "n33", "n32", "deep"]);
        expect(first.stats.hubPruned).toEqual(["seed"]);
    });
});
