// Node strips TypeScript natively. Resolve only the project's extensionless
// TypeScript imports, and remove the hook as soon as the pure modules are loaded.
import { registerHooks } from "node:module";
import { extname } from "node:path";

const app = new URL("../app/", import.meta.url);
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(app.href) && specifier.startsWith(".") && !extname(specifier)) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});

export const config = await import("../app/config/publish-static.ts");
export const { getRepoTopicsForResourceType } = await import("../app/logic/publish/resource-type.ts");
export const catalog = await import("../app/logic/publish/catalog-format.ts");
export const protocol = await import("../app/logic/publish/submission-format.ts");
export const queries = await import("../app/logic/publish/submission-queries.ts");
export const { buildManifest } = await import("../app/logic/publish/manifest.ts");
export const { validatePublish } = await import("../app/logic/publish/validation.ts");
export const schema = await import("../app/logic/publish/manifest-schema.ts");
export const install = await import("../app/logic/publish/plugin-install.ts");
export const images = await import("../app/logic/publish/image-meta.ts");
export const limits = await import("../app/logic/publish/pre-publish-checks.ts");
export const nsfw = await import("../app/logic/publish/nsfw.ts");
hook.deregister();
