import sdk, { AdoptDevice, Device, DeviceDiscovery, DeviceProvider, DiscoveredDevice, HttpRequest, HttpRequestHandler, HttpResponse, ScryptedDeviceType, ScryptedInterface, Settings, SettingValue, VideoCamera } from "@scrypted/sdk";
import { StorageSettings, StorageSettingsDict } from "@scrypted/sdk/storage-settings";
import http from 'http';
import { parse as parseYaml } from 'yaml';
import { isAudioLabel, isObjectLabel } from "../../scrypted-advanced-notifier/src/detectionClasses";
import { applySettingsShow, BaseSettingsKey, getBaseLogger, getBaseSettings } from '@apocaliss92/scrypted-apocaliss-base';
import { RtspProvider } from "../../scrypted/plugins/rtsp/src/rtsp";
import FrigateBridgeAudioDetector from "./audioDetector";
import FrigateBridgeCamera from "./camera";
import { fetchGo2rtcStreams, Go2rtcStreamsMap } from "./go2rtcIntercom";
import type { FrigateConfig, FrigateRawConfig } from "./frigateConfigTypes";
import { normalizeFrigateConfigCameras } from "./frigateConfigTypes";
import FrigateBridgeMotionDetector from "./motionDetector";
import FrigateBridgeObjectDetector from "./objectDetector";
import { audioDetectorNativeId, baseFrigateApi, birdseyeCameraNativeId, birdseyeStreamName, DetectionData, eventsRecorderNativeId, frigateHttpsAgent, importedCameraNativeIdPrefix, motionDetectorNativeId, objectDetectorNativeId, toSnakeCase, videoclipsNativeId } from "./utils";
import FrigateBridgeVideoclips from "./videoclips";
import { FrigateBridgeVideoclipsMixin } from "./videoclipsMixin";
import FrigateBridgeEventsRecorder from "./frigateEventsRecorder";
import axios from "axios";
import { streamVideoclipFromUrl } from "./videoclipUtils";

type VodUrlCacheEntry = {
    vodUrl?: string;
    fetchedAt?: number;
    inFlight?: Promise<string>;
};

const vodUrlCache = new Map<string, VodUrlCacheEntry>();
const VOD_URL_CACHE_TTL_MS = 5 * 60 * 1000;

const httpKeepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });

const getVodUrlForEvent = async (options: {
    cacheKey: string;
    serverUrl: string;
    eventId: string;
    headers?: Record<string, string>;
}): Promise<string> => {
    const now = Date.now();
    const cached = vodUrlCache.get(options.cacheKey);
    if (cached?.vodUrl && cached.fetchedAt && now - cached.fetchedAt < VOD_URL_CACHE_TTL_MS)
        return cached.vodUrl;

    const entry: VodUrlCacheEntry = cached ?? {};
    vodUrlCache.set(options.cacheKey, entry);

    if (!entry.inFlight) {
        entry.inFlight = (async () => {
            const eventUrl = `${options.serverUrl}/events/${options.eventId}`;
            const eventResponse = await axios.get<DetectionData>(eventUrl, {
                httpAgent: httpKeepAliveAgent,
                httpsAgent: frigateHttpsAgent,
                headers: options.headers,
            });
            const event = eventResponse.data;
            const frigateOrigin = new URL(options.serverUrl).origin;
            const vodUrl = `${frigateOrigin}/vod/${event.camera}/start/${event.start_time}/end/${event.end_time}/index.m3u8`;
            entry.vodUrl = vodUrl;
            entry.fetchedAt = Date.now();
            return vodUrl;
        })();
    }

    try {
        return await entry.inFlight;
    } finally {
        entry.inFlight = undefined;
    }
};

type StorageKey = BaseSettingsKey |
    'serverUrl' |
    'frigateApiToken' |
    'baseGo2rtcUrl' |
    'baseGo2rtcApiUrl' |
    'objectLabels' |
    'audioLabels' |
    'cameras' |
    'faces' |
    'cameraZones' |
    'cameraZonesDetails' |
    'exportCameraDevice' |
    'exportWithRebroadcast' |
    'logLevel' |
    'exportButton';

