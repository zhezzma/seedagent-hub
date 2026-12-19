import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { defineExtension, section, type Extension, type PromptSection } from "@earendil-works/pi-durable";
import type { ExtensionActivation, ExtensionContext } from "@seedagent/sdk";
import { configureVendorInstall } from "../../shared/vendor-install.js";
import { createSuperpowersSettingsRoutes } from "./settings-routes.js";
import { superpowersSkillsDir } from "./vendor-installer.js";

const EXTREMELY_IMPORTANT_MARKER = "<EXTREMELY_IMPORTANT>";
const BOOTSTRAP_MARKER = "superpowers:using-superpowers bootstrap for pi";

const extensionDir = path.dirname(fileURLToPath(import.meta.url));
const rootSkillPath = path.join(extensionDir, "SKILL.md");

export const superpowersRootSkillPath = rootSkillPath;

function stripWin32ExtendedPrefix(p: string): string {
    return process.platform === "win32"
        ? p.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "")
        : p;
}

function findRootSkill(skills: Array<{ filePath: string; content: string }>): { content: string } | undefined {
    const normalize = (p: string) => path.resolve(stripWin32ExtendedPrefix(p));
    return skills.find((skill) => normalize(skill.filePath) === normalize(rootSkillPath));
}

function buildToolMapping(
    toolsForCapability: ExtensionContext["host"]["contracts"]["toolsForCapability"],
    availableToolNames?: ReadonlySet<string>,
): string {
    const delegationTools = toolsForCapability("delegation", { availableToolNames });
    const taskTrackingTools = toolsForCapability("task-tracking", { availableToolNames });
    const singleChoiceTools = toolsForCapability("interactive-single-choice", { availableToolNames });
    const lines = [
        "## 工具映射",
        "当技能中提到其他代理框架的工具时，请按以下方式转换：",
        "- 内置编码工具均为小写：read、write、edit、bash，外加 grep、find、ls。技能里的 Read/Write/Edit/Bash/Grep/Glob 等一律映射到这些小写工具。",
        "- Skill 工具 -> 用 read 读取对应技能的 SKILL.md。本扩展的方法论正文已注入下方，禁止再次读取。",
    ];
    if (delegationTools.length > 0) {
        lines.push(`- Task/子代理 -> 使用 ${delegationTools.join(" / ")} 工具（本环境已提供）。`);
    }
    if (taskTrackingTools.length > 0) {
        lines.push(`- TodoWrite/会话工作步骤 -> 使用 ${taskTrackingTools.join(" / ")} 工具（本环境已提供）；旧式 TodoWrite 引用一律视为会话工作步骤操作。`);
    }
    if (singleChoiceTools.length > 0) {
        lines.push(`- brainstorming 技能向用户提澄清问题、且需要用户在若干选项间选择时 -> 调用 ${singleChoiceTools[0]} 工具呈现，而不是用纯文本列出选项让用户手敲。仍保持「一次只问一个问题」。`);
    }
    return lines.join("\n");
}

function assembleBootstrapContent(
    rootSkillBody: string,
    toolsForCapability: ExtensionContext["host"]["contracts"]["toolsForCapability"],
    availableToolNames?: ReadonlySet<string>,
): string {
    const skillsDir = superpowersSkillsDir();
    const bootstrapSkillPath = path.join(skillsDir, "using-superpowers", "SKILL.md");

    const doNotReadLines = [
        `- ${rootSkillPath}`,
        ...(fs.existsSync(bootstrapSkillPath) ? [`- ${bootstrapSkillPath}`] : []),
    ];
    return `${EXTREMELY_IMPORTANT_MARKER}
${BOOTSTRAP_MARKER}

你已启用 Superpowers 超能力扩展。

## 重要提示：下方已包含 Superpowers 方法论的完整正文，不要尝试再次加载 using-superpowers，以下文件禁止再次读取：
${doNotReadLines.join("\n")}

${rootSkillBody}

${buildToolMapping(toolsForCapability, availableToolNames)}
</EXTREMELY_IMPORTANT>`;
}

export function activate(ctx: ExtensionContext): ExtensionActivation {
    configureVendorInstall({
        vendorRoot: path.dirname(ctx.paths.vendorDir()),
        warn: (msg) => ctx.log.warn(msg),
    });

    const superpowersBootstrap: PromptSection = section(
        "superpowers-bootstrap",
        async (input, context) => {
            const skills = await ctx.agents.resolveAgentSection(
                input,
                context,
                (layer, agentId) =>
                    (layer as { getSkills(id: string): Promise<Array<{ filePath: string; content: string }>> }).getSkills(agentId),
            );
            const skill = skills && findRootSkill(skills);
            if (!skill) {
                ctx.log.warn(
                    "[superpowers] 资源快照未含扩展根 SKILL.md 技能（读取失败或未钉扎），bootstrap 注入将省略",
                );
                return undefined;
            }
            const availableTools = Array.isArray(input.agent?.tools)
                ? new Set(input.agent.tools.map((tool) => tool.name))
                : undefined;
            return assembleBootstrapContent(
                skill.content,
                ctx.host.contracts.toolsForCapability,
                availableTools,
            );
        },
        { tag: false },
    );

    const extension: Extension = defineExtension({
        name: "superpowers",
        sections: [superpowersBootstrap],
    });

    return {
        extension,
        server: {
            mountRoutes: (app, basePath) => {
                app.route(
                    basePath,
                    createSuperpowersSettingsRoutes({
                        invalidate: () => ctx.agents.invalidateResources(),
                    }),
                );
            },
        },
    };
}
