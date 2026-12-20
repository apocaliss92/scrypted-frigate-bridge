import sdk, { FFmpegInput, MediaObject, ScryptedMimeTypes } from '@scrypted/sdk';
import axios from 'axios';
import { ChildProcess, spawn } from 'child_process';
import http from 'http';
import net from 'net';
import os from 'os';
import { frigateHttpsAgent, maskForLog } from './utils';

export type Go2rtcIntercomCodec = 'pcmu' | 'pcma' | 'aac' | 'opus';
export type Go2rtcIntercomCodecSetting = 'Auto' | Go2rtcIntercomCodec;
export type TwoWayAudioMode = 'Auto' | 'Enabled' | 'Disabled';

export interface Go2rtcStreamProducer {
    url?: string;
    medias?: string[];
    [key: string]: unknown;
}

export interface Go2rtcStreamInfo {
    producers?: Go2rtcStreamProducer[];
    consumers?: unknown[];
    [key: string]: unknown;
}

export type Go2rtcStreamsMap = Record<string, Go2rtcStreamInfo>;

const FFMPEG_CODEC_ARGS: Record<Go2rtcIntercomCodec, string[]> = {
    pcmu: ['-acodec', 'pcm_mulaw', '-ar', '8000', '-ac', '1'],
    pcma: ['-acodec', 'pcm_alaw', '-ar', '8000', '-ac', '1'],
    aac: ['-acodec', 'aac', '-ar', '16000', '-ac', '1'],
    opus: ['-acodec', 'libopus', '-ar', '48000', '-ac', '1'],
};

const CONNECT_TIMEOUT_MS = 10_000;

function sanitizeUrlForLog(rawUrl: string): string {
    try {
        const parsed = new URL(rawUrl);
        parsed.username = '';
        parsed.password = '';
        return maskForLog(parsed.toString());
    } catch {
        return maskForLog(rawUrl.replace(/([a-z0-9+.-]+:\/\/)[^@\s]+@/gi, '$1'));
    }
}

/**
 * Fetches active/configured streams from go2rtc's HTTP API (`GET /api/streams`).
 */
export async function fetchGo2rtcStreams(
    go2rtcApiUrl: string,
    logger?: Console,
): Promise<Go2rtcStreamsMap | undefined> {
    const baseUrl = go2rtcApiUrl?.trim().replace(/\/+$/, '');
    if (!baseUrl) {
        return undefined;
    }

    try {
        const res = await axios.get<Go2rtcStreamsMap>(`${baseUrl}/api/streams`, {
            httpsAgent: frigateHttpsAgent,
            timeout: 5_000,
        });
        if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
            return res.data;
        }
    } catch (e) {
        logger?.debug?.(`Unable to query go2rtc streams at ${sanitizeUrlForLog(baseUrl)}:`, e instanceof Error ? e.message : e);
    }

    return undefined;
}

/**
 * Infers the preferred backchannel audio codec for a go2rtc stream.
 * Returns undefined if no backchannel-capable producer is detected.
 */
export function detectBackchannelCodec(info?: Go2rtcStreamInfo): Go2rtcIntercomCodec | undefined {
    const producers = Array.isArray(info?.producers) ? info.producers : [];

    // 1. Prefer explicit negotiated sendonly audio media lines (e.g. RTSP/ONVIF backchannel).
    for (const producer of producers) {
        const medias = Array.isArray(producer?.medias) ? producer.medias : [];
        for (const media of medias) {
            if (typeof media !== 'string') continue;
            if (!/^audio\b/i.test(media) || !/\bsendonly\b/i.test(media)) continue;

            if (/\bpcma\b/i.test(media)) return 'pcma';
            if (/\bpcmu\b/i.test(media)) return 'pcmu';
            if (/\bopus\b/i.test(media)) return 'opus';
            if (/\b(mpeg4-generic|aac)\b/i.test(media)) return 'aac';
            return 'pcmu';
        }
    }

    // 2. Fall back to known backchannel-capable go2rtc schemes that connect on demand.
    for (const producer of producers) {
        const url = typeof producer?.url === 'string' ? producer.url.trim().toLowerCase() : '';
        if (!url) continue;

        if (url.startsWith('tapo://')) return 'pcma';
        if (
            url.startsWith('isapi://') ||
            url.startsWith('dvrip://') ||
            url.startsWith('roborock://') ||
            url.startsWith('ring://') ||
            url.startsWith('nest://') ||
            url.startsWith('homekit://') ||
            url.startsWith('hass://')
        ) {
            return 'pcmu';
        }
    }

    return undefined;
}

