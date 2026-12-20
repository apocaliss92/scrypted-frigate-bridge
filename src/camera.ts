import sdk, { Intercom, MediaObject, PictureOptions, ScryptedInterface, Setting, SettingValue } from "@scrypted/sdk";
import { StorageSetting, StorageSettings, StorageSettingsDict } from "@scrypted/sdk/storage-settings";
import { getBaseLogger, logLevelSetting } from '@apocaliss92/scrypted-apocaliss-base';
import { UrlMediaStreamOptions } from '../../scrypted/plugins/ffmpeg-camera/src/common';
import { Destroyable, RtspSmartCamera, createRtspMediaStreamOptions } from '../../scrypted/plugins/rtsp/src/rtsp';
import {
    detectBackchannelCodec,
    Go2rtcIntercomCodec,
    Go2rtcIntercomCodecSetting,
    Go2rtcIntercomSession,
    Go2rtcStreamsMap,
    streamHasBackchannel,
    TwoWayAudioMode,
} from "./go2rtcIntercom";
import FrigateBridgePlugin from "./main";
import { audioDetectorNativeId, baseFrigateApi, birdseyeStreamName, convertSettingsToStorageSettings, ffprobeLocalJson, frigateHttpsAgent, mapLimit, maskForLog, motionDetectorNativeId, objectDetectorNativeId, parseFraction, toArray, videoclipsNativeId } from "./utils";

type FfprobeSummary = {
    url: string;
    protocol?: string;
    format?: {
        format_name?: string;
        format_long_name?: string;
        duration?: number;
        bit_rate?: number;
    };
    video?: {
        codec?: string;
        width?: number;
        height?: number;
        fps?: number;
        pix_fmt?: string;
        profile?: string;
        level?: number;
    };
    audio?: {
        codec?: string;
        channels?: number;
        sample_rate?: number;
        bit_rate?: number;
    };
};

export type ConfiguredStreamProbe = {
    cameraName?: string;
    streamName: string;
    streamId: string;
    source: 'go2rtc' | 'input';
    url: string;
    roles?: string[];
    probedAt: number;
    ffprobe?: FfprobeSummary;
    error?: string;
};

type CameraSettingKey =
    | 'logLevel'
    | 'cameraName'
    | 'rerunFfprobe'
    | 'additionalGo2rtcStreams'
    | 'twoWayAudio'
    | 'twoWayAudioStream'
    | 'twoWayAudioCodec'
    | 'twoWayAudioScryptedHost'
    | 'detectedTwoWayAudio'
    | 'probedStreams'
    | 'nativeMixinsAdded';

