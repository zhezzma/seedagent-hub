<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import QRCode from "qrcode";
import { pickLocaleText, useHostContext } from "@seedagent/sdk/ui";
import type { ChannelWechatLoginSessionState } from "../types.js";

type QrLoginStatus = "idle" | ChannelWechatLoginSessionState["status"];

interface QrLoginStartPayload {
	sessionKey: string;
	qrcode: string;
	qrcodeUrl: string;
}

type QrLoginWaitPayload = ChannelWechatLoginSessionState;

const ctx = useHostContext();
const locale = ref(ctx.env.get().locale);
const unsubEnv = ctx.env.onChange((e) => {
	locale.value = e.locale;
});

const isStarting = ref(false);
const sessionKey = ref("");
const qrCodeSrc = ref("");
const accountId = ref("");
const status = ref<QrLoginStatus>("idle");
const errorMessage = ref("");

let active = false;
let generation = 0;
let lastQrcodeUrl = "";
let pollTimer: ReturnType<typeof setTimeout> | null = null;

function renderQrCode(url: string | undefined, key: string, gen: number): Promise<boolean> {
	const trimmed = url?.trim() ?? "";
	if (!trimmed || trimmed === lastQrcodeUrl) return Promise.resolve(true);
	lastQrcodeUrl = trimmed;
	return QRCode.toDataURL(trimmed, { margin: 1, width: 320 })
		.then((dataUrl) => {
			if (active && gen === generation && sessionKey.value === key) {
				qrCodeSrc.value = dataUrl;
			}
			return true;
		})
		.catch((err) => {
			if (lastQrcodeUrl === trimmed) {
				lastQrcodeUrl = "";
			}
			if (active && gen === generation && sessionKey.value === key) {
				stopPolling();
				qrCodeSrc.value = "";
				status.value = "failed";
				errorMessage.value = err instanceof Error && err.message
					? err.message
					: t("二维码生成失败，请重试", "Failed to generate QR code, please retry");
			}
			return false;
		});
}

const t = (zh: string, en: string) => pickLocaleText(locale.value, { zh, en });

const statusText = computed(() => {
	if (isStarting.value) return t("正在获取二维码…", "Generating QR code…");
	switch (status.value) {
		case "pending":
			return t("请使用微信扫描下方二维码确认登录", "Scan the QR code with WeChat to log in");
		case "connected":
			return t("微信登录成功", "WeChat connected");
		case "expired":
			return t("二维码已过期，请重新获取", "QR code expired, please retry");
		case "failed":
			return t("登录失败", "Login failed");
		default:
			return t("准备登录…", "Preparing login…");
	}
});

function stopPolling() {
	if (pollTimer !== null) {
		clearTimeout(pollTimer);
		pollTimer = null;
	}
}

async function pollOnce(key: string, gen: number) {
	if (!key || !active || gen !== generation) return;
	const payload = await ctx.api.ext<QrLoginWaitPayload>("/login/wait", {
		method: "POST",
		body: { sessionKey: key, timeoutMs: 1000 },
		silent: true,
	});
	if (!active || gen !== generation || key !== sessionKey.value) return;
	status.value = payload.status;
	if (payload.status === "connected") {
		accountId.value = payload.accountId || "";
		errorMessage.value = "";
		stopPolling();
		return;
	}
	if (payload.status === "expired" || payload.status === "failed") {
		errorMessage.value = payload.error || "";
		stopPolling();
		return;
	}
	if (payload.status === "pending" && payload.qrcodeUrl) {
		void renderQrCode(payload.qrcodeUrl, key, gen);
	}
	pollTimer = setTimeout(async () => {
		try {
			await pollOnce(key, gen);
		} catch (e: unknown) {
			if (!active || gen !== generation) return;
			stopPolling();
			status.value = "failed";
			errorMessage.value = e instanceof Error ? e.message : String(e);
		}
	}, 1500);
}

async function startLogin() {
	stopPolling();
	const gen = ++generation;
	isStarting.value = true;
	status.value = "idle";
	errorMessage.value = "";
	qrCodeSrc.value = "";
	accountId.value = "";
	lastQrcodeUrl = "";
	sessionKey.value = "";
	try {
		const payload = await ctx.api.ext<QrLoginStartPayload>("/login/start", {
			method: "POST",
			silent: true,
		});
		if (!active || gen !== generation) return;
		sessionKey.value = payload.sessionKey;
		status.value = "pending";
		const qrOk = await renderQrCode(payload.qrcodeUrl, payload.sessionKey, gen);
		if (!active || gen !== generation || !qrOk) return;
		isStarting.value = false;
		await pollOnce(payload.sessionKey, gen);
	} catch (e: unknown) {
		if (!active || gen !== generation) return;
		status.value = "failed";
		errorMessage.value = e instanceof Error ? e.message : String(e);
		ctx.ui.toast.error(errorMessage.value, 4000);
	} finally {
		if (gen === generation) isStarting.value = false;
	}
}

onMounted(() => {
	active = true;
	void startLogin();
});

onUnmounted(() => {
	active = false;
	generation++;
	stopPolling();
	unsubEnv();
});
</script>

<template>
	<div class="text-center">
		<p class="text-sm text-base-content/60 mb-6">{{ statusText }}</p>

		<div v-if="qrCodeSrc && status !== 'connected'" class="flex justify-center mb-6">
			<img
				:src="qrCodeSrc"
				:alt="t('微信登录二维码', 'WeChat login QR code')"
				class="w-64 h-64 rounded-2xl border border-base-300 bg-white object-contain p-3"
			/>
		</div>

		<div v-else-if="isStarting || (status === 'pending' && !qrCodeSrc)" class="py-10">
			<span class="loading loading-spinner loading-lg"></span>
		</div>

		<div v-else-if="status === 'connected'" class="py-10 flex flex-col items-center gap-3">
			<div class="w-16 h-16 rounded-full bg-success/15 text-success flex items-center justify-center text-3xl">✓</div>
			<p class="text-lg font-medium">{{ t("微信登录成功", "WeChat connected") }}</p>
			<p v-if="accountId" class="text-xs font-mono text-base-content/60">
				{{ t("账号 ID：", "Account ID: ") }}{{ accountId }}
			</p>
		</div>

		<div v-if="status === 'expired' || status === 'failed'" class="mt-3">
			<button type="button" class="btn btn-primary btn-sm" @click="startLogin">
				{{ t("重新获取二维码", "Retry") }}
			</button>
		</div>

		<div v-if="errorMessage" class="mt-4 text-sm text-error break-words">
			{{ errorMessage }}
		</div>
	</div>
</template>
