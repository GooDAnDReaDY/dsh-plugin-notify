// Session dispatch: event filtering, webhook/local rendering and native notification.
import { spawn } from 'node:child_process';
import { formatDuration } from './webpush.js';

export const DEFAULT_EVENTS = ['task_done', 'error', 'approval_requested', 'question_requested'];

export function safeLog(ctx, message) {
    try {
        const logger = ctx?.logger;
        const fn = logger?.debug ?? logger?.info;
        if (typeof fn === 'function') {
            fn.call(logger, message);
        }
    } catch (err) { if (err) { /* best-effort */ }
        // best effort: logger call must never throw or disrupt execution
    }
}

export function normalizeEvents(configured) {
    if (!configured || configured.length === 0)
        return [...DEFAULT_EVENTS];
    const known = ['task_done', 'error', 'approval_requested', 'question_requested'];
    return known.filter(kind => configured.includes(kind));
}

export function shouldUseLocalNotification(cfg, sseClientCount = 0) {
    if (cfg?.local !== true)
        return false;
    if (cfg?.enableDesktopNotifications === true && Number(sseClientCount) > 0)
        return false;
    return true;
}

export function send(ctx, n, webhooks, timeoutMs, local, includeSession, includeDuration) {
    const text = renderText(n, includeSession, includeDuration);
    const signal = AbortSignal.timeout(timeoutMs);
    const channels = Object.keys(webhooks);
    safeLog(ctx, `[plugin-notify] ${n.kind} · ${n.title} · session ${n.sessionId} · channels ${channels.join(',') || 'none'} · local ${local}`);
    const post = (channel, url, body) => {
        fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal,
        }).catch(error => {
            ctx?.logger?.warn?.(`[plugin-notify] ${channel} webhook POST failed: ${String(error)}`);
        });
    };
    if (webhooks.feishu)
        post('feishu', webhooks.feishu, { msg_type: 'text', content: { text } });
    if (webhooks.wecom)
        post('wecom', webhooks.wecom, { msgtype: 'text', text: { content: text } });
    if (webhooks.dingtalk)
        post('dingtalk', webhooks.dingtalk, { msgtype: 'text', text: { content: text } });
    if (webhooks.slack)
        post('slack', webhooks.slack, { text });
    if (webhooks.discord)
        post('discord', webhooks.discord, { content: text });
    if (webhooks.custom) {
        post('custom', webhooks.custom, {
            text,
            kind: n.kind,
            title: n.title,
            summary: n.summary,
            reason: n.reason,
            sessionId: n.sessionId,
            durationMs: n.durationMs,
            time: new Date().toISOString(),
        });
    }
    if (local)
        notifyLocal(n.kind === 'task_done' ? '✅ Task done' : n.kind === 'error' ? '⚠️ Error' : n.kind === 'question_requested' ? '❓ Question / Plan review' : '⏸️ Approval needed', text);
}

export function renderText(n, includeSession, includeDuration) {
    const kindLabel = n.kind === 'task_done' ? 'Task done' : n.kind === 'error' ? 'Error' : n.kind === 'question_requested' ? 'Question / Plan review' : 'Approval needed';
    const lines = [`【${kindLabel}】${n.title}`];
    if (n.summary)
        lines.push(`Summary: ${n.summary}`);
    if (n.reason)
        lines.push(`Reason: ${n.reason}`);
    if (includeDuration && n.durationMs !== undefined)
        lines.push(`Duration: ${formatDuration(n.durationMs)}`);
    if (includeSession)
        lines.push(`Session: ${n.sessionId}`);
    return lines.join('\n');
}

export function parseHM(v) {
    if (!v)
        return null;
    const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
    if (!m)
        return null;
    const h = Number(m[1]);
    const mi = Number(m[2]);
    if (h > 23 || mi > 59)
        return null;
    return h * 60 + mi;
}

export function inDnd(dnd, now = new Date()) {
    const s = parseHM(dnd?.start);
    const e = parseHM(dnd?.end);
    if (s === null || e === null || s === e)
        return false;
    const cur = now.getHours() * 60 + now.getMinutes();
    return s < e ? cur >= s && cur < e : cur >= s || cur < e;
}


export function reasonLabel(reason) {
    switch (reason.kind) {
        case 'completed': return 'completed';
        case 'error': return 'error';
        case 'aborted': return 'aborted';
        case 'blocked': return 'blocked';
        case 'max-tokens': return 'max-tokens';
        case 'interrupted': return 'interrupted';
        default: return reason.kind;
    }
}

