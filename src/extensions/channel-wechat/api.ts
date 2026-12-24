import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ChannelWechatError } from './types.js';
import { assertWechatCredentialsReady, getWechatContext } from './ctx.js';

export const ILINK_API_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
const DEFAULT_API_TIMEOUT_MS = 15_000;
const CDN_MEDIA_TIMEOUT_MS = 60_000;
/** 二维码状态轮询是服务端 hold 的长轮询（2.4.x 协议），超时后视为 wait 继续。 */
const QR_LONG_POLL_TIMEOUT_MS = 35_000;
// 协议同步基线：上游 openclaw-weixin 2.4.9-beta.0。服务端可能按版本号门控新特性
// （binded_redirect / local_token_list / upload_full_url 均为 2.3.1+ 行为），
// 因此此处上报协议基线版本而非本地包版本，避免被按旧协议对待。
const CHANNEL_VERSION = '2.4.9-seedagent';
// base_info.bot_agent：UA 式观测标识（对齐上游 2.3.1），仅用于服务端日志归因，不参与鉴权。
const BOT_AGENT = 'seedagent';
// 上游 npm 包 package.json 顶层 ilink_appid 固定为 "bot"。
const ILINK_APP_ID = 'bot';
// iLink-App-ClientVersion：uint32 编码 0x00MMNNPP（major<<16 | minor<<8 | patch）。
// 上游 2.4.9 → (2<<16)|(4<<8)|9 = 132105。
const ILINK_APP_CLIENT_VERSION = String((2 << 16) | (4 << 8) | 9);

export interface WeixinApiOptions {
    baseUrl: string;
    token?: string;
    timeoutMs?: number;
}

export interface WeixinQrStatusResponse {
    status?: 'wait' | 'scaned' | 'confirmed' | 'expired' | 'scaned_but_redirect' | 'need_verifycode' | 'verify_code_blocked' | 'binded_redirect';
    bot_token?: string;
    ilink_bot_id?: string;
    baseurl?: string;
    ilink_user_id?: string;
    /** scaned_but_redirect 时下发的 IDC 轮询新主机。 */
    redirect_host?: string;
}

export interface WeixinGetUpdatesResponse {
    ret?: number;
    errcode?: number;
    errmsg?: string;
    msgs?: any[];
    get_updates_buf?: string;
    longpolling_timeout_ms?: number;
}

export interface WeixinMediaUploadUrlResponse {
    upload_param?: string;
    thumb_upload_param?: string;
    /** 服务端直发的完整上传 URL，存在时优先于 upload_param 拼接。 */
    upload_full_url?: string;
}

interface WeixinSendMessageResponse {
    ret?: number;
    errcode?: number;
    errmsg?: string;
}

interface WeixinGetConfigResponse {
    ret?: number;
    errcode?: number;
    errmsg?: string;
    typing_ticket?: string;
}

interface WeixinSendTypingResponse {
    ret?: number;
    errcode?: number;
    errmsg?: string;
}

function buildBaseInfo() {
    return { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT };
}

function ensureTrailingSlash(url: string): string {
    return url.endsWith('/') ? url : `${url}/`;
}

function randomWechatUin(): string {
    const uint32 = randomBytes(4).readUInt32BE(0);
    return Buffer.from(String(uint32), 'utf-8').toString('base64');
}

function buildJsonHeaders(token: string | undefined) {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        AuthorizationType: 'ilink_bot_token',
        'X-WECHAT-UIN': randomWechatUin(),
        ...buildCommonHeaders(),
    };
    if (token?.trim()) {
        headers.Authorization = `Bearer ${token.trim()}`;
    }
    return headers;
}

/**
 * iLink 公共应用头（对齐上游 buildCommonHeaders）。
 * 协议约定：GET 轮询（get_qrcode_status）只带这两个头，
 * 不添加 AuthorizationType / Authorization / X-WECHAT-UIN。
 */
function buildCommonHeaders(): Record<string, string> {
    return {
        'iLink-App-Id': ILINK_APP_ID,
        'iLink-App-ClientVersion': ILINK_APP_CLIENT_VERSION,
    };
}

/**
 * uint64 无损 JSON 解析（对齐上游 2.4.9 parseWeixinApiJson）。
 * message_id / msg_id / svr_id 在协议里是 uint64，直接 JSON.parse 会丢精度；
 * 此扫描器只重写真正的对象属性值，不会误伤字符串内容。
 */
