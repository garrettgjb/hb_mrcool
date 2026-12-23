import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';
import * as path from 'path';
import { Resolver } from 'dns/promises';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { CieloApi, CieloDevice, normalizeMac } from './cieloApi';
import { ThermostatAccessory } from './thermostatAccessory';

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

export class MrCoolCieloPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  private readonly cachedAccessories: PlatformAccessory[] = [];
  private readonly thermostats = new Map<string, ThermostatAccessory>();
  private cielo?: CieloApi;
  private readonly names = new Map<string, { name: string; at: number }>();

  constructor(
    public readonly log: Logging,
    public readonly config: MrCoolCieloConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    if (!config.email || !config.password) {
      this.log.error('MrCoolCielo platform is missing "email" or "password" in config, not starting');
      return;
    }

    this.api.on('didFinishLaunching', () => {
      this.startCielo(config).catch((err) => {
        this.log.error('Failed to start Cielo integration: %s', err);
      });
    });
  }

  /**
   * Report a HomeKit command to the change log (config changeLogUrl), with the sending device's
   * name on the home network when the router knows it. Fire-and-forget: never delays or fails
   * the command itself.
   */
  reportHomeKitCommand(device: CieloDevice, field: string, value: string | number | boolean, ip?: string): void {
    const url = this.config.changeLogUrl;
    if (!url || !this.config.changeLogToken) {
      return;
    }
    (async () => {
      const name = ip ? await this.deviceName(ip) : undefined;
      const from = ip ? (name ? `${name}, ${ip}` : ip) : 'unknown device';
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${this.config.changeLogToken}`,
        },
        body: JSON.stringify({ mac: device.macAddress, unit: device.deviceName, field, value, from }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        this.log.warn('Change log refused the report: HTTP %s', res.status);
      }
    })().catch((err) => this.log.warn('Could not report the change to the change log: %s', err));
  }

  /** The device's name from the router's DNS (e.g. "Garretts-iPhone"), cached for 10 minutes. */
  private async deviceName(ip: string): Promise<string | undefined> {
    const hit = this.names.get(ip);
    if (hit && Date.now() - hit.at < 600_000) {
      return hit.name || undefined;
    }
    let name = '';
    if (this.config.lanDnsServer) {
      try {
        const r = new Resolver({ timeout: 2000, tries: 1 });
        r.setServers([this.config.lanDnsServer]);
        name = ((await r.reverse(ip))[0] || '').replace(/\.(localdomain|lan|local|home)$/i, '');
      } catch {
        // no name on record: the address alone
      }
    }
    this.names.set(ip, { name, at: Date.now() });
    return name || undefined;
  }

  /** Homebridge calls this for every cached accessory before didFinishLaunching. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.cachedAccessories.push(accessory);
  }

  private async startCielo(config: MrCoolCieloConfig): Promise<void> {
    const tokenStoragePath = path.join(this.api.user.storagePath(), 'mrcool-cielo-tokens.json');
    this.cielo = new CieloApi(this.log, config.email, config.password, tokenStoragePath);

    const sensorMac = config.roomTemperatureFrom ? normalizeMac(config.roomTemperatureFrom) : undefined;
    this.cielo.on('state-update', (device: CieloDevice) => {
      const thermostat = this.thermostats.get(device.macAddress);
      thermostat?.updateFromDevice(device);
      if (device.macAddress === sensorMac) {
        for (const [mac, t] of this.thermostats) {
          if (mac !== sensorMac) {
            t.refreshCurrentTemperature();
          }
        }
      }
    });

    // Homebridge often starts before the network is up (a nightly or host restart): keep trying,
    // or HomeKit has no control of the units until someone restarts it.
    for (let wait = 15; ; wait = Math.min(wait * 2, 900)) {
      try {
        await this.cielo.start();
        break;
      } catch (err) {
        this.log.warn('Could not reach Cielo, trying again in %ss: %s', wait, err);
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      }
    }

    const devices = this.cielo.getAllDevices();
    if (devices.length === 0) {
      this.log.error('Cielo account returned no controllable devices');
      return;
    }

    // With a macAddress configured, register just that one device.
    if (config.macAddress) {
      const wanted = normalizeMac(config.macAddress);
      const match = devices.find((d) => d.macAddress === wanted);
      if (!match) {
        this.log.error(
          'Configured macAddress %s not found. Available devices: %s',
          config.macAddress,
          devices.map((d) => `${d.deviceName} (${d.macAddress})`).join(', '),
        );
        return;
      }
      this.registerDevice(match, config.exposeDryMode ?? false);
      return;
    }

    // Otherwise auto-register every device found on the account.
    this.log.info(
      'No macAddress configured - auto-registering all %s device(s) found on the account: %s',
      devices.length,
      devices.map((d) => `${d.deviceName} (${d.macAddress})`).join(', '),
    );
    for (const device of devices) {
      this.registerDevice(device, config.exposeDryMode ?? false);
    }
  }

  private registerDevice(device: CieloDevice, exposeDryMode: boolean): void {
    const uuid = this.api.hap.uuid.generate(device.macAddress);
    let accessory = this.cachedAccessories.find((a) => a.UUID === uuid);

    if (accessory) {
      this.log.info('Restoring cached accessory for %s', device.deviceName);
      accessory.context.device = device;
      this.api.updatePlatformAccessories([accessory]);
    } else {
      this.log.info('Registering new accessory for %s', device.deviceName);
      accessory = new this.api.platformAccessory(device.deviceName, uuid);
      accessory.context.device = device;
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    }

    const sensorMac = this.config.roomTemperatureFrom ? normalizeMac(this.config.roomTemperatureFrom) : undefined;
    const roomSensor = sensorMac && sensorMac !== device.macAddress
      ? () => this.cielo!.getDevice(sensorMac)
      : undefined;
    const thermostat = new ThermostatAccessory(
      this,
      accessory,
      this.cielo!,
      device,
      device.deviceName,
      exposeDryMode,
      roomSensor,
    );
    this.thermostats.set(device.macAddress, thermostat);
  }
}
