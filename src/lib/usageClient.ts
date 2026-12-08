// Usage data client. CLI providers spawn the configured command (codexbar)
// and parse its JSON output, feeding a recursive window discovery +
// normalization step that yields one normalized shape.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// Common install locations for the codexbar CLI.
const CLI_PATHS = [
    '/home/linuxbrew/.linuxbrew/bin/codexbar',
    `${GLib.get_home_dir()}/.local/bin/codexbar`,
    '/usr/local/bin/codexbar',
    '/usr/bin/codexbar',
];

/** A single normalized usage window/tier. */
export interface UsageWindow {
    label?: string;
    usedPercent: number;
    resetDescription: string;
    windowSeconds: number;
}

/** Normalized usage, smallest window first (primary). */
export interface Usage {
    accountEmail?: string;
    updatedAt?: string;
    primary: UsageWindow | null;
    secondary: UsageWindow | null;
    tertiary: UsageWindow | null;
    quaternary: UsageWindow | null;
    // Optional per-item rows (e.g. individual credit grants) for rich tooltips.
    breakdown?: UsageWindow[];
}

export interface NormalizedUsage {
    usage: Usage;
}

interface RawWindow {
    label?: string;
    used: number;
    limit: number;
    percent: number;
    window_seconds: number;
    reset_after_seconds: number;
    // Pre-formatted reset text supplied by the source (codexbar), used when
    // reset_after_seconds is unavailable/zero.
    reset_description?: string;
}

export class UsageApiError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UsageApiError';
    }
}

export class UsageClient {
    destroy(): void {
        // No long-lived resources to release; kept for lifecycle symmetry.
    }

    // ---- CLI providers (codexbar) ----------------------------------------

    /**
     * Run the configured CLI command, parse its JSON output, and normalize it.
     * Returns null when the call was cancelled.
     */
    async fetchCli(command: string, cancellable: Gio.Cancellable): Promise<NormalizedUsage | null> {
        if (!command)
            throw new UsageApiError('No command configured.');

        const finalCommand = this._resolveCommand(command);

        const proc = Gio.Subprocess.new(
            ['bash', '-c', finalCommand],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
        );

        const [stdout, stderr] = await new Promise<[string, string]>((resolve, reject) => {
            proc.communicate_utf8_async(null, cancellable, (p, res) => {
                try {
                    const [, out, err] = p!.communicate_utf8_finish(res);
                    resolve([out ?? '', err ?? '']);
                } catch (e) {
                    if ((e as any).matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        resolve(['', '']);
                    else
                        reject(e);
                }
            });
        });

        if (cancellable.is_cancelled())
            return null;

        const trimmedOut = stdout.trim();
        const trimmedErr = stderr.trim();

        if (trimmedOut && (trimmedOut.startsWith('[') || trimmedOut.startsWith('{'))) {
            let parsed: any;
            try {
                parsed = JSON.parse(trimmedOut);
            } catch (e) {
                throw new UsageApiError(`JSON error: ${(e as Error).message}`);
            }
            const payload = Array.isArray(parsed) ? parsed[0] : parsed;
            // codexbar reports failures (e.g. an expired token) as JSON with an
            // `error` object instead of usage; surface it rather than letting
            // normalization find no windows and report "No usage data".
            if (payload?.error) {
                const message = String(payload.error.message || 'CLI reported an error.');
                console.warn(`codexbar-pane: ${message}`);
                throw new UsageApiError(this._summarizeCliError(message));
            }
            return this.normalizeSummary(payload);
        }

        if (trimmedErr)
            throw new UsageApiError(`CLI error: ${trimmedErr.split('\n')[0]}`);
        if (trimmedOut)
            throw new UsageApiError('Output is not valid JSON.');
        throw new UsageApiError('No output from command.');
    }

    /**
     * Shorten a codexbar error for the one-line status label. Upstream HTTP
     * failures embed the response body, whose own `"message"` (e.g. "Provided
     * authentication token is expired.") is the useful part; pair it with the
     * leading summary ("Codex connection failed") instead of the URL and body.
     */
    private _summarizeCliError(message: string): string {
        const inner = message.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1];
        if (inner)
            return `${message.split(':')[0]}: ${inner.replace(/\\(.)/g, '$1')}`;
        return message.split('\n')[0];
    }

