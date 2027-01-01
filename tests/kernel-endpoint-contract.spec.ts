import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

// T-W4-07 PR4：把插件对内核端点的假设钉在官方契约快照上。
// 契约来源：siyuan master（kernel 3.9.0，tag v3.9.0）kernel/apicontract/schema.json；
// 本仓 tests/fixtures/siyuan-api-contract.json 是根仓共享契约
// rules/kernel-endpoint-contract.json（xiaolv-kernel-endpoint-contract/v1）的封条快照。
// 共享契约读取优先级：XIAOLV_KERNEL_CONTRACT_FILE > monorepo 根仓相对路径 > 仓内快照。
// 找到根仓 scripts/api-contract-probe.mjs 时直接复用根仓导出函数；独立 CI 无根仓
// checkout 时回退到 scripts/kernel-contract-probe.cjs 的同口径纯函数副本。
// 边界声明：本门禁只保证"与上游契约快照一致"，不保证与用户运行时内核一致；
// 本仓闪卡 V2 端点契约继续由 tests/v42-wave2-siyuan39-v2-contract.spec.ts 等既有用例守护。

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_PATH = path.join(ROOT, "tests/fixtures/siyuan-api-contract.json");
const localProbe = require("../scripts/kernel-contract-probe.cjs");
const fixture = localProbe.loadKernelEndpointContract(FIXTURE_PATH);

const ready = (async () => {
    const rootProbe = await importRootProbeIfAvailable();
    const probe = rootProbe || { ...localProbe, sourcePath: path.join(ROOT, "scripts/kernel-contract-probe.cjs") };
    const sharedPath = probe.resolveKernelContractPath({ root: ROOT, env: {} });
    const sharedContract = probe.loadKernelEndpointContract(sharedPath);
    return { sharedPath, probe, sharedContract };
})();

async function importRootProbeIfAvailable() {
    const monorepoContract = path.resolve(ROOT, "..", "rules", "kernel-endpoint-contract.json");
    if (!fs.existsSync(monorepoContract)) return null;
    const probePath = path.resolve(ROOT, "..", "scripts", "api-contract-probe.mjs");
    if (!fs.existsSync(probePath)) return null;
    try {
        const mod = await import(pathToFileURL(probePath).href);
        const required = [
            "loadKernelEndpointContract",
            "verifyKernelEndpointContract",
            "computeKernelContractSubsetSha256",
            "compareKernelContractWithSchema",
            "resolveKernelContractPath",
        ];
        if (required.every((name) => typeof mod[name] === "function")) {
            return { ...mod, sourcePath: probePath };
        }
    } catch {
        // 根仓探针不可用（例如依赖缺失）时回退到本地同口径副本，不阻断独立 CI。
    }
    return null;
}

function shapeToSchema(shape: any): any {
    if (!shape || typeof shape !== "object") return { type: "string" };
    if (shape.kind === "array") return { type: "array", items: shapeToSchema(shape.item || { kind: "object" }) };
    if (shape.kind === "object") {
        const props: Record<string, any> = {};
        const fields = Array.isArray(shape.fields) && shape.fields.length > 0
            ? shape.fields
            : Object.keys(shape.props || {}).sort();
        for (const field of fields) {
            props[field] = shape.props && shape.props[field] ? shapeToSchema(shape.props[field]) : { type: "string" };
        }
        if (shape.itemKind === "freeformMap") return { type: "object", properties: props, additionalProperties: true };
        return { type: "object", properties: props };
    }
    if (shape.enum) return { type: "string", enum: shape.enum };
    if (["string", "integer", "boolean", "null", "number"].includes(shape.kind)) return { type: shape.kind };
    return { type: "string" };
}