export default class FrigateBridgePlugin extends RtspProvider implements DeviceProvider, HttpRequestHandler, DeviceDiscovery {
    initStorage: StorageSettingsDict<StorageKey> = {
        ...getBaseSettings({
            onPluginSwitch: (_, enabled) => {
                this.startStop(enabled);
            },
            hideHa: true,
            baseGroupName: '',
            defaultMqtt: true,
            mqttAlwaysEnabled: true,
            onRefresh: async () => this.initData()
        }),
        serverUrl: {
            title: 'Frigate server API URL',
            description: 'URL to the Frigate server. Example: http://192.168.1.100:5000/api',
            type: 'string',
            onPut: async () => this.initData()
        },
        frigateApiToken: {
            title: 'Frigate API token',
            description: 'Bearer token for Frigate authentication (required when using the external port 8971 or when auth is enabled). Generate in the Frigate UI under Settings → Users.',
            type: 'password',
            onPut: async () => this.initData()
        },
        baseGo2rtcUrl: {
            title: 'Base go2rtc RTSP URL',
            description: 'Base RTSP URL for go2rtc streams (e.g. rtsp://192.168.1.100:8554). Default is derived from the Frigate server URL host.',
            type: 'string',
            placeholder: 'rtsp://<frigate-host>:8554',
        },
        baseGo2rtcApiUrl: {
            title: 'Base go2rtc HTTP API URL',
            description: 'Base HTTP URL for the go2rtc API used for two-way audio (e.g. http://192.168.1.100:1984). Default is derived from the Frigate server URL host.',
            type: 'string',
            placeholder: 'http://<frigate-host>:1984',
        },
        objectLabels: {
            title: 'Available object labels',
            type: 'string',
            readonly: true,
            multiple: true,
            choices: [],
        },
        audioLabels: {
            title: 'Available audio labels',
            type: 'string',
            readonly: true,
            multiple: true,
            choices: [],
        },
        cameras: {
            title: 'Available cameras',
            type: 'string',
            readonly: true,
            multiple: true,
            choices: [],
        },
        faces: {
            title: 'Available faces',
            type: 'string',
            readonly: true,
            multiple: true,
            choices: [],
        },
        cameraZones: {
            json: true,
            hide: true,
        },
        cameraZonesDetails: {
            json: true,
            hide: true,
        },
        exportCameraDevice: {
            title: 'Camera',
            group: 'Export camera',
            type: 'device',
            immediate: true,
            deviceFilter: `interfaces.some(int => ['${ScryptedInterface.Camera}', '${ScryptedInterface.VideoCamera}'].includes(int))`
        },
        exportWithRebroadcast: {
            title: 'Export with rebroadcast',
            description: 'If checked will provide rebroadcast urls, otherwise camera ones',
            group: 'Export camera',
            type: 'boolean',
            defaultValue: true,
            immediate: true,
        },
        exportButton: {
            title: 'Export',
            group: 'Export camera',
            type: 'button',
            onPut: async () => await this.exportCamera()
        },
    };
    storageSettings = new StorageSettings(this, this.initStorage);

    objectDetectorDevice: FrigateBridgeObjectDetector;
    motionDetectorDevice: FrigateBridgeMotionDetector;
    audioDetectorDevice: FrigateBridgeAudioDetector;
    videoclipsDevice: FrigateBridgeVideoclips;
    eventsRecorderDevice: FrigateBridgeEventsRecorder;
    camerasMap: Record<string, FrigateBridgeCamera> = {};
    logger: Console;
    config: FrigateConfig | undefined;
    lastConfigFetch: number;
    configRawJson: FrigateRawConfig | undefined;
    lastConfigRawJsonFetch: number;
    go2rtcStreamsCache: Go2rtcStreamsMap | undefined;
    lastGo2rtcStreamsFetch: number;
    discoveredDevices = new Map<string, {
        device: Device;
        description: string;
    }>();

