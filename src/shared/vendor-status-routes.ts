/**
 * vendor-status-routes.ts — Shared REST controller & Hono route factory for
 * on-demand vendor dependency install / update checking.
 *
 * Replaces legacy A2UI `install-rpc.ts` completely:
 * - `GET  ${prefix}/status`
 * - `POST ${prefix}/install`
 * - `POST ${prefix}/check-update`
 */
import { fail, reply } from "@seedagent/sdk";
import { Hono, type Context } from "hono";

/** GitHub commit 型技能包默认安装文案。 */
export const SKILL_PACK_INSTALLING_TEXT =
    "技能包正在下载安装中（需联网）：关闭本窗口不影响安装，完成后状态行自动刷新。";

/** GitHub commit 型技能包状态行文案构造器。 */
export function formatCommitVendorStatusText(
    notInstalledText: string,
): (status: { installed: boolean; commit?: string }, latest?: string) => string {
    return (status, latest) => {
        if (!status.installed) return notInstalledText;
        const installed = status.commit?.slice(0, 7) ?? "unknown";
        if (latest) {
            if (installed === "unknown") {
                return "技能包已安装但 commit 未知（status.json 损坏）——建议点击「安装 / 更新依赖」重装。";
            }
            const latestShort = latest.slice(0, 7);
            return installed === latestShort
                ? `技能包已是最新（commit ${installed}）。`
                : `技能包已安装 commit ${installed}，远程最新 commit ${latestShort}——点击「安装 / 更新依赖」升级。`;
        }
        return `技能包已安装（commit ${installed}）。点击「检查更新」可对比远程最新 commit。`;
    };
}

/** npm CLI 型 vendor 状态行文案构造器。 */
export function formatNpmVendorStatusText(
    name: string,
    notInstalledText: string,
): (status: { installed: boolean; version?: string }, latest?: string) => string {
    return (status, latest) => {
        if (!status.installed) return notInstalledText;
        const installed = status.version ?? "unknown";
        if (latest) {
            if (installed === "unknown") {
                return `${name} 已安装但版本未知（package.json 损坏）——建议点击「安装 / 更新依赖」重装。`;
            }
            return installed === latest
                ? `${name} 已是最新（v${installed}）。`
                : `${name} 已安装 v${installed}，远程最新 v${latest}——点击「安装 / 更新依赖」升级。`;
        }
        return `${name} 已安装（v${installed}）。点击「检查更新」对比远程最新版本。`;
    };
}

export interface VendorStatusSnapshot {
    title?: string;
    installed: boolean;
    installing: boolean;
    checking: boolean;
    statusText: string;
    installButtonLabel: string;
    latest?: string;
    error?: string;
}

export interface VendorInstallControllerSpec<TStatus extends { installed: boolean }, TResult> {
    readonly title?: string;
    readonly readStatus: () => TStatus | Promise<TStatus>;
    readonly install: () => Promise<TResult>;
    readonly fetchLatest: () => Promise<string>;
    readonly statusText: (status: TStatus, latest?: string) => string;
    readonly installingText: string;
    readonly failPrefix: string;
    readonly checkFailPrefix?: string;
    readonly installButtonLabel?: string;
    readonly onInstalled?: () => void | Promise<void>;
    readonly isExternallyInstalling?: () => boolean;
}

export interface VendorInstallController<TResult> {
    getState(): Promise<VendorStatusSnapshot>;
    runInstall(): Promise<
        | { ok: true; result: TResult; state: VendorStatusSnapshot }
        | { ok: false; busy?: boolean; message: string; state: VendorStatusSnapshot }
    >;
    runCheckUpdate(): Promise<
        | { ok: true; latest: string; state: VendorStatusSnapshot }
        | { ok: false; busy?: boolean; message: string; state: VendorStatusSnapshot }
    >;
}

