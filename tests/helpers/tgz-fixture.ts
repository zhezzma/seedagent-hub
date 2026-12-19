import { gzipSync } from "node:zlib";
import tar from "tar-stream";

/**
 * Create a real `.tar.gz` Buffer from a map of `{ posixEntryPath: content }` for installer unit tests.
 */
export async function makeTgzBuffer(entries: Record<string, string | Buffer>): Promise<Buffer> {
    const pack = tar.pack();
    const chunks: Buffer[] = [];
    const done = new Promise<Buffer>((resolve, reject) => {
        pack.on("data", (chunk: Buffer) => chunks.push(chunk));
        pack.on("error", reject);
        pack.on("end", () => resolve(Buffer.concat(chunks)));
    });
    for (const [name, content] of Object.entries(entries)) {
        const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
        await new Promise<void>((resolve, reject) => {
            pack.entry({ name, size: buf.byteLength, type: "file", mode: 0o644 }, buf, (err) =>
                err ? reject(err) : resolve(),
            );
        });
    }
    pack.finalize();
    return gzipSync(await done);
}

/**
 * Create a fake Fetch Response serving a binary Buffer with proper byte slice.
 */
export function tgzResponse(buf: Buffer): Response {
    return {
        ok: true,
        status: 200,
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    } as unknown as Response;
}

/** Invalid gzip payload to exercise pure-JS `tar-stream` extraction failure paths. */
export const CORRUPT_TGZ_BUFFER = Buffer.from("not-a-valid-gzip-tarball");
