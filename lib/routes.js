// HTTP surface: service worker, VAPID key, subscribe/unsubscribe/test and the SSE mount.
import { closeAllSseClients, handleSseConnection, sendSseHeartbeat } from './sse.js';
import { getRequestRejection, isTrustedRequest } from './security.js';
import { unwrapConfig } from './config.js';
import { SW_SOURCE, addSubscription, deliverWebPushDetailed, getVapidKeys, isValidSubscription,
    listSubscriptions, maskEndpoint, removeSubscription, resolveStatePath, resolveVapidSubject, webPushPayload } from './webpush.js';
export { SW_SOURCE } from './webpush.js';

function readJsonBody(req, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > limit) {
                reject(new Error('request body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
            } catch {
                reject(new Error('invalid JSON body'));
            }
        });
        req.on('error', reject);
    });
}

function writeJson(res, status, body, headers = {}) {
    if (typeof res.writeHead === 'function') {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
    } else {
        res.statusCode = status;
    }
    if (typeof res.end === 'function') res.end(JSON.stringify(body));
}

function writeText(res, status, text, headers = {}) {
    if (typeof res.writeHead === 'function') {
        res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
    } else {
        res.statusCode = status;
    }
    if (typeof res.end === 'function') res.end(text);
}

/** Shared auth for push routes: same fence as the SSE stream. Returns true when accepted. */
export function authorizePushRequest(req, res, targetCtx) {
    if (!isTrustedRequest(req, targetCtx)) {
        const rejection = getRequestRejection(req, targetCtx) ?? 403;
        writeText(res, rejection, rejection === 401 ? 'Unauthorized' : 'Forbidden');
        return false;
    }
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        const marker = req.headers?.['x-dsh-notify'];
        if (String(Array.isArray(marker) ? marker[0] : marker ?? '').trim() !== '1') {
            writeText(res, 403, 'Forbidden');
            return false;
        }
    }
    return true;
}

export function handleServiceWorker(req, res) {
    if (req.method !== 'GET') {
        writeText(res, 405, 'Method Not Allowed', { allow: 'GET' });
        return;
    }
    // Unauthenticated on purpose: static, no secrets; the header lets the SW
    // control the app root even though the script lives under /dsh-plugin-notify/.
    if (typeof res.writeHead === 'function') {
        res.writeHead(200, {
            'Content-Type': 'text/javascript; charset=utf-8',
            'Service-Worker-Allowed': '/',
            'Cache-Control': 'no-store',
        });
    } else {
        res.statusCode = 200;
    }
    if (typeof res.end === 'function') res.end(SW_SOURCE);
}

export async function handlePushKey(req, res, targetCtx, getConfig) {
    const getConfigU = () => unwrapConfig(getConfig());
    if (req.method !== 'GET') return writeText(res, 405, 'Method Not Allowed', { allow: 'GET' });
    if (!authorizePushRequest(req, res, targetCtx)) return;
    const cfg = getConfigU();
    if (!(cfg.webPush && cfg.webPush.enabled)) return writeText(res, 404, 'web push disabled');
    const keys = await getVapidKeys(targetCtx, cfg.webPush || {});
    writeJson(res, 200, { publicKey: keys.publicKey, subject: resolveVapidSubject(cfg.webPush.subject) });
}

export async function handlePushSubscribe(req, res, targetCtx, getConfig) {
    const getConfigU = () => unwrapConfig(getConfig());
    if (req.method !== 'POST') return writeText(res, 405, 'Method Not Allowed', { allow: 'POST' });
    if (!authorizePushRequest(req, res, targetCtx)) return;
    const cfg = getConfigU();
    if (!(cfg.webPush && cfg.webPush.enabled)) return writeText(res, 404, 'web push disabled');
    let sub;
    try {
        sub = await readJsonBody(req);
    } catch (error) {
        return writeText(res, 400, String(error.message || error));
    }
    const statePath = resolveStatePath(cfg.webPush || {});
    try {
        if (sub && typeof sub.previousEndpoint === 'string' && sub.previousEndpoint) {
            await removeSubscription(statePath, sub.previousEndpoint);
        }
        const count = await addSubscription(statePath, sub, cfg.webPush?.allowedHosts);
        targetCtx?.logger?.info?.(`[plugin-notify] push subscribed (${count} total)`);
        writeJson(res, 200, { ok: true, count });
    } catch (error) {
        writeText(res, 400, String(error.message || error));
    }
}

