
import { relative, resolve, isAbsolute } from "node:path";
import { existsSync, mkdirSync, appendFileSync, rmSync, statSync, readFileSync } from "node:fs";
import { getSchedulerContext } from "./ctx.js";
import { writeFileAtomicSync } from "../../shared/atomic-write.js";
import { formatTimestamp } from "../../shared/date-format.js";

const TASK_LOG_ID_RE = /^[A-Za-z0-9_-]+$/;

/**
 * 校验任务日志 ID 是否合法（仅允许字母、数字、下划线、连字符，杜绝路径穿越）。
 */
export function isValidTaskLogId(taskId: string): boolean {
    return typeof taskId === "string" && TASK_LOG_ID_RE.test(taskId);
}

/**
 * 单个任务执行日志记录器。
 * 将日志写入 `logs/tasks/<taskId>.log`。
 * 通过截断旧日志实现简单的文件大小限制（简易轮转）。
 */
export class TaskLogger {
    private readonly MAX_LOG_SIZE = 50 * 1024; // 50KB

    private getTasksLogDir(): string {
        const dir = resolve(getSchedulerContext().paths.logsDir, "tasks");
        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
        }
        return dir;
    }

    private getLogPath(taskId: string): string {
        if (!isValidTaskLogId(taskId)) {
            throw new Error(`Invalid taskId: ${taskId}`);
        }
        const tasksLogDir = this.getTasksLogDir();
        const resolvedPath = resolve(tasksLogDir, `${taskId}.log`);
        const rel = relative(tasksLogDir, resolvedPath);
        if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes("/") || rel.includes("\\")) {
            throw new Error(`Invalid taskId path: ${taskId}`);
        }
        return resolvedPath;
    }

    /**
     * 向任务日志文件追加结构化日志对象（JSONL）。
     */
    log(taskId: string, message: object): void {
        let logPath: string;
        try {
            logPath = this.getLogPath(taskId);
        } catch (err) {
            getSchedulerContext().log.warn(`[scheduler] Skipping task log write for invalid taskId=${JSON.stringify(taskId)}: ${err instanceof Error ? err.message : String(err)}`);
            return;
        }
        const logTimestamp = formatTimestamp();
        const entry = JSON.stringify({ logTimestamp, ...message }) + "\n";

        try {
            if (existsSync(logPath)) {
                const stats = statSync(logPath);
                if (stats.size > this.MAX_LOG_SIZE) {
                    const content = readFileSync(logPath, "utf-8");
                    const entries = content.split("\n").filter((line) => line.trim() !== "");
                    const halfway = Math.floor(entries.length / 2);
                    const kept = entries.slice(halfway);
                    const newContent = kept.length > 0 ? kept.join("\n") + "\n" + entry : entry;
                    writeFileAtomicSync(logPath, newContent, { encoding: "utf-8", windowsRetry: {} });
                    return;
                }
            }
            appendFileSync(logPath, entry, "utf-8");
        } catch (err) {
            console.error(`Failed to write task log for ${taskId}:`, err);
        }
    }

    /**
     * 读取任务的完整日志，返回结构化对象数组。
     */
    read(taskId: string): any[] {
        const logPath = this.getLogPath(taskId);
        if (!existsSync(logPath)) {
            return [];
        }
        try {
            const content = readFileSync(logPath, "utf-8");
            const result: any[] = [];
            for (const line of content.split("\n")) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                try {
                    result.push(JSON.parse(trimmed));
                } catch {
                    // 跳过无法解析的损坏/非 JSON 行
                }
            }
            return result;
        } catch (err) {
            console.error(`Failed to read task log for ${taskId}:`, err);
            return [{ error: String(err) }];
        }
    }

    /**
     * 删除任务的日志文件。
     */
    delete(taskId: string): void {
        let logPath: string;
        try {
            logPath = this.getLogPath(taskId);
        } catch (err) {
            getSchedulerContext().log.warn(`[scheduler] Skipping task log delete for invalid taskId=${JSON.stringify(taskId)}: ${err instanceof Error ? err.message : String(err)}`);
            return;
        }
        if (existsSync(logPath)) {
            try {
                rmSync(logPath);
            } catch (err) {
                console.error(`Failed to delete task log for ${taskId}:`, err);
            }
        }
    }
}

export const taskLogger = new TaskLogger();