    constructor(nativeId: string) {
        super(nativeId);
        const logger = this.getLogger();

        this.initData().catch(logger.log);
    }

    getScryptedDeviceCreator(): string {
        return 'Frigate Bridge Plugin';
    }

    async startStop(enabled: boolean) {
        if (enabled) {
            await this.start();
        } else {
            await this.stop();
        }
    }

    async stop() {
        await this.motionDetectorDevice?.stop();
        await this.audioDetectorDevice?.stop();
        await this.objectDetectorDevice?.stop();
    }

    async start() {
        try {
            await this.motionDetectorDevice?.start();
            await this.audioDetectorDevice?.start();
            await this.objectDetectorDevice?.start();
        } catch (e) {
            this.getLogger().log(`Error in initFlow`, e);
        }
    }

    getLogger(props?: {
        console: Console,
        storage: StorageSettings<any>,
    }) {
        const { console, storage } = props ?? {};

        if (console && storage) {
            return getBaseLogger({
                console,
                storage,
            });
        } else if (!this.logger) {
            this.logger = getBaseLogger({
                console: this.console,
                storage: this.storageSettings,
            });
        }

        return this.logger;
    }

    getAuthHeaders(): Record<string, string> | undefined {
        const token = this.storageSettings.values.frigateApiToken as string | undefined;
        if (!token) return undefined;
        return { Authorization: `Bearer ${token}` };
    }

    getBaseGo2rtcApiUrl(): string | undefined {
        const explicit = this.storageSettings?.values?.baseGo2rtcApiUrl;
        if (explicit) {
            return String(explicit).trim().replace(/\/+$/, '');
        }

        const derived = this.storageSettings?.settings?.baseGo2rtcApiUrl?.defaultValue as string | undefined;
        if (derived) {
            return derived.trim().replace(/\/+$/, '');
        }

        try {
            const host = new URL(this.storageSettings.values.serverUrl).hostname;
            return `http://${host}:1984`;
        } catch {
            return undefined;
        }
    }

    async getGo2rtcStreams(force?: boolean): Promise<Go2rtcStreamsMap | undefined> {
        const now = Date.now();
        if (!force && this.go2rtcStreamsCache && now < (this.lastGo2rtcStreamsFetch ?? 0) + 30_000) {
            return this.go2rtcStreamsCache;
        }

        const apiUrl = this.getBaseGo2rtcApiUrl();
        if (!apiUrl) {
            return undefined;
        }

        const streams = await fetchGo2rtcStreams(apiUrl, this.getLogger());
        if (streams) {
            this.go2rtcStreamsCache = streams;
            this.lastGo2rtcStreamsFetch = Date.now();
        }
        return streams;
    }

    async getConfiguration(force?: boolean): Promise<FrigateConfig | undefined> {
        const logger = this.getLogger();
        const now = Date.now();

        if (!force && this.config && (now < this.lastConfigFetch + 1000 * 60 * 5)) {
            return this.config;
        }

        logger.log('Fetching Frigate configuration');

        const configsResponse = await baseFrigateApi<FrigateConfig>({
            apiUrl: this.storageSettings.values.serverUrl,
            service: 'config',
            headers: this.getAuthHeaders(),
            httpsAgent: frigateHttpsAgent,
        });

        this.config = configsResponse.data
            ? normalizeFrigateConfigCameras(configsResponse.data)
            : configsResponse.data;
        this.lastConfigFetch = Date.now();

        return this.config;
    }

