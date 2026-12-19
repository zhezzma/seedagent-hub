// src/extensions/tunnel/providers/ssh2-runtime.ts
// ssh2 运行时入口：ssh2 已直接随扩展打包进 index.cjs（开箱即用，无需 vendor 安装）。
// 仍保留 setSsh2RuntimeForTests 供单元测试注入假 Client。
import * as ssh2Bundled from "ssh2";

/** ssh2 的 CJS 模块面（当前只消费 Client；需要更多符号在此扩展）。 */
export type Ssh2Module = typeof import("ssh2");

let injected: Ssh2Module | undefined;

/**
 * 测试注入（undefined = 清除，恢复内置打包的 ssh2）。Partial：假实现只给被消费的
 * 符号（当前仅 Client），不必实现完整 @types/ssh2 模块面。
 */
export function setSsh2RuntimeForTests(mod: Partial<Ssh2Module> | undefined): void {
    injected = mod as Ssh2Module | undefined;
}

export function resolveSsh2(): Ssh2Module {
    return injected ?? ssh2Bundled;
}