export function streamHasBackchannel(info?: Go2rtcStreamInfo): boolean {
    return detectBackchannelCodec(info) !== undefined;
}

function isIPv4(host: string): boolean {
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

function commonIPv4PrefixOctets(a: string, b: string): number {
    const ao = a.split('.');
    const bo = b.split('.');
    let match = 0;
    for (let i = 0; i < 4; i++) {
        if (ao[i] === bo[i]) match++;
        else break;
    }
    return match;
}

/**
 * Resolves an IP/hostname on the Scrypted host reachable by Frigate's go2rtc instance.
 */
export async function resolveScryptedHostForGo2rtc(
    go2rtcApiUrl: string,
    explicitHost?: string,
): Promise<string> {
    const trimmed = explicitHost?.trim();
    if (trimmed) {
        return trimmed;
    }

    let targetHost = '';
    try {
        targetHost = new URL(go2rtcApiUrl).hostname;
    } catch {
        // Ignore malformed URL here; caller validates go2rtcApiUrl.
    }

    if (targetHost === 'localhost' || targetHost === '127.0.0.1' || targetHost === '::1') {
        return '127.0.0.1';
    }

    const localIPv4s: string[] = [];
    const nets = os.networkInterfaces();
    for (const ifaces of Object.values(nets)) {
        if (!ifaces) continue;
        for (const iface of ifaces) {
            if (iface.family === 'IPv4' && !iface.internal && iface.address) {
                localIPv4s.push(iface.address);
            }
        }
    }

    // Prefer a local interface on the same subnet as go2rtc (avoids Docker bridge IPs).
    if (targetHost && isIPv4(targetHost) && localIPv4s.length) {
        let bestIp: string | undefined;
        let bestScore = 0;
        for (const ip of localIPv4s) {
            const score = commonIPv4PrefixOctets(ip, targetHost);
            if (score > bestScore) {
                bestScore = score;
                bestIp = ip;
            }
        }
        if (bestIp && bestScore >= 1) {
            return bestIp;
        }
    }

    try {
        const localEndpoint = await sdk.endpointManager.getLocalEndpoint();
        const endpointHost = new URL(localEndpoint).hostname;
        if (endpointHost && endpointHost !== 'localhost' && endpointHost !== '127.0.0.1' && endpointHost !== '::1') {
            return endpointHost;
        }
    } catch {
        // Fall back to first non-internal IPv4 address below.
    }

    return localIPv4s[0] || '127.0.0.1';
}

export interface StartGo2rtcIntercomOptions {
    media: MediaObject;
    go2rtcApiUrl: string;
    streamName: string;
    codec: Go2rtcIntercomCodec;
    scryptedHost?: string;
    logger: Console;
}

/**
 * Manages an active talkback audio pipeline from a Scrypted Intercom MediaObject
 * to a Frigate go2rtc stream backchannel (`POST /api/streams?dst=<stream>&src=...`).
 */
export class Go2rtcIntercomSession {
    private sessionId = 0;
    private activeServer?: http.Server;
    private activeFfmpeg?: ChildProcess;
    private activeSockets = new Set<net.Socket>();
    private connectTimeout?: NodeJS.Timeout;

    async start(options: StartGo2rtcIntercomOptions): Promise<void> {
        const { media, streamName, codec, scryptedHost, logger } = options;
        const baseUrl = options.go2rtcApiUrl?.trim().replace(/\/+$/, '');
        if (!baseUrl) {
            throw new Error('go2rtc HTTP API URL is not configured.');
        }
        if (!streamName) {
            throw new Error('No go2rtc stream name available for two-way audio.');
        }

        await this.stop();
        const currentSession = ++this.sessionId;

        const ffmpegInput = await sdk.mediaManager.convertMediaObjectToJSON<FFmpegInput>(
            media,
            ScryptedMimeTypes.FFmpegInput,
        );
        if (currentSession !== this.sessionId) {
            return;
        }

        const ffmpegPath = await sdk.mediaManager.getFFmpegPath();
        const hostIp = await resolveScryptedHostForGo2rtc(baseUrl, scryptedHost);
        if (currentSession !== this.sessionId) {
            return;
        }

        const inputArgs: string[] = Array.isArray(ffmpegInput?.inputArguments) && ffmpegInput.inputArguments.length
            ? ffmpegInput.inputArguments
            : (ffmpegInput?.url ? ['-i', ffmpegInput.url] : []);
        if (!inputArgs.length) {
            throw new Error('Intercom MediaObject did not provide FFmpeg input arguments or URL.');
        }

        const codecArgs = FFMPEG_CODEC_ARGS[codec] ?? FFMPEG_CODEC_ARGS.pcmu;
        let ffmpegStarted = false;

        const server = http.createServer((req, res) => {
            if (req.method === 'HEAD') {
                res.writeHead(200, { 'Content-Type': 'video/x-matroska' });
                res.end();
                return;
            }
            if (ffmpegStarted || currentSession !== this.sessionId) {
                res.writeHead(409);
                res.end('Intercom session unavailable');
                return;
            }
            ffmpegStarted = true;
            if (this.connectTimeout) {
                clearTimeout(this.connectTimeout);
                this.connectTimeout = undefined;
            }

            res.writeHead(200, {
                'Content-Type': 'video/x-matroska',
                'Cache-Control': 'no-store',
            });

            const args = [
                '-hide_banner',
                '-loglevel', 'warning',
                '-fflags', '+nobuffer',
                '-flags', '+low_delay',
                ...inputArgs,
                '-vn', '-sn', '-dn',
                ...codecArgs,
                '-flush_packets', '1',
                '-f', 'matroska',
                'pipe:1',
            ];

            logger.log(`Starting go2rtc intercom -> ${streamName} (${codec})`);
            const ff = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
            this.activeFfmpeg = ff;

            ff.stdout?.pipe(res);
            ff.stderr?.on('data', (chunk: Buffer) => {
                const msg = chunk.toString().trim();
                if (msg) logger.debug(`[intercom ffmpeg] ${msg}`);
            });

            const killChild = () => {
                if (this.activeFfmpeg === ff) {
                    this.activeFfmpeg = undefined;
                }
                try { ff.kill('SIGKILL'); } catch {}
                try { res.end(); } catch {}
            };

            req.on('close', killChild);
            ff.on('error', (err) => {
                logger.error(`go2rtc intercom ffmpeg error for ${streamName}:`, err);
                killChild();
            });
            ff.on('exit', () => {
                if (this.activeFfmpeg === ff) {
                    this.activeFfmpeg = undefined;
                }
                try { res.end(); } catch {}
                if (currentSession === this.sessionId) {
                    this.stop().catch(() => {});
                }
            });
        });

        server.on('connection', (socket) => {
            this.activeSockets.add(socket);
            socket.on('close', () => this.activeSockets.delete(socket));
        });

        this.activeServer = server;
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '0.0.0.0', () => resolve());
        });

        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        if (!port) {
            await this.stop();
            throw new Error('Failed to bind ephemeral HTTP port for go2rtc intercom.');
        }

        const src = `ffmpeg:http://${hostIp}:${port}/talkback.mkv#audio=${codec}`;
        const postUrl = `${baseUrl}/api/streams?dst=${encodeURIComponent(streamName)}&src=${encodeURIComponent(src)}`;

        this.connectTimeout = setTimeout(() => {
            if (!ffmpegStarted && currentSession === this.sessionId) {
                logger.warn(`go2rtc did not connect to intercom stream for ${streamName} within ${CONNECT_TIMEOUT_MS / 1000}s; stopping.`);
                this.stop().catch(() => {});
            }
        }, CONNECT_TIMEOUT_MS);

        try {
            const resp = await axios.post(postUrl, undefined, {
                httpsAgent: frigateHttpsAgent,
                timeout: CONNECT_TIMEOUT_MS,
                validateStatus: () => true,
            });
            if (currentSession !== this.sessionId) {
                return;
            }
            if (this.connectTimeout) {
                clearTimeout(this.connectTimeout);
                this.connectTimeout = undefined;
            }
            if (resp.status < 200 || resp.status >= 300) {
                const body = typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data);
                throw new Error(`go2rtc rejected intercom push (${resp.status}) at ${sanitizeUrlForLog(baseUrl)}: ${body}`);
            }
        } catch (e) {
            if (currentSession === this.sessionId) {
                await this.stop();
            }
            throw e;
        }
    }

    async stop(): Promise<void> {
        this.sessionId++;

        if (this.connectTimeout) {
            clearTimeout(this.connectTimeout);
            this.connectTimeout = undefined;
        }

        const ff = this.activeFfmpeg;
        this.activeFfmpeg = undefined;
        if (ff) {
            try { ff.kill('SIGKILL'); } catch {}
        }

        for (const socket of this.activeSockets) {
            try { socket.destroy(); } catch {}
        }
        this.activeSockets.clear();

        const server = this.activeServer;
        this.activeServer = undefined;
        if (server) {
            await new Promise<void>((resolve) => {
                try { server.close(() => resolve()); } catch { resolve(); }
            });
        }
    }
}