class FrigateBridgeCamera extends RtspSmartCamera implements Intercom {
    initStorage: StorageSettingsDict<CameraSettingKey> = {
        logLevel: {
            ...logLevelSetting,
        },
        cameraName: {
            title: 'Frigate camera name',
            type: 'string',
            readonly: true,
            hide: true,
        },
        rerunFfprobe: {
            title: 'Re-run ffprobe',
            description: 'Re-probe the configured streams via Frigate /api/ffprobe and refresh detected stream URLs/metadata.',
            type: 'button',
            immediate: true,
            hide: true,
            onPut: async () => {
                await this.discoverBestConfiguredStreamUrlsAndProbe({
                    force: true,
                    concurrency: 2,
                });

                // Ensure next stream option fetch recomputes.
                this.videoStreamOptions = undefined;
            },
        },
        additionalGo2rtcStreams: {
            title: 'Additional go2rtc streams',
            description: 'go2rtc streams not linked to this camera in the Frigate config, e.g. transcodes made for HomeKit. Selected streams are added to this camera and probed.',
            type: 'string',
            multiple: true,
            choices: [],
            defaultValue: [],
            onPut: async () => {
                await this.discoverBestConfiguredStreamUrlsAndProbe({
                    force: true,
                    concurrency: 2,
                });
                this.videoStreamOptions = undefined;
            },
        },
        twoWayAudio: {
            title: 'Two-Way Audio',
            description: 'Expose two-way audio (Intercom) via Frigate go2rtc backchannel. Auto enables it when a go2rtc stream advertises backchannel support.',
            subgroup: 'Two-Way Audio',
            choices: ['Auto', 'Enabled', 'Disabled'],
            defaultValue: 'Auto',
            immediate: true,
            onPut: async () => {
                await this.syncIntercomCapability({ forceProbe: true });
            },
        },
        twoWayAudioStream: {
            title: 'Backchannel go2rtc Stream',
            description: 'Target go2rtc stream for talkback audio. Leave blank to auto-select a backchannel-capable stream.',
            subgroup: 'Two-Way Audio',
            type: 'string',
            choices: [],
            combobox: true,
            defaultValue: '',
            onPut: async () => {
                await this.syncIntercomCapability({ forceProbe: true });
            },
        },
        twoWayAudioCodec: {
            title: 'Backchannel Audio Codec',
            description: 'Audio codec pushed to go2rtc. Auto inspects the go2rtc stream backchannel.',
            subgroup: 'Two-Way Audio',
            choices: ['Auto', 'pcmu', 'pcma', 'aac', 'opus'],
            defaultValue: 'Auto',
        },
        twoWayAudioScryptedHost: {
            title: 'Scrypted Host IP Override',
            description: 'Optional IP/hostname reachable from Frigate go2rtc for talkback audio. Leave blank to auto-detect.',
            subgroup: 'Two-Way Audio',
            type: 'string',
            defaultValue: '',
        },
        detectedTwoWayAudio: {
            type: 'boolean',
            hide: true,
        },
        probedStreams: {
            json: true,
            hide: true,
        },
        nativeMixinsAdded: {
            type: 'boolean',
            hide: true
        },
    };
    storageSettings = new StorageSettings(this, this.initStorage);

    videoStreamOptions: Promise<UrlMediaStreamOptions[]>;
    logger: Console;
    isBirdseyeCamera = false;
    private intercomSession = new Go2rtcIntercomSession();

    constructor(
        nativeId: string,
        public provider: FrigateBridgePlugin,
        public cameraName: string,
    ) {
        super(nativeId, provider);
        const logger = this.getLogger();

        this.isBirdseyeCamera = this.cameraName === birdseyeStreamName;

        this.init().catch(logger.log);
    }

    private getDetectedStreamKey(streamId: string) {
        return `detectedStream:${streamId}:url`;
    }

    private getStoredProbedStreams(): ConfiguredStreamProbe[] {
        const raw = this.storage.getItem('probedStreams') as any;
        const data = (typeof raw === 'string')
            ? (() => {
                try {
                    return JSON.parse(raw);
                } catch {
                    return undefined;
                }
            })()
            : raw;

        if (!Array.isArray(data))
            return [];
        return data as ConfiguredStreamProbe[];
    }

    private storeProbedStreams(streams: ConfiguredStreamProbe[]) {
        this.storage.setItem('probedStreams', JSON.stringify(streams));
        // Ensure next stream option fetch recomputes.
        this.videoStreamOptions = undefined;
    }

    private getGo2RtcUrlForStreamName(streamName: string): string | undefined {
        if (!streamName)
            return undefined;

        try {
            const base = this.provider?.storageSettings?.values?.baseGo2rtcUrl;
            if (!base)
                return undefined;
            const baseUrl = String(base).replace(/\/+$/, '');
            return `${baseUrl}/${streamName}`;
        } catch {
            return undefined;
        }
    }

    private getBaseGo2rtcUrl(): string | undefined {
        // Prefer explicit user setting.
        const explicit = this.provider?.storageSettings?.values?.baseGo2rtcUrl;
        if (explicit)
            return String(explicit);

        // Fall back to derived default value (set in provider initData).
        const derived = this.provider?.storageSettings?.settings?.baseGo2rtcUrl?.defaultValue as string | undefined;
        if (derived)
            return derived;

        // Last resort: derive from Frigate api url hostname.
        try {
            const host = new URL(this.provider.storageSettings.values.serverUrl).hostname;
            return `rtsp://${host}:8554`;
        } catch {
            return undefined;
        }
    }

