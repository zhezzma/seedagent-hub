/** 溯源读取的统一返回形状 = 镜像形状（markSessionOrigin 写侧构造的同一套键）。
 *  写侧（scheduler.ts markSessionOrigin）与校验侧（本函数）共用此类型锚——
 *  两侧键名漂移即编译错（曾因校验侧照抄 doc 形状的 taskId 而写侧写 sourceId，
 *  镜像快路径恒失效退化为逐会话 doc 读）。 */
export type SchedulerOriginMirror = {
    source: string;
    sourceId: string;
    sourceName: string;
    scheduleKind: string;
    payloadText: string;
    /** 最近执行时间（formatTimestamp 形态）；空串 = 无值（与 doc 形状对齐）。 */
    executedAt: string;
};

/** 本扩展溯源读取（纯镜像判定，对齐 team-chat/group-space.ts；scheduler.ts 的心跳
 *  会话判定、server-routes.ts 的任务列表与分类 provider 同用此读法）。
 *  非空 source 守卫防脏数据把空溯源当在场。 */
export function schedulerOriginOf(
    metaOrigin: Readonly<Record<string, unknown>> | undefined,
): SchedulerOriginMirror | undefined {
    const mirror = metaOrigin?.["scheduler"];
    if (mirror && typeof mirror === "object"
        && typeof (mirror as SchedulerOriginMirror).source === "string"
        && (mirror as SchedulerOriginMirror).source !== "") {
        return mirror as SchedulerOriginMirror;
    }
    return undefined;
}
