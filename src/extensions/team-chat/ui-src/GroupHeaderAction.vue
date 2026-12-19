<script setup lang="ts">
import { UserGroupIcon } from "@heroicons/vue/24/outline";
import { defineVueExtensionView, useHostContext, pickLocaleText } from "@seedagent/sdk/ui";
import GroupManageDrawer from "./GroupManageDrawer.vue";

const props = defineProps<{ sessionKey?: string }>();
const ctx = useHostContext();
const tr = (zh: string, en: string) => pickLocaleText(ctx.locale, { zh, en });

const drawerView = defineVueExtensionView(GroupManageDrawer);

function openManage() {
    const key = props.sessionKey ?? ctx.session.key;
    if (!key) return;
    ctx.ui.openDrawer({
        id: "team-chat-manage",
        title: tr("群聊管理", "Group Management"),
        width: "xl",
        view: drawerView,
        props: { sessionKey: key },
    });
}
</script>

<template>
    <button type="button"
        class="btn btn-ghost btn-sm btn-circle text-base-content/70 hover:text-base-content"
        :title="tr('群聊管理与成员', 'Manage Group')"
        :aria-label="tr('群聊管理与成员', 'Manage Group')"
        @click="openManage">
        <UserGroupIcon class="h-5 w-5" />
    </button>
</template>