    private async ffprobeViaFrigate(url: string): Promise<FfprobeSummary> {
        const res = await baseFrigateApi<any>({
            apiUrl: this.provider.storageSettings.values.serverUrl,
            service: 'ffprobe',
            params: {
                paths: url,
            },
            headers: this.provider.getAuthHeaders(),
            httpsAgent: frigateHttpsAgent,
        });

        let data = res?.data;
        // If Frigate reports a failure, attempt local ffprobe as a fallback.
        if (Array.isArray(data)) {
            const first = data[0] as any;
            const returnCode = Number(first?.return_code);
            if (Number.isFinite(returnCode) && returnCode === 1) {
                try {
                    data = await ffprobeLocalJson(url);
                } catch (e) {
                    this.console.log(JSON.stringify(e));
                    const message = (e instanceof Error) ? e.message : String(e);
                    const frigateStderr = (typeof first?.stderr === 'string' && first.stderr.trim()) ? first.stderr.trim() : undefined;
                    throw new Error(`Frigate ffprobe failed (return_code=1) for ${url}${frigateStderr ? `: ${frigateStderr}` : ''}. Local ffprobe fallback failed: ${message}`);
                }
            }
        }
        const parsed = (() => {
            if (!data)
                return {};

            // Common Frigate response: [{ return_code, stdout: { streams, format, ... } }]
            if (Array.isArray(data)) {
                const first = data[0] as any;
                if (first?.stdout && (first.stdout.streams || first.stdout.format))
                    return first.stdout;
                if (first?.streams || first?.format)
                    return first;
            }

            // Some versions return { stdout: { streams, format } }
            if (data.stdout && (data.stdout.streams || data.stdout.format))
                return data.stdout;

            // Or directly { streams, format }
            if (data.streams || data.format)
                return data;

            // Or wrapped in { result: { ... } }
            if (data.result && (data.result.streams || data.result.format || data.result.stdout))
                return data.result.stdout ?? data.result;

            // Or keyed by url: { [url]: { stdout: { ... } } }
            if (typeof data === 'object' && data[url]) {
                const entry = (data as any)[url];
                if (entry?.stdout && (entry.stdout.streams || entry.stdout.format))
                    return entry.stdout;
                if (entry?.streams || entry?.format)
                    return entry;
                if (entry?.result)
                    return entry.result.stdout ?? entry.result;
            }

            // Fall back: first object value.
            if (typeof data === 'object') {
                const first = Object.values(data)[0] as any;
                if (first?.stdout && (first.stdout.streams || first.stdout.format))
                    return first.stdout;
                if (first?.streams || first?.format)
                    return first;
                if (first?.result)
                    return first.result.stdout ?? first.result;
            }

            return {};
        })() as {
            streams?: Array<Record<string, unknown>>;
            format?: Record<string, unknown>;
        };

        const streams = toArray<Record<string, unknown>>(parsed.streams);
        // Some Frigate/ffprobe outputs omit codec_type; infer from width/height.
        const video = streams.find(s => s.codec_type === 'video' || (typeof s.width === 'number' && typeof s.height === 'number'));
        const audio = streams.find(s => s.codec_type === 'audio' || (
            !('width' in s) && !('height' in s)
        ));

        const duration = Number.parseFloat(String(parsed.format?.duration ?? ''));
        const bitRate = Number.parseInt(String(parsed.format?.bit_rate ?? ''), 10);

        const videoWidth = Number.parseInt(String(video?.width ?? ''), 10);
        const videoHeight = Number.parseInt(String(video?.height ?? ''), 10);
        const fps = parseFraction(video?.avg_frame_rate) ?? parseFraction(video?.r_frame_rate);

        const audioSampleRate = Number.parseInt(String(audio?.sample_rate ?? ''), 10);
        const audioChannels = Number.parseInt(String(audio?.channels ?? ''), 10);
        const audioBitRate = Number.parseInt(String(audio?.bit_rate ?? ''), 10);

        const protocol = (() => {
            try {
                const p = new URL(url).protocol;
                return p ? p.replace(/:$/, '') : undefined;
            } catch {
                const m = String(url ?? '').match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
                return m?.[1];
            }
        })();

        return {
            url,
            protocol,
            format: {
                format_name: typeof parsed.format?.format_name === 'string' ? parsed.format.format_name : undefined,
                format_long_name: typeof (parsed.format as any)?.format_long_name === 'string' ? String((parsed.format as any).format_long_name) : undefined,
                duration: Number.isFinite(duration) ? duration : undefined,
                bit_rate: Number.isFinite(bitRate) ? bitRate : undefined,
            },
            video: {
                codec: (typeof video?.codec_name === 'string')
                    ? (video.codec_name as string)
                    : (typeof (video as any)?.codec_long_name === 'string' ? String((video as any).codec_long_name) : undefined),
                width: Number.isFinite(videoWidth) ? videoWidth : undefined,
                height: Number.isFinite(videoHeight) ? videoHeight : undefined,
                fps: Number.isFinite(fps as number) ? (fps as number) : undefined,
                pix_fmt: typeof video?.pix_fmt === 'string' ? (video.pix_fmt as string) : undefined,
                profile: typeof video?.profile === 'string' ? (video.profile as string) : undefined,
                level: typeof video?.level === 'number' ? (video.level as number) : undefined,
            },
            audio: {
                codec: (typeof audio?.codec_name === 'string')
                    ? (audio.codec_name as string)
                    : (typeof (audio as any)?.codec_long_name === 'string' ? String((audio as any).codec_long_name) : undefined),
                channels: Number.isFinite(audioChannels) ? audioChannels : undefined,
                sample_rate: Number.isFinite(audioSampleRate) ? audioSampleRate : undefined,
                bit_rate: Number.isFinite(audioBitRate) ? audioBitRate : undefined,
            },
        };
    }

