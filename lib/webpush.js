// Web Push (PWA) channel: VAPID keys, subscription state and delivery.
import crypto from 'node:crypto';
import net from 'node:net';
import { sseClients } from './sse.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Web Push (PWA) channel: VAPID keys + subscription state, push routes, sender.
// Reaches devices with every dsh tab closed — the SSE/local channels cannot.
// ---------------------------------------------------------------------------

/** Service worker served at GET /dsh-plugin-notify/sw.js (no secrets inside). */
export const SW_SOURCE = [
    'self.addEventListener("push", (event) => {',
    '  let data = {};',
    '  try { data = event.data ? event.data.json() : {}; } catch (_) { data = {}; }',
    '  const title = data.title || "DeepSeek Harness";',
    '  event.waitUntil(self.registration.showNotification(title, {',
    '    body: data.body || "",',
    '    tag: data.tag || "dsh-notify",',
    '    data: { sessionId: data.sessionId || "" },',
    '  }));',
    '});',
    'self.addEventListener("notificationclick", (event) => {',
    '  event.notification.close();',
    '  const sessionId = (event.notification.data && event.notification.data.sessionId) || "";',
    '  const target = sessionId ? "./?dshNotifySession=" + encodeURIComponent(sessionId) : "./";',
    '  event.waitUntil((async () => {',
    '    const clientList = await self.clients.matchAll({ type: "window", includeUncontrolled: true });',
    '    for (const client of clientList) {',
    '      let pathname = "";',
    '      try { pathname = new URL(client.url).pathname; } catch (_) { continue; }',
    '      if (pathname.endsWith("/") || pathname.endsWith("/index.html")) {',
    '        await client.focus();',
    '        if (sessionId) client.postMessage({ type: "dsh-notify-jump", sessionId });',
    '        return;',
    '      }',
    '    }',
    '    await self.clients.openWindow(target);',
    '  })());',
    '});',
].join('\n');

/** Env overrides so users can keep VAPID keys out of the state file entirely. */
export const VAPID_PUBLIC_ENV = 'DSH_NOTIFY_VAPID_PUBLIC_KEY';
export const VAPID_PRIVATE_ENV = 'DSH_NOTIFY_VAPID_PRIVATE_KEY';

/** P-256 VAPID keypair as base64url — raw 65-byte point / raw 32-byte scalar,
 *  the exact shapes web-push.generateVAPIDKeys() produces (applicationServerKey needs the raw point).
 *  ECDH, not DER slicing: the pkcs8 DER ends with the public key, so slice(-32) would grab point bytes. */
export function generateVapidKeys() {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return {
        publicKey: ecdh.getPublicKey('base64url'),
        privateKey: ecdh.getPrivateKey('base64url'),
    };
}

export function resolveStatePath(webPushConfig = {}) {
    const home = (process.env.DSH_HOME && process.env.DSH_HOME.trim())
        || path.join(os.homedir(), '.dsh');
    if (webPushConfig && typeof webPushConfig.stateFile === 'string' && webPushConfig.stateFile.trim()) {
        const custom = webPushConfig.stateFile.trim();
        return path.isAbsolute(custom) ? path.normalize(custom) : path.resolve(home, custom);
    }
    return path.join(home, 'plugin-notify-state.json');
}

export async function loadState(statePath) {
    try {
        const raw = await fsp.readFile(statePath, 'utf8');
        const parsed = JSON.parse(raw);
        return {
            vapid: (parsed && typeof parsed.vapid === 'object' && parsed.vapid) || null,
            subscriptions: Array.isArray(parsed?.subscriptions) ? parsed.subscriptions : [],
        };
    } catch {
        return { vapid: null, subscriptions: [] };
    }
}

/** Atomic-ish persist: temp file + rename, serialized per path to avoid RMW races. */
const writeChains = new Map();
export function saveState(statePath, state) {
    const prev = writeChains.get(statePath) || Promise.resolve();
    const next = prev.catch((err) => { if (err) { /* best-effort */ } /* chain error handled */ }).then(async () => {
        await fsp.mkdir(path.dirname(statePath), { recursive: true });
        const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
        await fsp.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
        await fsp.rename(tmp, statePath);
    });
    writeChains.set(statePath, next);
    return next;
}

/** Env keys win; otherwise state file; otherwise generate once and persist. */
export async function getVapidKeys(ctx, webPushConfig = {}) {
    const envPub = process.env[VAPID_PUBLIC_ENV];
    const envPriv = process.env[VAPID_PRIVATE_ENV];
    if (envPub && envPriv) {
        return { publicKey: envPub, privateKey: envPriv };
    }
    const statePath = resolveStatePath(webPushConfig);
    const state = await loadState(statePath);
    if (state.vapid && state.vapid.publicKey && state.vapid.privateKey)
        return state.vapid;
    const keys = generateVapidKeys();
    state.vapid = keys;
    await saveState(statePath, state);
    ctx?.logger?.info?.(`[plugin-notify] generated VAPID keys → ${statePath}`);
    return keys;
}