const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id']);

export function parseWeixinApiJson<T>(rawText: string): T {
    let output = '';
    let index = 0;
    while (index < rawText.length) {
        if (rawText[index] !== '"') {
            output += rawText[index++];
            continue;
        }

        const stringStart = index;
        index++;
        let escaped = false;
        while (index < rawText.length) {
            const char = rawText[index++];
            if (escaped) {
                escaped = false;
            } else if (char === '\\') {
                escaped = true;
            } else if (char === '"') {
                break;
            }
        }
        const stringToken = rawText.slice(stringStart, index);
        output += stringToken;

        let cursor = index;
        while (/\s/.test(rawText[cursor] ?? '')) cursor++;
        if (rawText[cursor] !== ':') continue;

        let key: unknown;
        try {
            key = JSON.parse(stringToken);
        } catch {
            continue;
        }
        if (typeof key !== 'string' || !LOSSLESS_ID_FIELDS.has(key)) continue;

        output += rawText.slice(index, cursor + 1);
        cursor++;
        while (/\s/.test(rawText[cursor] ?? '')) {
            output += rawText[cursor++];
        }
        const numberStart = cursor;
        if (rawText[cursor] === '-') cursor++;
        while (/\d/.test(rawText[cursor] ?? '')) cursor++;
        if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === '-')) {
            output += `"${rawText.slice(numberStart, cursor)}"`;
            index = cursor;
        } else {
            index = numberStart;
        }
    }
    return JSON.parse(output) as T;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
    assertWechatCredentialsReady();
    let response: Response;
    try {
        response = await fetch(url, init);
    } catch (error) {
        throw new ChannelWechatError(502, error instanceof Error ? error.message : String(error));
    }

    if (!response.ok) {
        let detail = '';
        try {
            // 保留服务端响应体片段（含 errmsg），否则排障只有裸状态码
            detail = (await response.text()).slice(0, 200);
        } catch {
            // body 不可读时退回状态码
        }
        throw new ChannelWechatError(502, `Upstream request failed with status ${response.status}${detail ? `: ${detail}` : ''}`);
    }

    try {
        return parseWeixinApiJson<T>(await response.text());
    } catch (error) {
        if (error instanceof ChannelWechatError) throw error;
        throw new ChannelWechatError(502, 'Upstream returned invalid JSON');
    }
}

async function postJson<T>(params: {
    baseUrl: string;
    endpoint: string;
    token?: string;
    body: Record<string, unknown>;
    timeoutMs?: number;
}): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS);
    try {
        return await fetchJson<T>(new URL(params.endpoint, ensureTrailingSlash(params.baseUrl)).toString(), {
            method: 'POST',
            headers: buildJsonHeaders(params.token),
            body: JSON.stringify({ ...params.body, base_info: buildBaseInfo() }),
            signal: controller.signal,
        });
    } catch (error) {
        // fetchJson 会把 AbortError 包装成 ChannelWechatError，只能用 signal 状态回溯真实原因
        if (controller.signal.aborted) {
            throw new ChannelWechatError(408, 'Upstream request timed out');
        }
        throw error;
    } finally {
        clearTimeout(timeout);
    }
}

function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
    const cipher = createCipheriv('aes-128-ecb', key, null);
    return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
    const decipher = createDecipheriv('aes-128-ecb', key, null);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function aesEcbPaddedSize(plaintextSize: number): number {
    return Math.ceil((plaintextSize + 1) / 16) * 16;
}

function buildDownloadUrl(encryptedQueryParam: string, cdnBaseUrl = CDN_BASE_URL): string {
    return `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`;
}

function buildUploadUrl(uploadParam: string, fileKey: string, cdnBaseUrl = CDN_BASE_URL): string {
    return `${cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(fileKey)}`;
}

function buildTextMessageBody(params: {
    toUserId: string;
    text: string;
    contextToken?: string;
}) {
    return {
        msg: {
            from_user_id: '',
            to_user_id: params.toUserId,
            client_id: buildClientId(),
            message_type: 2,
            message_state: 2,
            item_list: [{
                type: 1,
                text_item: {
                    text: params.text,
                },
            }],
            context_token: params.contextToken,
        },
    };
}

/** 出站消息客户端 ID；用加密随机源避免并发碰撞（对齐上游 randomBytes(4)）。 */
function buildClientId(): string {
    return `seedagent-weixin-${Date.now()}-${randomBytes(4).toString('hex')}`;
}