export function textOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    let out = '';
    for (const block of content) {
        if (typeof block === 'string') {
            out += block;
        } else if (typeof block === 'object' && block !== null && block.type === 'text') {
            const text = block.text;
            if (typeof text === 'string')
                out += text;
        }
    }
    return out;
}

export function eventsOf(session) {
    const pick = (v) => Array.isArray(v) ? v : (v && Array.isArray(v.entries) ? v.entries : null);
    try {
        for (const key of ['events', 'log', 'eventsSnapshot', 'history']) {
            const raw = session?.[key];
            const direct = pick(raw);
            if (direct) return direct;
            if (typeof raw === 'function') {
                const got = pick(raw.call(session));
                if (got) return got;
            }
        }
        if (typeof session?.snapshotEvents === 'function') {
            const got = pick(session.snapshotEvents());
            if (got) return got;
        }
    } catch (_err) { if (_err) { /* best-effort */ }
        // best effort: session events resolution fallback
    }
    return [];
}

export function cachedTitle(session) {
    const id = String(session?.id ?? '');
    if (!id) return '';
    try {
        const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh');
        const projPath = path.join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`);
        if (fs.existsSync(projPath)) {
            const content = fs.readFileSync(projPath, 'utf8');
            const doc = JSON.parse(content);
            const raw = doc?.record?.rows?.title ?? doc?.rows?.title;
            const val = typeof raw === 'string' ? raw : (raw && typeof raw.val === 'string' ? raw.val : '');
            if (val && typeof val === 'string') return val.trim();
        }
    } catch (_err) { if (_err) { /* best-effort */ }
        // best effort: session projcache file read fallback
    }
    return '';
}

export function sessionTitle(session) {
    if (typeof session?.title === 'string' && session.title.trim()) {
        return session.title.trim();
    }
    const headerTitle = session?.header?.title;
    if (typeof headerTitle === 'string' && headerTitle.trim()) {
        return headerTitle.trim();
    }
    if (headerTitle && typeof headerTitle.val === 'string' && headerTitle.val.trim()) {
        return headerTitle.val.trim();
    }
    const rowsTitle = session?.rows?.title;
    if (typeof rowsTitle === 'string' && rowsTitle.trim()) {
        return rowsTitle.trim();
    }
    if (rowsTitle && typeof rowsTitle.val === 'string' && rowsTitle.val.trim()) {
        return rowsTitle.val.trim();
    }

    const events = eventsOf(session);
    for (const event of events) {
        if (event && event.type === 'session/title' && event.data?.title) {
            const t = String(event.data.title).replace(/\s+/g, ' ').trim();
            if (t) return t.length > 60 ? `${t.slice(0, 60)}…` : t;
        }
    }
    for (const event of events) {
        if (event && event.type === 'user/message') {
            const text = textOf(event.data?.content).replace(/\s+/g, ' ').trim();
            if (text) return text.length > 60 ? `${text.slice(0, 60)}…` : text;
        }
    }

    const cached = cachedTitle(session);
    if (cached) {
        return cached.length > 60 ? `${cached.slice(0, 60)}…` : cached;
    }

    return String(session?.id ?? 'session');
}

export function summarizeTurn(session, turn) {
    const events = eventsOf(session);
    let toolCalls = 0;
    let lastText = '';
    // Reverse iteration: events for current turn are at the end of the events array
    for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i];
        if (!event || !event.data) continue;
        if (event.data.turn !== turn) {
            if (typeof event.data.turn === 'number' && event.data.turn < turn) {
                break;
            }
            continue;
        }
        if (event.type === 'tool/call') {
            toolCalls += 1;
        }
        if (event.type === 'assistant/message' && !lastText) {
            const text = textOf(event.data.message?.content);
            if (text) {
                lastText = text;
            }
        }
    }
    const parts = [];
    if (lastText) {
        const trimmed = lastText.replace(/\s+/g, ' ').trim();
        parts.push(trimmed.length > 120 ? `${trimmed.slice(0, 120)}…` : trimmed);
    }
    if (toolCalls > 0)
        parts.push(`called ${toolCalls} tools`);
    return parts.join('; ') || '(no text output)';
}

export function notifyLocal(title, text) {
    if (process.platform !== 'darwin')
        return;
    const esc = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const script = `display notification "${esc(text)}" with title "${esc(title)}"`;
    spawn('osascript', ['-e', script], { stdio: 'ignore' })
        .on('error', () => { })
        .unref();
}
