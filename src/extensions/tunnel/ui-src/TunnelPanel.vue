<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import QRCode from "qrcode";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";

interface TunnelStateEx {
	status: "idle" | "connecting" | "ready" | "failed";
	url: string | null;
	error: string | null;
	lastReadyAt: number | null;
	pendingReconnect: number;
	urlVerified: boolean | null;
	configured: boolean;
	label: string;
}

interface TunnelFullState {
	serverPort: number;
	lanIps: string[];
	providers: Record<string, TunnelStateEx>;
}

const PROVIDER_IDS = ["ssh", "devbridge", "cloudflare"] as const;
type ProviderId = (typeof PROVIDER_IDS)[number];
type TabId = "lan" | ProviderId;

const TAB_LABELS: Record<ProviderId, string> = {
	ssh: "SSH",
	devbridge: "DevBridge",
	cloudflare: "Cloudflare",
};

const ctx = useHostContext();
const locale = ref(ctx.env.get().locale);
const unsubEnv = ctx.env.onChange((e) => {
	locale.value = e.locale;
});
const t = (zh: string, en: string) => pickLocaleText(locale.value, { zh, en });

const state = ref<TunnelFullState | null>(null);
const starting = reactive<Record<string, boolean>>({});
const stopping = reactive<Record<string, boolean>>({});
const selected = ref<TabId>("lan");
const selectedLanIp = ref("");
const lanQrDataUrl = ref("");
const providerQrDataUrl = ref("");
const lanUrlRef = ref<HTMLElement | null>(null);
const providerUrlRef = ref<HTMLElement | null>(null);

const stateRev: Record<string, number> = {};
const bumpRev = (id: string) => {
	stateRev[id] = (stateRev[id] ?? 0) + 1;
};

let pollTimer: ReturnType<typeof setTimeout> | null = null;
let mounted = false;

const SHARE_TOKEN_RETRY_COOLDOWN_MS = 5000;

const shareToken = ref("");
const shareTokenLoaded = ref(false);
const shareTokenLoading = ref(false);
const shareTokenError = ref<string | null>(null);
let lastShareTokenAttemptAt = 0;
let shareTokenInFlight: Promise<void> | null = null;

async function ensureShareToken(force = false): Promise<void> {
	if (shareTokenLoaded.value) return;
	if (shareTokenInFlight) return shareTokenInFlight;
	const now = Date.now();
	if (!force && lastShareTokenAttemptAt > 0 && now - lastShareTokenAttemptAt < SHARE_TOKEN_RETRY_COOLDOWN_MS) {
		return;
	}
	lastShareTokenAttemptAt = now;
	shareTokenLoading.value = true;
	if (force) shareTokenError.value = null;
	shareTokenInFlight = ctx.api
		.ext<{ shareToken?: string }>("/share-token", { method: "POST", silent: true })
		.then((res) => {
			shareToken.value = res?.shareToken?.trim() ?? "";
			shareTokenLoaded.value = true;
			shareTokenError.value = null;
		})
		.catch((e: unknown) => {
			// 按需获取失败时不锁死已加载态，记录错误并允许冷却后自动重试或手动重试
			lastShareTokenAttemptAt = Date.now();
			const msg = e instanceof Error
				? e.message
				: typeof e === "object" && e !== null && "message" in e && typeof (e as { message?: unknown }).message === "string"
					? (e as { message: string }).message
					: typeof e === "string"
						? e
						: "";
			shareTokenError.value = msg.trim() || t("获取访问令牌失败", "Failed to fetch access token");
		})
		.finally(() => {
			shareTokenLoading.value = false;
			shareTokenInFlight = null;
		});
	return shareTokenInFlight;
}

const token = computed(() => shareToken.value);
const activeLanIp = computed(() => {
	const ips = state.value?.lanIps ?? [];
	return ips.includes(selectedLanIp.value) ? selectedLanIp.value : ips[0] ?? "";
});

const lanShareUrl = computed(() => {
	if (!token.value || !activeLanIp.value || !state.value?.serverPort) return null;
	return `http://${activeLanIp.value}:${state.value.serverPort}/#token=${encodeURIComponent(token.value)}`;
});