export async function fetchQrCode(baseUrl = ILINK_API_BASE_URL, localTokenList: string[] = []): Promise<{ qrcode: string; qrcodeUrl: string }> {
    // 上游 2.3.1 起 get_bot_qrcode 改为 POST 并携带本地最近 bot token，
    // 服务端据此识别“已绑定到本端”的 bot 并下发 binded_redirect，避免重复发放会话。
    const tokens = localTokenList.filter((token) => typeof token === 'string' && token.trim().length > 0);
    // 上游 getLocalBotTokenList 语义：最新账号优先（倒序取 10 个）
    const recentTokens = tokens.slice(-10).reverse();
    const url = new URL('ilink/bot/get_bot_qrcode', ensureTrailingSlash(baseUrl));
    url.searchParams.set('bot_type', '3');
    const json = await fetchJson<{ qrcode?: string; qrcode_img_content?: string }>(url.toString(), {
        method: 'POST',
        headers: buildJsonHeaders(undefined),
        body: JSON.stringify({ local_token_list: recentTokens }),
        signal: AbortSignal.timeout(DEFAULT_API_TIMEOUT_MS),
    });

    if (!json.qrcode || !json.qrcode_img_content) {
        throw new ChannelWechatError(502, 'Missing QR code fields from upstream');
    }

    return {
        qrcode: json.qrcode,
        qrcodeUrl: json.qrcode_img_content,
    };
}

