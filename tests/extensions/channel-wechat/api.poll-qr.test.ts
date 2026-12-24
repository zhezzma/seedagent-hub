import { createCipheriv } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ILINK_API_BASE_URL, downloadInboundMedia, fetchQrCode, pollQrStatus, uploadEncryptedMediaToCdn, getUpdates, sendTextMessage } from '@/extensions/channel-wechat/api.js';
import { setWechatContext } from '@/extensions/channel-wechat/ctx.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const assertReadyMock = vi.fn();
setWechatContext({ log: logger, host: { credentials: { assertReady: assertReadyMock } } } as any);

describe('channel-wechat pollQrStatus URL 组装', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
        assertReadyMock.mockReset();
    });

    it('baseUrl 无尾斜杠时仍能拼出正确主机（回归：不得出现 host+endpoint 直接串联）', async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: 'wait' }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        await pollQrStatus('qr-value', { baseUrl: ILINK_API_BASE_URL });

        const calledUrl = String(fetchMock.mock.calls[0]?.[0]);
        expect(calledUrl).toBe(`${ILINK_API_BASE_URL}/ilink/bot/get_qrcode_status?qrcode=qr-value`);
    });

    it('IDC redirect_host 无尾斜杠时同样正确拼接', async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: 'wait' }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        await pollQrStatus('qr-value', { baseUrl: 'https://idc.example.test' });

        const calledUrl = String(fetchMock.mock.calls[0]?.[0]);
        expect(calledUrl).toBe('https://idc.example.test/ilink/bot/get_qrcode_status?qrcode=qr-value');
    });

    it('GET 轮询携带 iLink 应用头（回归：第一轮修复漏掉了 headers）', async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: 'wait' }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        await pollQrStatus('qr-value', { baseUrl: ILINK_API_BASE_URL });

        const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
        const headers = init.headers as Record<string, string>;
        expect(headers['iLink-App-Id']).toBe('bot');
        expect(headers['iLink-App-ClientVersion']).toBe(String((2 << 16) | (4 << 8) | 9));
        // 协议约定：GET 轮询不带鉴权/UIN 头
        expect(headers.AuthorizationType).toBeUndefined();
        expect(headers['X-WECHAT-UIN']).toBeUndefined();
    });

    it('网络失败转为 wait 并输出 warn 日志（不静默）', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => {
            throw new Error('ECONNREFUSED');
        }));

        await expect(pollQrStatus('qr-value')).resolves.toEqual({ status: 'wait' });
        expect(logger.warn).toHaveBeenCalled();
    });

    it('credential readiness blocks real transport calls and retries after key loss', async () => {
        const fetchMock = vi.fn(async () => new Response(null, {status:500}));
        vi.stubGlobal('fetch', fetchMock);
        assertReadyMock.mockImplementation(() => { throw Error('synthetic key missing'); });
        await expect(fetchQrCode(ILINK_API_BASE_URL, ['synthetic-token'])).rejects.toMatchObject({status:503});
        await expect(pollQrStatus('qr-value')).rejects.toMatchObject({status:503});
        await expect(getUpdates({baseUrl:ILINK_API_BASE_URL, token:'synthetic-token'})).rejects.toMatchObject({status:503});
        await expect(sendTextMessage({baseUrl:ILINK_API_BASE_URL, token:'synthetic-token',toUserId:'peer',text:'hello'})).rejects.toMatchObject({status:503});
        expect(fetchMock).not.toHaveBeenCalled();
        assertReadyMock.mockReset();
        fetchMock.mockImplementationOnce(async () => {
            assertReadyMock.mockImplementation(() => {throw Error('synthetic key removed');});
            return new Response(null,{status:500});
        });
        await expect(uploadEncryptedMediaToCdn({uploadParam:'test',fileKey:'fk',aesKey:Buffer.alloc(16,1),buffer:Buffer.from('test')})).rejects.toMatchObject({status:503});
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('fetchQrCode 与 uploadEncryptedMediaToCdn 均携带超时 AbortSignal', async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({ qrcode: 'q', qrcode_img_content: 'u' }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        await fetchQrCode(ILINK_API_BASE_URL, []);
        expect((fetchMock.mock.calls[0]?.[1] as RequestInit)?.signal).toBeInstanceOf(AbortSignal);

        const uploadFetchMock = vi.fn(async () => new Response(null, { status: 200, headers: { 'x-encrypted-param': 'dl-1' } }));
        vi.stubGlobal('fetch', uploadFetchMock);
        await uploadEncryptedMediaToCdn({
            uploadParam: 'up-1',
            fileKey: 'fk',
            aesKey: Buffer.alloc(16, 1),
            buffer: Buffer.from('hello'),
        });
        expect((uploadFetchMock.mock.calls[0]?.[1] as RequestInit)?.signal).toBeInstanceOf(AbortSignal);
    });

    it('downloadInboundMedia：预检 Content-Length 超限与流式分块超限均立即取消并返回 413', async () => {
        const msg = {
            context_token: 'ctx',
            item_list: [{ type: 2, image_item: { media: { full_url: 'https://cdn.example.test/img' } } }],
        };

        // 1) Content-Length 预检超限：直接 413 且取消 body
        let headerCancelCalled = false;
        const headerStream = new ReadableStream({
            start(controller) { controller.enqueue(new Uint8Array(16)); },
            cancel() { headerCancelCalled = true; },
        });
        const headerFetch = vi.fn(async () => new Response(headerStream, {
            status: 200,
            headers: { 'content-length': '2048', 'content-type': 'image/png' },
        }));
        vi.stubGlobal('fetch', headerFetch);

        await expect(downloadInboundMedia(msg, undefined, { maxBytes: 1024 })).rejects.toMatchObject({ status: 413 });
        expect((headerFetch.mock.calls[0]?.[1] as RequestInit)?.signal).toBeInstanceOf(AbortSignal);
        expect(headerCancelCalled).toBe(true);

        // 2) 无 Content-Length 的 chunked 流式累计超限：读到超限分块立即 cancel()，不再消费后续分块
        let chunksPulled = 0;
        let streamCancelCalled = false;
        const oversizedStream = new ReadableStream<Uint8Array>({
            pull(controller) {
                chunksPulled += 1;
                if (chunksPulled <= 20) {
                    controller.enqueue(new Uint8Array(400));
                } else {
                    controller.close();
                }
            },
            cancel() {
                streamCancelCalled = true;
            },
        });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(oversizedStream, {
            status: 200,
            headers: { 'content-type': 'image/png' },
        })));

        await expect(downloadInboundMedia(msg, undefined, { maxBytes: 1000 })).rejects.toMatchObject({ status: 413 });
        expect(streamCancelCalled).toBe(true);
        // 3 个 400B 分块即达 1200B > 1000B（ReadableStream 默认 HWM=1 最多预拉 1 块），绝不读完 20 块
        expect(chunksPulled).toBeLessThanOrEqual(4);
    });

    it('downloadInboundMedia：image_item.aeskey 严格正则校验（拒绝非法 34 字符 hex、兼容 32-hex 与 64-hex）', async () => {
        const keyBytes = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
        const plaintext = Buffer.from('wechat-image-bytes');
        const cipher = createCipheriv('aes-128-ecb', keyBytes, null);
        const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);

        const makeMsg = (aeskey: string) => ({
            context_token: 'ctx',
            item_list: [{
                type: 2,
                image_item: {
                    aeskey,
                    media: { full_url: 'https://cdn.example.test/enc-img' },
                },
            }],
        });

        const stubCiphertextFetch = () => {
            vi.stubGlobal('fetch', vi.fn(async () => new Response(ciphertext, {
                status: 200,
                headers: { 'content-type': 'image/png' },
            })));
        };

        // 1) 32 位合法 hex → 直解 16 字节并成功解密
        stubCiphertextFetch();
        const res32 = await downloadInboundMedia(makeMsg(keyBytes.toString('hex')));
        expect(res32.buffer).toEqual(plaintext);

        // 2) 64 位合法 hex（32 位 hex 字符串的 UTF-8 再 hex 编码）→ 兼容解密
        const hex64 = Buffer.from(keyBytes.toString('hex'), 'utf8').toString('hex');
        expect(hex64).toHaveLength(64);
        stubCiphertextFetch();
        const res64 = await downloadInboundMedia(makeMsg(hex64));
        expect(res64.buffer).toEqual(plaintext);

        // 3) 非法 34 字符 hex（32 位合法 hex + 非法后缀 ZZ，旧 Buffer.from(..., 'hex') 会静默截断为 16 字节）→ 抛 502
        stubCiphertextFetch();
        await expect(
            downloadInboundMedia(makeMsg(`${keyBytes.toString('hex')}ZZ`)),
        ).rejects.toMatchObject({ status: 502 });

        // 4) 34 位全合法 hex 字符 → 长度非 32/64，同样抛 502
        stubCiphertextFetch();
        await expect(
            downloadInboundMedia(makeMsg(`${keyBytes.toString('hex')}00`)),
        ).rejects.toMatchObject({ status: 502 });

        // 5) 64 位合法 hex 但内层 UTF-8 非 32 位 hex → 抛 502
        stubCiphertextFetch();
        await expect(
            downloadInboundMedia(makeMsg('7a'.repeat(32))),
        ).rejects.toMatchObject({ status: 502 });
    });
});