const lanConnectUrl = computed(() =>
	activeLanIp.value && state.value?.serverPort ? `http://${activeLanIp.value}:${state.value.serverPort}` : "",
);

const activeProviderId = computed<ProviderId | null>(() => (selected.value === "lan" ? null : selected.value));
const activeProviderState = computed<TunnelStateEx | null>(() =>
	activeProviderId.value ? state.value?.providers[activeProviderId.value] ?? null : null,
);

const providerCardTitle = computed(() => {
	switch (activeProviderId.value) {
		case "ssh":
			return t("SSH 反向隧道", "SSH Reverse Tunnel");
		case "devbridge":
			return t("DevBridge 隧道", "DevBridge Tunnel");
		case "cloudflare":
			return "Cloudflare Tunnel";
		default:
			return activeProviderState.value?.label || "";
	}
});

const providerShareUrl = computed(() => {
	const st = activeProviderState.value;
	if (!st || st.status !== "ready" || !st.url || !token.value) return null;
	return `${st.url}/#token=${encodeURIComponent(token.value)}`;
});

const providerConnectUrl = computed(() => {
	const st = activeProviderState.value;
	return st?.status === "ready" && st.url ? st.url : "";
});

const unconfiguredTip = computed(() => {
	switch (activeProviderId.value) {
		case "ssh":
			return t(
				"请先在「移动端隧道」扩展设置中填写 VPS 地址与管理账号密码。",
				"Configure VPS host and admin password in the Tunnel extension settings first.",
			);
		case "devbridge":
			return t(
				"请先在「移动端隧道」扩展设置中填写 DevBridge API Key。",
				"Configure DevBridge API Key in the Tunnel extension settings first.",
			);
		case "cloudflare":
			return t(
				"Cloudflare Tunnel 支持零配置快速模式（无需 Token），如需固定域名请在扩展设置中同时填写 Token 与公网 URL。",
				"Cloudflare Tunnel supports zero-config quick mode; fill both Token and Public URL in extension settings for a fixed domain.",
			);
		default:
			return t("请先在「移动端隧道」扩展设置中补全该通道凭据。", "Please configure credentials in extension settings first.");
	}
});

const unverifiedTip = computed(() => {
	switch (activeProviderId.value) {
		case "ssh":
			return t(
				"SSH 隧道已建立，但公网探测未通过：请检查 VPS 防火墙/安全组是否放行远端转发端口（默认 18799），以及 sshd_config 中 GatewayPorts 是否设为 yes/clientspecified。",
				"SSH tunnel is up, but public probe failed: check VPS firewall/security group for the forwarded port (default 18799) and GatewayPorts in sshd_config.",
			);
		case "devbridge":
			return t(
				"DevBridge 隧道已建立，但公网探测未通过：请确认 DevBridge 控制面隧道状态正常且端口映射配置无误。",
				"DevBridge tunnel is up, but public probe failed: verify tunnel status and port mapping in DevBridge.",
			);
		case "cloudflare":
			return t(
				"Cloudflare 隧道已建立，但公网探测未通过：请检查 Cloudflare Zero Trust Public Hostname 与扩展设置中的 Public URL 是否一致。",
				"Cloudflare tunnel is up, but public probe failed: check Cloudflare Zero Trust Public Hostname and configured Public URL.",
			);
		default:
			return t(
				"隧道已建立，但公网可达性探测未通过，请检查防火墙或安全组端口。",
				"Tunnel is up, but public probe failed. Check firewall rules.",
			);
	}
});

const providerBottomHint = computed(() => {
	switch (activeProviderId.value) {
		case "ssh":
			return t(
				"SSH 反向隧道通过自有 VPS 转发端口，适合已有云服务器且需要低延迟直连的场景。",
				"SSH reverse tunnel forwards via your own VPS for direct low-latency access.",
			);
		case "devbridge":
			return t(
				"DevBridge 提供免自建服务器的中继穿透通道，支持自动重连与固定入口。",
				"DevBridge provides managed relay tunneling with automatic reconnect.",
			);
		case "cloudflare":
			return t(
				"Cloudflare Tunnel 通过 HTTPS 安全暴露本地服务，无需开放公网端口。未配置 Token 时为快速模式，使用临时随机域名（每次重连都会变化）。",
				"Cloudflare Tunnel exposes your local server over HTTPS without opening inbound ports. Without a Token it runs in quick mode with a temporary random domain that changes on every reconnect.",
			);
		default:
			return "";
	}
});

