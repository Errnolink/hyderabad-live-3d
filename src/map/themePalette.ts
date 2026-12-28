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
  landBg: string;
  park: string;
  water: string;
  roadMajor: string;
  roadMinor: string;
  roadCasing: string;
  labelText: string;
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
  landBg: '#E6DFD2',
  park: '#C7D3BB',
  water: '#6D8D9E',
  roadMajor: '#FBF8F2',
  roadMinor: '#F2ECE1',
  roadCasing: '#CEC4B4',
  labelText: '#494238',
  labelHalo: '#EFE9DE',
  buildingLow: '#DDD3C2',
  buildingMid: '#CFC3AF',
  buildingHigh: '#BCA990',
  skyColor: '#D6E2E9',
  horizonColor: '#EFE7D8',
  fogColor: '#E8DFCF',
  lightColor: '#FFF5E4',
  threeSunColor: '#FFF3DC',
  threeHemiSky: '#DCEAF2',
  threeHemiGround: '#A99C87',
  viaductDeckColor: '#776D60',
  railColor: '#3B4B56',
  uiSurface: '#F5F1E9',
  uiInk: '#1E1B18',
  uiMuted: '#686056',
  uiRule: '#CFC6B6',
  uiAccent: '#C95A1F',
};

const GOLDEN = {
  landBg: '#E3CEB4',
  park: '#A9AC83',
  water: '#5D7286',
  roadMajor: '#F2E0C7',
  roadMinor: '#E7D1B4',
  roadCasing: '#C1A788',
  labelText: '#3A2E23',
  labelHalo: '#EEDCC6',
  buildingLow: '#D9BC9D',
  buildingMid: '#C9A481',
  buildingHigh: '#B08764',
  skyColor: '#7A8BA8',
  horizonColor: '#F0B67D',
  fogColor: '#E5B98F',
  lightColor: '#FFC98F',
  threeSunColor: '#FFBA73',
  threeHemiSky: '#D5B096',
  threeHemiGround: '#6E5A48',
  viaductDeckColor: '#7B6958',
  railColor: '#4A515B',
};

const NIGHT = {
  landBg: '#0E1219',
  park: '#131C19',
  water: '#08131E',
  roadMajor: '#2A3342',
  roadMinor: '#19202B',
  roadCasing: '#0B0F16',
  labelText: '#9AA6B8',
  labelHalo: '#12161E',
  buildingLow: '#1C222D',
  buildingMid: '#242C3A',
  buildingHigh: '#2F394A',
  skyColor: '#0A0E17',
  horizonColor: '#1E2738',
  fogColor: '#161C28',
  lightColor: '#8EA6C9',
  threeSunColor: '#98B2D8',
  threeHemiSky: '#243147',
  threeHemiGround: '#101218',
  viaductDeckColor: '#363E4B',
  railColor: '#394D5C',
  uiSurface: '#141820',
  uiInk: '#F0EAE0',
  uiMuted: '#99A1AE',
  uiRule: '#2C3340',
  uiAccent: '#F07D3A',
};

function hexInt(hex: string): number {
  return parseInt(hex.replace('#', ''), 16);
}

/**
 * Compute continuous visual palette from Hyderabad solar state.
 * Day -> warm Deccan limestone & ink-blue Hussain Sagar.
 * Golden/Dusk -> burnished brass sunlight & terracotta shadows.
 * Night -> architectural charcoal ink with glowing transit ribbons.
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
    landBg: pick('landBg'),
    park: pick('park'),
    water: pick('water'),
    roadMajor: pick('roadMajor'),
    roadMinor: pick('roadMinor'),
    roadCasing: pick('roadCasing'),
    labelText: pick('labelText'),
    labelHalo: pick('labelHalo'),
    buildingLow: pick('buildingLow'),
    buildingMid: pick('buildingMid'),
    buildingHigh: pick('buildingHigh'),
    buildingOpacity: lerp(0.92, 0.96, n),
    skyColor: pick('skyColor'),
    horizonColor: pick('horizonColor'),
    fogColor: pick('fogColor'),
    fogBlend: lerp(0.45, 0.72, n),
    lightColor: pick('lightColor'),
    lightIntensity: lerp(0.48, 0.32, n),
    threeSunColor: hexInt(pick('threeSunColor')),
    threeSunIntensity: lerp(1.55, 0.55, n) + tw * 0.25,
    threeHemiSky: hexInt(pick('threeHemiSky')),
    threeHemiGround: hexInt(pick('threeHemiGround')),
    threeHemiIntensity: lerp(0.95, 0.48, n),
    viaductDeckColor: hexInt(pick('viaductDeckColor')),
    viaductOpacity: lerp(0.72, 0.88, n),
    railColor: hexInt(pick('railColor')),
    railOpacity: lerp(0.68, 0.75, n),
    windowGlow: solar.glowFactor,
    uiSurface: mixHex(DAY.uiSurface, NIGHT.uiSurface, uiT),
    uiInk: mixHex(DAY.uiInk, NIGHT.uiInk, uiT),
    uiMuted: mixHex(DAY.uiMuted, NIGHT.uiMuted, uiT),
    uiRule: mixHex(DAY.uiRule, NIGHT.uiRule, uiT),
    uiAccent: mixHex(DAY.uiAccent, NIGHT.uiAccent, uiT),
  };
}
