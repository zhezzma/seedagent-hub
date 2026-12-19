import type { DeliveryTarget } from './types.js';
import { getSchedulerContext } from './ctx.js';
import { formatTimestamp } from '../../shared/date-format.js';
import { readSchedulerSmtpConfig, type SchedulerSmtpConfig } from './config.js';
import { createTransport, type Transporter } from 'nodemailer';

export interface DeliveryDispatchContext {
    source: 'job' | 'heartbeat';
    sourceId: string;
    sourceName: string;
    agentId: string;
    sessionId?: string;
    executionStatus: 'OK' | 'FAIL';
    resultSnippet: string;
    error?: string;
}

export interface DeliveryResult {
    target: DeliveryTarget;
    status: 'OK' | 'FAIL' | 'SKIPPED' | 'FAILED';
    message: string;
    timestamp: string;
}

// 传输器只用到 sendMail/close 两个成员：收窄为 Pick（同 Transporter 上的真实消费面），
// 测试注入的最小 mock（{ sendMail, close }）在 strict 下即可满足类型。
type TransporterFactory = (options: {
    host: string;
    port: number;
    secure: boolean;
    auth?: { user: string; pass: string };
}) => Pick<Transporter, "sendMail" | "close">;

const defaultCreateTransport: TransporterFactory = (options) => createTransport({
    ...options,
    // SMTP 三段超时（ms）：缺省时 nodemailer 不设 socket/greeting 超时，SMTP 服务
    // 半开连接会让投递永久挂起，拖住调度循环的 finally（close 不执行）。
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
});

type SmtpProvider = () => SchedulerSmtpConfig | null;

interface EmailSendOutcome {
    status: 'OK' | 'FAILED';
    message: string;
}

function cloneTarget(target: DeliveryTarget): DeliveryTarget {
    if (target.type === 'email') {
        return { type: 'email', to: [...target.to] };
    }

    return { ...target };
}

export class DeliveryDispatcher {
    /** SMTP 配置读取器与传输器工厂可注入（测试用）；默认读扩展设置 + nodemailer。 */
    constructor(
        private readonly smtpProvider: SmtpProvider = readSchedulerSmtpConfig,
        private readonly createTransport: TransporterFactory = defaultCreateTransport,
    ) {}

    async dispatch(targets: DeliveryTarget[], context: DeliveryDispatchContext): Promise<DeliveryResult[]> {
        const timestamp = formatTimestamp();
        const results: DeliveryResult[] = [];

        for (const target of targets) {
            if (target.type === 'none') {
                results.push({
                    target: cloneTarget(target),
                    status: 'SKIPPED',
                    message: 'Delivery skipped because target type is none.',
                    timestamp,
                });
                continue;
            }

            if (target.type === 'notification') {
                const message = context.executionStatus === 'OK'
                    ? context.resultSnippet || `${context.sourceName} completed successfully.`
                    : context.error || `${context.sourceName} failed.`;

                getSchedulerContext().events.broadcastNotification({
                    message,
                    title: context.sourceName,
                    type: context.executionStatus === 'OK' ? 'info' : 'error',
                    sessionId: context.sessionId,
                });

                results.push({
                    target: cloneTarget(target),
                    status: context.executionStatus,
                    message: 'Notification broadcast delivered.',
                    timestamp,
                });
                continue;
            }

            if (target.type === 'email') {
                results.push({
                    target: cloneTarget(target),
                    ...(await this.sendEmail(target.to, context)),
                    timestamp,
                });
                continue;
            }

            results.push({
                target: cloneTarget(target),
                status: 'FAILED',
                message: `Unknown delivery target type: ${JSON.stringify(target)}`,
                timestamp,
            });
        }

        return results;
    }

    /** email 投递：缺配置/连接失败/SMTP 报错均返回 FAILED，绝不向调度循环抛错。 */
    private async sendEmail(recipients: string[], context: DeliveryDispatchContext): Promise<EmailSendOutcome> {
        const smtp = this.smtpProvider();
        if (!smtp) {
            return {
                status: 'FAILED',
                message: 'Email delivery failed: SMTP 配置缺失或不完整，请在 scheduler 扩展设置中填写 host/port/secure/user/pass/from。',
            };
        }

        let transporter: Pick<Transporter, "sendMail" | "close"> | undefined;
        try {
            transporter = this.createTransport({
                host: smtp.host,
                port: smtp.port,
                secure: smtp.secure,
                auth: { user: smtp.user, pass: smtp.pass },
            });
            await transporter.sendMail({
                from: smtp.from,
                to: recipients.join(', '),
                subject: `[seedagent] ${context.sourceName} ${context.executionStatus === 'OK' ? '执行成功' : '执行失败'}`,
                text: buildEmailBody(context),
            });
            return { status: 'OK', message: `Email sent to ${recipients.join(', ')}.` };
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return { status: 'FAILED', message: `Email delivery failed: ${message}` };
        } finally {
            transporter?.close();
        }
    }
}

function buildEmailBody(context: DeliveryDispatchContext): string {
    const lines = [
        `来源: ${context.sourceName} (${context.source} ${context.sourceId})`,
        `状态: ${context.executionStatus}`,
        `Agent: ${context.agentId || '-'}`,
        `Session: ${context.sessionId || '-'}`,
        '',
        context.executionStatus === 'OK'
            ? `结果摘要:\n${context.resultSnippet || '(empty)'}`
            : `错误信息:\n${context.error || '(empty)'}`,
    ];
    return lines.join('\n');
}

export const deliveryDispatcher = new DeliveryDispatcher();
