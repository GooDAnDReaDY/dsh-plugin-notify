// Server-Sent Events channel: live toast stream to connected tabs.
import { getRequestRejection, isLoopback, isTrustedRequest } from './security.js';

export const sseClients = new Set();

export function sendSseHeartbeat() {
    if (sseClients.size === 0) return 0;
    let sent = 0;
    for (const res of sseClients) {
        try {
            res.write(': ping\n\n');
            sent++;
        } catch {
            sseClients.delete(res);
        }
    }
    return sent;
}

export function broadcastSse(eventData) {
    if (sseClients.size === 0) return 0;
    const raw = `data: ${JSON.stringify(eventData)}\n\n`;
    let sent = 0;
    for (const res of sseClients) {
        try {
            res.write(raw);
            sent++;
        } catch {
            sseClients.delete(res);
        }
    }
    return sent;
}

export function handleSseConnection(req, res, targetCtx, instanceClients = null) {
    if (req.method !== 'GET') {
        res.statusCode = 405;
        if (typeof res.setHeader === 'function') res.setHeader('allow', 'GET');
        if (typeof res.writeHead === 'function') res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        if (typeof res.end === 'function') res.end('Method Not Allowed');
        return;
    }

    const rejection = getRequestRejection(req, targetCtx);
    if (rejection !== void 0) {
        res.statusCode = rejection;
        if (typeof res.writeHead === 'function') {
            res.writeHead(rejection, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        if (typeof res.end === 'function') {
            res.end(rejection === 401 ? 'Unauthorized' : 'Forbidden');
        }
        return;
    }

    if (typeof res.writeHead === 'function') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
        });
    }
    if (typeof res.write === 'function') {
        res.write(': connected\n\n');
    }
    sseClients.add(res);
    if (instanceClients) {
        instanceClients.add(res);
    }

    const onEnd = () => {
        sseClients.delete(res);
        if (instanceClients) {
            instanceClients.delete(res);
        }
    };
    if (typeof req.on === 'function') req.on('close', onEnd);
    if (typeof res.on === 'function') {
        res.on('close', onEnd);
        res.on('error', onEnd);
    }
}

export function closeAllSseClients(clientsToClose = sseClients) {
    const list = Array.from(clientsToClose);
    for (const res of list) {
        try {
            if (!res.writableEnded) {
                if (typeof res.write === 'function' && res.headersSent) {
                    try {
                        res.write(': closing\n\n');
                    } catch (err) { if (err) { /* best-effort */ } /* ignore write failure */ }
                }
                if (typeof res.end === 'function') {
                    res.end();
                } else if (typeof res.destroy === 'function') {
                    res.destroy();
                }
            }
        } catch (err) { if (err) { /* best-effort */ }
            // ignore close error
        } finally {
            sseClients.delete(res);
            if (clientsToClose !== sseClients) {
                clientsToClose.delete(res);
            }
        }
    }
    if (clientsToClose !== sseClients) {
        clientsToClose.clear();
    } else {
        sseClients.clear();
    }
}