    async getConfigurationRawJson(): Promise<FrigateRawConfig | undefined> {
        const logger = this.getLogger();
        const now = Date.now();

        if (this.configRawJson && (now < (this.lastConfigRawJsonFetch ?? 0) + 1000 * 60 * 5)) {
            return this.configRawJson;
        }

        const res = await baseFrigateApi<string>({
            apiUrl: this.storageSettings.values.serverUrl,
            service: 'config/raw',
            headers: this.getAuthHeaders(),
            httpsAgent: frigateHttpsAgent,
        });

        const raw = res?.data;

        if (!raw) {
            this.configRawJson = undefined;
            this.lastConfigRawJsonFetch = Date.now();
            return this.configRawJson;
        }

        try {
            this.configRawJson = parseYaml(raw) as FrigateRawConfig;
        } catch (e) {
            logger.debug('Error parsing Frigate raw config YAML', e);
            this.configRawJson = undefined;
        }

        this.lastConfigRawJsonFetch = Date.now();
        return this.configRawJson;
    }

    async initData() {
        const logger = this.getLogger();

        const fn = async () => {
            if (!this.storageSettings.values.serverUrl) {
                return;
            }

            // Auto-populate base go2rtc URLs if not set.
            try {
                // if (!this.storageSettings.values.baseGo2rtcUrl) {
                const host = new URL(this.storageSettings.values.serverUrl).hostname;
                // this.storageSettings.values.baseGo2rtcUrl = `rtsp://${host}:8554`;
                this.storageSettings.settings.baseGo2rtcUrl.defaultValue = `rtsp://${host}:8554`;
                this.storageSettings.settings.baseGo2rtcApiUrl.defaultValue = `http://${host}:1984`;
                // }
            } catch {
            }

            const config = await this.getConfiguration();

            const res = await baseFrigateApi({
                apiUrl: this.storageSettings.values.serverUrl,
                service: 'labels',
                headers: this.getAuthHeaders(),
                httpsAgent: frigateHttpsAgent,
            });

            // /api/labels only lists labels that already have events, so also offer
            // every label a camera is configured to track or listen for. The resolved
            // config lists default audio labels even when audio is off, so skip those.
            const configuredLabels = Object.values(config?.cameras ?? {}).flatMap(camera => [
                ...(camera?.objects?.track ?? []),
                ...(camera?.audio?.enabled ? camera.audio.listen ?? [] : []),
            ]);
            const labels = Array.from(new Set([
                ...(Array.isArray(res.data) ? res.data as string[] : []),
                ...configuredLabels,
            ]));
            const audioLabels = labels.filter(isAudioLabel);
            const objectLabels = labels.filter(isObjectLabel);
            logger.log(`Labels found: ${JSON.stringify({
                labels,
                audioLabels,
                objectLabels,
            })}`);
            this.storageSettings.values.audioLabels = audioLabels;
            this.storageSettings.values.objectLabels = objectLabels;

            const cameras = Object.keys(config?.cameras ?? {});
            logger.log(`Cameras found: ${cameras}`);
            this.storageSettings.values.cameras = cameras;

            const cameraZones = {};
            const cameraZonesDetails = {};
            for (const cameraName of cameras) {
                const zones = config?.cameras?.[cameraName]?.zones ?? {};
                cameraZones[cameraName] = Object.keys(zones) ?? [];
                // Preserve the full Frigate zone config (coordinates, filters, colors, etc.).
                cameraZonesDetails[cameraName] = zones;
            }
            this.storageSettings.values.cameraZones = JSON.stringify(cameraZones);
            this.storageSettings.values.cameraZonesDetails = JSON.stringify(cameraZonesDetails);
            logger.log(`Zones found: ${JSON.stringify(cameraZones)}`);


            const facesResponse = await baseFrigateApi({
                apiUrl: this.storageSettings.values.serverUrl,
                service: 'faces',
                headers: this.getAuthHeaders(),
                httpsAgent: frigateHttpsAgent,
            });

            const facesData = facesResponse.data && typeof facesResponse.data === 'object' && !Array.isArray(facesResponse.data)
                ? facesResponse.data as Record<string, unknown>
                : {};
            const faces = Object.keys(facesData).filter(face => face !== 'train');
            logger.log(`Faces found: ${JSON.stringify(faces)}`);
            this.storageSettings.values.faces = faces;

            const birdseyeDevice = sdk.systemManager.getDeviceById(this.pluginId, birdseyeCameraNativeId);
            if (birdseyeDevice) {
                await sdk.deviceManager.onDeviceRemoved(birdseyeCameraNativeId);
            }
        }

        setInterval(async () => await fn(), 1000 * 60 * 10);
        setTimeout(async () => {
            logger.log(`Restarting`);
            await sdk.deviceManager.requestRestart();
        }, 1000 * 60 * 60 * 2);
        await fn();

        await sdk.deviceManager.onDeviceDiscovered(
            {
                name: 'Frigate Object Detector',
                nativeId: objectDetectorNativeId,
                interfaces: [ScryptedInterface.MixinProvider, ScryptedInterface.Settings],
                type: ScryptedDeviceType.API,
            }
        );
        await sdk.deviceManager.onDeviceDiscovered(
            {
                name: 'Frigate Motion Detector',
                nativeId: motionDetectorNativeId,
                interfaces: [ScryptedInterface.MixinProvider, ScryptedInterface.Settings],
                type: ScryptedDeviceType.API,
            }
        );
        await sdk.deviceManager.onDeviceDiscovered(
            {
                name: 'Frigate Audio Detector',
                nativeId: audioDetectorNativeId,
                interfaces: [ScryptedInterface.MixinProvider, ScryptedInterface.Settings],
                type: ScryptedDeviceType.API,
            }
        );
        await sdk.deviceManager.onDeviceDiscovered(
            {
                name: 'Frigate Videoclips',
                nativeId: videoclipsNativeId,
                interfaces: [ScryptedInterface.MixinProvider, ScryptedInterface.Settings],
                type: ScryptedDeviceType.API,
            }
        );
        await sdk.deviceManager.onDeviceDiscovered(
            {
                name: 'Frigate Events Recorder',
                nativeId: eventsRecorderNativeId,
                interfaces: [ScryptedInterface.MixinProvider, ScryptedInterface.Settings],
                type: ScryptedDeviceType.API,
            }
        );
        // await sdk.deviceManager.onDeviceDiscovered(
        //     {
        //         name: 'Frigate Animal Classifier',
        //         nativeId: animalClassifierNativeId,
        //         interfaces: [ScryptedInterface.ObjectDetection, ScryptedInterface.ClusterForkInterface, 'CustomObjectDetection'],
        //         type: ScryptedDeviceType.API,
        //     }
        // );
        // await sdk.deviceManager.onDeviceDiscovered(
        //     {
        //         name: 'Frigate Vehicle Classifier',
        //         nativeId: vehicleClassifierNativeId,
        //         interfaces: [ScryptedInterface.ObjectDetection, ScryptedInterface.ClusterForkInterface, 'CustomObjectDetection'],
        //         type: ScryptedDeviceType.API,
        //     }
        // );

        await this.startStop(this.storageSettings.values.pluginEnabled);
    }