export function createVendorInstallController<TStatus extends { installed: boolean }, TResult>(
    spec: VendorInstallControllerSpec<TStatus, TResult>,
): VendorInstallController<TResult> {
    const installButtonLabel = spec.installButtonLabel ?? "安装 / 更新依赖";
    const checkFailPrefix = spec.checkFailPrefix ?? `${spec.failPrefix.replace(/安装失败$/, "")}版本检查失败`;

    let installPromise: Promise<TResult> | undefined;
    let checkPromise: Promise<string> | undefined;
    let lastLatest: string | undefined;
    let lastError: string | undefined;
    let lastStatusTextOverride: string | undefined;
    let errorRecordedInstalled: boolean | undefined;

    const isInstalling = () => installPromise !== undefined || Boolean(spec.isExternallyInstalling?.());

    const buildSnapshot = async (): Promise<VendorStatusSnapshot> => {
        const status = await spec.readStatus();
        if (lastError !== undefined && errorRecordedInstalled !== undefined && errorRecordedInstalled !== status.installed) {
            lastError = undefined;
            lastStatusTextOverride = undefined;
            errorRecordedInstalled = undefined;
        }
        const installing = isInstalling();
        const checking = checkPromise !== undefined;
        const statusText = installing
            ? spec.installingText
            : lastStatusTextOverride ?? spec.statusText(status, lastLatest);
        return {
            ...(spec.title ? { title: spec.title } : {}),
            installed: status.installed,
            installing,
            checking,
            statusText,
            installButtonLabel: installing ? "安装中…" : installButtonLabel,
            ...(lastLatest !== undefined ? { latest: lastLatest } : {}),
            ...(lastError !== undefined ? { error: lastError } : {}),
        };
    };

    return {
        getState: buildSnapshot,

        async runInstall() {
            if (isInstalling()) {
                return {
                    ok: false,
                    busy: true,
                    message: "安装正在进行中，请稍候。",
                    state: await buildSnapshot(),
                };
            }
            lastError = undefined;
            lastStatusTextOverride = undefined;
            errorRecordedInstalled = undefined;
            try {
                const promise = spec.install();
                installPromise = promise;
                const result = await promise;
                await spec.onInstalled?.();
                try {
                    lastLatest = await spec.fetchLatest();
                } catch {
                    // Best-effort version check after install succeeds
                }
                installPromise = undefined;
                lastStatusTextOverride = undefined;
                return { ok: true, result, state: await buildSnapshot() };
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                lastError = reason;
                lastStatusTextOverride = `${spec.failPrefix}：${reason}`;
                try {
                    errorRecordedInstalled = (await spec.readStatus()).installed;
                } catch {
                    errorRecordedInstalled = undefined;
                }
                installPromise = undefined;
                return { ok: false, message: reason, state: await buildSnapshot() };
            } finally {
                installPromise = undefined;
            }
        },

        async runCheckUpdate() {
            if (isInstalling()) {
                return {
                    ok: false,
                    busy: true,
                    message: "安装正在进行中，请安装完成后再检查更新。",
                    state: await buildSnapshot(),
                };
            }
            if (checkPromise) {
                return {
                    ok: false,
                    busy: true,
                    message: "版本检查正在进行中，请稍候。",
                    state: await buildSnapshot(),
                };
            }
            lastError = undefined;
            lastStatusTextOverride = undefined;
            errorRecordedInstalled = undefined;
            try {
                const promise = spec.fetchLatest();
                checkPromise = promise;
                const latest = await promise;
                lastLatest = latest;
                checkPromise = undefined;
                return { ok: true, latest, state: await buildSnapshot() };
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                lastError = reason;
                lastStatusTextOverride = `${checkFailPrefix}：${reason}`;
                try {
                    errorRecordedInstalled = (await spec.readStatus()).installed;
                } catch {
                    errorRecordedInstalled = undefined;
                }
                checkPromise = undefined;
                return { ok: false, message: reason, state: await buildSnapshot() };
            } finally {
                checkPromise = undefined;
            }
        },
    };
}

export function createVendorInstallRoutes<TResult>(
    controller: VendorInstallController<TResult>,
    prefix = "/vendor",
): Hono {
    const app = new Hono();
    const normPrefix = prefix === "/" ? "" : prefix.replace(/\/+$/, "");

    app.get(`${normPrefix}/status`, async (c: Context) => {
        return reply(c, await controller.getState());
    });

    app.post(`${normPrefix}/install`, async (c: Context) => {
        const outcome = await controller.runInstall();
        if (outcome.ok) {
            return reply(c, outcome.state);
        }
        return fail(c, outcome.message, outcome.busy ? 409 : 500);
    });

    app.post(`${normPrefix}/check-update`, async (c: Context) => {
        const outcome = await controller.runCheckUpdate();
        if (outcome.ok) {
            return reply(c, outcome.state);
        }
        return fail(c, outcome.message, outcome.busy ? 409 : 500);
    });

    return app;
}