export async function pollQrStatus(qrcode: string, opts: { baseUrl?: string; verifyCode?: string; timeoutMs?: number; abortSignal?: AbortSignal } = {}): Promise<WeixinQrStatusResponse> {
    assertWechatCredentialsReady();
    const baseUrl = opts.baseUrl ?? ILINK_API_BASE_URL;
    const timeoutMs = opts.timeoutMs ?? QR_LONG_POLL_TIMEOUT_MS;
    let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
    if (opts.verifyCode) {
        endpoint += `&verify_code=${encodeURIComponent(opts.verifyCode)}`;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    let externalAbortHandler: (() => void) | undefined;
    if (opts.abortSignal) {
        if (opts.abortSignal.aborted) {
            controller.abort();
        } else {
            externalAbortHandler = () => controller.abort();
            opts.abortSignal.addEventListener('abort', externalAbortHandler, { once: true });
        }
    }
    try {
        // baseUrl 可能不带尾斜杠（ILINK_API_BASE_URL / redirect_host），必须走 URL 相对解析而非字符串拼接；
        // 协议约定该 GET 只带 iLink 应用头，不带 AuthorizationType/Authorization/X-WECHAT-UIN
        return await fetchJson<WeixinQrStatusResponse>(new URL(endpoint, ensureTrailingSlash(baseUrl)).toString(), {
            headers: buildCommonHeaders(),
            signal: controller.signal,
        });
    } catch (error) {
        // 外部主动中止（新登录覆盖或 stopMonitor）：立即上抛退出轮询，不再包装成 wait
        if (opts.abortSignal?.aborted) {
            throw new ChannelWechatError(499, 'Login polling cancelled');
        }
        // 长轮询客户端超时 / 网关抖动（如 CDN 524）都视为 wait，由调用方继续轮询；
        // 纯超时是正常控制流（上游同为低噪音处理）不打印；连接性错误必须 warn 留痕，
        // 否则会被静默成“永远扫不上”
        if (!controller.signal.aborted) {
            getWechatContext().log.warn(`[channel_wechat] pollQrStatus failed (treated as wait): ${error instanceof Error ? error.message : String(error)}`);
        }
        return { status: 'wait' };
    } finally {
        clearTimeout(timeout);
        if (opts.abortSignal && externalAbortHandler) {
            opts.abortSignal.removeEventListener('abort', externalAbortHandler);
        }
    }
}

export async function getUpdates(params: {
    baseUrl: string;
    token?: string;
    getUpdatesBuf?: string;
    timeoutMs?: number;
    /** 外部中止信号：gateway 停止/热重载时立即打断在途长轮询（对齐上游 2.4.4）。 */
    abortSignal?: AbortSignal;
}): Promise<WeixinGetUpdatesResponse> {
    const controller = new AbortController();
    const timeoutMs = params.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    // 外部 abort 也走同一个 controller；combineAbortSignals 的简化版
    let externalAbortHandler: (() => void) | undefined;
    if (params.abortSignal) {
        if (params.abortSignal.aborted) {
            controller.abort();
        } else {
            externalAbortHandler = () => controller.abort();
            params.abortSignal.addEventListener('abort', externalAbortHandler, { once: true });
        }
    }
    try {
        return await fetchJson<WeixinGetUpdatesResponse>(new URL('ilink/bot/getupdates', ensureTrailingSlash(params.baseUrl)).toString(), {
            method: 'POST',
            headers: buildJsonHeaders(params.token),
            body: JSON.stringify({
                get_updates_buf: params.getUpdatesBuf ?? '',
                base_info: buildBaseInfo(),
            }),
            signal: controller.signal,
        });
    } catch (error) {
        // 长轮询超时与外部中止都是正常控制流退出，返回空响应让调用方重试/退出
        if (controller.signal.aborted) {
            return { ret: 0, msgs: [], get_updates_buf: params.getUpdatesBuf };
        }
        throw error;
    } finally {
        clearTimeout(timeout);
        if (params.abortSignal && externalAbortHandler) {
            params.abortSignal.removeEventListener('abort', externalAbortHandler);
        }
    }
}

export async function sendMessage(params: WeixinApiOptions & { body: Record<string, unknown> }): Promise<void> {
    const response = await postJson<WeixinSendMessageResponse>({
        baseUrl: params.baseUrl,
        endpoint: 'ilink/bot/sendmessage',
        token: params.token,
        body: params.body,
        timeoutMs: params.timeoutMs,
    });

    const ret = response?.ret;
    if (typeof ret === 'number' && ret !== 0) {
        const errcode = response?.errcode;
        const errmsg = typeof response?.errmsg === 'string' && response.errmsg.trim().length > 0
            ? response.errmsg.trim()
            : 'sendmessage returned non-zero ret';
        const suffix = typeof errcode === 'number' ? ` (errcode=${errcode})` : '';
        throw new ChannelWechatError(502, `sendmessage ret=${ret}${suffix}: ${errmsg}`);
    }
}

export async function sendTextMessage(params: WeixinApiOptions & {
    toUserId: string;
    text: string;
    contextToken?: string;
}): Promise<void> {
    await sendMessage({
        baseUrl: params.baseUrl,
        token: params.token,
        timeoutMs: params.timeoutMs,
        body: buildTextMessageBody(params),
    });
}

export async function getTypingTicket(params: WeixinApiOptions & {
    ilinkUserId: string;
    contextToken?: string;
}): Promise<string | undefined> {
    const response = await postJson<WeixinGetConfigResponse>({
        baseUrl: params.baseUrl,
        endpoint: 'ilink/bot/getconfig',
        token: params.token,
        timeoutMs: params.timeoutMs,
        body: {
            ilink_user_id: params.ilinkUserId,
            context_token: params.contextToken,
        },
    });

    if (typeof response?.ret === 'number' && response.ret !== 0) {
        const errmsg = typeof response?.errmsg === 'string' && response.errmsg.trim().length > 0
            ? response.errmsg.trim()
            : 'getconfig returned non-zero ret';
        throw new ChannelWechatError(502, `getconfig ret=${response.ret}: ${errmsg}`);
    }

    return response.typing_ticket;
}

/** 通知微信服务端客户端已启动（对齐上游 2.1.10 notifyStart；失败不阻断启动）。 */
export async function notifyStart(params: WeixinApiOptions): Promise<void> {
    await notifyLifecycle('ilink/bot/msg/notifystart', params);
}

/** 通知微信服务端客户端即将停止（失败不阻断停止流程）。 */
export async function notifyStop(params: WeixinApiOptions): Promise<void> {
    await notifyLifecycle('ilink/bot/msg/notifystop', params);
}

async function notifyLifecycle(endpoint: string, params: WeixinApiOptions): Promise<void> {
    const response = await postJson<{ ret?: number; errmsg?: string }>({
        baseUrl: params.baseUrl,
        endpoint,
        token: params.token,
        body: {},
    });
    if (typeof response?.ret === 'number' && response.ret !== 0) {
        getWechatContext().log.warn(`[channel_wechat] ${endpoint} returned ret=${response.ret} errmsg=${response.errmsg ?? ''}`);
    }
}

export async function sendTyping(params: WeixinApiOptions & {
    ilinkUserId: string;
    typingTicket: string;
    status?: 1 | 2;
}): Promise<void> {
    const response = await postJson<WeixinSendTypingResponse>({
        baseUrl: params.baseUrl,
        endpoint: 'ilink/bot/sendtyping',
        token: params.token,
        timeoutMs: params.timeoutMs,
        body: {
            ilink_user_id: params.ilinkUserId,
            typing_ticket: params.typingTicket,
            status: params.status ?? 1,
        },
    });

    if (typeof response?.ret === 'number' && response.ret !== 0) {
        const errmsg = typeof response?.errmsg === 'string' && response.errmsg.trim().length > 0
            ? response.errmsg.trim()
            : 'sendtyping returned non-zero ret';
        throw new ChannelWechatError(502, `sendtyping ret=${response.ret}: ${errmsg}`);
    }
}

export async function getMediaUploadUrl(params: WeixinApiOptions & {
    fileKey: string;
    toUserId: string;
    rawSize: number;
    rawFileMd5: string;
    fileSize: number;
    aesKeyHex: string;
    mediaType?: number;
}): Promise<WeixinMediaUploadUrlResponse> {
    return postJson<WeixinMediaUploadUrlResponse>({
        baseUrl: params.baseUrl,
        endpoint: 'ilink/bot/getuploadurl',
        token: params.token,
        timeoutMs: params.timeoutMs,
        body: {
            filekey: params.fileKey,
            media_type: params.mediaType ?? 1,
            to_user_id: params.toUserId,
            rawsize: params.rawSize,
            rawfilemd5: params.rawFileMd5,
            filesize: params.fileSize,
            no_need_thumb: true,
            aeskey: params.aesKeyHex,
        },
    });
}

export async function uploadEncryptedMediaToCdn(params: {
    /** param 模式上传参数；uploadFullUrl 存在时可省（对齐上游 cdn-upload 二选一语义）。 */
    uploadParam?: string;
    fileKey: string;
    aesKey: Buffer;
    buffer: Buffer;
    cdnBaseUrl?: string;
    /** getuploadurl 直发的完整上传 URL；存在时优先（对齐上游 2.4.9 upload_full_url）。 */
    uploadFullUrl?: string;
}): Promise<{ downloadParam: string }> {
    const ciphertext = encryptAesEcb(params.buffer, params.aesKey);
    const fullUrl = params.uploadFullUrl?.trim();
    if (!fullUrl && !params.uploadParam) {
        throw new ChannelWechatError(502, 'CDN upload URL missing (need upload_full_url or upload_param)');
    }
    const url = fullUrl || buildUploadUrl(params.uploadParam!, params.fileKey, params.cdnBaseUrl);
    // 对齐上游 cdn-upload：网络/服务端错误重试 3 次，4xx 立即中止；错误详情读 x-error-message
    const maxAttempts = 3;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        assertWechatCredentialsReady();
        let response: Response;
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/octet-stream' },
                // ciphertext 本身就是 Uint8Array（Buffer 子类），直接作 body 避免多拷贝一份完整密文
                body: ciphertext as unknown as BodyInit,
                signal: AbortSignal.timeout(CDN_MEDIA_TIMEOUT_MS),
            });
        } catch (error) {
            lastError = error;
            if (attempt < maxAttempts) continue;
            throw new ChannelWechatError(502, `CDN upload failed after ${maxAttempts} attempts: ${error instanceof Error ? error.message : String(error)}`);
        }

        if (response.status !== 200) {
            // 对齐上游/协议文档：上传成功必须 status === 200，任意其他状态（含 2xx）按错误处理
            const detail = response.headers.get('x-error-message') ?? `status ${response.status}`;
            lastError = new ChannelWechatError(502, `CDN upload failed: ${detail}`);
            // 4xx 是客户端错误（参数/鉴权），重试无意义
            if (response.status >= 400 && response.status < 500) throw lastError;
            if (attempt < maxAttempts) continue;
            throw lastError;
        }

        const downloadParam = response.headers.get('x-encrypted-param');
        if (!downloadParam) {
            lastError = new ChannelWechatError(502, 'CDN upload response missing x-encrypted-param header');
            if (attempt < maxAttempts) continue;
            throw lastError;
        }

        return { downloadParam };
    }
    throw lastError instanceof Error ? lastError : new ChannelWechatError(502, 'CDN upload failed');
}

