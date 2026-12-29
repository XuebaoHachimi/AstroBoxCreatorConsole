import { isTauriRuntime } from "../update/update-checker";
import { createRequestWithClient, editRequestWithClient } from "./submission-format";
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

export async function buildCreateSubmissionRequest(
    baseCatalogCommit?: string | null,
): Promise<SubmissionRequest> {
    return createRequestWithClient(await buildClientInfo(), baseCatalogCommit);
}

export async function buildEditSubmissionRequest(params: {
    originalId: string;
    baseEntryDigest: string;
    baseCatalogCommit: string;
}): Promise<SubmissionRequest> {
    return editRequestWithClient(await buildClientInfo(), params);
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
