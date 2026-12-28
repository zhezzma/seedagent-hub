// Test-only host credential service, backed by existing synthetic fixtures.
import { readFileSync, statSync } from "node:fs";
import { writeFileAtomicSync } from "../../../src/shared/atomic-write.js";

export function fixtureCredentials(file: string) {
    return {
        declareFiles(paths: readonly string[]) { if (paths.length !== 1 || paths[0] !== "key-rotator.json") throw new Error("Unexpected credential declaration"); },
        readJson<T=unknown>(relative: string): T | undefined {
            if (relative !== "key-rotator.json") throw new Error("Unexpected fixture path");
            try { return JSON.parse(readFileSync(file, "utf8")) as T; }
            catch (error) {
                // The older unit tests use a simple ENOENT message in their mocked fs.
                if ((error as NodeJS.ErrnoException).code === "ENOENT" || String(error).startsWith("Error: ENOENT")) return undefined;
                throw error;
            }
        },
        writeJson(relative: string, value: unknown): void {
            if (relative !== "key-rotator.json") throw new Error("Unexpected fixture path");
            let mode = 0o600;
            try { mode = statSync(file).mode & 0o777; } catch { /* missing fixture */ }
            writeFileAtomicSync(file, JSON.stringify(value, null, 2), { mode, tmpPrefix: ".key-rotator" });
        },
    };
}
