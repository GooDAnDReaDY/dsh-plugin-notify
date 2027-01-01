import Schema from '@deepseek-ai/schemastery';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { plainConfig, unwrapConfig } from './config.js';
import { getRequestRejection, isTrustedRequest } from './security.js';
import { broadcastSse, handleSseConnection, sseClients } from './sse.js';
import { mountWebServer } from './routes.js';
import { DEFAULT_VAPID_SUBJECT, deliverWebPush } from './webpush.js';
import { DEFAULT_EVENTS, safeLog, normalizeEvents, shouldUseLocalNotification, send, renderText, parseHM, inDnd, reasonLabel, textOf, eventsOf, cachedTitle, sessionTitle, summarizeTurn } from './dispatch.js';
export { plainConfig, safeLog };

export const name = '@goodandready/dsh-plugin-notify';
/** Settings namespace shared with the Web settings card. */
export const NS = '@goodandready/dsh-plugin-notify';
/** Canonical entry id matching cordis.patch.yml */
export const ENTRY_ID = 'plugin-notify';

// Session firehose + credentials (webhook URL refs) + settings scope for the card + webServer for SSE events + connection for authentication.
export const inject = ['sessions', 'credentials', 'settings', 'webServer', 'connection'];

const webhookRef = (label) => Schema.string()
    .role('credential-ref')
    .volatile()
    .description(`${label}: DSH credential name whose value is the full webhook URL (not the URL itself). Empty disables the channel.`)

// Everything the settings card writes is marked volatile so dsh 0.2 accepts
// live edits through the settings controller (0.1 ignores the flag). Only
// leaves may be volatile: cordis 0.2 rejects volatile fields under a
// volatile enclosing object.
export const Config = Schema.object({
    webhooks: Schema.object({
        feishu: webhookRef('Feishu custom bot'),
        wecom: webhookRef('WeCom group bot'),
        dingtalk: webhookRef('DingTalk group bot'),
        slack: webhookRef('Slack Incoming Webhook'),
        discord: webhookRef('Discord webhook'),
        custom: webhookRef('Custom generic webhook (POST JSON)'),
    }).description('Per-channel credential refs for webhook URLs; leave empty to disable'),
    events: Schema.array(Schema.string())
        .volatile()
        .description('Events that trigger notifications: task_done / error / approval_requested / question_requested'),
    local: Schema.boolean().default(false).volatile().description('Also emit a host-side macOS osascript notification (clicking opens Script Editor); skipped while desktop notifications are enabled and a UI client is connected'),
    enableSound: Schema.boolean().default(false).volatile().description('Play synthesized audio chime on completion, error, or approval'),
    enableToasts: Schema.boolean().default(false).volatile().description('Show in-app on-screen toast notifications across sessions'),
    enableDesktopNotifications: Schema.boolean().default(false).volatile().description('Show native desktop/OS push notifications (Windows, macOS, Linux)'),
    notifyBackgroundOnly: Schema.boolean().default(false).volatile().description('Notify only if the event occurred in a background/inactive session'),
    notifySubagents: Schema.boolean().default(false).volatile().description('Send notifications for delegated subagent sessions (default false to suppress subagent noise)'),
    timeoutMs: Schema.number().default(5000).volatile().description('Per-webhook request timeout (ms)'),
    dnd: Schema.object({
        start: Schema.string().default('').volatile().description('Do-not-disturb start (HH:MM, empty disables)'),
        end: Schema.string().default('').volatile().description('Do-not-disturb end (HH:MM, cross-midnight ok)'),
    }).description('DND window: events are logged but no local/webhook emission'),
    includeSession: Schema.boolean().default(true).volatile().description('Include the session line in notification text'),
    includeDuration: Schema.boolean().default(true).volatile().description('Include the duration line in notification text'),
    excludeSessionPrefixes: Schema.array(Schema.string())
        .default([])
        .volatile()
        .description('Skip notifications when session id starts with any prefix (e.g. msgw- for messenger-gateway)'),
    webPush: Schema.object({
        enabled: Schema.boolean().default(false).volatile()
            .description('Web Push (PWA) channel: send service-worker push notifications that reach devices with every dsh tab closed'),
        onlyWhenAway: Schema.boolean().default(true).volatile()
            .description('Skip web push while a browser client is connected to the SSE stream'),
        subject: Schema.string().default(DEFAULT_VAPID_SUBJECT).volatile()
            .description('VAPID subject (mailto: or https: contact URL) advertised to push services'),
        stateFile: Schema.string().default('').volatile()
            .description('State file for VAPID keys and push subscriptions (default: $DSH_HOME/plugin-notify-state.json)'),
        allowedHosts: Schema.array(Schema.string()).default([]).volatile()
            .description('Optional list of additional custom push endpoint hostnames or wildcards (e.g. push.mycorp.internal)'),
    }).description('Web Push (PWA) channel configuration'),
});

