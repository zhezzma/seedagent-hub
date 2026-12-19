import type { DeliveryTarget } from './types.js';

function cloneDeliveryTarget(target: DeliveryTarget): DeliveryTarget {
    if (target.type === 'email') {
        return { type: 'email', to: [...target.to] };
    }

    return { ...target };
}

export function canonicalizeDeliveryTargets(raw: unknown): DeliveryTarget[] {
    if (!Array.isArray(raw)) {
        throw new Error('Invalid delivery targets payload');
    }

    const result: DeliveryTarget[] = [];
    let hasNone = false;
    let notificationIndex = -1;
    let emailIndex = -1;
    const emailRecipients: string[] = [];

    for (const entry of raw) {
        if (!entry || typeof entry !== 'object' || !('type' in entry)) {
            throw new Error('Invalid delivery target entry');
        }

        const type = (entry as { type?: unknown }).type;

        if (type === 'none') {
            if (result.length > 0 && !hasNone) {
                throw new Error('Delivery target "none" must be exclusive');
            }
            if (!hasNone) {
                hasNone = true;
                result.push({ type: 'none' });
            }
            continue;
        }

        if (hasNone) {
            throw new Error('Delivery target "none" must be exclusive');
        }

        if (type === 'notification') {
            if (notificationIndex === -1) {
                notificationIndex = result.push({ type: 'notification' }) - 1;
            }
            continue;
        }

        if (type === 'email') {
            const to = (entry as { to?: unknown }).to;
            if (!Array.isArray(to)) {
                throw new Error('Invalid delivery target email recipients');
            }

            const usableRecipients: string[] = [];
            const sanitizedRecipients: string[] = [];
            for (const recipient of to) {
                if (typeof recipient !== 'string') {
                    throw new Error('Invalid delivery target email recipient');
                }

                const trimmed = recipient.trim();
                if (!trimmed || usableRecipients.includes(trimmed)) {
                    continue;
                }

                usableRecipients.push(trimmed);
                if (!emailRecipients.includes(trimmed)) {
                    sanitizedRecipients.push(trimmed);
                }
            }

            if (usableRecipients.length === 0) {
                throw new Error('Delivery target email recipients cannot be empty');
            }

            if (sanitizedRecipients.length === 0) {
                continue;
            }

            emailRecipients.push(...sanitizedRecipients);
            if (emailIndex === -1) {
                emailIndex = result.push({ type: 'email', to: [] }) - 1;
            }
            result[emailIndex] = { type: 'email', to: [...emailRecipients] };
            continue;
        }

        throw new Error('Unknown delivery target type');
    }

    if (result.length === 0) {
        return [{ type: 'none' }];
    }

    return result.map(cloneDeliveryTarget);
}

