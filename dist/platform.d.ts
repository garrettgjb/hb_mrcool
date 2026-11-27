import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';
interface MrCoolCieloConfig extends PlatformConfig {
    email: string;
    password: string;
    macAddress?: string;
    /** Off by default - a Dry Mode switch is easy to trigger by accident (Siri, a misplaced tap), and unlike Heat/Cool/Auto there's no separate confirmation step. */
    exposeDryMode?: boolean;
    /**
     * MAC of a Cielo wall thermostat (e.g. a Mini-stat) whose room reading is shown as the current
     * temperature of the other units. The air handler's own sensor reads hot (it sits in its own
     * warm air), which made HomeKit show 80+°F in a 74°F room.
     */
    roomTemperatureFrom?: string;
}
export declare class MrCoolCieloPlatform implements DynamicPlatformPlugin {
    readonly log: Logging;
    readonly config: MrCoolCieloConfig;
    readonly api: API;
    readonly Service: typeof Service;
    readonly Characteristic: typeof Characteristic;
    private readonly cachedAccessories;
    private readonly thermostats;
    private cielo?;
    constructor(log: Logging, config: MrCoolCieloConfig, api: API);
    /** Homebridge calls this for every cached accessory before didFinishLaunching. */
    configureAccessory(accessory: PlatformAccessory): void;
    private startCielo;
    private registerDevice;
}
export {};