    /** Substitute a bare "codexbar" prefix with the first existing absolute path. */
    private _resolveCommand(command: string): string {
        if (!command.startsWith('codexbar') || command.startsWith('/'))
            return command;

        let executable = CLI_PATHS[0];
        for (const path of CLI_PATHS) {
            if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
                executable = path;
                break;
            }
        }
        return command.replace('codexbar', executable);
    }

    // ---- normalization ----------------------------------------------------

    normalizeSummary(payload: any): NormalizedUsage {
        const ordered = this.labeledWindows(payload) ?? this.extractWindows(payload)
            .sort((a, b) => (a.window_seconds || 0) - (b.window_seconds || 0));

        const mapWindow = (w: RawWindow | undefined): UsageWindow | null => w ? {
            ...(w.label ? {label: w.label} : {}),
            usedPercent: w.percent * 100,
            resetDescription: this._formatReset(w.reset_after_seconds) || w.reset_description || '',
            windowSeconds: w.window_seconds,
        } : null;

        const breakdownRaw = this._parseBreakdown(payload);
        const breakdown = breakdownRaw?.map(w => mapWindow(w)).filter((w): w is UsageWindow => w !== null);

        return {
            usage: {
                accountEmail: payload?.email || payload?.accountEmail
                    || payload?.usage?.accountEmail || payload?.usage?.identity?.accountEmail || undefined,
                updatedAt: new Date().toISOString(),
                primary: mapWindow(ordered[0]),
                secondary: mapWindow(ordered[1]),
                tertiary: mapWindow(ordered[2]),
                quaternary: mapWindow(ordered[3]),
                ...(breakdown && breakdown.length ? {breakdown} : {}),
            },
        };
    }

    private _formatReset(seconds: number): string {
        if (!seconds)
            return '';
        if (seconds < 60)
            return `Resets in ${Math.round(seconds)}s`;
        if (seconds < 3600)
            return `Resets in ${Math.round(seconds / 60)}m`;
        if (seconds < 86400)
            return `Resets in ${Math.round(seconds / 3600)}h`;
        return `Resets in ${Math.round(seconds / 86400)}d`;
    }

    /**
     * Read the rate-limit windows codexbar already labels for us, in its order.
     *
     * Returns null when the payload carries no labeled windows, leaving the
     * caller to fall back on recursive discovery. Preferring the labels matters
     * because discovery matches on shape alone: Claude's `providerCost` (a
     * monthly dollar cap) is a used/limit pair with no duration, so it sorts
     * ahead of every real window and lands in the 5-hour slot. Non-rate-limit
     * figures like that, and the zero-use `extraRateWindows` entries, are not
     * usage windows and stay out of the slots entirely.
     */
    labeledWindows(payload: any): RawWindow[] | null {
        const usage = payload?.usage ?? payload;
        if (!usage || typeof usage !== 'object')
            return null;

        const antigravity = this._antigravityGeminiWindows(payload, usage);
        if (antigravity)
            return antigravity;

        const windows: RawWindow[] = [];
        for (const key of ['primary', 'secondary', 'tertiary', 'quaternary']) {
            const w = this._parseLabeledWindow(usage[key]);
            if (w)
                windows.push(w);
        }
        return windows.length ? windows : null;
    }

    /**
     * Antigravity uses primary/secondary for model buckets (both 5-hour) and
     * places the 5-hour + weekly Gemini windows under extraRateWindows.
     */
    private _antigravityGeminiWindows(payload: any, usage: any): RawWindow[] | null {
        const provider = payload?.provider ?? usage?.identity?.providerID;
        if (provider !== 'antigravity' || !Array.isArray(usage.extraRateWindows))
            return null;

        const windows: RawWindow[] = [];
        for (const entry of usage.extraRateWindows) {
            if (typeof entry?.id !== 'string' || !entry.id.startsWith('antigravity-quota-summary-gemini-'))
                continue;
            const w = this._parseLabeledWindow(entry.window);
            if (w)
                windows.push(w);
        }
        return windows.length ? windows : null;
    }

    private _parseBreakdown(payload: any): RawWindow[] | null {
        const usage = payload?.usage ?? payload;
        if (!Array.isArray(usage?.breakdown))
            return null;
        const rows = usage.breakdown
            .map((entry: any) => this._parseLabeledWindow(entry))
            .filter((w: RawWindow | null): w is RawWindow => w !== null);
        return rows.length ? rows : null;
    }

    /** Parse one codexbar window: usedPercent (0-100) plus a duration or explicit label. */
    private _parseLabeledWindow(obj: any): RawWindow | null {
        if (!obj || typeof obj !== 'object' || obj.usedPercent === undefined)
            return null;

        const percent = parseFloat(obj.usedPercent) / 100;
        if (isNaN(percent))
            return null;

        const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined;
        let windowSeconds: number;
        if (obj.windowSeconds !== undefined)
            windowSeconds = parseFloat(obj.windowSeconds);
        else if (obj.windowMinutes !== undefined)
            windowSeconds = parseFloat(obj.windowMinutes) * 60;
        else if (label)
            windowSeconds = 0;
        else
            return null;

        if (isNaN(windowSeconds))
            return null;

        let resetAfter = 0;
        if (obj.resetsAt) {
            const ms = Date.parse(obj.resetsAt) - Date.now();
            if (!isNaN(ms) && ms > 0)
                resetAfter = ms / 1000;
        }

        return {
            ...(label ? {label} : {}),
            used: percent,
            limit: 1,
            percent,
            window_seconds: windowSeconds,
            reset_after_seconds: resetAfter,
            reset_description: obj.resetDescription || undefined,
        };
    }

    /** Recursively discover usage windows from any JSON structure. */
    extractWindows(payload: any): RawWindow[] {
        const windows: RawWindow[] = [];
        const seen = new Set<object>();

        const collect = (obj: any): void => {
            if (!obj || typeof obj !== 'object' || seen.has(obj))
                return;
            seen.add(obj);

            // Direct used_percent (OpenAI free plans).
            if (obj.used_percent !== undefined) {
                const percent = parseFloat(obj.used_percent) / 100;
                if (!isNaN(percent)) {
                    windows.push({
                        used: percent,
                        limit: 1,
                        percent,
                        window_seconds: obj.limit_window_seconds || obj.window_seconds || obj.duration_seconds || 0,
                        reset_after_seconds: obj.reset_after_seconds || obj.reset_after || 0,
                    });
                }
            }

            // codexbar window shape: usedPercent (0-100), windowMinutes,
            // resetsAt (ISO timestamp) and/or a human resetDescription.
            if (obj.usedPercent !== undefined && (obj.windowMinutes !== undefined || obj.windowSeconds !== undefined)) {
                const percent = parseFloat(obj.usedPercent) / 100;
                if (!isNaN(percent)) {
                    const windowSeconds = obj.windowSeconds !== undefined
                        ? parseFloat(obj.windowSeconds)
                        : parseFloat(obj.windowMinutes) * 60;
                    let resetAfter = 0;
                    if (obj.resetsAt) {
                        const ms = Date.parse(obj.resetsAt) - Date.now();
                        if (!isNaN(ms) && ms > 0)
                            resetAfter = ms / 1000;
                    }
                    windows.push({
                        used: percent,
                        limit: 1,
                        percent,
                        window_seconds: windowSeconds || 0,
                        reset_after_seconds: resetAfter,
                        reset_description: obj.resetDescription || undefined,
                    });
                }
            }

            // used/limit (or remaining/total) pairs.
            let usedValue = obj.used ?? obj.usage ?? obj.count ?? obj.current_usage;
            const limitValue = obj.limit ?? obj.cap ?? obj.max ?? obj.usage_limit ?? obj.total;

            if (usedValue === undefined && obj.remaining !== undefined && limitValue !== undefined)
                usedValue = parseFloat(limitValue) - parseFloat(obj.remaining);

            if (usedValue !== undefined && limitValue !== undefined) {
                const used = parseFloat(usedValue);
                const limit = parseFloat(limitValue);
                if (!isNaN(used) && !isNaN(limit) && limit > 0) {
                    windows.push({
                        used,
                        limit,
                        percent: used / limit,
                        window_seconds: obj.window_seconds || obj.duration_seconds || 0,
                        reset_after_seconds: obj.reset_after_seconds || 0,
                    });
                }
            }

            for (const key in obj)
                collect(obj[key]);
        };

        collect(payload);

        // Collapse windows that share a duration, keeping the highest-percent
        // reading. A single source (e.g. codexbar/Claude) can emit a real
        // weekly window alongside a phantom duplicate at 0% used; without this
        // the duplicate flakily displaces the real value, since the source's
        // JSON key order is non-deterministic and downstream sorting is stable.
        const byDuration = new Map<number, RawWindow>();
        const unknownDuration: RawWindow[] = [];
        for (const w of windows) {
            // Windows without a known duration can't be proven equivalent, so
            // keep them as-is (deduped by percent) rather than collapsing.
            if (!w.window_seconds) {
                if (!unknownDuration.some(t => t.percent === w.percent))
                    unknownDuration.push(w);
                continue;
            }
            const existing = byDuration.get(w.window_seconds);
            if (!existing) {
                byDuration.set(w.window_seconds, w);
                continue;
            }
            // Prefer the higher utilization; on a tie keep the one carrying
            // reset metadata so we don't lose the human-readable reset text.
            const better = w.percent > existing.percent
                || (w.percent === existing.percent
                    && (w.reset_after_seconds || w.reset_description)
                    && !(existing.reset_after_seconds || existing.reset_description));
            if (better)
                byDuration.set(w.window_seconds, w);
        }
        return [...byDuration.values(), ...unknownDuration];
    }
}
