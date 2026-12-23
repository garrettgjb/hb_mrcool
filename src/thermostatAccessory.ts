import type { PlatformAccessory, Service, CharacteristicValue } from 'homebridge';
import type { MrCoolCieloPlatform } from './platform';
import type { CieloApi, CieloDevice } from './cieloApi';

/** The bits of HAP-NodeJS's HAPConnection we read (homebridge doesn't re-export the type). */
interface HAPConnection {
  remoteAddress?: string;
  username?: string;
}

// Ordered low -> high so percentage buckets read naturally (higher % = more
// airflow). "auto" occupies the lowest band rather than 0%, since HomeKit
// treats 0% on a fan/rotation-speed characteristic as equivalent to off.
const FAN_SPEED_ORDER = ['auto', 'low', 'medium', 'high'];

export class ThermostatAccessory {
  private heaterCoolerService: Service;
  private dryModeSwitch?: Service;
  private supportsFanSpeed: boolean;
  private supportsSwing: boolean;

  private device: CieloDevice;

  constructor(
    private readonly platform: MrCoolCieloPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly cielo: CieloApi,
    initialDevice: CieloDevice,
    private readonly displayName: string,
    private readonly exposeDryMode: boolean,
    /** Another Cielo device whose reading stands in for this one's current temperature (config roomTemperatureFrom), or undefined to use this unit's own sensor. */
    private readonly roomSensor?: () => CieloDevice | undefined,
  ) {
    this.device = initialDevice;
    const { Service, Characteristic } = this.platform;
    this.supportsFanSpeed = !!this.device.appliance.fan && this.device.appliance.fan.trim() !== '';
    this.supportsSwing = this.cielo.supportsSwing(this.device);

    this.accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'MrCool / Cielo')
      .setCharacteristic(Characteristic.Model, this.device.applianceType || 'Breez-i')
      .setCharacteristic(Characteristic.SerialNumber, this.device.macAddress);

    this.heaterCoolerService =
      this.accessory.getService(Service.HeaterCooler) ||
      this.accessory.addService(Service.HeaterCooler, this.displayName);
    this.heaterCoolerService.setPrimaryService(true);
    this.heaterCoolerService.updateCharacteristic(Characteristic.Name, this.displayName);

    this.heaterCoolerService
      .getCharacteristic(Characteristic.Active)
      .onGet(() => this.getActive())
      .onSet((value, _ctx, conn) => this.setActive(value, conn));

    this.heaterCoolerService
      .getCharacteristic(Characteristic.CurrentHeaterCoolerState)
      .onGet(() => this.getCurrentState());

    this.heaterCoolerService
      .getCharacteristic(Characteristic.TargetHeaterCoolerState)
      .setProps({
        validValues: [
          Characteristic.TargetHeaterCoolerState.AUTO,
          Characteristic.TargetHeaterCoolerState.HEAT,
          Characteristic.TargetHeaterCoolerState.COOL,
        ],
      })
      .onGet(() => this.getTargetState())
      .onSet((value, _ctx, conn) => this.setTargetState(value, conn));

    this.heaterCoolerService
      .getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(() => this.getCurrentTemperature());

    const tempProps = this.temperatureProps();

    this.heaterCoolerService
      .getCharacteristic(Characteristic.CoolingThresholdTemperature)
      .setProps(tempProps)
      .onGet(() => this.getTargetTemperature())
      .onSet((value, _ctx, conn) => this.setTargetTemperature(value, conn));

    this.heaterCoolerService
      .getCharacteristic(Characteristic.HeatingThresholdTemperature)
      .setProps(tempProps)
      .onGet(() => this.getTargetTemperature())
      .onSet((value, _ctx, conn) => this.setTargetTemperature(value, conn));

    if (this.supportsFanSpeed) {
      this.heaterCoolerService
        .getCharacteristic(Characteristic.RotationSpeed)
        .setProps({ minValue: 0, maxValue: 100, minStep: 25 })
        .onGet(() => this.getRotationSpeed())
        .onSet((value, _ctx, conn) => this.setRotationSpeed(value, conn));
    }