/** 由共享契约 fixture 合成"与 3.9 契约一致的"上游 kernel/apicontract/schema.json 形状。 */
function buildUpstreamSchemaFromContract(contract: any): any {
    const endpoints = contract.endpoints.map((entry: any) => {
        const requestProps: Record<string, any> = {};
        for (const [name, meta] of Object.entries(entry.request?.properties || {})) {
            requestProps[name] = { type: String((meta as any)?.type || "string").split("|")[0] || "string" };
        }
        const successProps: Record<string, any> = { code: { enum: [0] }, msg: { type: "string" } };
        for (const field of entry.response?.successTopFields || []) {
            if (field === "code" || field === "msg") continue;
            if (field === "data") {
                if (entry.response?.data) successProps.data = shapeToSchema(entry.response.data);
                continue;
            }
            const topShape = entry.response?.[`top:${field}`];
            successProps[field] = topShape ? shapeToSchema(topShape) : { type: "string" };
        }
        if (entry.response?.data && !successProps.data) successProps.data = shapeToSchema(entry.response.data);
        const anyOf = [
            {
                type: "object",
                required: Array.isArray(entry.response?.successRequired) ? entry.response.successRequired : [],
                properties: successProps,
            },
            { type: "object", properties: { code: { enum: [-1] }, msg: { type: "string" } } },
        ];
        return {
            path: entry.path,
            method: entry.method,
            body: entry.body,
            request: {
                type: "object",
                required: Array.isArray(entry.request?.required) ? entry.request.required : [],
                properties: requestProps,
            },
            response: { anyOf },
        };
    });
    return { $defs: {}, endpoints };
}

function successBranch(schema: any, endpointPath: string): any {
    const endpoint = schema.endpoints.find((entry: any) => entry.path === endpointPath);
    expect(endpoint, `missing endpoint ${endpointPath}`).toBeTruthy();
    const branch = endpoint.response.anyOf.find((item: any) => (item?.properties?.code?.enum || []).includes(0));
    expect(branch, `missing success branch ${endpointPath}`).toBeTruthy();
    return branch;
}

