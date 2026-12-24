import { pickLocaleText, type ExtensionHostContext, type HostEnvSnapshot } from "@seedagent/sdk/ui";

export const SPACES_CHANGED_EVENT = "ext.spaces_changed" as const;

export interface SpaceCollectionSchema {
    description?: string;
    fields?: Record<string, string>;
}

export interface SpaceManifest {
    id: string;
    name: string;
    icon?: string;
    description?: string;
    pinned?: boolean;
    collections?: Record<string, SpaceCollectionSchema>;
    aiGuide?: string;
    revision: number;
    createdAt: string;
    updatedAt: string;
}

export interface SpaceSummary {
    id: string;
    name: string;
    icon?: string;
    description?: string;
    pinned: boolean;
    createdAt: string;
    updatedAt: string;
}

export interface SpaceDetail {
    manifest: SpaceManifest;
    html: string;
    collectionCounts: Record<string, number>;
}

export interface SpacesChangedPayload {
    appId: string;
    kind: "app_created" | "app_updated" | "ui_updated" | "app_deleted" | "data_changed";
    collection?: string;
    ts: number;
}

export interface SpaceEnvSnapshot {
    theme: "light" | "dark";
    locale: string;
    isMobile: boolean;
}

export function navigateToSpace(
    ctx: ExtensionHostContext,
    appId: string,
    closeSidebar?: () => void,
): void {
    ctx.ui.navigate(`/ext/spaces/app?id=${encodeURIComponent(appId)}`);
    closeSidebar?.();
}

export function navigateToSpacesHome(
    ctx: ExtensionHostContext,
    closeSidebar?: () => void,
): void {
    ctx.ui.navigate("/ext/spaces/home");
    closeSidebar?.();
}

export function startCreateSpaceChat(ctx: ExtensionHostContext): void {
    const prompt = pickLocaleText(ctx.locale, {
        zh: "帮我创建一个新的空间小应用：",
        en: "Create a new space app: ",
    });
    ctx.ui.navigate("/new");
    ctx.input.fillInput(prompt);
}

export function askAiWithSpace(
    ctx: ExtensionHostContext,
    prompt: string,
    appId?: string,
): void {
    // The bridge supplies the bound space ID; the iframe only supplies its task.
    const text = appId
        ? pickLocaleText(ctx.locale, {
            zh: `当前空间（appId: ${appId}）\n任务：${prompt}`,
            en: `Current space (appId: ${appId})\nTask: ${prompt}`,
        })
        : prompt;
    ctx.ui.navigate("/new");
    ctx.input.fillInput(text);
}

export function toSpaceEnv(env: HostEnvSnapshot): SpaceEnvSnapshot {
    return {
        theme: env.theme,
        locale: env.locale,
        isMobile: env.isMobile,
    };
}

const HOST_THEME_VARS = [
    "--color-base-100",
    "--color-base-200",
    "--color-base-300",
    "--color-base-content",
    "--color-primary",
    "--color-primary-content",
    "--color-secondary",
    "--color-secondary-content",
    "--color-accent",
    "--color-accent-content",
    "--color-neutral",
    "--color-neutral-content",
    "--color-info",
    "--color-info-content",
    "--color-success",
    "--color-success-content",
    "--color-warning",
    "--color-warning-content",
    "--color-error",
    "--color-error-content",
    "--radius-box",
    "--radius-field",
    "--radius-selector",
] as const;

export function readHostThemeVars(): Record<string, string> {
    if (typeof window === "undefined" || typeof document === "undefined") return {};
    const computed = window.getComputedStyle(document.documentElement);
    const vars: Record<string, string> = {};
    for (const key of HOST_THEME_VARS) {
        const val = computed.getPropertyValue(key).trim();
        if (val) vars[key] = val;
    }
    return vars;
}

export function buildThemeCssText(themeVars: Record<string, string>): string {
    const entries = Object.entries(themeVars)
        .map(([k, v]) => `  ${k}: ${v};`)
        .join("\n");
    return `:root {
${entries}
  --space-border: color-mix(in oklab, var(--color-base-content, #1f2937) 14%, transparent);
  --space-muted: color-mix(in oklab, var(--color-base-content, #1f2937) 58%, transparent);
}
html, body {
  background: var(--color-base-100, #ffffff);
  color: var(--color-base-content, #111827);
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  -webkit-font-smoothing: antialiased;
}
`;
}

/** A static historical preview deliberately has no space instance or RPC bridge. */
export function assembleHistoryPreview(rawHtml: string, themeVars: Record<string, string>): string {
    // Install the policy before any historical markup (including external styles/images).
    const policy = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
    return `<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>${buildThemeCssText(themeVars)}</style>${rawHtml.replace(/^\s*<!doctype[^>]*>/i, "")}`;
}