export async function sendImageMessage(params: WeixinApiOptions & {
    toUserId: string;
    contextToken?: string;
    cdnMedia: { encryptQueryParam: string; aesKeyBase64: string; encryptType?: number };
    midSize: number;
}): Promise<void> {
    await sendMessage({
        baseUrl: params.baseUrl,
        token: params.token,
        timeoutMs: params.timeoutMs,
        body: {
            msg: {
                from_user_id: '',
                to_user_id: params.toUserId,
                client_id: buildClientId(),
                message_type: 2,
                message_state: 2,
                context_token: params.contextToken,
                item_list: [{
                    type: 2,
                    image_item: {
                        media: {
                            encrypt_query_param: params.cdnMedia.encryptQueryParam,
                            aes_key: params.cdnMedia.aesKeyBase64,
                            encrypt_type: params.cdnMedia.encryptType ?? 1,
                        },
                        mid_size: params.midSize,
                    },
                }],
            },
        },
    });
}

export async function sendMediaFromFile(params: WeixinApiOptions & {
    toUserId: string;
    filePath: string;
    contextToken?: string;
    cdnBaseUrl?: string;
}): Promise<void> {
    const buffer = await readFile(params.filePath);
    const aesKey = randomBytes(16);
    const aesKeyHex = aesKey.toString('hex');
    const fileKey = randomBytes(16).toString('hex');
    const upload = await getMediaUploadUrl({
        baseUrl: params.baseUrl,
        token: params.token,
        timeoutMs: params.timeoutMs,
        fileKey,
        toUserId: params.toUserId,
        rawSize: buffer.length,
        rawFileMd5: createHash('md5').update(buffer).digest('hex'),
        fileSize: aesEcbPaddedSize(buffer.length),
        aesKeyHex,
        mediaType: 1,
    });
    if (!upload.upload_param && !upload.upload_full_url?.trim()) {
        // 上游语义：upload_param 与 upload_full_url 任一存在即可（cdn/upload.ts）
        throw new ChannelWechatError(502, 'getuploadurl response missing upload_param/upload_full_url');
    }

    const cdnUpload = await uploadEncryptedMediaToCdn({
        uploadParam: upload.upload_param,
        fileKey,
        aesKey,
        buffer,
        cdnBaseUrl: params.cdnBaseUrl,
        uploadFullUrl: upload.upload_full_url,
    });

    await sendImageMessage({
        baseUrl: params.baseUrl,
        token: params.token,
        timeoutMs: params.timeoutMs,
        toUserId: params.toUserId,
        contextToken: params.contextToken,
        midSize: aesEcbPaddedSize(buffer.length),
        cdnMedia: {
            encryptQueryParam: cdnUpload.downloadParam,
            // Weixin sendmessage expects the hex-encoded AES key bytes base64'd, not the raw 16-byte key.
            aesKeyBase64: Buffer.from(aesKeyHex, 'utf8').toString('base64'),
            encryptType: 1,
        },
    });
}