const needsShareToken = computed(() => {
	if (!state.value) return false;
	if (state.value.lanIps.length > 0) return true;
	return Object.values(state.value.providers).some((p) => p?.status === "ready" && Boolean(p.url));
});

watch(
	needsShareToken,
	(needed) => {
		if (needed) void ensureShareToken();
	},
	{ immediate: true },
);

watch(
	lanShareUrl,
	(url) => {
		lanQrDataUrl.value = "";
		if (!url) return;
		QRCode.toDataURL(url, { margin: 1, width: 320 })
			.then((data) => {
				if (lanShareUrl.value === url) lanQrDataUrl.value = data;
			})
			.catch(() => {
				if (lanShareUrl.value === url) lanQrDataUrl.value = "";
			});
	},
	{ immediate: true },
);

watch(
	providerShareUrl,
	(url) => {
		providerQrDataUrl.value = "";
		if (!url) return;
		QRCode.toDataURL(url, { margin: 1, width: 320 })
			.then((data) => {
				if (providerShareUrl.value === url) providerQrDataUrl.value = data;
			})
			.catch(() => {
				if (providerShareUrl.value === url) providerQrDataUrl.value = "";
			});
	},
	{ immediate: true },
);

function dotClass(id: ProviderId): string {
	const st = state.value?.providers[id] ?? null;
	if (starting[id]) return "bg-info animate-pulse";
	if (stopping[id]) return "bg-warning animate-pulse";
	switch (st?.status) {
		case "ready": return "bg-success";
		case "connecting": return "bg-info";
		case "failed": return "bg-error";
		case "idle": return "bg-base-content/30";
		default: return "bg-base-content/20";
	}
}

function badgeClass(id: ProviderId): string {
	const st = state.value?.providers[id] ?? null;
	if (starting[id]) return "badge-info";
	if (stopping[id]) return "badge-warning";
	switch (st?.status) {
		case "ready": return "badge-success";
		case "connecting": return "badge-info";
		case "failed": return "badge-error";
		default: return "badge-ghost";
	}
}

function statusLabel(id: ProviderId): string {
	const st = state.value?.providers[id] ?? null;
	if (starting[id]) return t("连接中…", "Connecting…");
	if (stopping[id]) return t("断开中…", "Stopping…");
	switch (st?.status) {
		case "ready": return t("已连接", "Ready");
		case "connecting": return t("连接中", "Connecting");
		case "failed": return t("失败", "Failed");
		default: return t("未启动", "Idle");
	}
}

const loadError = ref<string | null>(null);

async function copyText(text: string | null, fallbackEl?: HTMLElement | null) {
	if (!text) return;
	const ok = await ctx.ui.writeClipboard(text);
	if (ok) {
		ctx.ui.toast.success(t("已复制", "Copied"), 2000);
		return;
	}
	if (fallbackEl) {
		try {
			globalThis.getSelection()?.selectAllChildren(fallbackEl);
		} catch {
			// ignore selection errors
		}
	}
	ctx.ui.toast.error(t("自动复制失败，已为您选中链接，请按 Ctrl/Cmd+C 复制", "Copy failed — link selected for manual copy"));
}

async function refreshState(silent = true) {
	const revSnapshot: Record<string, number> = {};
	for (const id of PROVIDER_IDS) revSnapshot[id] = stateRev[id] ?? 0;
	try {
		const next = await ctx.api.ext<TunnelFullState>("/state", { silent });
		loadError.value = null;
		const prev = state.value;
		const merged: Record<string, TunnelStateEx> = {};
		const ids = new Set<string>([...PROVIDER_IDS, ...Object.keys(next.providers ?? {})]);
		for (const id of ids) {
			const stale = (revSnapshot[id] ?? 0) !== (stateRev[id] ?? 0);
			merged[id] = stale
				? prev?.providers[id] ?? next.providers?.[id]
				: next.providers?.[id] ?? prev?.providers[id];
		}
		state.value = {
			serverPort: next.serverPort ?? prev?.serverPort ?? 0,
			lanIps: next.lanIps ?? prev?.lanIps ?? [],
			providers: merged,
		};
		if (state.value.lanIps.length && !state.value.lanIps.includes(selectedLanIp.value)) {
			selectedLanIp.value = state.value.lanIps[0];
		}
		if (needsShareToken.value && !shareTokenLoaded.value && !shareTokenLoading.value) {
			void ensureShareToken(!silent);
		}
	} catch (e: any) {
		if (!state.value) {
			loadError.value = e?.message || t("加载隧道状态失败", "Failed to load tunnel status");
		}
	}
}