    async onRequest(request: HttpRequest, response: HttpResponse): Promise<void> {
        const url = new URL(`http://localhost${request.url}`);
        const deviceId = url.searchParams.get('deviceId');
        const eventId = url.searchParams.get('eventId');

        if (!deviceId || !eventId) {
            response.send(`Missing required parameters: ${JSON.stringify({
                deviceId,
                eventId,
            })}`, {
                code: 400,
            });
            return;
        }

        try {
            const [_, __, ___, ____, _____, webhook] = url.pathname.split('/');
            const dev: FrigateBridgeVideoclipsMixin = this.videoclipsDevice.currentMixinsMap[deviceId];

            if (!dev) {
                response.send(`Device not found for deviceId: ${deviceId}`, {
                    code: 404,
                });
                return;
            }

            const devConsole = dev.getLogger();
            devConsole.debug(`Request with parameters: ${JSON.stringify({
                webhook,
                deviceId,
                eventId,
            })}`);

            try {
                if (webhook === 'videoclip') {
                    const { videoUrl } = dev.getVideoclipUrls(eventId);
                    const videoclipMode = dev.storageSettings.values.videoclipMode as string | undefined;

                    // HLS segment proxy requests should be fast: avoid extra Frigate API calls.
                    if ((url.searchParams.get('hls') ?? '').toLowerCase() === 'seg') {
                        await streamVideoclipFromUrl({
                            requestUrl: url,
                            request,
                            response,
                            videoUrl,
                            // vodUrl is not needed for segment proxy; allowed origin is derived from videoUrl.
                            logger: devConsole,
                            deviceId,
                            eventId,
                            videoclipMode,
                        });
                        return;
                    }

                    const { serverUrl } = this.storageSettings.values;
                    const vodUrl = await getVodUrlForEvent({
                        cacheKey: `${deviceId}:${eventId}`,
                        serverUrl,
                        eventId,
                        headers: this.getAuthHeaders(),
                    });

                    const sendVideo = async () => {
                        return streamVideoclipFromUrl({
                            requestUrl: url,
                            request,
                            response,
                            videoUrl,
                            vodUrl,
                            videoclipMode,
                            logger: devConsole,
                            deviceId,
                            eventId,
                        });
                    };
                    try {
                        await sendVideo();
                        return;
                    } catch (e) {
                        devConsole.log('Error fetching videoclip', e);
                    }

                    return;
                } else if (webhook === 'thumbnail') {
                    const { thumbnailUrl } = dev.getVideoclipUrls(eventId);
                    const jpeg = await axios.get(thumbnailUrl, {
                        responseType: "arraybuffer",
                        headers: this.getAuthHeaders(),
                        httpsAgent: frigateHttpsAgent,
                    });

                    devConsole.log(`Fetching thumbnail from ${thumbnailUrl}`);
                    response.send(jpeg.data as Buffer, {
                        headers: {
                            'Content-Type': 'image/jpeg',
                        }
                    });
                    return;
                }
            } catch (e) {
                devConsole.log(`Error in webhook`, e);
                response.send(`${JSON.stringify(e)}, ${e.message}`, {
                    code: 400,
                });

                return;
            }

            response.send(`Webhook not found: ${url.pathname}`, {
                code: 404,
            });

            return;
        } catch (e) {
            this.console.log('Error in data parsing for webhook', e);
            response.send(`Error in data parsing for webhook: ${JSON.stringify({
                error: e.message,
                deviceId,
                eventId,
                url: request.url
            })}`, {
                code: 500,
            });
        }
    }