    private getSelectedGo2rtcStreamNames(cameraConfig: any, go2rtcStreamNames: string[]): string[] {
        const known = new Set(go2rtcStreamNames);
        const liveStreams = cameraConfig?.live?.streams;
        const fromLive: unknown[] = Array.isArray(liveStreams)
            ? liveStreams
            : (liveStreams && typeof liveStreams === 'object' ? Object.values(liveStreams) : []);
        const fromSetting: unknown[] = toArray(this.storageSettings.values.additionalGo2rtcStreams);

        const names = [...fromLive, ...fromSetting].filter(
            (name): name is string => typeof name === 'string' && known.has(name),
        );
        return Array.from(new Set(names));
    }

    async discoverBestConfiguredStreamUrlsAndProbe(options?: {
        force?: boolean;
        concurrency?: number;
    }): Promise<ConfiguredStreamProbe[]> {
        const logger = this.getLogger();
        const now = Date.now();

        const raw = await this.provider.getConfigurationRawJson();
        const config = await this.provider.getConfiguration(options?.force);

        const baseGo2rtcUrl = this.getBaseGo2rtcUrl()?.replace(/\/+$/, '');
        const go2rtcStreams = raw?.go2rtc?.streams ?? config?.go2rtc?.streams ?? {};
        const go2rtcStreamNames = Object.keys(go2rtcStreams ?? {});

        const cameraConfig = (raw?.cameras?.[this.cameraName] ?? config?.cameras?.[this.cameraName]);
        const configuredStreams: ConfiguredStreamProbe[] = [];

        logger.info(maskForLog({ cameraConfig, go2rtcStreams, raw }));

        const inputs = cameraConfig?.ffmpeg?.inputs;

        if (!Array.isArray(inputs) || !inputs.length) {
            logger.debug(`No ffmpeg inputs found for camera ${this.cameraName} in Frigate config`);
        }

        (Array.isArray(inputs) ? inputs : []).forEach((input, index) => {
            let streamName = `Stream ${index + 1}`;
            const streamId = `stream_${index + 1}`;
            const path = (typeof input === 'string') ? input : (typeof input?.path === 'string' ? input.path : undefined);

            if (path) {
                let isUsingGo2Rtc = false;
                if (go2rtcStreamNames?.length) {
                    const matchingNames = go2rtcStreamNames.filter(
                        (g) => path.includes(`/${g}`) || path.includes(`:${g}`),
                    );
                    // Prefer the most specific match: if one name contains another (e.g. "Main" vs "Main-Sub"),
                    // do not treat them as the same — use only names that are not a substring of another match
                    // so each stream gets a distinct name (fixes stream name conflicts per issue #9).
                    const bestMatches = matchingNames.filter(
                        (name) => !matchingNames.some((other) => other !== name && other.includes(name)),
                    );
                    if (bestMatches.length) {
                        streamName = bestMatches.sort((a, b) => b.length - a.length)[0];
                        isUsingGo2Rtc = true;
                    }
                }
                let url = path;

                if (isUsingGo2Rtc) {
                    url = `${baseGo2rtcUrl}/${streamName}`;
                    configuredStreams.push({
                        cameraName: this.cameraName,
                        streamName,
                        streamId,
                        source: 'go2rtc',
                        url,
                        probedAt: now,
                    });
                } else {
                    configuredStreams.push({
                        cameraName: this.cameraName,
                        streamName,
                        streamId,
                        source: 'input',
                        url,
                        probedAt: now,
                    });
                }

                const urlKey = this.getDetectedStreamKey(streamId);
                this.storage.setItem(urlKey, url);
            }
        });

        // Extra go2rtc streams (live.streams of the camera + user selection) that are not already
        // present through an input. They get a stable name based id so they do not shift stream_<n>.
        const knownGo2rtcNames = new Set(
            configuredStreams.filter((s) => s.source === 'go2rtc').map((s) => s.streamName),
        );
        const knownUrls = new Set(configuredStreams.map((s) => s.url));
        this.getSelectedGo2rtcStreamNames(cameraConfig, go2rtcStreamNames).forEach((name) => {
            const url = `${baseGo2rtcUrl}/${name}`;
            if (knownGo2rtcNames.has(name) || knownUrls.has(url)) {
                return;
            }
            const streamId = `go2rtc_${name}`;
            configuredStreams.push({
                cameraName: this.cameraName,
                streamName: name,
                streamId,
                source: 'go2rtc',
                url,
                probedAt: now,
            });
            knownGo2rtcNames.add(name);
            knownUrls.add(url);
            this.storage.setItem(this.getDetectedStreamKey(streamId), url);
            logger.debug(`Added go2rtc stream ${name} for camera ${this.cameraName}: ${maskForLog(url)}`);
        });

        if (!configuredStreams.length) {
            return configuredStreams;
        }

        const concurrency = options?.concurrency ?? 4;
        const ffprobeResult = await mapLimit(configuredStreams, concurrency, async (item) => {
            try {
                item.ffprobe = await this.ffprobeViaFrigate(item.url);
            } catch (e) {
                const message = (e instanceof Error) ? e.message : String(e);
                item.error = message;
                logger.debug(`ffprobe failed for ${maskForLog(item.url)}: ${message}`);
            }
            return item;
        });

        this.storeProbedStreams(ffprobeResult);

        logger.log(`Discovered and probed ${ffprobeResult.length} configured streams for camera ${this.cameraName}: ${maskForLog({ configuredStreams, ffprobeResult })}`);

        await this.syncIntercomCapability({ forceProbe: options?.force });
        await this.refreshSettings();

        return ffprobeResult;
    }

