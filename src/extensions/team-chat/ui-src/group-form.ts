import { computed, ref } from "vue";
import { splitModelId, type ExtensionHostContext } from "@seedagent/sdk/ui";
import { readGroupIconDataUrl } from "./icon-upload";
import type {
    GroupResponderKind,
    LocaleTranslator,
    TeamCatalog,
} from "./group-validation";

export {
    GROUP_NAME_MAX_CHARS,
    MEMBER_NAME_MAX_CHARS,
    MEMBER_DESCRIPTION_MAX_CHARS,
    createEmptyMemberDraft,
    validateGroupName,
    validateMemberDraft,
    type AvailableModelGroup,
    type ExistingMemberSummary,
    type GroupResponderKind,
    type LocaleTranslator,
    type TeamCatalog,
} from "./group-validation";

/** GroupCreatePage 与 GroupManageDrawer 共享的群设置/图标/模型/能力目录表单状态。 */
export function useGroupSettingsForm(
    ctx: ExtensionHostContext,
    tr: LocaleTranslator,
    initial?: { groupName?: string },
) {
    const groupName = ref(initial?.groupName ?? "");
    const groupIcon = ref("");
    const iconInputRef = ref<HTMLInputElement | null>(null);
    const bulletin = ref("");
    const executionMode = ref<"sequential" | "parallel">("sequential");
    const defaultResponderKind = ref<GroupResponderKind>("member");
    const defaultResponderMemberKey = ref("");
    const defaultProvider = ref("");
    const defaultModel = ref("");
    const defaultThinkingLevel = ref("");
    const catalog = ref<TeamCatalog>({ tools: [], skills: [], extensions: [] });

    const selectedDefaultModel = computed(() =>
        defaultProvider.value && defaultModel.value ? `${defaultProvider.value}/${defaultModel.value}` : "",
    );

    function selectDefaultModel(val: string) {
        if (!val) {
            defaultProvider.value = "";
            defaultModel.value = "";
        } else {
            const parsed = splitModelId(val);
            if (!parsed) return;
            defaultProvider.value = parsed.provider;
            defaultModel.value = parsed.model;
        }
    }

    async function onIconFileChange(e: Event) {
        const input = e.target as HTMLInputElement;
        const file = input.files?.[0];
        input.value = "";
        if (!file) return;
        try {
            groupIcon.value = await readGroupIconDataUrl(file);
        } catch (err: any) {
            ctx.ui.toast.error(err?.message || tr("读取头像失败", "Failed to load icon"));
        }
    }

    function clearIcon() {
        groupIcon.value = "";
    }

    async function loadCatalog() {
        const res = await ctx.api
            .ext<TeamCatalog>("/catalog", { silent: true })
            .catch(() => ({ tools: [], skills: [], extensions: [] }));
        if (res) catalog.value = res;
    }

    return {
        groupName,
        groupIcon,
        iconInputRef,
        bulletin,
        executionMode,
        defaultResponderKind,
        defaultResponderMemberKey,
        defaultProvider,
        defaultModel,
        defaultThinkingLevel,
        selectedDefaultModel,
        selectDefaultModel,
        onIconFileChange,
        clearIcon,
        catalog,
        loadCatalog,
    };
}