    if (this.supportsSwing) {
      this.heaterCoolerService
        .getCharacteristic(Characteristic.SwingMode)
        .onGet(() => this.getSwingMode())
        .onSet((value, _ctx, conn) => this.setSwingMode(value, conn));
    }

    const supportedModes = this.device.appliance.mode ? this.device.appliance.mode.split(':') : [];

    // Migration cleanup: fan-only mode used to be exposed as its own service
    // (first a Switch, briefly a Fanv2), both with subtype "fan-only". Not
    // exposed at all anymore - HomeKit's HeaterCooler has no fan-only target
    // state, and a bolted-on separate service for it was more confusing than
    // useful. Homebridge doesn't remove services that stop being added, so
    // clean up whichever of the two a previously-installed version left behind.
    for (const staleType of [Service.Switch, Service.Fanv2]) {
      const stale = this.accessory.getServiceById(staleType, 'fan-only');
      if (stale) {
        this.accessory.removeService(stale);
      }
    }

    if (supportedModes.includes('dry') && this.exposeDryMode) {
      this.dryModeSwitch =
        this.accessory.getServiceById(Service.Switch, 'dry-mode') ||
        this.accessory.addService(Service.Switch, `${this.displayName} Dry Mode`, 'dry-mode');
      this.dryModeSwitch
        .getCharacteristic(Characteristic.On)
        .onGet(() => this.device.latestAction.power === 'on' && this.device.latestAction.mode === 'dry')
        .onSet((value, _ctx, conn) => {
          this.platform.log.info('[%s] HomeKit requested Dry Mode=%s %s', this.displayName, value, from(conn));
          if (value) {
            this.change('mode', 'dry', conn, (d) => this.cielo.setMode(d, 'dry'));
          } else if (this.device.latestAction.mode === 'dry') {
            this.change('power', false, conn, (d) => this.cielo.setPower(d, false));
          }
        });
    } else {
      // Migration cleanup: remove a previously-registered Dry Mode switch if
      // exposeDryMode is now off (or was never explicitly turned on - this
      // defaults to off specifically so it can't be triggered by an
      // accidental tap or Siri misfire).
      const stale = this.accessory.getServiceById(Service.Switch, 'dry-mode');
      if (stale) {
        this.accessory.removeService(stale);
      }
    }
  }

  /** Called by the platform whenever a StateUpdate arrives for this device's MAC. */
  updateFromDevice(device: CieloDevice): void {
    this.device = device;
    const { Characteristic } = this.platform;

    this.heaterCoolerService.updateCharacteristic(Characteristic.Active, this.getActive());
    this.heaterCoolerService.updateCharacteristic(
      Characteristic.CurrentHeaterCoolerState,
      this.getCurrentState(),
    );
    this.heaterCoolerService.updateCharacteristic(
      Characteristic.TargetHeaterCoolerState,
      this.getTargetState(),
    );
    this.heaterCoolerService.updateCharacteristic(
      Characteristic.CurrentTemperature,
      this.getCurrentTemperature(),
    );
    this.heaterCoolerService.updateCharacteristic(
      Characteristic.CoolingThresholdTemperature,
      this.getTargetTemperature(),
    );
    this.heaterCoolerService.updateCharacteristic(
      Characteristic.HeatingThresholdTemperature,
      this.getTargetTemperature(),
    );

    if (this.supportsFanSpeed) {
      this.heaterCoolerService.updateCharacteristic(Characteristic.RotationSpeed, this.getRotationSpeed());
    }
    if (this.supportsSwing) {
      this.heaterCoolerService.updateCharacteristic(Characteristic.SwingMode, this.getSwingMode());
    }

    this.dryModeSwitch?.updateCharacteristic(
      Characteristic.On,
      device.latestAction.power === 'on' && device.latestAction.mode === 'dry',
    );
  }

  // -- Active / power ------------------------------------------------------

  private getActive(): CharacteristicValue {
    const { Characteristic } = this.platform;
    return this.device.latestAction.power === 'on'
      ? Characteristic.Active.ACTIVE
      : Characteristic.Active.INACTIVE;
  }

  private setActive(value: CharacteristicValue, conn?: HAPConnection): void {
    const { Characteristic } = this.platform;
    this.platform.log.info('[%s] HomeKit requested Active=%s %s', this.displayName, value, from(conn));
    const on = value === Characteristic.Active.ACTIVE;
    // Cielo's actionControl always echoes the currently cached mode/temp/fan
    // alongside a power change, so turning back on naturally resumes the
    // last operating mode rather than requiring an explicit "default mode".
    this.change('power', on, conn, (d) => this.cielo.setPower(d, on));
  }

  // -- Mode ------------------------------------------------------------------

  private getCurrentState(): CharacteristicValue {
    const { Characteristic } = this.platform;
    if (this.device.latestAction.power !== 'on') {
      return Characteristic.CurrentHeaterCoolerState.INACTIVE;
    }
    switch (this.device.latestAction.mode) {
      case 'heat':
        return Characteristic.CurrentHeaterCoolerState.HEATING;
      case 'cool':
      case 'mode':
        return Characteristic.CurrentHeaterCoolerState.COOLING;
      default:
        return Characteristic.CurrentHeaterCoolerState.IDLE;
    }
  }

  private getTargetState(): CharacteristicValue {
    const { Characteristic } = this.platform;
    switch (this.device.latestAction.mode) {
      case 'heat':
        return Characteristic.TargetHeaterCoolerState.HEAT;
      case 'cool':
      case 'mode':
        return Characteristic.TargetHeaterCoolerState.COOL;
      default:
        return Characteristic.TargetHeaterCoolerState.AUTO;
    }
  }

  private setTargetState(value: CharacteristicValue, conn?: HAPConnection): void {
    const { Characteristic } = this.platform;
    this.platform.log.info('[%s] HomeKit requested TargetHeaterCoolerState=%s %s', this.displayName, value, from(conn));
    const mode =
      value === Characteristic.TargetHeaterCoolerState.HEAT ? 'heat' : value === Characteristic.TargetHeaterCoolerState.COOL ? 'cool' : 'auto';
    this.change('mode', mode, conn, (d) => this.cielo.setMode(d, mode));
  }

  // -- Temperature -------------------------------------------------------

  private isDeviceFahrenheit(): boolean {
    return this.device.appliance.isFaren === 1;
  }

  private temperatureProps(): { minValue: number; maxValue: number; minStep: number } {
    const [minRaw, maxRaw] = (this.device.appliance.temp || '60:86').split(':').map(Number);
    if (Number.isNaN(minRaw) || Number.isNaN(maxRaw)) {
      return { minValue: 16, maxValue: 30, minStep: 0.5 };
    }
    const min = this.isDeviceFahrenheit() ? fahrenheitToCelsius(minRaw) : minRaw;
    const max = this.isDeviceFahrenheit() ? fahrenheitToCelsius(maxRaw) : maxRaw;
    return { minValue: Math.min(min, max), maxValue: Math.max(min, max), minStep: 0.5 };
  }

  private getCurrentTemperature(): CharacteristicValue {
    // A wall thermostat (e.g. the Mini-stat) reads the room; the air handler's own sensor sits
    // high on the wall in its warm air and reads several degrees hot while heating.
    const sensor = this.roomSensor?.();
    const sensorTemp = Number(sensor?.latEnv?.temp);
    if (sensor && sensorTemp > 0) {
      return sensor.appliance?.isFaren === 1 ? fahrenheitToCelsius(sensorTemp) : sensorTemp;
    }
    const raw = Number(this.device.latEnv.temp) || 0;
    return this.isDeviceFahrenheit() ? fahrenheitToCelsius(raw) : raw;
  }

  /**
   * Pass a HomeKit change on: to this unit and, when it is half of a thermostat + air handler
   * pair, to both, the thermostat first (CieloApi.linked).
   */
  private change(
    field: string,
    value: string | number | boolean,
    conn: HAPConnection | undefined,
    send: (device: CieloDevice) => void,
  ): void {
    for (const device of this.cielo.linked(this.device)) {
      this.report(device, field, value, conn);
      send(device);
    }
  }

  private report(device: CieloDevice, field: string, value: string | number | boolean, conn?: HAPConnection): void {
    const ip = conn?.remoteAddress?.replace(/^::ffff:/, '');
    this.platform.reportHomeKitCommand(device, field, value, ip);
  }

  /** Re-publish the current temperature (the room sensor sent a new reading). */
  refreshCurrentTemperature(): void {
    this.heaterCoolerService.updateCharacteristic(
      this.platform.Characteristic.CurrentTemperature,
      this.getCurrentTemperature(),
    );
  }

  private getTargetTemperature(): CharacteristicValue {
    const raw = parseInt(this.device.latestAction.temp, 10) || 0;
    return this.isDeviceFahrenheit() ? fahrenheitToCelsius(raw) : raw;
  }

  private setTargetTemperature(value: CharacteristicValue, conn?: HAPConnection): void {
    const celsius = value as number;
    const deviceUnitTemp = this.isDeviceFahrenheit()
      ? Math.round(celsiusToFahrenheit(celsius))
      : Math.round(celsius);
    this.platform.log.info(
      '[%s] HomeKit requested target temperature %s°C -> %s%s %s',
      this.displayName,
      celsius,
      deviceUnitTemp,
      this.isDeviceFahrenheit() ? 'F' : 'C',
      from(conn),
    );
    this.change('temp', deviceUnitTemp, conn, (d) => this.cielo.setTemperature(d, deviceUnitTemp));
  }

  // -- Fan speed -------------------------------------------------------------

  private getRotationSpeed(): CharacteristicValue {
    const idx = FAN_SPEED_ORDER.indexOf(this.device.latestAction.fanspeed);
    return idx === -1 ? 25 : (idx + 1) * 25;
  }

  private setRotationSpeed(value: CharacteristicValue, conn?: HAPConnection): void {
    const step = Math.min(4, Math.max(1, Math.ceil((value as number) / 25)));
    const speed = FAN_SPEED_ORDER[step - 1];
    this.platform.log.info('[%s] HomeKit requested RotationSpeed=%s -> %s %s', this.displayName, value, speed, from(conn));
    this.change('fanspeed', speed, conn, (d) => this.cielo.setFanSpeed(d, speed));
  }

  // -- Swing -------------------------------------------------------------

  private swingOptions(): string[] {
    return this.device.appliance.swing ? this.device.appliance.swing.split(':') : [];
  }

  /** The fixed (non-oscillating) swing position used when swing is disabled. */
  private swingOffValue(): string {
    const options = this.swingOptions();
    return options.find((o) => o !== 'auto' && o !== 'auto/stop') ?? options[0] ?? 'pos1';
  }

  private getSwingMode(): CharacteristicValue {
    const { Characteristic } = this.platform;
    return this.device.latestAction.swing === 'auto'
      ? Characteristic.SwingMode.SWING_ENABLED
      : Characteristic.SwingMode.SWING_DISABLED;
  }

  private setSwingMode(value: CharacteristicValue, conn?: HAPConnection): void {
    const { Characteristic } = this.platform;
    const swing = value === Characteristic.SwingMode.SWING_ENABLED ? 'auto' : this.swingOffValue();
    this.platform.log.info('[%s] HomeKit requested SwingMode=%s -> %s %s', this.displayName, value, swing, from(conn));
    this.report(this.device, 'swing', swing, conn);
    this.cielo.setSwing(this.device, swing);
  }
}

/**
 * Which HomeKit controller sent a change: its address and pairing. Phones on Wi-Fi connect
 * directly; automations, scenes run remotely, and Siri on a HomePod come through the home hub
 * (Apple TV / HomePod), so the address tells a person's phone apart from the hub.
 */
function from(conn?: HAPConnection): string {
  if (!conn) {
    return '(from: unknown)';
  }
  const ip = (conn.remoteAddress || '?').replace(/^::ffff:/, '');
  const who = conn.username ? ` controller ${conn.username.slice(0, 8)}` : '';
  return `(from ${ip}${who})`;
}

function fahrenheitToCelsius(f: number): number {
  return Math.round(((f - 32) / 1.8) * 10) / 10;
}

function celsiusToFahrenheit(c: number): number {
  return c * 1.8 + 32;
}