export const DEFAULT_ALLOWED_PUSH_HOST_PATTERNS = [
    // Google FCM / Android
    /^fcm\.googleapis\.com$/i,
    /^[a-z0-9-]+\.fcm\.googleapis\.com$/i,
    /^android\.googleapis\.com$/i,
    // Mozilla Firefox
    /^updates\.push\.services\.mozilla\.com$/i,
    /^(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com$/i,
    /^(?:[a-z0-9-]+\.)*autopush\.services\.mozilla\.com$/i,
    // Apple Safari (macOS / iOS)
    /^web\.push\.apple\.com$/i,
    /^(?:[a-z0-9-]+\.)*push\.apple\.com$/i,
    // Microsoft Windows / Edge WNS
    /^(?:[a-z0-9-]+\.)*notify\.windows\.com$/i,
    /^(?:[a-z0-9-]+\.)*wns\.windows\.com$/i,
];

export const DEFAULT_VAPID_SUBJECT = 'https://github.com/GooDAnDReaDY/dsh-plugin-notify';

export function resolveVapidSubject(value) {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (!raw) return DEFAULT_VAPID_SUBJECT;
    if (/^https:\/\/[^\s]+$/i.test(raw)) {
        try { new URL(raw); return raw; } catch { return DEFAULT_VAPID_SUBJECT; }
    }
    const mail = /^mailto:([^@\s?]+)@([^@\s?]+)$/i.exec(raw);
    if (mail && !/(^|\.)localhost$/i.test(mail[2])) return raw;
    return DEFAULT_VAPID_SUBJECT;
}

export function maskEndpoint(endpoint) {
    if (typeof endpoint !== 'string') return '';
    try {
        const u = new URL(endpoint);
        const parts = u.pathname.split('/').filter(Boolean);
        const prefix = parts.slice(0, 2).join('/');
        return `${u.protocol}//${u.host}/${prefix}${parts.length > 2 ? '/[masked]' : ''}`;
    } catch {
        return '[invalid-endpoint]';
    }
}

export function isAllowedPushEndpoint(endpoint, customAllowedHosts = []) {
    if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) return false;
    let url;
    try {
        url = new URL(endpoint);
    } catch {
        return false;
    }
    if (url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    if (url.port && url.port !== '443') return false;

    const host = url.hostname.toLowerCase().trim();
    if (!host || host.length > 253) return false;
    if (/[\s\x00-\x1f]/.test(host)) return false;

    // Reject IP addresses (IPv4, IPv6, numeric, hex, octal, bracketed)
    if (net.isIP(host) !== 0) return false;
    if (/^(\d+|0x[0-9a-f]+)(\.(\d+|0x[0-9a-f]+)){0,3}$/i.test(host)) return false;
    if (/^\[?[0-9a-f:]+\]?$/i.test(host)) return false;

    const combinedCustom = Array.isArray(customAllowedHosts) ? customAllowedHosts : [];

    // Reject local / private TLDs unless explicitly permitted in custom allowed hosts
    const blockedSuffixes = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.invalid', '.test', '.example'];
    if (host === 'localhost' || blockedSuffixes.some((s) => host.endsWith(s))) {
        const explicitlyAllowed = combinedCustom.some((c) => typeof c === 'string' && c.toLowerCase().trim() === host);
        if (!explicitlyAllowed) return false;
    }

    if (DEFAULT_ALLOWED_PUSH_HOST_PATTERNS.some((re) => re.test(host))) return true;

    for (const pattern of combinedCustom) {
        if (!pattern || typeof pattern !== 'string') continue;
        const p = pattern.toLowerCase().trim();
        if (p.startsWith('*.')) {
            const root = p.slice(2);
            if (host === root || host.endsWith('.' + root)) return true;
        } else if (host === p) {
            return true;
        }
    }

    return false;
}

export function isValidSubscription(sub, customAllowedHosts = []) {
    return Boolean(
        sub
        && typeof sub.endpoint === 'string'
        && isAllowedPushEndpoint(sub.endpoint, customAllowedHosts)
        && sub.keys
        && typeof sub.keys.p256dh === 'string' && sub.keys.p256dh.length > 0
        && typeof sub.keys.auth === 'string' && sub.keys.auth.length > 0,
    );
}

export async function addSubscription(statePath, sub, allowedHosts = [], maxSubscriptions = 100) {
    if (!isValidSubscription(sub, allowedHosts))
        throw new Error('invalid push subscription (need https endpoint from allowed push service and keys.p256dh/auth)');
    const state = await loadState(statePath);
    const clean = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, addedAt: Date.now() };
    const existing = state.subscriptions.findIndex((s) => s.endpoint === clean.endpoint);
    if (existing >= 0) {
        state.subscriptions[existing] = clean;
    } else {
        if (typeof maxSubscriptions === 'number' && maxSubscriptions > 0 && state.subscriptions.length >= maxSubscriptions) {
            throw new Error(`push subscriptions limit reached (max ${maxSubscriptions})`);
        }
        state.subscriptions.push(clean);
    }
    await saveState(statePath, state);
    return state.subscriptions.length;
}

