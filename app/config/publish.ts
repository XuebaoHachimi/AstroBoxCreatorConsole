import { STATIC_CONFIG } from "./publish-static";
export { buildRepoName } from "./publish-static";
import { loadRepoEnv } from "./repoEnv";

interface PublishConfig {
    manifestFileName: string;
    mediaDirectory: string;
    downloadsDirectory: string;
    trialDownloadsDirectory: string;
    defaultBranch: string;
    repoNamePrefix: string;
    targetPrRepoOwner: string;
    targetPrRepoName: string;
    catalogFilePath: string;
    submissionRootPath: string;
    submissionCsvFileName: string;
    submissionRequestFileName: string;
    upstreamRepoOwner: string;
    upstreamRepoName: string;
    defaultPrTitle: string;
    defaultRepoTopics: string[];
}

export const PUBLISH_CONFIG: PublishConfig = new Proxy(
    {} as PublishConfig,
    {
        get(_target, prop: keyof PublishConfig) {
            const env = loadRepoEnv();
            switch (prop) {
                case "manifestFileName":
                case "mediaDirectory":
                case "downloadsDirectory":
                case "trialDownloadsDirectory":
                case "repoNamePrefix":
                case "catalogFilePath":
                case "submissionRootPath":
                case "submissionCsvFileName":
                case "submissionRequestFileName":
                case "defaultPrTitle":
                case "defaultRepoTopics":
                    return STATIC_CONFIG[prop];
                case "defaultBranch":
                    return env.defaultBranch;
                case "targetPrRepoOwner":
                case "upstreamRepoOwner":
                    return env.owner;
                case "targetPrRepoName":
                case "upstreamRepoName":
                    return env.repoName;
                default:
                    return undefined;
            }
        },
ownKeys() {
            return [
                "manifestFileName",
                "mediaDirectory",
                "downloadsDirectory",
                "trialDownloadsDirectory",
                "defaultBranch",
                "repoNamePrefix",
                "catalogFilePath",
                "submissionRootPath",
                "submissionCsvFileName",
                "submissionRequestFileName",
                "targetPrRepoOwner",
                "targetPrRepoName",
                "upstreamRepoOwner",
                "upstreamRepoName",
                "defaultPrTitle",
                "defaultRepoTopics",
            ];
        },
        getOwnPropertyDescriptor() {
            return { enumerable: true, configurable: true };
        },
    },
);