    async exportCamera() {
        const logger = this.getLogger();
        const { exportCameraDevice, exportWithRebroadcast } = this.storageSettings.values;
        if (!exportCameraDevice) {
            return;
        }
        const cameraDevice = sdk.systemManager.getDeviceById<VideoCamera & Settings>(exportCameraDevice.id);
        const streams = await cameraDevice.getVideoStreamOptions();
        const settings = await cameraDevice.getSettings();

        const highResStream = streams.find(stream => stream.destinations.includes('local'));
        const lowResStream = streams.find(stream => stream.destinations.includes('low-resolution'));

        if (!highResStream || !lowResStream) {
            logger.log('Could not find high/low resolution streams on the selected camera. Make sure the camera has streams with "local" and "low-resolution" destinations configured.');
            return;
        }

        const restreamHighStreamSetting = settings.find(setting =>
            setting.key === 'prebuffer:rtspRebroadcastUrl' &&
            setting.subgroup === `Stream: ${highResStream.name}`
        );
        const restreamLowStreamSetting = settings.find(setting =>
            setting.key === 'prebuffer:rtspRebroadcastUrl' &&
            setting.subgroup === `Stream: ${lowResStream.name}`
        );

        const localEndpoint = await sdk.endpointManager.getLocalEndpoint();
        const hostname = new URL(localEndpoint).hostname;
        const highResUrl = exportWithRebroadcast ? restreamHighStreamSetting?.value?.toString()?.replace(
            'localhost', hostname
        ) : (highResStream as any).url
        const lowResUrl = exportWithRebroadcast ? restreamLowStreamSetting?.value?.toString()?.replace(
            'localhost', hostname
        ) : (lowResStream as any).url;

        const highHwacclArgs = highResStream.video?.codec === 'h265' ?
            'preset-intel-qsv-h265' :
            'preset-intel-qsv-h264';
        const lowHwacclArgs = lowResStream.video?.codec === 'h265' ?
            'preset-intel-qsv-h265' :
            'preset-intel-qsv-h264';

        const cameraName = toSnakeCase(cameraDevice.name);
        const cameraConfig = `
${cameraName}:
  ffmpeg:
    inputs:
      - path: ${highResUrl}
        hwaccel_args: ${highHwacclArgs}
        input_args: preset-rtsp-generic
        roles:
          - record
      - path: ${lowResUrl}
        hwaccel_args: ${lowHwacclArgs}
        input_args: preset-rtsp-generic
        roles:
          - detect
          - audio
`;

        logger.log(`Add the following snippet to your cameras configuration`);
        logger.log(cameraConfig);

        // const cameraObj = {
        //     "ffmpeg": {
        //         "inputs": [
        //             {
        //                 "path": highResUrl,
        //                 "hwaccel_args": highHwacclArgs,
        //                 "input_args": "preset-rtsp-generic",
        //                 "roles": [
        //                     "record"
        //                 ]
        //             },
        //             {
        //                 "path": lowResUrl,
        //                 "hwaccel_args": lowHwacclArgs,
        //                 "input_args": "preset-rtsp-generic",
        //                 "roles": [
        //                     "detect",
        //                     "audio"
        //                 ]
        //             }
        //         ]
        //     }
        // };
        // const currentConfig = await this.getConfiguration();
        // const newConfig = {
        //     ...currentConfig,
        //     cameras: {
        //         ...currentConfig.cameras,
        //         [cameraName]: cameraObj,
        //     }
        // };

        // const response = await baseFrigateApi({
        //     apiUrl: this.storageSettings.values.serverUrl,
        //     service: 'config/save',
        //     params: { save_option: 'saveonly' },
        //     body: newConfig,
        //     method: "POST"
        // });
        // logger.log(response);
    }

