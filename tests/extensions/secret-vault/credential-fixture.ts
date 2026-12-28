// Test-only host credential service. Never used by the deployed extension.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { writeFileAtomicSync } from "../../../src/shared/atomic-write.js";

export function fixtureCredentials(root: string) {
    function path(relative: string) {
        const match = /^credentials\/([^/\\]+)\/credential\.json$/.exec(relative);
        if (!match || match[1] === "." || match[1] === "..") throw new Error("Unexpected credential fixture path");
        return resolve(root, match[1]!, "credential.json");
    }
    return {
        declareFiles(paths: readonly string[]) { if (paths.length !== 1 || paths[0] !== "credentials/*/credential.json") throw new Error("Unexpected credential declaration"); },
        readJson<T=unknown>(relative: string): T | undefined {
            try { return JSON.parse(readFileSync(path(relative), "utf8")) as T; }
            catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
        },
        writeJson(relative: string, value: unknown): void {
            writeFileAtomicSync(path(relative), JSON.stringify(value), {mode: 0o600, dirMode: 0o700, windowsRetry: {}});
        },
    };
}
