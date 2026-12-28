import { SolarState } from '../sim/types';

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

export function mixHex(a: string, b: string, t: number): string {
  const k = Math.max(0, Math.min(1, t));
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  return rgbToHex(lerp(ar, br, k), lerp(ag, bg, k), lerp(ab, bb, k));
}

export interface CityPalette {
  isDarkUi: boolean;
  nightFactor: number;
  landBg: string;
  park: string;
  water: string;
  roadMajor: string;
  roadMinor: string;
  roadSubtle: string;
  roadCasing: string;
  mmtsLineColor: string;
  mmtsLineOpacity: number;
  labelText: string;
  stationLabelText: string;
  labelHalo: string;
  buildingLow: string;
  buildingMid: string;
  buildingHigh: string;
  buildingOpacity: number;
  skyColor: string;
  horizonColor: string;
  fogColor: string;
  fogBlend: number;
  lightColor: string;
  lightIntensity: number;
  threeSunColor: number;
  threeSunIntensity: number;
  threeHemiSky: number;
  threeHemiGround: number;
  threeHemiIntensity: number;
  viaductDeckColor: number;
  viaductOpacity: number;
  railColor: number;
  railOpacity: number;
  windowGlow: number;
  uiSurface: string;
  uiInk: string;
  uiMuted: string;
  uiRule: string;
  uiAccent: string;
}

const DAY = {
  landBg: '#F2EEE6',
  park: '#D8E0CE',
  water: '#7EA0B2',
  roadMajor: '#FCFAF6',
  roadMinor: '#EAE5DA',
  roadSubtle: '#E3DDD2',
  roadCasing: '#CFC6B6',
  mmtsLineColor: '#164E60',
  labelText: '#5F574C',
  stationLabelText: '#1F1B16',
  labelHalo: '#F5F1E9',
  buildingLow: '#E1D9CB',
  buildingMid: '#D4CBB9',
  buildingHigh: '#C3B6A0',
  skyColor: '#DCE6EC',
  horizonColor: '#F3ECE0',
  fogColor: '#EFE9DE',
  lightColor: '#FFF6E8',
  threeSunColor: '#FFF4DE',
  threeHemiSky: '#E2EEF5',
  threeHemiGround: '#B3A792',
  viaductDeckColor: '#776D60',
  railColor: '#164E60',
  uiSurface: '#F5F1E9',
  uiInk: '#1E1B18',
  uiMuted: '#686056',
  uiRule: '#CFC6B6',
  uiAccent: '#D9380E',
};

const GOLDEN = {
  landBg: '#DFC7A9',
  park: '#A3A87E',
  water: '#566C82',
  roadMajor: '#F2DDC2',
  roadMinor: '#E5CCB0',
  roadSubtle: '#D9BEA0',
  roadCasing: '#B89D7D',
  mmtsLineColor: '#C9D8DF',
  labelText: '#3A2E23',
  stationLabelText: '#2A2018',
  labelHalo: '#EBD7BF',
  buildingLow: '#D3B492',
  buildingMid: '#C09874',
  buildingHigh: '#A67C59',
  skyColor: '#6C7E9E',
  horizonColor: '#EDA96E',
  fogColor: '#DFB086',
  lightColor: '#FFC98F',
  threeSunColor: '#FFBA73',
  threeHemiSky: '#D5B096',
  threeHemiGround: '#6E5A48',
  viaductDeckColor: '#7B6958',
  railColor: '#4A515B',
};

const NIGHT = {
  landBg: '#080D13',
  park: '#0C1717',
  water: '#0E2233',
  roadMajor: '#233342',
  roadMinor: '#17232E',
  roadSubtle: '#111A23',
  roadCasing: '#0A1016',
  mmtsLineColor: '#D8E8F0',
  labelText: '#62778A',
  stationLabelText: '#DBE6EE',
  labelHalo: '#080D13',
  buildingLow: '#141E28',
  buildingMid: '#1F2E3C',
  buildingHigh: '#2F4457',
  skyColor: '#0A121C',
  horizonColor: '#1B2A38',
  fogColor: '#080D13',
  lightColor: '#9BB4D6',
  threeSunColor: '#9BB4D6',
  threeHemiSky: '#24344A',
  threeHemiGround: '#0D1117',
  viaductDeckColor: '#36414C',
  railColor: '#394D5C',
  uiSurface: '#0D141C',
  uiInk: '#F0EAE0',
  uiMuted: '#8899A9',
  uiRule: '#202D3A',
  uiAccent: '#FFB03A',
};

function hexInt(hex: string): number {
  return parseInt(hex.replace('#', ''), 16);
}

/**
 * Continuous visual palette driven by light-only solar elevation.
 * Night -> near-black ink city where moving vehicles are the light source.
 * Day -> calm Deccan limestone where vermilion buses and rail lines lead instantly.
 */
export function buildCityPalette(solar: SolarState): CityPalette {
  const n = solar.nightFactor;
  const tw = solar.twilightFactor * (1 - n * 0.55);

  const pick = (key: keyof typeof GOLDEN): string => {
    const base = mixHex(DAY[key], NIGHT[key], n);
    return mixHex(base, GOLDEN[key], tw * 0.85);
  };

  const isDarkUi = n > 0.42;
  const uiT = Math.max(0, Math.min(1, (n - 0.35) / 0.35));

  return {
    isDarkUi,
    nightFactor: n,
    landBg: pick('landBg'),
    park: pick('park'),
    water: pick('water'),
    roadMajor: pick('roadMajor'),
    roadMinor: pick('roadMinor'),
    roadSubtle: pick('roadSubtle'),
    roadCasing: pick('roadCasing'),
    mmtsLineColor: pick('mmtsLineColor'),
    mmtsLineOpacity: lerp(0.86, 0.42, n),
    labelText: pick('labelText'),
    stationLabelText: pick('stationLabelText'),
    labelHalo: pick('labelHalo'),
    buildingLow: pick('buildingLow'),
    buildingMid: pick('buildingMid'),
    buildingHigh: pick('buildingHigh'),
    buildingOpacity: lerp(0.9, 0.94, n),
    skyColor: pick('skyColor'),
    horizonColor: pick('horizonColor'),
    fogColor: pick('fogColor'),
    fogBlend: lerp(0.42, 0.78, n),
    lightColor: pick('lightColor'),
    lightIntensity: lerp(0.48, 0.34, n),
    threeSunColor: hexInt(pick('threeSunColor')),
    threeSunIntensity: lerp(1.55, 0.75, n) + tw * 0.25,
    threeHemiSky: hexInt(pick('threeHemiSky')),
    threeHemiGround: hexInt(pick('threeHemiGround')),
    threeHemiIntensity: lerp(0.95, 1.35, n),
    viaductDeckColor: hexInt(pick('viaductDeckColor')),
    viaductOpacity: lerp(0.8, 0.9, n),
    railColor: hexInt(pick('railColor')),
    railOpacity: lerp(0.7, 0.45, n),
    windowGlow: solar.glowFactor,
    uiSurface: mixHex(DAY.uiSurface, NIGHT.uiSurface, uiT),
    uiInk: mixHex(DAY.uiInk, NIGHT.uiInk, uiT),
    uiMuted: mixHex(DAY.uiMuted, NIGHT.uiMuted, uiT),
    uiRule: mixHex(DAY.uiRule, NIGHT.uiRule, uiT),
    uiAccent: mixHex(DAY.uiAccent, NIGHT.uiAccent, uiT),
  };
}