    getCameraDisplayName(cameraName: string): string {
        const withSpaces = cameraName.replace(/_/g, ' ').trim();
        if (!withSpaces)
            return cameraName;

        const lower = withSpaces.toLowerCase();
        return lower.charAt(0).toUpperCase() + lower.slice(1);
    }

    shouldEnableCameraIntercom(cameraName?: string, nativeId?: string): boolean {
        if (!cameraName || cameraName === birdseyeStreamName || !nativeId) {
            return false;
        }

        const camera = this.camerasMap[nativeId];
        if (camera) {
            return camera.isIntercomEnabled();
        }

        try {
            const storage = sdk.deviceManager.getDeviceStorage(nativeId);
            const mode = storage?.getItem('twoWayAudio') || 'Auto';
            if (mode === 'Enabled') return true;
            if (mode === 'Disabled') return false;
            return storage?.getItem('detectedTwoWayAudio') === 'true';
        } catch {
            return false;
        }
    }

    getCameraInterfaces(cameraName?: string, nativeId?: string) {
        const interfaces = [
            ScryptedInterface.VideoCameraConfiguration,
            ScryptedInterface.Camera,
            ScryptedInterface.VideoCamera,
            ScryptedInterface.Settings,
        ];

        if (this.shouldEnableCameraIntercom(cameraName, nativeId)) {
            interfaces.push(ScryptedInterface.Intercom);
        }

        return interfaces;
    }

    async updateCameraDevice(nativeId: string, cameraName: string): Promise<void> {
        if (!sdk.deviceManager.getNativeIds().includes(nativeId)) {
            return;
        }

        const existingName = this.camerasMap[nativeId]?.providedName;
        const device: Device = {
            nativeId,
            name: existingName || this.getCameraDisplayName(cameraName),
            interfaces: this.getCameraInterfaces(cameraName, nativeId),
            type: ScryptedDeviceType.Camera,
        };

        await sdk.deviceManager.onDeviceDiscovered(device);
    }