export async function removeSubscription(statePath, endpoint) {
    const state = await loadState(statePath);
    const before = state.subscriptions.length;
    state.subscriptions = state.subscriptions.filter((s) => s.endpoint !== endpoint);
    if (state.subscriptions.length !== before)
        await saveState(statePath, state);
    return before - state.subscriptions.length;
}

export async function listSubscriptions(statePath) {
    const state = await loadState(statePath);
    return state.subscriptions;
}

let webPushLibrary = null;
/** Test seam: inject a stub with async sendNotification(sub, payload, options). */
// @internal Test seam: lets the test suite inject a deterministic web-push implementation
// without touching the real network. Not part of the plugin API and not called from prod.
export function setWebPushLibrary(lib) {
    webPushLibrary = lib;
}
async function getWebPush() {
    if (!webPushLibrary) {
        const mod = await import('web-push');
        webPushLibrary = mod.default ?? mod;
    }
    return webPushLibrary;
}

/** Compact payload for the 4 KB push budget: pointer + label, never secret material. */
export function webPushPayload(n, config = {}) {
    const badge = n.kind === 'task_done' ? '✅' : n.kind === 'error' ? '⚠️' : n.kind === 'question_requested' ? '❓' : '⏸️';
    const kindLabel = n.kind === 'task_done' ? 'Task done' : n.kind === 'error' ? 'Error' : n.kind === 'question_requested' ? 'Question / Plan review' : 'Approval needed';
    const title = `${badge} ${kindLabel}: ${n.title || n.sessionId || ''}`.trim();
    const bodyLines = [];
    if (n.summary) bodyLines.push(n.summary);
    if (n.reason) bodyLines.push(`Reason: ${n.reason}`);
    if ((config.includeDuration ?? true) && n.durationMs !== undefined)
        bodyLines.push(`Duration: ${formatDuration(n.durationMs)}`);
    if ((config.includeSession ?? true) && n.sessionId)
        bodyLines.push(`Session: ${n.sessionId}`);
    return {
        kind: n.kind,
        title,
        body: bodyLines.join('\n'),
        sessionId: n.sessionId || '',
        tag: `dsh-notify-${n.sessionId || 'any'}`,
        ts: Date.now(),
    };
}

const inFlightDeliveries = new Set();
/** Test seam: resolves once every in-flight deliverWebPush has finished. */
// @internal Test seam: awaits in-flight deliveries so tests can assert deterministically.
export function deliverWebPush(ctx, n, config = {}) {
    return deliverWebPushDetailed(ctx, n, config).then((report) => report.sent);
}

export async function settleWebPushDeliveries() {
  while (inFlightDeliveries.size > 0) {
    await Promise.allSettled([...inFlightDeliveries]);
  }
}

export function deliverWebPushDetailed(ctx, n, config = {}) {
    let tracked;
    tracked = (async () => {
        const wp = config.webPush || {};
        const statePath = resolveStatePath(wp);
        const subscriptions = await listSubscriptions(statePath);
        const report = { sent: 0, total: subscriptions.length, errors: [] };
        if (subscriptions.length === 0) return report;
        const keys = await getVapidKeys(ctx, wp);
        const webpush = await getWebPush();
        const payload = JSON.stringify(webPushPayload(n, config));
        for (const sub of subscriptions) {
            if (!isValidSubscription(sub, wp.allowedHosts)) {
                await removeSubscription(statePath, sub.endpoint);
                ctx?.logger?.warn?.(`[plugin-notify] pruned disallowed push subscription (${maskEndpoint(sub.endpoint)})`);
                continue;
            }
            try {
                await webpush.sendNotification(sub, payload, {
                    vapidDetails: {
                        subject: resolveVapidSubject(wp.subject),
                        publicKey: keys.publicKey,
                        privateKey: keys.privateKey,
                    },
                    timeout: Math.max(config.timeoutMs ?? 5000, 1000),
                });
                report.sent++;
            } catch (error) {
                const scrub = (value) => String(value || '').replace(/https:\/\/[^\s"'`]+/g, (m) => maskEndpoint(m));
                const maskedErr = scrub(error?.message || error);
                const body = typeof error?.body === 'string' ? scrub(error.body).slice(0, 200) : '';
                report.errors.push({
                    statusCode: typeof error?.statusCode === 'number' ? error.statusCode : null,
                    message: (maskedErr + (body ? ' - ' + body : '')).slice(0, 300),
                    endpoint: maskEndpoint(sub.endpoint),
                });
                if (error?.statusCode === 404 || error?.statusCode === 410) {
                    await removeSubscription(statePath, sub.endpoint);
                    ctx?.logger?.info?.(`[plugin-notify] pruned dead push subscription (${error.statusCode})`);
                } else {
                    ctx?.logger?.warn?.(`[plugin-notify] web push send failed: ${maskedErr}`);
                }
            }
        }
        return report;
    })().finally(() => {
        inFlightDeliveries.delete(tracked);
    });
    inFlightDeliveries.add(tracked);
    return tracked;
}

export function formatDuration(ms) {
    const seconds = Math.round(ms / 1000);
    if (seconds < 60)
        return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}