/** 入站媒体大小上限（对齐上游 WEIXIN_MEDIA_MAX_BYTES = 100MB），防止内存/prompt payload 膨胀。 */
const WEIXIN_MEDIA_MAX_BYTES = 100 * 1024 * 1024;

const HEX_32_RE = /^[0-9a-fA-F]{32}$/;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

/**
 * 解析入站 AES key（对齐上游 pic-decrypt parseAesKey 双格式兼容）：
 * base64 解码后可能是 16 字节原始 key，也可能是 32 字节 hex 字符串（需再按 hex 解码）。
 */
function parseAesKey(aesKeyBase64: string): Buffer {
    const decoded = Buffer.from(aesKeyBase64, 'base64');
    if (decoded.length === 16) return decoded;
    if (decoded.length === 32 && HEX_32_RE.test(decoded.toString('utf8'))) {
        return Buffer.from(decoded.toString('utf8'), 'hex');
    }
    throw new ChannelWechatError(502, `Invalid inbound media AES key length: ${decoded.length}`);
}

/**
 * 严格解析 image_item.aeskey（hex 形态）：
 * - 32 位纯 hex → 直接解为 16 字节原始 key；
 * - 64 位纯 hex → 先按 hex 解为 UTF-8，校验内层为 32 位纯 hex 后再解 16 字节（兼容二次 hex 编码）；
 * - 其余一律抛 502（防止 Buffer.from(..., 'hex') 遇到非法字符时静默截断）。
 */
