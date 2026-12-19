/**
 * 事件账本（SoL-Pi ObservationPack 的 ledger.jsonl 形态）：
 * 每次压缩/宽限投影/召回追加一行 JSON 事件，/compressor stats 从账本聚合。
 * 持久可审计，替代 v1 的进程内存计数（重启不再归零）。
 *
 * 文件：<DATA_DIR>/extension-data/context-compressor/ledger.jsonl
 * 轮转：> 5MB 时更名为 ledger.1.jsonl（保留一代，reset 命令即主动轮转）。
 */
import { readFileSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionLogger } from "@seedagent/sdk";

let configuredDataDir: string | undefined;
let configuredWarn: (msg: string) => void = (msg) => console.warn(msg);

export function configureLedger(opts: { dataDir: string; log?: Pick<ExtensionLogger, "warn"> }): void {
    configuredDataDir = opts.dataDir;
    if (opts.log) configuredWarn = (msg) => opts.log!.warn(msg);
}

const LEDGER_ROTATE_BYTES = 5 * 1024 * 1024;

export type LedgerEvent =
    | { event: "compress"; ts: number; hash: string; tool: string; kind: string; originalBytes: number; compressedBytes: number }
    | { event: "full"; ts: number; hash: string; sendNumber: number }
    | { event: "recall"; ts: number; hash: string; offset: number; bytes: number; eof: boolean }
    | { event: "epr_reject"; ts: number; hash: string; reason: string };

/** Omit 不分发联合类型（直接 Omit<LedgerEvent,"ts"> 会塌缩成只剩公共键），
 * 须经裸类型参数逐分支剥 ts，各事件分支的专有字段才保留。 */
type WithoutTs<T> = T extends any ? Omit<T, "ts"> : never;
type LedgerEventInput = WithoutTs<LedgerEvent>;

/** 缓存已确认就绪的账本目录，避免每次追加都走 mkdir syscall；写遇 ENOENT 时清除重建。 */
let ensuredDir: string | undefined;
/** 串行异步写队列：保序追加与轮转，不阻塞事件循环。 */
let writeChain: Promise<void> = Promise.resolve();

