import { normalize } from './text';

/**
 * Kinds of things in a home, each with the Loxone control types it covers and the words people use
 * for it in English, Dutch and German. "rolluiken", "Rollladen" and "blinds" all find the blinds.
 */
export interface Kind {
  id: string;
  types: readonly string[];
  words: readonly string[];
}

export const KINDS: readonly Kind[] = [
  {
    id: 'light',
    types: ['Dimmer', 'EIBDimmer', 'ColorPickerV2', 'ColorPicker', 'LightControllerV2', 'LightController', 'CentralLightController', 'LightsceneRGB'],
    words: ['light', 'lights', 'lamp', 'lamps', 'lighting', 'licht', 'lichten', 'lampen', 'verlichting', 'beleuchtung', 'leuchte', 'leuchten', 'lampe'],
  },
  {
    id: 'blind',
    types: ['Jalousie', 'CentralJalousie'],
    words: ['blind', 'blinds', 'shade', 'shades', 'shutter', 'shutters', 'rolluik', 'rolluiken', 'zonwering', 'screen', 'screens', 'jaloezie', 'jaloezieen', 'lamellen', 'rollladen', 'rolladen', 'jalousie', 'jalousien', 'beschattung', 'markise', 'raffstore'],
  },
  {
    id: 'climate',
    types: ['IRoomControllerV2', 'IRoomController', 'ClimateController', 'ClimateControllerUS', 'Heatmixer', 'Ventilation'],
    words: ['temperature', 'heating', 'cooling', 'thermostat', 'climate', 'temperatuur', 'verwarming', 'thermostaat', 'koeling', 'klimaat', 'heizung', 'temperatur', 'klima', 'kuhlung', 'ventilation', 'ventilatie', 'luftung'],
  },
  {
    id: 'gate',
    types: ['Gate', 'CentralGate'],
    words: ['gate', 'gates', 'garage', 'garagedoor', 'poort', 'garagedeur', 'hek', 'tor', 'garagentor', 'einfahrt'],
  },
  {
    id: 'door',
    types: ['Intercom', 'IntercomV2', 'NfcCodeTouch'],
    words: ['door', 'doors', 'lock', 'locks', 'deur', 'deuren', 'slot', 'voordeur', 'tur', 'schloss', 'haustur', 'intercom', 'bel', 'doorbell', 'klingel'],
  },
  {
    id: 'window',
    types: ['Window', 'CentralWindow', 'WindowMonitor'],
    words: ['window', 'windows', 'raam', 'ramen', 'dakraam', 'fenster', 'dachfenster'],
  },
  {
    id: 'alarm',
    types: ['Alarm', 'CentralAlarm', 'AlarmChain', 'SmokeAlarm'],
    words: ['alarm', 'alarms', 'burglar', 'security', 'inbraak', 'beveiliging', 'alarmanlage', 'rookmelder', 'smoke', 'rauchmelder', 'einbruch'],
  },
  {
    id: 'audio',
    types: ['AudioZone', 'AudioZoneV2', 'CentralAudioZone', 'Radio'],
    words: ['music', 'audio', 'speaker', 'speakers', 'muziek', 'luidspreker', 'musik', 'lautsprecher', 'radio'],
  },
  {
    id: 'energy',
    types: ['Meter', 'EFM', 'EnergyManager', 'EnergyManager2', 'Fronius', 'PowerUnit', 'LoadManager', 'Wallbox2', 'SpotPriceOptimizer', 'PVProductionForecast'],
    words: ['energy', 'power', 'meter', 'meters', 'solar', 'pv', 'energie', 'stroom', 'verbruik', 'zonnepanelen', 'laadpaal', 'wallbox', 'strom', 'verbrauch', 'zahler', 'consumption'],
  },
  {
    id: 'presence',
    types: ['PresenceDetector'],
    words: ['presence', 'motion', 'occupancy', 'aanwezigheid', 'beweging', 'prasenz', 'bewegung', 'anwesenheit'],
  },
  {
    id: 'sensor',
    types: ['InfoOnlyAnalog', 'InfoOnlyDigital', 'InfoOnlyText', 'TextState', 'PresenceDetector', 'WindowMonitor', 'SmokeAlarm'],
    words: ['sensor', 'sensors', 'reading', 'readings', 'meting', 'sensoren', 'messwert', 'fuhler', 'status'],
  },
  {
    id: 'switch',
    types: ['Switch', 'Pushbutton', 'TimedSwitch'],
    words: ['switch', 'switches', 'button', 'schakelaar', 'knop', 'taster', 'schalter', 'stopcontact', 'outlet', 'steckdose'],
  },
];

const BY_ID = new Map(KINDS.map((k) => [k.id, k]));
const BY_WORD = new Map<string, Kind>();
for (const kind of KINDS) for (const word of kind.words) if (!BY_WORD.has(word)) BY_WORD.set(word, kind);

/** A kind by its id or one of its words (any language). */
export function kindOf(text: string): Kind | undefined {
  const n = normalize(text).replace(/ /g, '');
  return BY_ID.get(n) ?? BY_WORD.get(n);
}

/** The kinds a control type belongs to. */
export function kindsOfType(type: string): Kind[] {
  return KINDS.filter((k) => k.types.includes(type));
}

/** Every kind id, for the tools' descriptions. */
export const KIND_IDS = KINDS.map((k) => k.id);
