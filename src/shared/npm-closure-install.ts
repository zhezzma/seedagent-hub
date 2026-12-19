/**
 * npm-closure-install.ts — Pure-JS npm dependency closure resolver & concurrent installer.
 *
 * Split out of `vendor-install.ts` so tarball-only extensions never bundle `semver`.
 * Uses `semver.validRange` (no brittle custom regex), bounded concurrency (6),
 * and direct in-memory `extractTarball(Buffer, dest)` (zero temp `.tgz` disk bounce).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";
import {
    DEFAULT_NPM_REGISTRY,
    downloadToBuffer,
    extractTarball,
    fetchNpmLatestVersion,
    fetchNpmPackument,
    fetchNpmVersionMeta,
    installVendorPayload,
    type NpmPackument,
    type NpmResolvedPackage,
} from "./vendor-install.js";

const CLOSURE_CONCURRENCY = 6;

export interface InstallNpmClosureOptions {
    /** 根包名（如 "ssh2" / "skills"）。 */
    readonly packageName: string;
    /** 安装目录（载荷落在 <installDir>/node_modules）。 */
    readonly installDir: string;
    /** 显式指定根包版本（缺省查 dist-tags.latest）。 */
    readonly version?: string;
    /** npm registry 基地址（默认 https://registry.npmjs.org）。 */
    readonly registryBase?: string;
    readonly fetchImpl?: typeof fetch;
    /** 可选：全部包解压完成后、原子顶替前的载荷自校验回调（抛错则回滚，旧载荷原样保留）。 */
    readonly validate?: (
        payloadDir: string,
        closure: ReadonlyMap<string, NpmResolvedPackage>,
        version: string,
    ) => void | Promise<void>;
}

export interface InstallNpmClosureResult {
    readonly version: string;
    readonly installDir: string;
    /** 实际安装的包总数（根包 + 依赖闭包）。 */
    readonly packages: number;
}

export function satisfiesSemver(version: string, range: string): boolean {
    const parsed = semver.parse(version.trim());
    if (!parsed || parsed.prerelease.length > 0) return false;
    const trimmed = range.trim();
    const effective = trimmed === "" || trimmed === "latest" ? "*" : trimmed;
    if (!semver.validRange(effective)) return false;
    return semver.satisfies(parsed.version, effective, { includePrerelease: false });
}

function pickHighestSatisfyingAllRanges(
    versions: readonly string[],
    ranges: readonly string[],
    pkgName?: string,
): string {
    let best: semver.SemVer | undefined;
    let bestRaw: string | undefined;
    for (const version of versions) {
        const parsed = semver.parse(version.trim());
        if (!parsed || parsed.prerelease.length > 0) continue;
        if (!ranges.every((range) => satisfiesSemver(version, range))) continue;
        if (!best || semver.gt(parsed, best)) {
            best = parsed;
            bestRaw = version;
        }
    }
    if (!bestRaw) {
        if (ranges.length === 1) throw new Error(`没有满足 "${ranges[0]}" 的稳定版本`);
        throw new Error(
            `依赖版本冲突：${pkgName ?? "包"} 没有同时满足 ${ranges.map((r) => `"${r}"`).join(" 与 ")} 的稳定版本，无法扁平化安装`,
        );
    }
    return bestRaw;
}

async function runWithConcurrency<T>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T) => Promise<void>,
): Promise<void> {
    let nextIdx = 0;
    const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (nextIdx < items.length) {
            const item = items[nextIdx++]!;
            await worker(item);
        }
    });
    await Promise.all(runners);
}