function isEnoent(error: unknown): boolean {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** 账本落 extension-data/（extensions/ 是全局扩展安装位，运行时数据不落那里）。 */
function ledgerDir(): string {
    if (!configuredDataDir) {
        throw new Error("[context-compressor] ledger dataDir not configured");
    }
    return configuredDataDir;
}

function ledgerPath(): string {
    return join(ledgerDir(), "ledger.jsonl");
}

function rotatedPath(): string {
    return join(ledgerDir(), "ledger.1.jsonl");
}

async function ensureLedgerDir(dir: string): Promise<void> {
    if (ensuredDir === dir) return;
    await mkdir(dir, { recursive: true });
    ensuredDir = dir;
}

/** 等待当前所有在飞账本写入/轮转落盘（供 stats 命令与单测同步点使用）。 */
export function flushLedger(): Promise<void> {
    return writeChain;
}

/** 追加事件（fire-and-forget，内部串行异步队列）；写失败静默（账本绝不阻断压缩主链路）。
 * 父目录自建——不依赖 storeOriginal 的 ensureDir 顺带创建（grace/EPR 路径可能先于首次压缩写账本）。 */
export function appendEvent(event: LedgerEventInput): void {
    const dir = ledgerDir();
    const file = join(dir, "ledger.jsonl");
    const rotated = join(dir, "ledger.1.jsonl");
    const line = `${JSON.stringify({ ...event, ts: Date.now() })}\n`;

    writeChain = writeChain.then(async () => {
        try {
            await ensureLedgerDir(dir);
            try {
                const info = await stat(file);
                if (info.size > LEDGER_ROTATE_BYTES) {
                    await rename(file, rotated).catch((error) => {
                        if (!isEnoent(error)) throw error;
                    });
                }
            } catch (error) {
                if (!isEnoent(error)) throw error;
            }
            try {
                await appendFile(file, line, "utf8");
            } catch (error) {
                if (!isEnoent(error)) throw error;
                if (ensuredDir === dir) ensuredDir = undefined;
                await ensureLedgerDir(dir);
                await appendFile(file, line, "utf8");
            }
        } catch (error) {
            configuredWarn(`[context-compressor] 账本写入失败: ${error}`);
        }
    });
}

/** 轮转：串行等待在飞写完成后，将当前账本更名为 ledger.1.jsonl（覆盖上一代）。返回是否发生轮转。 */
export function rotateLedger(): Promise<boolean> {
    const file = ledgerPath();
    const rotated = rotatedPath();
    const task = writeChain.then(async () => {
        try {
            await rename(file, rotated);
            return true;
        } catch (error) {
            if (isEnoent(error)) return false;
            configuredWarn(`[context-compressor] 账本轮转失败: ${error}`);
            return false;
        }
    });
    writeChain = task.then(() => undefined, () => undefined);
    return task;
}

export interface LedgerStats {
    compressCalls: number;
    charsIn: number;
    charsOut: number;
    savedRatio: number;
    graceSends: number;
    recalls: number;
    eprRejects: number;
    byTool: Array<{ tool: string; calls: number; charsIn: number; charsOut: number }>;
    byKind: Array<{ kind: string; calls: number; charsIn: number; charsOut: number }>;
}

interface Aggregate {
    compressCalls: number;
    charsIn: number;
    charsOut: number;
    graceSends: number;
    recalls: number;
    eprRejects: number;
    byTool: Map<string, { calls: number; charsIn: number; charsOut: number }>;
    byKind: Map<string, { calls: number; charsIn: number; charsOut: number }>;
}

function consume(aggregate: Aggregate, file: string): void {
    let raw: string;
    try {
        raw = readFileSync(file, "utf8");
    } catch {
        return;
    }
    for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        let parsed: LedgerEvent;
        try {
            parsed = JSON.parse(line) as LedgerEvent;
        } catch {
            continue;
        }
        if (parsed.event === "compress") {
            // 形状守卫：合法 JSON 但字段非数（畸形/手改行）不进聚合，防 NaN 污染 stats
            if (typeof parsed.originalBytes !== "number" || typeof parsed.compressedBytes !== "number") continue;
            aggregate.compressCalls += 1;
            aggregate.charsIn += parsed.originalBytes;
            aggregate.charsOut += parsed.compressedBytes;
            const tool = aggregate.byTool.get(parsed.tool) ?? { calls: 0, charsIn: 0, charsOut: 0 };
            tool.calls += 1;
            tool.charsIn += parsed.originalBytes;
            tool.charsOut += parsed.compressedBytes;
            aggregate.byTool.set(parsed.tool, tool);
            const kind = aggregate.byKind.get(parsed.kind) ?? { calls: 0, charsIn: 0, charsOut: 0 };
            kind.calls += 1;
            kind.charsIn += parsed.originalBytes;
            kind.charsOut += parsed.compressedBytes;
            aggregate.byKind.set(parsed.kind, kind);
        } else if (parsed.event === "full") {
            aggregate.graceSends += 1;
        } else if (parsed.event === "recall") {
            aggregate.recalls += 1;
        } else if (parsed.event === "epr_reject") {
            aggregate.eprRejects += 1;
        }
    }
}

/** 聚合当前账本（不含已轮转的历史文件）。 */
export function aggregateLedger(): LedgerStats {
    const aggregate: Aggregate = {
        compressCalls: 0,
        charsIn: 0,
        charsOut: 0,
        graceSends: 0,
        recalls: 0,
        eprRejects: 0,
        byTool: new Map(),
        byKind: new Map(),
    };
    consume(aggregate, ledgerPath());

    return {
        compressCalls: aggregate.compressCalls,
        charsIn: aggregate.charsIn,
        charsOut: aggregate.charsOut,
        savedRatio: aggregate.charsIn > 0 ? 1 - aggregate.charsOut / aggregate.charsIn : 0,
        graceSends: aggregate.graceSends,
        recalls: aggregate.recalls,
        eprRejects: aggregate.eprRejects,
        byTool: [...aggregate.byTool.entries()]
            .map(([tool, stats]) => ({ tool, ...stats }))
            .sort((a, b) => b.charsIn - a.charsIn),
        byKind: [...aggregate.byKind.entries()]
            .map(([kind, stats]) => ({ kind, ...stats }))
            .sort((a, b) => b.charsIn - a.charsIn),
    };
}