function parseHexAesKey(rawHexAesKey: string): Buffer {
    if (HEX_32_RE.test(rawHexAesKey)) {
        return Buffer.from(rawHexAesKey, 'hex');
    }
    if (HEX_64_RE.test(rawHexAesKey)) {
        const inner = Buffer.from(rawHexAesKey, 'hex').toString('utf8');
        if (HEX_32_RE.test(inner)) {
            return Buffer.from(inner, 'hex');
        }
    }
    throw new ChannelWechatError(502, `Invalid inbound media hex AES key (length=${rawHexAesKey.length})`);
}

export async function downloadInboundMedia(
    rawMessage: any,
    cdnBaseUrl = CDN_BASE_URL,
    opts?: { maxBytes?: number; timeoutMs?: number },
): Promise<{ buffer: Buffer; mimeType: string; contextToken?: string }> {
    const imageItem = rawMessage?.item_list?.find((item: any) => item?.type === 2)?.image_item;
    const media = imageItem?.media;
    const encryptedQueryParam = media?.encrypt_query_param;
    const fullUrl = typeof media?.full_url === 'string' && media.full_url.trim() ? media.full_url.trim() : undefined;
    const rawHexAesKey = typeof imageItem?.aeskey === 'string' && imageItem.aeskey ? imageItem.aeskey : undefined;
    const mediaAesKeyBase64 = typeof media?.aes_key === 'string' && media.aes_key ? media.aes_key : undefined;

    // 对齐上游 media-download：encrypt_query_param 与 full_url 任一存在即可；
    // 均缺失才报错，而非要求两个字段同时存在
    if (!encryptedQueryParam && !fullUrl) {
        throw new ChannelWechatError(400, 'Inbound image message is missing CDN download fields');
    }

    // 服务端直发的 full_url（带签名/区域化）存在时优先，与上传侧 upload_full_url 对称
    const downloadUrl = fullUrl ?? buildDownloadUrl(encryptedQueryParam!, cdnBaseUrl);
    const maxBytes = opts?.maxBytes ?? WEIXIN_MEDIA_MAX_BYTES;
    const timeoutMs = opts?.timeoutMs ?? CDN_MEDIA_TIMEOUT_MS;
    let response: Response;
    assertWechatCredentialsReady();
    try {
        response = await fetch(downloadUrl, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
        throw new ChannelWechatError(502, error instanceof Error ? error.message : String(error));
    }

    if (!response.ok) {
        throw new ChannelWechatError(502, `CDN download failed with status ${response.status}`);
    }

    // 预检 Content-Length：已知超限时直接取消 body 拒读，避免无界分配内存
    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader !== null) {
        const contentLength = Number(contentLengthHeader);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
            void response.body?.cancel?.().catch(() => undefined);
            throw new ChannelWechatError(413, `Inbound media too large: ${contentLength} bytes`);
        }
    }

    // 流式累计限流：chunked/无 Content-Length 场景下超限立即 cancel() 停止读取
    let ciphertext: Buffer;
    if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || value.byteLength === 0) continue;
                totalBytes += value.byteLength;
                if (totalBytes > maxBytes) {
                    await reader.cancel().catch(() => undefined);
                    throw new ChannelWechatError(413, `Inbound media too large: ${totalBytes} bytes`);
                }
                chunks.push(value);
            }
        } finally {
            reader.releaseLock();
        }
        ciphertext = Buffer.concat(chunks, totalBytes);
    } else {
        ciphertext = Buffer.from(await response.arrayBuffer());
        if (ciphertext.length > maxBytes) {
            throw new ChannelWechatError(413, `Inbound media too large: ${ciphertext.length} bytes`);
        }
    }
    // 无 key 时按明文图片处理（上游 downloadPlainCdnBuffer 语义：未加密媒体直接返回）；
    // image_item.aeskey 严格正则校验 32-hex 或二次编码 64-hex，拒绝非法截断。
    let aesKey: Buffer | undefined;
    if (rawHexAesKey) {
        aesKey = parseHexAesKey(rawHexAesKey);
    } else if (mediaAesKeyBase64) {
        aesKey = parseAesKey(mediaAesKeyBase64);
    }
    const buffer = aesKey
        ? decryptAesEcb(ciphertext, aesKey)
        : ciphertext;
    return {
        buffer,
        mimeType: response.headers.get('content-type') ?? 'image/png',
        contextToken: rawMessage?.context_token,
    };
}
