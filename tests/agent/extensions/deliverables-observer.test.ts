/**
 * deliverables 观察者的跨轮状态隔离（排队 followUp 竞态回归）。
 *
 * 时序（pi-durable final boundary）：排队 followUp 的 run_start(B) 与 run_end(A)
 * 同 commit 交付（translate 中 run_end 先入、run_start 殿后，批次内逐事件
 * await 派发）——B 的 run_start 观察者同步重置轮级状态时，A 的异步汇报
 * （run_end 时 track，git 验证 ~0.4s）仍在飞。旧实现的 finally 无条件
 * `state.runStart = null`：A 收尾时把 B 的 runStart 抹掉 → B 的 run_end 早退
 * → B 整轮产出物汇报静默丢失（postCustomMessage 从未发生，刷新也救不回；
 * 同类重入先例见 active-session runAbortPending 的「两个 await 的间隙」注释）。
 *
 * 修复契约：finally 按轮序号（runSeq）恒等守卫——只清理仍属于自己的状态；
 * 汇报入口快照轮级累积（existedBefore/writtenThisRound），A 的汇报不受
 * B 的 run_start 重置影响，也不反向污染 B 的净零豁免集。
 *
 * 观察面：getBranchEntries 调用次数——runStart 为 null 的早退发生在它之前，
 * 是「B 轮汇报是否启动」的判别器。空轮条目让汇报在 git 扫描前早退，
 * 测试零 git 依赖。
 */
import { describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { activate } from "@/extensions/deliverables/index.js";
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const sessionObserver = activate({
    id: "deliverables",
    log: logger,
    agents: { has: () => false, load: () => { throw new Error("agent not found"); } },
    paths: {
        resolveExecutionCwd: (cfg: { workspaceDir?: string }) => {
            if (!cfg?.workspaceDir) throw new Error("no workspaceDir");
            return cfg.workspaceDir;
        },
    },
    sessions: { trackRunEndWork: () => {} },
} as any).sessionObserver!;

type FakeEvent = { type: string; toolName?: string; args?: unknown };

/** ActiveSession 假件：observe 捕获派发器；getBranchEntries 可门控挂起。 */
function makeActive(id: string, workspaceDir: string | null = tmpdir()) {
    let listener: ((event: FakeEvent) => void) | null = null;
    let entries: Promise<unknown[]> = Promise.resolve([]);
    const branchCalls: number[] = [];
    const active = {
        id,
        ...(workspaceDir !== null ? { agentConfig: { id: "agent-x", workspaceDir } } : {}),
        observe: (fn: (event: FakeEvent) => void) => {
            listener = fn;
            return () => {
                listener = null;
            };
        },
        getBranchEntries: () => {
            branchCalls.push(branchCalls.length + 1);
            return entries;
        },
        postCustomMessage: async () => {},
    };
    return {
        active,
        dispatch: (event: FakeEvent) => listener!(event),
        /** 门控 getBranchEntries：返回放行函数（模拟 durable 读取延迟） */
        holdEntries: () => {
            let release!: (value: unknown[]) => void;
            entries = new Promise((resolve) => {
                release = resolve;
            });
            return (value: unknown[]) => release(value);
        },
        branchCalls,
    };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("deliverables sessionObserver：排队 followUp 跨轮状态隔离", () => {
    it("A 轮汇报在飞时 run_start(B) 重置状态；B 的 run_end 仍完整汇报（runStart 不被 A 的 finally 抹除）", async () => {
        const { active, dispatch, holdEntries, branchCalls } = makeActive("dlv-observer-1");
        sessionObserver("agent-x", active as never);

        dispatch({ type: "run_start" }); // A 轮开始（runStart/累积状态就位）
        const releaseA = holdEntries();
        dispatch({ type: "run_end" }); // A 轮结束 → 汇报挂起在 getBranchEntries
        dispatch({ type: "run_start" }); // B 轮同 commit 启动 → 轮级状态被重置
        releaseA([]); // A 的汇报收尾（finally 在此后触发——旧代码在此踩踏 B 的状态）
        await settle();

        dispatch({ type: "run_end" }); // B 轮结束 → 不应因 runStart=null 早退
        await settle();

        expect(branchCalls).toEqual([1, 2]); // 两轮汇报都真实启动（到达条目读取）
    });

    it("无后继轮：A 的 finally 照常清理（runStart 复位；无 run_start 的重复 run_end 不重复汇报）", async () => {
        const { active, dispatch, holdEntries, branchCalls } = makeActive("dlv-observer-2");
        sessionObserver("agent-x", active as never);

        dispatch({ type: "run_start" });
        const releaseA = holdEntries();
        dispatch({ type: "run_end" });
        releaseA([]); // 无后继轮：finally 走清理路径（runStart 复位）
        await settle();

        dispatch({ type: "run_end" }); // 无 run_start 的孤立 run_end：runStart=null 早退
        await settle();

        expect(branchCalls).toEqual([1]); // 第二个 run_end 不得再次启动汇报
    });

    it("断点恢复兑底：重启后恢复的 run 无 run_start，run_end 仍启动汇报（attach 时刻 runStart 兑底）", async () => {
        // pi-durable translate 的 was 基线在恢复时已含 live.run → runChanged=false
        // → 恢复的 run 不补发 run_start（实测 36237：重启后 28 写 0 报告）。
        // 修复后：观察者挂载即兑底 runStart，无 run_start 的首个 run_end 照常汇报
        const { active, dispatch, branchCalls } = makeActive("dlv-observer-3");
        sessionObserver("agent-x", active as never);

        // 不派发 run_start（模拟恢复的 run）直接 run_end
        dispatch({ type: "run_end" });
        await settle();

        expect(branchCalls).toEqual([1]); // 汇报真实启动（不再 runStart=null 静默早退）
    });

    it("F-03：无法解析 agent 工作目录时留痕跳过，绝不回退服务端 process.cwd()", async () => {
        const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
        try {
            const { active, dispatch, branchCalls } = makeActive("dlv-observer-no-cwd", null);
            sessionObserver("definitely-missing-agent-f03", active as never);

            dispatch({ type: "run_start" });
            dispatch({ type: "run_end" });
            await settle();

            expect(branchCalls).toEqual([]);
            expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("无法解析 agent"));
        } finally {
            warnSpy.mockRestore();
        }
    });
});
