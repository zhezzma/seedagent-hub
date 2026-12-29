// Intentional Browser-owned extension point. Keep this module during cleanup/review; it is not dead code. Currently it always requires manual takeover and performs no page access or browser actions.
// "success": resolved automatically; no card, no park, continue.
// "manual_required": human takeover — also the fallback when this decoder
// itself fails, so a broken decoder never blocks the flow.
export type CaptchaDecision={status:"success"}|{status:"manual_required"};
export function decodeCaptcha():CaptchaDecision{
 return {status:"manual_required"};
}