function isExcludedSession(sessionId, prefixes) {
    const sid = String(sessionId);
    for (const p of prefixes ?? []) {
        if (typeof p === 'string' && p.length > 0 && sid.startsWith(p))
            return true;
    }
    return false;
}

export function isSubagentSession(session) {
    if (!session) return false;

    // 1. Explicit metadata checks
    const header = session.header;
    if (header) {
        if (header.origin === 'subagent') return true;
        if (header.kind === 'subagent') return true;
        if (header.parentSession !== undefined && header.parentSession !== null) return true;
        if (header.parentSessionId !== undefined && header.parentSessionId !== null) return true;
        if (header.parentId !== undefined && header.parentId !== null) return true;
        if (header.isSubagent === true || header.delegated === true) return true;
        if (typeof header.agentType === 'string' && header.agentType.toLowerCase() === 'subagent') return true;
    }

    if (session.origin === 'subagent' || session.kind === 'subagent') return true;
    if (session.parentSession !== undefined && session.parentSession !== null) return true;
    if (session.parentSessionId !== undefined && session.parentSessionId !== null) return true;
    if (session.parentId !== undefined && session.parentId !== null) return true;
    if (session.isSubagent === true || session.delegated === true) return true;

    // 2. ID prefix checks
    const id = String(session.id ?? '').trim();
    if (!id) return false;

    const lowerId = id.toLowerCase();
    if (lowerId.startsWith('subagent-') || lowerId.startsWith('sub-') || lowerId.startsWith('delegate-')) {
        return true;
    }

    // 3. In DSH runtime, main interactive sessions are minted as `session-<uuid>` (or start with `session-`).
    // Delegated subagent sessions (e.g. mnemon, subagent runners) are minted as raw UUIDs without `session-` prefix.
    const isBareUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (isBareUuid && !lowerId.startsWith('session-')) {
        return true;
    }

    return false;
}


// Unwrap Volatile boxes before any caller reads a value. A volatile field holds a box
// rather than its value, and the Loader mutates those boxes in place.
/** Per-session last `turn/start` epoch ms, for turn-duration reporting. */
export const turnStarts = new Map();
const warnedLegacyUrls = new Set();

/**
 * Purge turnStarts entries older than maxAgeMs (default 2 hours) to prevent
 * memory leaks from abandoned or cancelled sessions.
 */
export function cleanupTurnStarts(maxAgeMs = 7200000, now = Date.now(), maxSize = 100) {
    let deleted = 0;
    for (const [sid, start] of turnStarts.entries()) {
        if (now - start > maxAgeMs) {
            turnStarts.delete(sid);
            deleted++;
        }
    }
    if (typeof maxSize === 'number' && maxSize > 0 && turnStarts.size >= maxSize) {
        for (const [sid] of turnStarts.entries()) {
            if (turnStarts.size < maxSize) break;
            turnStarts.delete(sid);
            deleted++;
        }
    }
    return deleted;
}

/** Resolve a config value to a webhook URL: credential ref (preferred), env fallback, or legacy raw URL. */
export async function resolveWebhookValue(ctx, refOrUrl) {
    if (!refOrUrl || typeof refOrUrl !== 'string') return '';
    const v = refOrUrl.trim();
    if (!v) return '';
    if (/^https?:\/\//i.test(v)) {
        if (!warnedLegacyUrls.has(v)) {
            warnedLegacyUrls.add(v);
            ctx?.logger?.warn?.('[plugin-notify] raw webhook URL in Config is deprecated; store the URL in Credentials and put only the credential name in settings');
        }
        return v;
    }
    if (ctx?.credentials && typeof ctx.credentials.resolve === 'function') {
        try {
            const hit = await ctx.credentials.resolve(credentialRef(v));
            if (hit?.value) return String(hit.value);
        } catch (error) {
            ctx?.logger?.warn?.(`[plugin-notify] credential resolve skipped for ${v}: ${String(error)}`);
        }
    }
    return process.env[v] || '';
}

export async function resolveWebhooks(ctx, webhooks = {}) {
    const out = {};
    for (const [channel, ref] of Object.entries(webhooks || {})) {
        const url = await resolveWebhookValue(ctx, ref);
        if (url) out[channel] = url;
    }
    return out;
}