function safeJsonForScript(value: unknown): string {
    return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function assembleSpaceHtml(
    rawHtml: string,
    opts: {
        appId: string;
        instanceId: string;
        env: SpaceEnvSnapshot;
        themeVars: Record<string, string>;
    },
): string {
    const styleTag = `<style id="__seed_space_theme__">\n${buildThemeCssText(opts.themeVars)}\n</style>`;
    const initPayload = safeJsonForScript({
        appId: opts.appId,
        instanceId: opts.instanceId,
        env: opts.env,
    });
    const bridgeScript = `<script id="__seed_space_bridge__">
(function() {
  var init = ${initPayload};
  var instanceId = init.instanceId;
  var seq = 0;
  var pending = new Map();
  var dataListeners = new Set();
  var envListeners = new Set();
  var currentEnv = init.env;

  function applyThemeVars(vars) {
    if (!vars || typeof vars !== "object") return;
    var root = document.documentElement;
    for (var k in vars) {
      if (Object.prototype.hasOwnProperty.call(vars, k)) {
        root.style.setProperty(k, vars[k]);
      }
    }
  }

  function rpc(method, params) {
    return new Promise(function(resolve, reject) {
      var id = ++seq;
      pending.set(id, { resolve: resolve, reject: reject });
      window.parent.postMessage({ __seedAppReq: true, instanceId: instanceId, id: id, method: method, params: params || {} }, "*");
    });
  }

  window.addEventListener("message", function(ev) {
    var msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.instanceId !== instanceId) return;
    if (msg.__seedAppRes && pending.has(msg.id)) {
      var entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || "SeedApp RPC failed"));
      return;
    }
    if (msg.__seedAppEvent === "data") {
      dataListeners.forEach(function(fn) {
        try { fn(msg.event); } catch (e) { console.error(e); }
      });
      return;
    }
    if (msg.__seedAppEvent === "env") {
      currentEnv = msg.env;
      document.documentElement.setAttribute("data-theme", currentEnv.theme || "light");
      applyThemeVars(msg.themeVars);
      envListeners.forEach(function(fn) {
        try { fn(currentEnv); } catch (e) { console.error(e); }
      });
    }
  });

  function reportError(message) {
    try {
      window.parent.postMessage({ __seedAppError: true, instanceId: instanceId, message: String(message || "Unknown error") }, "*");
    } catch (_) {}
  }

  window.addEventListener("error", function(ev) {
    reportError(ev.error && ev.error.stack ? ev.error.stack : (ev.message || "Script error"));
  });
  window.addEventListener("unhandledrejection", function(ev) {
    var r = ev.reason;
    reportError(r && r.stack ? r.stack : (r && r.message ? r.message : String(r)));
  });

  document.documentElement.setAttribute("data-theme", currentEnv.theme || "light");

  window.SeedApp = Object.freeze({
    appId: init.appId,
    get env() { return currentEnv; },
    onEnvChange: function(cb) {
      envListeners.add(cb);
      return function() { envListeners.delete(cb); };
    },
    onDataChange: function(cb) {
      dataListeners.add(cb);
      return function() { dataListeners.delete(cb); };
    },
    db: Object.freeze({
      list: function(collection, opts) { return rpc("db.list", { collection: collection, opts: opts || {} }); },
      get: function(collection, id) { return rpc("db.get", { collection: collection, id: id }); },
      create: function(collection, data) { return rpc("db.create", { collection: collection, data: data }); },
      update: function(collection, id, patch) { return rpc("db.update", { collection: collection, id: id, patch: patch }); },
      remove: function(collection, id) { return rpc("db.remove", { collection: collection, id: id }); },
      batch: function(ops) { return rpc("db.batch", { ops: ops }); },
    }),
    kv: Object.freeze({
      get: function(key) { return rpc("kv.get", { key: key }); },
      set: function(key, value) { return rpc("kv.set", { key: key, value: value }); },
      remove: function(key) { return rpc("kv.remove", { key: key }); },
    }),
    ui: Object.freeze({
      toast: function(message, type) { void rpc("ui.toast", { message: message, type: type || "info" }); },
      confirm: function(message, opts) { return rpc("ui.confirm", { message: message, opts: opts || {} }); },
      copy: function(text) { return rpc("ui.copy", { text: text }); },
      askAI: function(prompt) { void rpc("ui.askAI", { prompt: prompt }); },
    }),
  });
})();
</script>`;

    const inject = `${styleTag}\n${bridgeScript}\n`;
    const headMatch = rawHtml.match(/<head\b[^>]*>/i);
    if (headMatch && headMatch.index !== undefined) {
        const pos = headMatch.index + headMatch[0].length;
        return rawHtml.slice(0, pos) + "\n" + inject + rawHtml.slice(pos);
    }
    return `<!DOCTYPE html><html><head><meta charset="utf-8" />${inject}</head><body>${rawHtml}</body></html>`;
}
