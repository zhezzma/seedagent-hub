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
[data-theme="dark"] {
  color-scheme: dark;
}
[data-theme="light"] {
  color-scheme: light;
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
export function assembleHistoryPreview(rawHtml: string, themeVars: Record<string, string>, theme?: "light" | "dark"): string {
    const resolvedTheme: "light" | "dark" = theme === "dark" ? "dark"
        : theme === "light" ? "light"
        : (typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light");
    // Install the policy before any historical markup (including external styles/images).
    const policy = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
    return `<!DOCTYPE html><html data-theme="${resolvedTheme}"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>${buildThemeCssText(themeVars)}</style>${rawHtml.replace(/^\s*<!doctype[^>]*>/i, "")}`;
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
  var editorRuntimePromise;
  function loadEditorRuntime() {
    if (!editorRuntimePromise) {
      editorRuntimePromise = rpc("ui.getMarkdownEditorAssets").then(function(assets) {
        var style = document.createElement("style");
        style.textContent = assets.style;
        var script = document.createElement("script");
        script.textContent = assets.script;
        document.head.append(style, script);
        if (!window.__seedMarkdownEditorRuntime) {
          style.remove(); script.remove();
          throw new Error("Markdown editor runtime unavailable");
        }
        return window.__seedMarkdownEditorRuntime;
      }).catch(function(err) { editorRuntimePromise = undefined; throw err; });
    }
    return editorRuntimePromise;
  }
  var imagePathPattern = new RegExp("^assets/images/[a-f0-9]{64}[.](png|jpg|gif|webp)$");
  var documentPathPattern = new RegExp("^assets/documents/[a-f0-9]{32}/document[.]md$");
  var relativeImagePattern = new RegExp("^images/[a-f0-9]{64}[.](png|jpg|gif|webp)$");
  function matchesPath(pattern, path) { return typeof path === "string" && pattern.exec(path)?.[0] === path; }
  function documentDirectory(path) {
    if (path === undefined) return undefined;
    if (!matchesPath(documentPathPattern, path)) throw new Error("Invalid document path");
    return path.slice(0, -"/document.md".length);
  }
  function ownedImagePath(src, directory) {
    if (typeof src !== "string") return null;
    return directory === undefined
      ? (matchesPath(imagePathPattern, src) ? src : null)
      : (matchesPath(relativeImagePattern, src) ? directory + "/" + src : null);
  }
  function externalImage(src) {
    return typeof src === "string" && (/^https?:/i.test(src) || /^data:image/i.test(src) || src.startsWith("//"));
  }
  async function resolveSpaceImage(src, signal, directory) {
    var path = ownedImagePath(src, directory);
    if (path) {
      var blob = await rpc("files.read", { path: path });
      if (signal.aborted) return null;
      var url = URL.createObjectURL(blob);
      return { url: url, release: function() { URL.revokeObjectURL(url); } };
    }
    return externalImage(src) ? { url: src } : null;
  }
  async function mountMarkdownEditor(container, options) {
    var documentPath = options && options.documentPath;
    var directory = documentDirectory(documentPath);
    var runtime = await loadEditorRuntime();
    var pendingUploads = 0;
    function changeUploads(diff) {
      pendingUploads += diff;
      if (typeof options?.onUploadStateChange === "function") options.onUploadStateChange(pendingUploads);
    }
    return runtime.mountMarkdownEditor(container, Object.assign({
      locale: currentEnv.locale,
      resolveImage: function(src, signal) { return resolveSpaceImage(src, signal, directory); },
      uploadImage: async function(file) {
        changeUploads(1);
        try {
          var asset = await rpc("files.upload", { file: file, documentPath: documentPath });
          if (directory === undefined) {
            if (!matchesPath(imagePathPattern, asset.path)) throw new Error("Invalid image upload result");
            return asset.path;
          }
          var prefix = directory + "/";
          if (typeof asset.path !== "string" || !asset.path.startsWith(prefix) || !matchesPath(relativeImagePattern, asset.path.slice(prefix.length))) {
            throw new Error("Invalid document image upload result");
          }
          return asset.path.slice(prefix.length);
        } finally { changeUploads(-1); }
      },
      onError: function(error) { void rpc("ui.toast", { message: String(error.message || error), type: "error" }); },
    }, options));
  }
  async function mountMarkdownPreview(container, content, documentPath) {
    if (!(container instanceof HTMLElement)) throw new Error("Invalid preview container");
    var directory = documentDirectory(documentPath);
    var abort = new AbortController();
    var releases = [];
    var html = await rpc("ui.renderMarkdown", { content: content });
    var template = document.createElement("template");
    template.innerHTML = html;
    var images = Array.from(template.content.querySelectorAll("img[src]"));
    await Promise.all(images.map(async function(image) {
      var src = image.getAttribute("src") || "";
      if (externalImage(src)) return;
      image.removeAttribute("src");
      try {
        var result = await resolveSpaceImage(src, abort.signal, directory);
        if (result) { image.src = result.url; releases.push(result.release); }
      } catch (_) { image.alt = image.alt || "Image unavailable"; }
    }));
    container.replaceChildren(template.content);
    return function() {
      abort.abort(); releases.forEach(function(release) { if (release) release(); });
    };
  }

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

  // Tauri's opener listens on window.click. An opaque srcdoc origin cannot
  // invoke native IPC, so intercept the normal new-tab action at document
  // level, after the app's own element handlers and before window bubbling.
  document.addEventListener("click", function(ev) {
    if (ev.defaultPrevented || ev.button !== 0 || ev.altKey) return;
    var anchor = ev.composedPath().find(function(node) { return node instanceof HTMLAnchorElement; });
    if (!anchor || !anchor.hasAttribute("href") || anchor.hasAttribute("download")) return;
    if (anchor.target.toLowerCase() !== "_blank" && !ev.ctrlKey && !ev.shiftKey && !ev.metaKey) return;
    ev.preventDefault();
    if (!ev.isTrusted) return;
    void rpc("ui.openExternalLink", { url: anchor.getAttribute("href") }).catch(function(err) {
      reportError(err.message);
    });
  });
  window.addEventListener("message", function(ev) {
    if (ev.source !== window.parent) return;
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
      update: function(collection, id, patch, opts) { return rpc("db.update", { collection: collection, id: id, patch: patch, opts: opts || {} }); },
      remove: function(collection, id) { return rpc("db.remove", { collection: collection, id: id }); },
      batch: function(ops) { return rpc("db.batch", { ops: ops }); },
    }),
    files: Object.freeze({
      list: function() { return rpc("files.list"); },
      upload: function(file, documentPath) { return rpc("files.upload", { file: file, documentPath: documentPath }); },
      read: function(path) { return rpc("files.read", { path: path }); },
      createText: function(content) { return rpc("files.createText", { content: content }); },
      readText: function(path) { return rpc("files.readText", { path: path }); },
      writeText: function(path, content, expectedVersion) { return rpc("files.writeText", { path: path, content: content, expectedVersion: expectedVersion }); },
      remove: function(path) { return rpc("files.remove", { path: path }); },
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
      renderMarkdown: function(content) { return rpc("ui.renderMarkdown", { content: content }); },
      mountMarkdownEditor: mountMarkdownEditor,
      mountMarkdownPreview: mountMarkdownPreview,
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