    private getStreamsSettings() {
        const settings: StorageSetting[] = [];
        if (this.isBirdseyeCamera) {
            return settings;
        }

        const streams = this.getStoredProbedStreams();

        streams.forEach((stream) => {
            const { streamName, streamId, url } = stream

            const urlKey = this.getDetectedStreamKey(streamId);

            settings.push({
                key: urlKey,
                title: 'URL',
                type: 'string',
                subgroup: streamName,
                defaultValue: url,
                onPut: async () => {
                    this.videoStreamOptions = undefined;
                }
            })
        });

        return settings;
    }

    async refreshSettings() {
        const dynamicSettings: StorageSetting[] = [];

        const streamsSettings = this.getStreamsSettings();
        dynamicSettings.push(...streamsSettings);

        this.storageSettings = await convertSettingsToStorageSettings({
            device: this,
            dynamicSettings,
            initStorage: this.initStorage
        });

        if (this.storageSettings.settings.additionalGo2rtcStreams) {
            this.storageSettings.settings.additionalGo2rtcStreams.hide = this.isBirdseyeCamera;
            try {
                const raw = await this.provider.getConfigurationRawJson();
                const go2rtcStreams = raw?.go2rtc?.streams ?? (await this.provider.getConfiguration())?.go2rtc?.streams ?? {};
                this.storageSettings.settings.additionalGo2rtcStreams.choices = Object.keys(go2rtcStreams);
            } catch (e) {
                this.getLogger().debug(`Unable to load go2rtc stream names for camera ${this.cameraName}`, e);
            }
        }

        if (this.storageSettings.settings.rerunFfprobe) {
            this.storageSettings.settings.rerunFfprobe.hide = this.isBirdseyeCamera;
        }

        const go2rtcCameraStreams = this.getStoredProbedStreams()
            .filter((s) => s.source === 'go2rtc')
            .map((s) => s.streamName);

        for (const key of ['twoWayAudio', 'twoWayAudioStream', 'twoWayAudioCodec', 'twoWayAudioScryptedHost'] as const) {
            if (this.storageSettings.settings[key]) {
                this.storageSettings.settings[key].hide = this.isBirdseyeCamera;
            }
        }
        if (this.storageSettings.settings.twoWayAudioStream) {
            this.storageSettings.settings.twoWayAudioStream.choices = ['', ...go2rtcCameraStreams];
        }
    }

