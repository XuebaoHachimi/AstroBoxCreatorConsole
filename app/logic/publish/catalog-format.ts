import type { RepoInfo } from "./github-actions";

export interface CatalogEntry {
    id: string;
    name: string;
    restype: string;
    repo_owner: string;
    repo_name: string;
    repo_commit_hash: string;
    icon: string;
    cover: string;
    tags: string;
    device_vendors: string;
    devices: string;
    paid_type: string;
}

export type CatalogWriteIntent =
    | { mode: "create" }
    | { mode: "edit"; originalId: string };

export interface CatalogUpdateRequest {
    repoInfo: RepoInfo & { commitSha: string };
    iconPath: string;
    coverPath: string;
    tags: string[];
    devices: Array<{ id: string; vendor?: string }>;
    itemId: string;
    itemName: string;
    restype: string;
    paidType?: string;
    intent: CatalogWriteIntent;
}

export const CATALOG_CSV_COLUMNS = [
    "id",
    "name",
    "restype",
    "repo_owner",
    "repo_name",
    "repo_commit_hash",
    "icon",
    "cover",
    "tags",
    "device_vendors",
    "devices",
    "paid_type",
] as const satisfies ReadonlyArray<keyof CatalogEntry>;

export const CATALOG_CSV_HEADER = CATALOG_CSV_COLUMNS.join(",");
const CSV_STRUCTURAL_CHAR_PATTERN = /[,\r\n\0]/;

export function normalizeCatalogPaidType(paidType?: string) {
    const normalized = paidType?.trim() ?? "";
    return normalized.toLowerCase() === "free" ? "" : normalized;
}

export function normalizeCatalogEntryForCsv(entry: CatalogEntry): CatalogEntry {
    return {
        ...entry,
        paid_type: normalizeCatalogPaidType(entry.paid_type),
    };
}

export function validateCatalogEntryForCsv(entry: CatalogEntry) {
    for (const column of CATALOG_CSV_COLUMNS) {
        const value = entry[column];
        if (typeof value !== "string") {
            throw new Error(`CSV 字段 ${column} 必须是字符串，无法写入目录。`);
        }
        if (CSV_STRUCTURAL_CHAR_PATTERN.test(value)) {
            throw new Error(
                `CSV 字段 ${column} 不能包含逗号、换行或 NUL 字符，否则会破坏目录结构。请修改后重试。`,
            );
        }
    }
}

export function serializeCatalogEntry(entry: CatalogEntry) {
    const normalizedEntry = normalizeCatalogEntryForCsv(entry);
    validateCatalogEntryForCsv(normalizedEntry);
    return CATALOG_CSV_COLUMNS.map((column) => normalizedEntry[column]).join(",");
}

export function decodeCatalogContent(encoded?: string) {
    if (!encoded) return "";
    return new TextDecoder().decode(
        Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)),
    );
}

export function parseCatalogCsv(csv: string): CatalogEntry[] {
    const rows = csv
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (rows.length === 0) return [];
    const dataRows = rows.slice(1);
    const entries: CatalogEntry[] = [];
    for (const row of dataRows) {
        const cols = row.split(",");
        if (cols.length < 12) continue;
        entries.push({
            id: cols[0],
            name: cols[1],
            restype: cols[2],
            repo_owner: cols[3],
            repo_name: cols[4],
            repo_commit_hash: cols[5],
            icon: cols[6],
            cover: cols[7],
            tags: cols[8],
            device_vendors: cols[9],
            devices: cols[10],
            paid_type: cols[11] ?? "",
        });
    }
    return entries;
}

export function buildSubmissionEntry(payload: CatalogUpdateRequest): CatalogEntry {
    const vendors = Array.from(
        new Set(payload.devices.map((device) => device.vendor).filter(Boolean)),
    ).join(";");
    const deviceIds = Array.from(
        new Set(payload.devices.map((device) => device.id)),
    ).join(";");
    return {
        id: payload.itemId.trim(),
        name: payload.itemName.trim(),
        restype: payload.restype,
        repo_owner: payload.repoInfo.owner,
        repo_name: payload.repoInfo.name,
        repo_commit_hash: payload.repoInfo.commitSha.slice(0, 7),
        icon: payload.iconPath,
        cover: payload.coverPath,
        tags: payload.tags.join(";"),
        device_vendors: vendors,
        devices: deviceIds,
        paid_type: normalizeCatalogPaidType(payload.paidType),
    };
}

export function parseSubmissionCsv(csv: string): CatalogEntry {
    const rows = csv
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (rows.length !== 2) {
        throw new Error(
            `submission CSV 必须精确包含 1 行表头和 1 行数据，当前为 ${rows.length} 行。`,
        );
    }
    if (rows[0] !== CATALOG_CSV_HEADER) {
        throw new Error("submission CSV 表头与目录表头不一致。");
    }
    const entry = parseCatalogCsv(`${rows[0]}\n${rows[1]}`)[0];
    if (!entry) throw new Error("无法解析 submission CSV 数据行。");
    return entry;
}

export function buildSubmissionCsv(entry: CatalogEntry): string {
    const normalized = normalizeCatalogEntryForCsv(entry);
    const row = serializeCatalogEntry(normalized);
    return `${CATALOG_CSV_HEADER}\n${row}`;
}
