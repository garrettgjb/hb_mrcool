import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';
import { CieloDevice } from './cieloApi';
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
    /** Where to report each HomeKit command (gbanker's POST /api/mrcool/homekit), so the site's change log can say which HomeKit device made it. */
    changeLogUrl?: string;
    changeLogToken?: string;
    /** DNS server that knows the home network's device names (the router), to name the device that sent a command. */
    lanDnsServer?: string;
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
    private readonly names;
    constructor(log: Logging, config: MrCoolCieloConfig, api: API);
    /**
     * Report a HomeKit command to the change log (config changeLogUrl), with the sending device's
     * name on the home network when the router knows it. Fire-and-forget: never delays or fails
     * the command itself.
     */
    reportHomeKitCommand(device: CieloDevice, field: string, value: string | number | boolean, ip?: string): void;
    /** The device's name from the router's DNS (e.g. "Garretts-iPhone"), cached for 10 minutes. */
    private deviceName;
    /** Homebridge calls this for every cached accessory before didFinishLaunching. */
    configureAccessory(accessory: PlatformAccessory): void;
    private startCielo;
    private registerDevice;
}
export {};