    isIntercomEnabled(): boolean {
        if (this.isBirdseyeCamera) {
            return false;
        }
        const mode = (this.storageSettings.values.twoWayAudio || 'Auto') as TwoWayAudioMode;
        if (mode === 'Enabled') return true;
        if (mode === 'Disabled') return false;
        return this.storage.getItem('detectedTwoWayAudio') === 'true';
    }

    private getCandidateGo2rtcStreamNames(): string[] {
        const configured = String(this.storageSettings.values.twoWayAudioStream || '').trim();
        const probed = this.getStoredProbedStreams()
            .filter((s) => s.source === 'go2rtc')
            .map((s) => s.streamName);
        if (!configured && !probed.length && this.cameraName) {
            return [this.cameraName];
        }
        return Array.from(new Set([...(configured ? [configured] : []), ...probed]));
    }

    async syncIntercomCapability(options?: { forceProbe?: boolean }): Promise<void> {
        if (this.isBirdseyeCamera) {
            return;
        }

        const logger = this.getLogger();
        const streamsMap = await this.provider.getGo2rtcStreams(options?.forceProbe);
        if (streamsMap) {
            const candidates = this.getCandidateGo2rtcStreamNames();
            const detected = candidates.some((name) => streamHasBackchannel(streamsMap[name]));
            this.storage.setItem('detectedTwoWayAudio', detected ? 'true' : 'false');
        }

        const shouldEnable = this.isIntercomEnabled();
        const currentlyHasIntercom = !!this.providedInterfaces?.includes(ScryptedInterface.Intercom);

        if (shouldEnable !== currentlyHasIntercom) {
            logger.log(`Updating Intercom interface for camera ${this.cameraName}: ${shouldEnable}`);
            await this.provider.updateCameraDevice(this.nativeId, this.cameraName);
        }
    }