async function control(id: ProviderId, action: "start" | "stop") {
	const busy = action === "start" ? starting : stopping;
	if (busy[id]) return;
	busy[id] = true;
	bumpRev(id);
	try {
		const nextProvider = await ctx.api.ext<TunnelStateEx>(`/${action}/${encodeURIComponent(id)}`, {
			method: "POST",
		});
		bumpRev(id);
		if (state.value) {
			state.value = {
				...state.value,
				providers: { ...state.value.providers, [id]: nextProvider },
			};
		}
	} catch {
		// toast 已由宿主弹出
	} finally {
		busy[id] = false;
	}
}

function schedulePoll() {
	if (!mounted) return;
	pollTimer = setTimeout(async () => {
		await refreshState(true);
		schedulePoll();
	}, 3000);
}

onMounted(async () => {
	mounted = true;
	await refreshState(false);
	schedulePoll();
});

onUnmounted(() => {
	mounted = false;
	if (pollTimer !== null) clearTimeout(pollTimer);
	unsubEnv();
});
</script>

<template>
	<div class="space-y-4">
		<!-- Tab 栏：局域网 + 各远程隧道 provider -->
		<div role="tablist" class="tabs tabs-box tabs-sm flex flex-wrap justify-center gap-1">
			<button type="button" role="tab" class="tab gap-1.5" :class="{ 'tab-active': selected === 'lan' }"
				@click="selected = 'lan'">
				<span>{{ t("局域网", "LAN") }}</span>
				<span class="w-1.5 h-1.5 rounded-full"
					:class="state?.lanIps?.length ? 'bg-success' : 'bg-base-content/20'"></span>
			</button>
			<button v-for="pid in PROVIDER_IDS" :key="pid" type="button" role="tab" class="tab gap-1.5"
				:class="{ 'tab-active': selected === pid }" @click="selected = pid">
				<span class="truncate">{{ TAB_LABELS[pid] }}</span>
				<span class="w-1.5 h-1.5 rounded-full shrink-0" :class="dotClass(pid)"></span>
			</button>
		</div>

		<!-- 局域网直连卡片 -->
		<div v-if="selected === 'lan'" class="text-center">
			<p class="text-sm text-base-content/60 mb-4">
				{{ t("手机与电脑连接同一 Wi-Fi，扫码即可访问", "Scan on the same Wi-Fi network to connect") }}
			</p>
			<template v-if="state?.lanIps?.length && token">
				<div class="flex flex-wrap justify-center gap-1.5 mb-4">
					<button v-for="ip in state.lanIps" :key="ip" type="button" class="btn btn-xs"
						:class="ip === activeLanIp ? 'btn-primary' : 'btn-outline'" @click="selectedLanIp = ip">
						{{ ip }}
					</button>
				</div>
				<template v-if="lanShareUrl">
					<div class="flex justify-center mb-4">
						<img v-if="lanQrDataUrl" :src="lanQrDataUrl" :alt="t('局域网访问二维码', 'LAN QR Code')"
							class="w-60 h-60 rounded-2xl border border-base-300 bg-white object-contain p-3" />
						<div v-else class="w-60 h-60 rounded-2xl border border-base-300 bg-base-200/40 flex items-center justify-center">
							<span class="loading loading-spinner loading-md"></span>
						</div>
					</div>
					<p ref="lanUrlRef" class="text-xs text-base-content/60 mb-3 break-all select-all">{{ lanShareUrl }}</p>
					<button type="button" class="btn btn-outline btn-sm mb-2" @click="copyText(lanShareUrl, lanUrlRef)">
						{{ t("复制访问链接", "Copy URL") }}
					</button>
				</template>
				<div v-if="lanConnectUrl" class="mt-4 rounded-xl bg-base-200/40 p-3 text-left">
					<p class="text-xs font-medium mb-2 text-base-content/70">{{ t("客户端直连信息", "App Connection") }}</p>
					<div class="text-xs font-mono space-y-1">
						<p class="break-all">{{ t("地址：", "URL: ") }}<span class="select-all text-primary">{{ lanConnectUrl }}</span></p>
						<p class="break-all">{{ t("令牌：", "Token: ") }}<span class="select-all text-primary">{{ token }}</span></p>
					</div>
					<p class="text-[11px] text-base-content/50 mt-2">
						{{ t("手机扫码打开后将自动写入网关地址与访问令牌；若手机无法访问，请检查本机防火墙是否放行端口，并确认路由器未开启 AP 隔离。", "Mobile clients automatically configure the gateway URL and token after scanning. If unreachable, check local firewall rules and router AP isolation.") }}
					</p>
				</div>
			</template>
			<div v-else-if="state && !state.lanIps?.length" class="text-sm text-warning py-4">
				{{ t("未检测到可用局域网 IP", "No LAN IP detected") }}
			</div>
			<div v-else-if="state && shareTokenLoaded && !token" class="text-sm text-warning py-4">
				{{ t("未配置访问令牌（BEARER_TOKEN）", "BEARER_TOKEN is not configured") }}
			</div>
			<div v-else-if="state && shareTokenError" class="alert alert-error text-sm justify-between">
				<span class="text-left break-words">{{ shareTokenError }}</span>
				<button type="button" class="btn btn-xs btn-ghost shrink-0" :disabled="shareTokenLoading"
					@click="ensureShareToken(true)">
					{{ t("重试", "Retry") }}
				</button>
			</div>
			<div v-else-if="loadError" class="alert alert-error text-sm justify-between">
				<span>{{ loadError }}</span>
				<button type="button" class="btn btn-xs btn-ghost" @click="refreshState(false)">
					{{ t("重试", "Retry") }}
				</button>
			</div>
			<div v-else class="py-8">
				<span class="loading loading-spinner loading-md"></span>
			</div>
		</div>

		<!-- 远程隧道 provider 卡片 -->
		<div v-else-if="activeProviderId" class="rounded-xl bg-base-200/40 p-3 text-left">
			<div class="flex items-center justify-between gap-2 mb-2">
				<p class="text-xs font-medium text-base-content/70">
					{{ providerCardTitle || TAB_LABELS[activeProviderId] }}
				</p>
				<span class="badge badge-sm shrink-0" :class="badgeClass(activeProviderId)">
					{{ statusLabel(activeProviderId) }}
				</span>
			</div>

			<div v-if="!activeProviderState && loadError" class="alert alert-error text-sm justify-between my-2">
				<span>{{ loadError }}</span>
				<button type="button" class="btn btn-xs btn-ghost" @click="refreshState(false)">
					{{ t("重试", "Retry") }}
				</button>
			</div>
			<div v-else-if="!activeProviderState" class="py-6 text-center">
				<span class="loading loading-spinner loading-md"></span>
			</div>
			<p v-else-if="!activeProviderState.configured" class="text-xs text-warning mt-2">
				{{ unconfiguredTip }}
			</p>

			<template v-else-if="activeProviderState">
				<div v-if="activeProviderState.status === 'failed' && activeProviderState.error"
					class="alert alert-error text-xs my-2 break-words">
					{{ activeProviderState.error }}
				</div>
				<p v-if="activeProviderState.status === 'failed' && activeProviderState.pendingReconnect > 0"
					class="text-xs text-warning my-1.5">
					{{ t(
						`正在自动退避重连（第 ${activeProviderState.pendingReconnect} 次尝试）…`,
						`Automatically reconnecting (attempt #${activeProviderState.pendingReconnect})…`,
					) }}
				</p>
				<!-- 终态失败（无自动重连）：鉴权/凭据类错误不会自愈，需用户检查配置后手动重连 -->
				<p v-else-if="activeProviderState.status === 'failed'"
					class="text-xs text-base-content/60 my-1.5">
					{{ t(
						"若为鉴权/凭据错误，请在「移动端隧道」扩展设置中检查后手动重新开启隧道。",
						"For auth/credential errors, check the Tunnel extension settings and start the tunnel again manually.",
					) }}
				</p>
				<div v-if="activeProviderState.status === 'ready' && activeProviderState.urlVerified === false"
					class="alert alert-warning text-xs my-2">
					{{ unverifiedTip }}
				</div>
				<div v-if="activeProviderState.status === 'ready' && shareTokenLoaded && !token"
					class="alert alert-warning text-xs my-2">
					{{ t("隧道已连接，但服务端未配置访问令牌（BEARER_TOKEN），无法生成免密访问二维码。", "Tunnel is ready, but BEARER_TOKEN is not configured on the server.") }}
				</div>
				<div v-if="activeProviderState.status === 'ready' && activeProviderState.url && shareTokenError"
					class="alert alert-error text-xs justify-between my-2">
					<span class="break-words">{{ shareTokenError }}</span>
					<button type="button" class="btn btn-xs btn-ghost shrink-0" :disabled="shareTokenLoading"
						@click="ensureShareToken(true)">
						{{ t("重试", "Retry") }}
					</button>
				</div>
				<div v-if="activeProviderState.status === 'connecting' || starting[activeProviderId] || (activeProviderState.status === 'ready' && activeProviderState.url && shareTokenLoading && !token && !shareTokenError)"
					class="py-3 text-center">
					<span class="loading loading-spinner loading-md"></span>
				</div>

				<template v-if="providerShareUrl">
					<div class="flex justify-center my-3">
						<img v-if="providerQrDataUrl" :src="providerQrDataUrl" :alt="t('隧道二维码', 'Tunnel QR Code')"
							class="w-56 h-56 rounded-2xl border border-base-300 bg-white object-contain p-3" />
						<div v-else class="w-56 h-56 rounded-2xl border border-base-300 bg-base-100/60 flex items-center justify-center">
							<span class="loading loading-spinner loading-md"></span>
						</div>
					</div>
					<p ref="providerUrlRef" class="text-xs text-base-content/60 mb-2 break-all select-all">{{ providerShareUrl }}</p>
					<button type="button" class="btn btn-outline btn-sm mb-2" @click="copyText(providerShareUrl, providerUrlRef)">
						{{ t("复制访问链接", "Copy URL") }}
					</button>
					<div class="mt-3 rounded-lg bg-base-100/60 p-2 text-xs font-mono space-y-1">
						<p class="break-all">{{ t("地址：", "URL: ") }}<span class="select-all text-primary">{{ providerConnectUrl }}</span></p>
						<p class="break-all">{{ t("令牌：", "Token: ") }}<span class="select-all text-primary">{{ token }}</span></p>
					</div>
					<p class="text-[11px] text-base-content/50 mt-2">
						{{ t("移动端打开链接或扫码后将自动配置访问令牌；地址栏中的令牌参数会立即抹除。", "Opening or scanning the link on mobile auto-configures the token and strips it from the URL bar.") }}
					</p>
				</template>

				<div class="flex justify-center mt-4">
					<button v-if="activeProviderState.status === 'idle' || activeProviderState.status === 'failed'"
						type="button" class="btn btn-primary btn-sm" :disabled="starting[activeProviderId]"
						@click="control(activeProviderId, 'start')">
						<span v-if="starting[activeProviderId]" class="loading loading-spinner loading-xs"></span>
						{{ t("开启隧道", "Start Tunnel") }}
					</button>
					<button v-else type="button" class="btn btn-ghost btn-sm" :disabled="stopping[activeProviderId]"
						@click="control(activeProviderId, 'stop')">
						<span v-if="stopping[activeProviderId]" class="loading loading-spinner loading-xs"></span>
						{{ t("断开隧道", "Stop Tunnel") }}
					</button>
				</div>
				<p v-if="activeProviderState.status !== 'idle' && activeProviderState.status !== 'failed'"
					class="text-[11px] text-base-content/50 mt-2 text-center">
					{{ t("断开隧道后将自动释放所占用的转发端口，但此前发出的链接将失效。", "Stopping the tunnel releases its forwarded port and invalidates shared links.") }}
				</p>

				<p v-if="providerBottomHint" class="text-[11px] text-base-content/50 mt-3 text-center">
					{{ providerBottomHint }}
				</p>
			</template>
		</div>
	</div>
</template>
