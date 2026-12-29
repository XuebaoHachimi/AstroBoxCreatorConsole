export const STATIC_CONFIG = {
    manifestFileName: "manifest_v2.json",
    mediaDirectory: "media",
    downloadsDirectory: "downloads",
    trialDownloadsDirectory: "downloads/trial",
    repoNamePrefix: "astrobox-resource-",
    catalogFilePath: "index_v2.csv",
    submissionRootPath: "tmp",
    submissionCsvFileName: "resource.csv",
    submissionRequestFileName: "request.json",
    defaultPrTitle: "[ABCC] Add new resource",
    defaultRepoTopics: ["astrobox-resource"],
} as const;

export function buildRepoName(slug: string) {
    const safe = slug
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .replace(/--+/g, "-");
    return `${STATIC_CONFIG.repoNamePrefix}${safe || "submission"}`;
}