    private resolveIntercomStreamName(streamsMap?: Go2rtcStreamsMap): string | undefined {
        const configured = String(this.storageSettings.values.twoWayAudioStream || '').trim();
        if (configured) {
            return configured;
        }

        const go2rtcStreams = this.getStoredProbedStreams()
            .filter((s) => s.source === 'go2rtc')
            .map((s) => s.streamName);

        if (streamsMap) {
            const backchannelStream = go2rtcStreams.find((name) => streamHasBackchannel(streamsMap[name]));
            if (backchannelStream) {
                return backchannelStream;
            }
        }

        if (go2rtcStreams.length) {
            return go2rtcStreams[0];
        }

        if (streamsMap?.[this.cameraName]) {
            return this.cameraName;
        }

        return undefined;
    }

    private resolveIntercomCodec(streamName: string, streamsMap?: Go2rtcStreamsMap): Go2rtcIntercomCodec {
        const choice = (this.storageSettings.values.twoWayAudioCodec || 'Auto') as Go2rtcIntercomCodecSetting;
        if (choice !== 'Auto') {
            return choice;
        }

        return detectBackchannelCodec(streamsMap?.[streamName]) ?? 'pcmu';
    }

    async startIntercom(media: MediaObject): Promise<void> {
        const logger = this.getLogger();
        const go2rtcApiUrl = this.provider.getBaseGo2rtcApiUrl();
        if (!go2rtcApiUrl) {
            throw new Error('Base go2rtc HTTP API URL could not be determined. Set "Base go2rtc HTTP API URL" in Frigate Bridge settings.');
        }

        const streamsMap = await this.provider.getGo2rtcStreams();
        const streamName = this.resolveIntercomStreamName(streamsMap);
        if (!streamName) {
            throw new Error(`No go2rtc stream found for camera ${this.cameraName}. Configure "Backchannel go2rtc Stream" in Two-Way Audio settings.`);
        }

        const codec = this.resolveIntercomCodec(streamName, streamsMap);
        const scryptedHost = String(this.storageSettings.values.twoWayAudioScryptedHost || '').trim() || undefined;

        await this.intercomSession.start({
            media,
            go2rtcApiUrl,
            streamName,
            codec,
            scryptedHost,
            logger,
        });
    }

    async stopIntercom(): Promise<void> {
        await this.intercomSession.stop();
    }

    getLogger() {
        if (!this.logger) {
            this.logger = getBaseLogger({
                console: this.console,
                storage: this.storageSettings,
            });
        }

        return this.logger;
    }

    async init() {
        const logger = this.getLogger();

        if (!this.isBirdseyeCamera) {
            this.storageSettings.settings.rerunFfprobe.hide = false;
            const existing = this.getStoredProbedStreams();
            if (!existing.length) {
                try {
                    await this.discoverBestConfiguredStreamUrlsAndProbe({
                        concurrency: 2,
                    });
                } catch (e) {
                    logger.debug(`Initial probe failed for camera ${this.cameraName}`, e);
                }
            } else {
                try {
                    await this.syncIntercomCapability();
                } catch (e) {
                    logger.debug(`Initial two-way audio check failed for camera ${this.cameraName}`, e);
                }
            }

            const listener = sdk.systemManager.listen(async (eventSource, eventDetails, eventData) => {
                if (this.mixins.length === 4 && !this.storageSettings.values.nativeMixinsAdded) {
                    this.storageSettings.values.nativeMixinsAdded = true;
                    const currentMixins = this.mixins;

                    const objectDetector = sdk.systemManager.getDeviceById(this.pluginId, objectDetectorNativeId)?.id;
                    const audioDetector = sdk.systemManager.getDeviceById(this.pluginId, audioDetectorNativeId)?.id;
                    const motionDetector = sdk.systemManager.getDeviceById(this.pluginId, motionDetectorNativeId)?.id;
                    const videoclipsDevice = sdk.systemManager.getDeviceById(this.pluginId, videoclipsNativeId)?.id;

                    const mixinsToAdd = [
                        ...(objectDetector ? [objectDetector] : []),
                        ...(audioDetector ? [audioDetector] : []),
                        ...(motionDetector ? [motionDetector] : []),
                        ...(videoclipsDevice ? [videoclipsDevice] : []),
                    ]

                    const newMixins = [
                        ...currentMixins,
                        ...mixinsToAdd,
                    ];
                    const plugins = await sdk.systemManager.getComponent('plugins');;
                    await plugins.setMixins(this.id, newMixins);

                    logger.log(`Added frigate mixins to camera ${this.storageSettings.values.cameraName}:`, mixinsToAdd);

                    await sdk.deviceManager.requestRestart();
                }

                if (this.mixins.length > 4) {
                    listener?.removeListener();
                }
            });
        }

        await this.refreshSettings();
    }