    async getCamera(nativeId: string) {
        const found = this.camerasMap[nativeId];

        if (found) {
            return found;
        } else {
            const cameraName = nativeId.split('__')[1];
            const newCamera = new FrigateBridgeCamera(nativeId, this, cameraName);

            newCamera.storageSettings.values.cameraName = cameraName;

            this.camerasMap[nativeId] = newCamera;
            return newCamera;
        }
    }

    async getDevice(nativeId: string) {
        if (nativeId === objectDetectorNativeId)
            return this.objectDetectorDevice ||= new FrigateBridgeObjectDetector(objectDetectorNativeId, this);

        if (nativeId === motionDetectorNativeId)
            return this.motionDetectorDevice ||= new FrigateBridgeMotionDetector(motionDetectorNativeId, this);

        if (nativeId === audioDetectorNativeId)
            return this.audioDetectorDevice ||= new FrigateBridgeAudioDetector(audioDetectorNativeId, this);

        if (nativeId === videoclipsNativeId)
            return this.videoclipsDevice ||= new FrigateBridgeVideoclips(videoclipsNativeId, this);

        if (nativeId === eventsRecorderNativeId)
            return this.eventsRecorderDevice ||= new FrigateBridgeEventsRecorder(eventsRecorderNativeId, this);

        if (nativeId.startsWith(importedCameraNativeIdPrefix)) {
            return this.getCamera(nativeId);
        }
    }

    async releaseDevice(id: string, nativeId: string): Promise<void> {
        await this.camerasMap[nativeId]?.stopIntercom?.().catch(() => {});
        delete this.camerasMap[nativeId];
    }

    async putSetting(key: string, value: SettingValue): Promise<void> {
        return this.storageSettings.putSetting(key, value);
    }

    async getSettings() {
        try {
            this.storageSettings.settings.mqttEnabled.hide = true;
            applySettingsShow(this.storageSettings);
            this.storageSettings.settings.devNotifier.hide = true;
            const settings = await this.storageSettings.getSettings();
            return settings;
        } catch (e) {
            this.getLogger().log('Error in getSettings', e);
            return [];
        }
    }

    async syncCameras(force: boolean) {
        const config = await this.getConfiguration(force);
        const cameraNames = Object.keys(config.cameras);
        cameraNames.push(birdseyeStreamName);

        for (const cameraName of cameraNames) {
            const nativeId = `${importedCameraNativeIdPrefix}__${cameraName}`;
            const friendly_name = this.getCameraDisplayName(cameraName);

            const device: Device = {
                nativeId,
                name: friendly_name,
                interfaces: this.getCameraInterfaces(cameraName, nativeId),
                type: ScryptedDeviceType.Camera,
            };

            if (sdk.deviceManager.getNativeIds().includes(nativeId)) {
                sdk.deviceManager.onDeviceDiscovered(device);
                continue;
            }

            if (this.discoveredDevices.has(nativeId)) {
                continue;
            }

            this.discoveredDevices.set(nativeId, {
                device,
                description: `${friendly_name}`,
            });
        }

        const logger = this.getLogger();
        logger.log(`${cameraNames} cameras found to discover`);
    }

    async discoverDevices(scan?: boolean): Promise<DiscoveredDevice[]> {
        if (scan) {
            await this.syncCameras(true);
        }

        return [...this.discoveredDevices.values()].map(d => ({
            ...d.device,
            description: d.description,
        }));
    }

    async adoptDevice(adopt: AdoptDevice): Promise<string> {
        const { nativeId } = adopt;
        const entry = this.discoveredDevices.get(nativeId);
        await this.onDeviceEvent(ScryptedInterface.DeviceDiscovery, await this.discoverDevices());

        if (!entry)
            throw new Error('device not found');

        await sdk.deviceManager.onDeviceDiscovered(entry.device);
        this.discoveredDevices.delete(nativeId);
        const device = await this.getCamera(nativeId);

        return device?.id;
    }
}