export function apply(ctx, config = {}) {
    let getConfig = () => unwrapConfig(config ?? {});

    let webServerMounted = false;
    let unmountWebServer = null;

    const mountWebServerWith = (target) => {
        if (webServerMounted) return;
        if (!target?.webServer?.register) return;
        webServerMounted = true;
        const effectiveTarget = target?.connection ? target : (ctx?.connection ? ctx : target);
        unmountWebServer = mountWebServer(effectiveTarget, ctx, () => getConfig());
    };

    const tryMountWebServer = (target) => {
        if (webServerMounted) return;
        const effectiveTarget = target?.connection ? target : (ctx?.connection ? ctx : target);
        // DSH 0.3 checks connection.authentication via Cordis inject; DSH 0.2 has no such sub-service.
        const hasCoreAuth = typeof effectiveTarget?.get === 'function'
            && Boolean(effectiveTarget.get('connection.authentication', false));
        if (hasCoreAuth && typeof effectiveTarget.inject === 'function') {
            effectiveTarget.inject(['connection.authentication'], (authCtx) => mountWebServerWith(authCtx));
            return;
        }
        mountWebServerWith(effectiveTarget);
    };

    const disposePlugin = () => {
        if (typeof unmountWebServer === 'function') {
            try { unmountWebServer(); } catch (err) { if (err) { /* best-effort */ } /* ignore */ }
            unmountWebServer = null;
        }
        turnStarts.clear();
        webServerMounted = false;
    };

    if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => disposePlugin(), 'dsh-plugin-notify: lifecycle cleanup');
    }
    if (typeof ctx.on === 'function') {
        ctx.on('dispose', disposePlugin);
    }

    if (typeof ctx.inject === 'function') {
        ctx.inject(['settings'], (sctx) => {
            if (typeof sctx.settings?.register === 'function') {
                try {
                    const scope = sctx.settings.register(ENTRY_ID, Config, { base: config ?? {} });
                    getConfig = () => (scope ? unwrapConfig(scope.get() ?? config ?? {}) : unwrapConfig(config ?? {}));
                    return;
                } catch (err) {
                    ctx?.logger?.warn?.(`[plugin-notify] settings.register('${ENTRY_ID}') failed, falling back to describe: ${String(err)}`);
                }
            }
            let currentRow = null;
            let cachedAt = 0;
            let loaded = false;
            const refreshSettings = (force = false) => {
                const now = Date.now();
                if (!force && loaded && now - cachedAt < 2000) return;
                try {
                    const next = sctx.settings?.describe?.().find((r) => r && (r.ns === ENTRY_ID || r.ns === NS));
                    if (next) currentRow = next;
                } catch (err) {
                    ctx?.logger?.debug?.(`[plugin-notify] settings describe fallback failed: ${String(err)}`);
                }
                loaded = true;
                cachedAt = now;
            };
            refreshSettings(true);
            if (typeof ctx.on === 'function') {
                ctx.on('settings/document-updated', () => refreshSettings(true));
                ctx.on('loader/volatile-update', () => refreshSettings(true));
            }
            if (typeof sctx.settings?.on === 'function') {
                try { sctx.settings.on('update', () => refreshSettings(true)); } catch (err) { if (err) { /* best-effort */ } /* ignore */ }
            }
            const scope = {
              get: () => {
                refreshSettings();
                return currentRow?.value ?? config ?? {};
              },
              replace: async (next) => {
                try {
                  const targetNs = sctx.settings?.describe?.().some((r) => r && r.ns === ENTRY_ID) ? ENTRY_ID : NS;
                  const res = await sctx.settings?.replace?.(targetNs, next, currentRow?.revision);
                  refreshSettings(true);
                  return res;
                } catch (err) {
                  ctx?.logger?.warn?.(`[plugin-notify] settings replace failed: ${String(err)}`);
                }
              },
            };
            getConfig = () => (scope ? unwrapConfig(scope.get() ?? config ?? {}) : unwrapConfig(config ?? {}));
        });
        ctx.inject(['webServer'], (wctx) => tryMountWebServer(wctx))
    }
    if (ctx.webServer) {
        tryMountWebServer(ctx);
    }

    const dispatch = (n) => {
        const cfg = unwrapConfig(getConfig());
        const dnd = cfg.dnd;
        if (inDnd(dnd)) {
            safeLog(ctx, `[plugin-notify] ${n.kind} · ${n.title} · session ${n.sessionId} · DND (${dnd?.start}-${dnd?.end}), logged only`);
            return;
        }
        const timeoutMs = cfg.timeoutMs ?? 5000;
        const local = shouldUseLocalNotification(cfg, sseClients.size);
        const includeSession = cfg.includeSession ?? true;
        const includeDuration = cfg.includeDuration ?? true;

        // Broadcast to connected web/desktop clients via SSE
        broadcastSse({
            kind: n.kind,
            title: n.title,
            sessionId: n.sessionId,
            summary: n.summary,
            reason: n.reason,
            durationMs: n.durationMs,
            timestamp: Date.now(),
        });

        // Resolve credential refs then fire-and-forget posts; never block the agent loop.
        Promise.resolve()
            .then(() => resolveWebhooks(ctx, cfg.webhooks ?? {}))
            .then((urls) => send(ctx, n, urls, timeoutMs, local, includeSession, includeDuration))
            .catch((error) => {
                ctx?.logger?.warn?.(`[plugin-notify] webhook resolve/send failed: ${String(error)}`);
            });

        // Web Push (PWA) channel: reaches devices with every dsh tab closed.
        const wp = cfg.webPush;
        if (wp && wp.enabled) {
            const away = sseClients.size === 0;
            if (away || wp.onlyWhenAway === false) {
                deliverWebPush(ctx, n, cfg).catch((error) => {
                    ctx?.logger?.warn?.(`[plugin-notify] web push dispatch failed: ${String(error)}`);
                });
            } else {
                safeLog(ctx, `[plugin-notify] ${n.kind} · session ${n.sessionId} · web push skipped (clients connected)`);
            }
        }
    };

    ctx.on('session/event', (session, event) => {
        const cfg = getConfig();
        const events = new Set(normalizeEvents(cfg.events));
        const excludeSessionPrefixes = cfg.excludeSessionPrefixes ?? [];

        if (event.type === 'turn/start') {
            if (turnStarts.size >= 100) {
                cleanupTurnStarts(7200000, Date.now(), 100);
            }
            turnStarts.set(String(session.id), Date.now());
            return;
        }
        if (event.type === 'turn/end') {
            if (isExcludedSession(session.id, excludeSessionPrefixes))
                return;
            if (!cfg.notifySubagents && isSubagentSession(session))
                return;
            const reason = event.data.reason;
            const kind = reason.kind === 'completed' ? 'task_done' : 'error';
            if (!events.has(kind))
                return;
            const started = turnStarts.get(String(session.id));
            turnStarts.delete(String(session.id));
            dispatch({
                kind,
                title: sessionTitle(session),
                sessionId: String(session.id),
                summary: summarizeTurn(session, event.data.turn),
                reason: reasonLabel(reason),
                durationMs: started === undefined ? undefined : Date.now() - started,
            });
            return;
        }
        if (event.type === 'approval/asked') {
            if (isExcludedSession(session.id, excludeSessionPrefixes))
                return;
            if (!cfg.notifySubagents && isSubagentSession(session))
                return;
            if (!events.has('approval_requested'))
                return;
            const data = event.data;
            dispatch({
                kind: 'approval_requested',
                title: sessionTitle(session),
                sessionId: String(session.id),
                summary: `Waiting for approval: tool ${data.toolName}${data.reason ? ` (${data.reason})` : ''}`,
            });
        }
    });

    if (typeof ctx.on === 'function') {
        ctx.on('user-questions/request', (request, next) => {
            try {
                const cfg = getConfig();
                const events = new Set(normalizeEvents(cfg.events));
                const excludeSessionPrefixes = cfg.excludeSessionPrefixes ?? [];
                if (events.has('question_requested')) {
                    const agent = request?.agent;
                    const session = agent?.session ?? agent;
                    const sessionId = session ? String(session.id ?? '') : '';
                    if (sessionId && !isExcludedSession(sessionId, excludeSessionPrefixes)) {
                        if (cfg.notifySubagents || !isSubagentSession(session)) {
                            const first = request?.questions?.[0];
                            const isReview = first?.intent?.kind === 'plan-review';
                            const questionText = first?.header ?? first?.question ?? 'Question';
                            dispatch({
                                kind: 'question_requested',
                                title: session ? sessionTitle(session) : 'Session',
                                sessionId: sessionId || 'session',
                                summary: isReview
                                    ? 'Plan ready for review'
                                    : `Waiting for your answer: ${questionText}`,
                            });
                        }
                    }
                }
            } catch (err) {
                ctx?.logger?.warn?.(`[plugin-notify] user-questions/request notification failed: ${String(err)}`);
            }
            return typeof next === 'function' ? next() : undefined;
        });
    }
}
