/**
 * Assets the landing page requests from the root. The page is served at "/", so
 * its relative "./styles.css" resolves to "/styles.css" — these must be served
 * from site/ rather than falling through to 404. The operators' logos are one
 * flat folder: a plain file name, never a path.
 * An update's pictures (site/updates) are served the same way; its text only as
 * a page (updates.ts).
 */
const SITE_ASSETS = new Set(["/styles.css", "/ui.js", "/i18n.js", "/favicon.ico", "/favicon-32.png", "/apple-touch-icon.png"]);

export const isSiteAsset = (urlPath: string): boolean => SITE_ASSETS.has(urlPath) || /^\/logos\/[a-z0-9][a-z0-9-]*\.(png|svg|ico|json)$/.test(urlPath) || isUpdateImage(urlPath);
export const isUpdateImage = (urlPath: string): boolean => /^\/updates\/[a-z0-9][a-z0-9-]*\.(webp|png|jpg)$/.test(urlPath);
