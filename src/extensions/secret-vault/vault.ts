// src/extensions/secret-vault/vault.ts

const PLACEHOLDER_REGEX = /\{\{secret:([A-Z0-9_]+)\}\}/;
const PLACEHOLDER_REGEX_G = /\{\{secret:([A-Z0-9_]+)\}\}/g;
/** 快筛正则模式上限（256KB）：超限或编译失败时降级为逐条扫描，避免打崩整库装载。 */
const MAX_FAST_REGEX_LENGTH = 256 * 1024;

/** 转义正则元字符，用于构造字面量快筛正则。 */
function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface SecretEntry {
    /** 占位符名称，如 "GITHUB_TOKEN" */
    name: string;
    /** 密钥真实值 */
    value: string;
    /** 密钥用途描述 */
    description: string;
}

export interface ParamEntry {
    /** 参数名 */
    name: string;
    /** 参数值 */
    value: string;
    /** 参数用途描述 */
    description: string;
}

export interface ServiceInfo {
    /** 服务名称 */
    name: string;
    /** 服务描述 */
    description: string;
    /** 服务目录名（如 "github"） */
    dir: string;
    /** 属于该服务的密钥列表 */
    secrets: SecretEntry[];
    /** 属于该服务的参数列表 */
    params: ParamEntry[];
}

export class SecretVault {
    private services: ServiceInfo[] = [];
    // 按 value 长度降序排列，防止短值是长值子串导致误脱敏
    private reverseEntries: Array<{ value: string; name: string }> = [];
    // 单趟快筛正则：无密钥时为 null；redact 零分配快退用
    private anySecretRegex: RegExp | null = null;

    addService(info: ServiceInfo): void {
        this.services.push(info);
        this.rebuildReverse();
    }

    clear(): void {
        this.services = [];
        this.reverseEntries = [];
        this.anySecretRegex = null;
        // fileCache 在 loader 里，不在这里清——reload 靠 mtime 判断
    }

    /** 返回已加载的服务列表 */
    listServices(): ServiceInfo[] {
        return [...this.services].sort((a, b) => a.name.localeCompare(b.name));
    }

    // ── 密钥查询 ──

    /** 返回可用密钥名+描述列表，不含真实值 */
    list(): Array<{ name: string; description: string }> {
        return this.services
            .flatMap(svc => svc.secrets)
            .map(({ name, description }) => ({ name, description }))
            .sort((a, b) => a.name.localeCompare(b.name));
    }

    /** 按 name 查找密钥值 */
    private findSecret(name: string): string | undefined {
        for (const svc of this.services) {
            const entry = svc.secrets.find(s => s.name === name);
            if (entry) return entry.value;
        }
        return undefined;
    }

    // ── 占位符 ──

    /** 检测文本中是否有 {{secret:...}} 占位符 */
    hasPlaceholder(text: string): boolean {
        return PLACEHOLDER_REGEX.test(text);
    }

    /**
     * 将 {{secret:NAME}} 替换为真实值。
     * 返回替换后文本 + 未找到的名称列表。
     */
    inject(text: string): { result: string; unknowns: string[] } {
        const unknowns: string[] = [];
        const result = text.replace(PLACEHOLDER_REGEX_G, (_, name: string) => {
            const value = this.findSecret(name);
            if (value === undefined) {
                unknowns.push(name);
                return `{{secret:${name}}}`; // 保持原样，不破坏命令结构
            }
            return value;
        });
        return { result, unknowns };
    }

    /**
     * 将文本中所有已知密钥真实值替换为 [REDACTED:NAME]。
     * 先经单趟快筛正则零分配快退；命中后再按长值优先精确替换，避免子串误替换。
     * 快筛正则超限/编译失败时安全降级为逐条扫描。
     */
    redact(text: string): string {
        if (!text || this.reverseEntries.length === 0) return text;
        if (this.anySecretRegex && !this.anySecretRegex.test(text)) return text;
        let result = text;
        for (const { value, name } of this.reverseEntries) {
            // 用 split + join 避免 replace 里正则特殊字符转义问题
            result = result.split(value).join(`[REDACTED:${name}]`);
        }
        return result;
    }

    private rebuildReverse(): void {
        this.reverseEntries = this.services
            .flatMap(svc => svc.secrets)
            .filter(s => s.value?.trim())
            .map(({ name, value }) => ({ name, value: value.trim() }))
            .sort((a, b) => b.value.length - a.value.length); // 长值优先

        if (this.reverseEntries.length === 0) {
            this.anySecretRegex = null;
            return;
        }
        const pattern = this.reverseEntries.map(({ value }) => escapeRegExp(value)).join("|");
        if (pattern.length > MAX_FAST_REGEX_LENGTH) {
            this.anySecretRegex = null;
            return;
        }
        try {
            this.anySecretRegex = new RegExp(pattern);
        } catch {
            this.anySecretRegex = null;
        }
    }
}
