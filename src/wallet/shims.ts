// Node globals some wallet dependencies expect in the browser.
import { Buffer } from "buffer";

export { Buffer };
export const process = { env: { NODE_ENV: "production" }, browser: true, version: "", versions: {}, nextTick: (fn: (...a: unknown[]) => void, ...a: unknown[]) => queueMicrotask(() => fn(...a)) };