    getSnapshotUrl(): string {
        const { serverUrl } = this.provider.storageSettings.values;
        const cameraName = this.storage.getItem('cameraName');
        return `${serverUrl}/${cameraName}/latest.jpg`;
    }

    async takeSmartCameraPicture(options?: PictureOptions): Promise<MediaObject> {
        const imageUrl = `${this.getSnapshotUrl()}?ts=${Date.now()}`;
        const authHeaders = this.provider.getAuthHeaders();
        const response = await fetch(imageUrl, authHeaders ? { headers: authHeaders } : undefined);
        if (!response.ok) {
            throw new Error(`Failed to fetch snapshot: ${response.status} ${response.statusText}`);
        }

        const arrayBuffer = await response.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        return sdk.mediaManager.createMediaObject(buffer, 'image/jpeg');
    }

    async listenEvents(): Promise<Destroyable> {
        return null;
    }

    async listenLoop(): Promise<void> {
        return null;
    }

    createRtspMediaStreamOptions(url: string, index: number) {
        const ret = createRtspMediaStreamOptions(url, index);
        ret.tool = 'scrypted';
        return ret;
    }

    async getConstructedVideoStreamOptions(): Promise<UrlMediaStreamOptions[]> {
        if(this.videoStreamOptions) {
            return this.videoStreamOptions;
        }
        
        const streams: UrlMediaStreamOptions[] = [];

        if (this.isBirdseyeCamera) {
            const url = this.getGo2RtcUrlForStreamName('birdseye');
            if (url) {
                streams.push({
                    name: 'Birdseye',
                    id: 'birdseye',
                    container: 'rtsp',
                    url,
                    // destinations: this.getDetectedStreamsSettingsChoices(),
                });
            }
        } else {
            const probed = this.getStoredProbedStreams();

            probed.forEach((item) => {
                // const isHigh = item.roles?.includes('record')
                //     ?? ((item.ffprobe?.video?.width ?? 0) >= 1280);
                // const destinations: MediaStreamDestination[] = isHigh
                //     ? (['local', 'local-recorder', 'medium-resolution'] as MediaStreamDestination[])
                //     : (['low-resolution', 'remote', 'remote-recorder'] as MediaStreamDestination[]);

                const urlKey = this.getDetectedStreamKey(item.streamId);
                const url = this.storage.getItem(urlKey);

                streams.push({
                    name: item.streamName,
                    id: item.streamId,
                    container: item.ffprobe?.protocol,
                    url,
                    video: {
                        width: item.ffprobe?.video?.width,
                        height: item.ffprobe?.video?.height,
                    },
                    // container: item.container,
                    // destinations,
                });
            });
        }

        this.videoStreamOptions = new Promise(r => r(streams));

        return this.videoStreamOptions;
    }

    async putSetting(key: string, value: SettingValue) {
        // Allow both static and dynamically generated settings.
        if (this.storageSettings.settings[key]) {
            await this.storageSettings.putSetting(key, value);
            return;
        }

        await super.putSetting(key, value);
    }

    async getSettings(): Promise<Setting[]> {
        await this.refreshSettings();
        return await this.storageSettings.getSettings();
    }
}

export default FrigateBridgeCamera;