describe("T-W4-07 PR4 共享内核端点契约与 4.0 schema 字段级 diff", () => {
    it("shared kernel endpoint contract snapshot conforms to root schema and seal", async () => {
        const { probe, sharedContract, sharedPath } = await ready;

        expect(probe.verifyKernelEndpointContract(fixture).ok).toBe(true);
        expect(fixture.schema).toBe(localProbe.KERNEL_ENDPOINT_CONTRACT_SCHEMA);
        expect(fixture.source.repo).toBe("siyuan-note/siyuan");
        expect(fixture.source.kernelVersion).toBe("3.9.0");
        expect(fixture.source.retrievedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(fixture.promotedFrom.repo).toBe("siyuan-speed-switch");
        expect(fixture.promotedFrom.path).toBe("tests/fixtures/siyuan-api-contract.json");
        expect(fixture.endpoints.length).toBe(39);
        expect(fixture.nonKernel.length).toBe(4);
        expect(probe.computeKernelContractSubsetSha256(fixture.endpoints)).toBe(fixture.source.subsetSha256);

        // 根仓覆盖或 monorepo 相对路径读取到的共享契约必须与本地封条快照一致。
        expect(sharedPath).toBeTruthy();
        expect(sharedContract.schema).toBe(localProbe.KERNEL_ENDPOINT_CONTRACT_SCHEMA);
        expect(probe.computeKernelContractSubsetSha256(sharedContract.endpoints)).toBe(sharedContract.source.subsetSha256);
        expect(sharedContract.source.subsetSha256).toBe(fixture.source.subsetSha256);
        expect(sharedContract.endpoints).toEqual(fixture.endpoints);
        expect(sharedContract.nonKernel).toEqual(fixture.nonKernel);

        // 防手改负向：篡改 endpoint 字段后封条校验失败
        const tampered = structuredClone(fixture);
        tampered.endpoints[0].method = "GET";
        const verdict = probe.verifyKernelEndpointContract(tampered);
        expect(verdict.ok).toBe(false);
        expect(verdict.issues.some((issue: string) => /fixture 被手改过/.test(issue))).toBe(true);
        expect(() => probe.loadKernelEndpointContract(path.join(ROOT, "does-not-exist.json")))
            .toThrow(/ENOENT|no such file/i);
    });

    it("XIAOLV_KERNEL_CONTRACT_FILE override and local relative fallback resolve reproducibly", () => {
        expect(localProbe.resolveKernelContractPath({
            root: ROOT,
            env: { XIAOLV_KERNEL_CONTRACT_FILE: FIXTURE_PATH },
        })).toBe(FIXTURE_PATH);

        expect(() => localProbe.resolveKernelContractPath({
            root: ROOT,
            env: { XIAOLV_KERNEL_CONTRACT_FILE: path.join(ROOT, "missing-kernel-contract.json") },
        })).toThrow(/XIAOLV_KERNEL_CONTRACT_FILE/);

        // 禁用根仓相对路径候选时，仍应稳定回退到仓内封条快照。
        const fallback = localProbe.resolveKernelContractPath({
            root: ROOT,
            env: {},
            candidates: [FIXTURE_PATH],
        });
        expect(fs.existsSync(fallback)).toBe(true);
        expect(fallback).toBe(FIXTURE_PATH);
        expect(localProbe.loadKernelEndpointContract(fallback).source.subsetSha256)
            .toBe(fixture.source.subsetSha256);
    });

    it("shared contract matches synthetic 3.9 upstream schema on all 39 endpoints", async () => {
        const { probe, sharedContract } = await ready;
        const schema = buildUpstreamSchemaFromContract(sharedContract);
        const report = probe.compareKernelContractWithSchema(sharedContract, schema);
        expect(report.ok).toBe(true);
        expect(report.diffs).toEqual([]);
        expect(report.schema).toBe("xiaolv-kernel-contract-schema-diff/v1");
        expect(report.mode).toBe("kernel-contract-schema-diff");
        expect(report.contract.endpoints).toBe(39);
        expect(report.contract.kernelVersion).toBe("3.9.0");
        expect(report.contract.subsetSha256).toBe(sharedContract.source.subsetSha256);
        expect(report.upstream.endpointCount).toBe(39);
        expect(report.summary.contractEndpoints).toBe(39);
        expect(report.summary.comparedEndpoints).toBe(39);
        expect(report.summary.diffCount).toBe(0);
        expect(report.summary.byKind).toEqual({});
        expect(report.summary.upstreamOnlyEndpoints).toBe(0);
        expect(report.upstreamOnly).toEqual([]);
    });

    it("4.0 schema field-level diff catches endpoint/method/body/required/request-field/response-kind/response-field", async () => {
        const { probe, sharedContract } = await ready;
        const schema = buildUpstreamSchemaFromContract(sharedContract);

        // 1) missing-endpoint
        const missing = structuredClone(schema);
        missing.endpoints = missing.endpoints.filter((entry: any) => entry.path !== "/api/system/getConf");
        const missingReport = probe.compareKernelContractWithSchema(sharedContract, missing);
        expect(missingReport.ok).toBe(false);
        expect(missingReport.diffs.some((diff: any) => diff.kind === "missing-endpoint" && diff.path === "/api/system/getConf")).toBe(true);
        expect(missingReport.summary.comparedEndpoints).toBe(38);

        // 2) method / body
        const muted = structuredClone(schema);
        muted.endpoints.find((entry: any) => entry.path === "/api/notebook/lsNotebooks").method = "GET";
        muted.endpoints.find((entry: any) => entry.path === "/api/filetree/listDocsByPath").body = "none";

        // 3) required + request-field
        const sqlEndpoint = muted.endpoints.find((entry: any) => entry.path === "/api/query/sql");
        sqlEndpoint.request.required = ["mode"];
        delete sqlEndpoint.request.properties.mode;
        delete sqlEndpoint.request.properties.stmt;

        // 4) response top field
        delete successBranch(muted, "/api/query/sql").properties.truncated;

        // 5) response-kind（object → string）
        successBranch(muted, "/api/filetree/getDoc").properties.data = { type: "string" };

        // 6) response-field scope=data（object data 丢字段）
        delete successBranch(muted, "/api/filetree/listDocsByPath").properties.data.properties.files;

        // 7) response-field scope=data[]（array item 丢字段）
        delete successBranch(muted, "/api/storage/getRecentDocs").properties.data.items.properties.title;

        // 8) 4.0 新增未使用端点只计入 upstreamOnly，不算 diff（单独构造仅多端点的上游 schema）
        const extraEndpoint = {
            path: "/api/siyuan40/newEndpoint",
            method: "POST",
            body: "json",
            request: { type: "object", required: [], properties: {} },
            response: { anyOf: [{ type: "object", properties: { code: { enum: [0] }, msg: { type: "string" }, data: { type: "object" } } }] },
        };
        const extraOnly = structuredClone(schema);
        extraOnly.endpoints.push(extraEndpoint);
        const extraOnlyReport = probe.compareKernelContractWithSchema(sharedContract, extraOnly);
        expect(extraOnlyReport.ok).toBe(true);
        expect(extraOnlyReport.diffs).toEqual([]);
        expect(extraOnlyReport.summary.diffCount).toBe(0);
        expect(extraOnlyReport.upstreamOnly).toEqual(["/api/siyuan40/newEndpoint"]);
        expect(extraOnlyReport.summary.upstreamOnlyEndpoints).toBe(1);

        muted.endpoints.push(extraEndpoint);

        const bad = probe.compareKernelContractWithSchema(sharedContract, muted);
        expect(bad.ok).toBe(false);
        const hasDiff = (kind: string, pathValue: string, field?: string, extra: Record<string, unknown> = {}) => bad.diffs.some((diff: any) =>
            diff.kind === kind && diff.path === pathValue && (!field || diff.field === field)
            && Object.entries(extra).every(([key, value]) => diff[key] === value));
        expect(hasDiff("method", "/api/notebook/lsNotebooks", "method")).toBe(true);
        expect(hasDiff("body", "/api/filetree/listDocsByPath", "body")).toBe(true);
        expect(hasDiff("required", "/api/query/sql", "mode", { expected: "optional", actual: "required" })).toBe(true);
        expect(hasDiff("required", "/api/query/sql", "stmt", { expected: "required", actual: "optional" })).toBe(true);
        expect(hasDiff("request-field", "/api/query/sql", "mode")).toBe(true);
        expect(hasDiff("request-field", "/api/query/sql", "stmt")).toBe(true);
        expect(hasDiff("response-field", "/api/query/sql", "truncated", { scope: "top" })).toBe(true);
        expect(hasDiff("response-kind", "/api/filetree/getDoc", "data", { expected: "object", actual: "string" })).toBe(true);
        expect(hasDiff("response-field", "/api/filetree/listDocsByPath", "files", { scope: "data" })).toBe(true);
        expect(hasDiff("response-field", "/api/storage/getRecentDocs", "title", { scope: "data[]" })).toBe(true);
        expect(bad.upstreamOnly).toEqual(["/api/siyuan40/newEndpoint"]);
        expect(bad.summary.upstreamOnlyEndpoints).toBe(1);
        expect(bad.summary.byKind.method).toBeGreaterThanOrEqual(1);
        expect(bad.summary.byKind.body).toBeGreaterThanOrEqual(1);
        expect(bad.summary.byKind.required).toBeGreaterThanOrEqual(2);
        expect(bad.summary.byKind["request-field"]).toBeGreaterThanOrEqual(2);
        expect(bad.summary.byKind["response-kind"]).toBeGreaterThanOrEqual(1);
        expect(bad.summary.byKind["response-field"]).toBeGreaterThanOrEqual(3);
    });
});