export async function handlePushUnsubscribe(req, res, targetCtx, getConfig) {
    const getConfigU = () => unwrapConfig(getConfig());
    if (req.method !== 'POST') return writeText(res, 405, 'Method Not Allowed', { allow: 'POST' });
    if (!authorizePushRequest(req, res, targetCtx)) return;
    const cfg = getConfigU();
    if (!(cfg.webPush && cfg.webPush.enabled)) return writeText(res, 404, 'web push disabled');
    let body;
    try {
        body = await readJsonBody(req);
    } catch (error) {
        return writeText(res, 400, String(error.message || error));
    }
    if (!body || typeof body.endpoint !== 'string') return writeText(res, 400, 'endpoint required');
    const removed = await removeSubscription(resolveStatePath(cfg.webPush || {}), body.endpoint);
    writeJson(res, 200, { ok: true, removed });
}

export async function handlePushTest(req, res, targetCtx, getConfig) {
    const getConfigU = () => unwrapConfig(getConfig());
    if (req.method !== 'POST') return writeText(res, 405, 'Method Not Allowed', { allow: 'POST' });
    if (!authorizePushRequest(req, res, targetCtx)) return;
    const cfg = getConfigU();
    if (!(cfg.webPush && cfg.webPush.enabled)) return writeText(res, 404, 'web push disabled');
    const report = await deliverWebPushDetailed(targetCtx, {
        kind: 'task_done',
        title: 'Test notification',
        sessionId: 'test',
        summary: 'If you can read this, the dsh-plugin-notify web push channel works.',
    }, cfg);
    writeJson(res, 200, { ok: report.sent > 0, sent: report.sent, total: report.total, errors: report.errors });
}

export function mountWebServer(targetCtx, hostCtx, getConfig) {
    if (!targetCtx?.webServer?.register) return () => {};
    const instanceClients = new Set();
    // Async route wrapper: an unexpected rejection becomes a 500 instead of an
    // unhandled rejection; authorized handlers have already written their response.
    const asyncRoute = (handler) => (req, res) => {
        Promise.resolve(handler(req, res)).catch(() => {
            try { writeText(res, 500, 'internal error'); } catch (err) { if (err) { /* best-effort */ } /* ignore */ }
        });
    };
    const routeDefs = [
        {
            kind: 'exact',
            path: '/dsh-plugin-notify/events',
            handler: (req, res) => handleSseConnection(req, res, targetCtx, instanceClients),
        },
        {
            kind: 'exact',
            path: '/dsh-plugin-notify/sw.js',
            auth: 'anonymous',
            handler: (req, res) => handleServiceWorker(req, res),
        },
        {
            kind: 'exact',
            path: '/dsh-plugin-notify/push/key',
            handler: asyncRoute((req, res) => handlePushKey(req, res, targetCtx, getConfig)),
        },
        {
            kind: 'exact',
            path: '/dsh-plugin-notify/push/subscribe',
            handler: asyncRoute((req, res) => handlePushSubscribe(req, res, targetCtx, getConfig)),
        },
        {
            kind: 'exact',
            path: '/dsh-plugin-notify/push/unsubscribe',
            handler: asyncRoute((req, res) => handlePushUnsubscribe(req, res, targetCtx, getConfig)),
        },
        {
            kind: 'exact',
            path: '/dsh-plugin-notify/push/test',
            handler: asyncRoute((req, res) => handlePushTest(req, res, targetCtx, getConfig)),
        },
    ];

    let timer = null;
    const startHeartbeat = () => {
        timer = setInterval(() => sendSseHeartbeat(), 25000);
        timer?.unref?.();
        return () => {
            if (timer) {
                clearInterval(timer);
                timer = null;
            }
        };
    };

    let unregister = null;
    let disposed = false;
    const cleanup = () => {
        if (disposed) return;
        disposed = true;
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        if (Array.isArray(unregister)) {
            for (const fn of unregister) {
                try { fn(); } catch (err) { if (err) { /* best-effort */ } /* ignore */ }
            }
            unregister = null;
        }
        closeAllSseClients(instanceClients);
    };

    if (typeof targetCtx.effect === 'function') {
        targetCtx.effect(() => {
            unregister = routeDefs.map((routeDef) => targetCtx.webServer.register(routeDef));
            return () => cleanup();
        }, 'dsh-plugin-notify: sse events');
        targetCtx.effect(() => {
            return startHeartbeat();
        }, 'dsh-plugin-notify: sse heartbeat');
    } else {
        unregister = routeDefs.map((routeDef) => targetCtx.webServer.register(routeDef));
        startHeartbeat();
    }

    return cleanup;
}