export async function resolveNpmClosure(
    fetchImpl: typeof fetch,
    registryBase: string,
    rootName: string,
    rootVersion: string,
): Promise<Map<string, NpmResolvedPackage>> {
    const packumentCache = new Map<string, Promise<NpmPackument>>();
    const getPackument = (name: string): Promise<NpmPackument> => {
        let pending = packumentCache.get(name);
        if (!pending) {
            pending = fetchNpmPackument(fetchImpl, registryBase, name);
            packumentCache.set(name, pending);
        }
        return pending;
    };

    const resolved = new Map<string, NpmResolvedPackage>();
    const pendingRanges = new Map<string, Set<string>>();
    const recordRange = (name: string, range: string) => {
        let set = pendingRanges.get(name);
        if (!set) {
            set = new Set();
            pendingRanges.set(name, set);
        }
        set.add(range);
    };

    let frontier: Array<{ name: string; version?: string }> = [{ name: rootName, version: rootVersion }];
    const enqueued = new Set<string>([rootName]);

    while (frontier.length > 0) {
        const batch = frontier;
        frontier = [];
        const fetched = await Promise.all(
            batch.map(async (item) => {
                if (resolved.has(item.name)) return null;
                const doc = await getPackument(item.name);
                return { item, doc };
            }),
        );

        for (const entry of fetched) {
            if (!entry) continue;
            const { item, doc } = entry;
            const { name } = item;
            if (resolved.has(name)) continue;

            const ranges = [...(pendingRanges.get(name) ?? [])];
            const version = item.version !== undefined
                ? item.version
                : pickHighestSatisfyingAllRanges(Object.keys(doc.versions ?? {}), ranges, name);

            let meta = doc.versions?.[version];
            if (!meta) throw new Error(`${name}@${version} 在 registry 元数据中不存在`);
            if (typeof meta.dist?.tarball !== "string" || !meta.dist.tarball) {
                meta = await fetchNpmVersionMeta(fetchImpl, registryBase, name, version);
            }

            if (item.version !== undefined) {
                for (const range of ranges) {
                    if (!satisfiesSemver(version, range)) {
                        throw new Error(
                            `依赖版本冲突：${name}@${version} 不满足 range "${range}"（多个父依赖要求不相容版本），无法扁平化安装`,
                        );
                    }
                }
            }

            const tarball = meta.dist?.tarball;
            if (typeof tarball !== "string" || !tarball) {
                throw new Error(`${name}@${version} 元数据缺少 dist.tarball`);
            }
            const integrity = typeof meta.dist?.integrity === "string" ? meta.dist.integrity : undefined;
            resolved.set(name, { name, version, tarball, ...(integrity ? { integrity } : {}) });

            for (const [depName, range] of Object.entries(meta.dependencies ?? {})) {
                const trimmedRange = range.trim();
                const isLatest = trimmedRange === "latest";
                if (!isLatest && !semver.validRange(trimmedRange)) {
                    throw new Error(
                        `${name}@${version} 的依赖 ${depName} 使用了不支持的 range 语法: "${range}"`,
                    );
                }
                const already = resolved.get(depName);
                if (already) {
                    if (!satisfiesSemver(already.version, range)) {
                        throw new Error(
                            `依赖版本冲突：${depName} 已解析到 ${already.version}，另一父依赖要求 "${range}"，无法扁平化安装`,
                        );
                    }
                    continue;
                }
                recordRange(depName, range);
                if (!enqueued.has(depName)) {
                    enqueued.add(depName);
                    frontier.push({ name: depName });
                }
            }
        }
    }
    return resolved;
}

export async function installNpmClosure(opts: InstallNpmClosureOptions): Promise<InstallNpmClosureResult> {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const registryBase = opts.registryBase ?? DEFAULT_NPM_REGISTRY;
    const version = opts.version ?? (await fetchNpmLatestVersion(fetchImpl, registryBase, opts.packageName));

    const closure = await resolveNpmClosure(fetchImpl, registryBase, opts.packageName, version);

    await installVendorPayload({
        installDir: opts.installDir,
        payloadName: "node_modules",
        build: async (payload) => {
            await runWithConcurrency([...closure.values()], CLOSURE_CONCURRENCY, async (pkg) => {
                const dest = pkg.name.startsWith("@")
                    ? join(payload, ...pkg.name.split("/"))
                    : join(payload, pkg.name);
                mkdirSync(dest, { recursive: true });
                const buf = await downloadToBuffer(fetchImpl, pkg.tarball, {
                    integrity: pkg.integrity,
                    label: `${pkg.name}@${pkg.version}`,
                });
                await extractTarball(buf, dest);
            });
            await opts.validate?.(payload, closure, version);
        },
    });

    return { version, installDir: opts.installDir, packages: closure.size };
}
