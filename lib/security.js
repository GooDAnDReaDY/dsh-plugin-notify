// Request trust boundaries shared by the SSE stream and the push routes.
import net from 'node:net';

const REJECTED_SITES = new Set(['cross-site', 'same-site']);

export function isLoopback(address) {
    if (!address) return false;
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address === 'localhost';
}

export function connectionOf(ctx) {
    if (!ctx) return null;
    return Reflect.get(ctx, 'connection') || null;
}

function header(request, name) {
    const raw = request?.headers?.[name];
    return String(Array.isArray(raw) ? raw[0] : raw ?? '').trim();
}

function sameAuthority(origin, host) {
    if (!origin || !host) return false;
    try {
        return new URL(origin).host === host;
    } catch {
        return false;
    }
}

/** Resolve the core admission API that actually exists. */
function coreAdmission(conn, request) {
    if (!conn) return { available: false, rejection: void 0 };
    if (typeof conn.requestRejection === 'function') {
        try {
            return { available: true, rejection: conn.requestRejection(request) };
        } catch {
            return { available: true, rejection: 403 };
        }
    }
    if (typeof conn.admit === 'function') {
        try {
            const admission = conn.admit(request);
            const rejection = admission && typeof admission === 'object' && 'rejection' in admission
                ? admission.rejection
                : void 0;
            return { available: true, rejection };
        } catch {
            return { available: true, rejection: 403 };
        }
    }
    return { available: false, rejection: void 0 };
}

/**
 * Origin and session verification for internal SSE events stream and push
 * routes. The core fence decides when it is available; otherwise a loopback
 * caller must still prove a same-origin browser context.
 */
export function getRequestRejection(request, targetCtx) {
    if (!request || !request.headers) return 403;
    const admission = coreAdmission(connectionOf(targetCtx), request);
    if (admission.available) return admission.rejection;
    const remoteAddr = request.socket?.remoteAddress || request.connection?.remoteAddress;
    if (!remoteAddr || !isLoopback(remoteAddr)) return 403;
    if (REJECTED_SITES.has(header(request, 'sec-fetch-site').toLowerCase())) return 403;
    const host = header(request, 'host');
    const origin = header(request, 'origin');
    if (origin && !sameAuthority(origin, host)) return 403;
    const referer = header(request, 'referer');
    if (!origin && referer && !sameAuthority(referer, host)) return 403;
    return void 0;
}

export function isTrustedRequest(request, targetCtx) {
    return getRequestRejection(request, targetCtx) === void 0;
}
