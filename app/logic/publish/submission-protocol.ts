import { isTauriRuntime } from "../update/update-checker";
import {
    CATALOG_CSV_COLUMNS,
    normalizeCatalogEntryForCsv,
    type CatalogEntry,
} from "./catalog-format";
export { buildSubmissionCsv, parseSubmissionCsv } from "./catalog-format";
import type { SubmissionClientInfo, SubmissionRequest } from "./submission-format";
export * from "./submission-format";

/**
 * 采集当前客户端信息（CC 版本 + build.rs 注入的构建元信息）。
 * 非 Tauri 运行时（纯浏览器 dev）拿不到，返回 null。
 */
export async function buildClientInfo(): Promise<SubmissionClientInfo | null> {
    if (!isTauriRuntime()) return null;
    const [{ invoke }, { getVersion }] = await Promise.all([
        import("@tauri-apps/api/core"),
        import("@tauri-apps/api/app"),
    ]);
    const [version, info] = await Promise.all([
        getVersion(),
        invoke<{
            version: string;
            git_commit_hash: string;
            build_time: string;
            build_user: string;
        }>("app_build_info"),
    ]);
    return {
        version: version || info.version || "unknown",
        git_commit_hash: info.git_commit_hash || "unknown",
        build_time: info.build_time || "unknown",
        build_user: info.build_user || "unknown",
    };
}

export async function canonicalCatalogEntryDigest(
    entry: CatalogEntry,
): Promise<string> {
    const normalized = normalizeCatalogEntryForCsv(entry);
    const row = CATALOG_CSV_COLUMNS.map((column) => normalized[column]).join(",");
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new Error("当前环境不支持 SHA-256，无法生成目录行摘要。");
    const bytes = new TextEncoder().encode(row);
    const digest = await subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
}

export async function buildCreateSubmissionRequest(
    baseCatalogCommit?: string | null,
): Promise<SubmissionRequest> {
    return {
        schema_version: 1,
        mode: "create",
        original_id: null,
        base_entry_digest: null,
        base_catalog_commit: baseCatalogCommit ?? null,
        client: await buildClientInfo(),
    };
}

export async function buildEditSubmissionRequest(params: {
    originalId: string;
    baseEntryDigest: string;
    baseCatalogCommit: string;
}): Promise<SubmissionRequest> {
    return {
        schema_version: 1,
        mode: "edit",
        original_id: params.originalId,
        base_entry_digest: params.baseEntryDigest,
        base_catalog_commit: params.baseCatalogCommit,
        client: await buildClientInfo(),
    };
}

export async function buildDeleteSubmissionRequest(params: {
    originalId: string;
    baseEntryDigest: string;
    baseCatalogCommit: string;
}): Promise<SubmissionRequest> {
    return {
        schema_version: 1,
        mode: "delete",
        original_id: params.originalId,
        base_entry_digest: params.baseEntryDigest,
        base_catalog_commit: params.baseCatalogCommit,
        client: await buildClientInfo(),
    };
}
