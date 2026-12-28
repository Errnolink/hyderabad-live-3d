import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const RAW_ROOT = process.env.HYD_GTFS_DIR || path.join(os.tmpdir(), 'hyd-transit');
const METRO_RAW = path.join(RAW_ROOT, 'metro');
const PUBLIC_DATA = path.join(REPO_ROOT, 'public', 'data');
const OUT_DIR = path.join(REPO_ROOT, 'data');

const ROUTING_OUT = path.join(OUT_DIR, 'routing.json.gz');
const PLACES_OUT = path.join(OUT_DIR, 'places.json');

const HYD_BBOX = { minLat: 17.15, maxLat: 17.65, minLng: 78.15, maxLng: 78.75 };
const MAX_BUS_SPEED_MPS = 70 / 3.6;

function resolveTgsrtcDir(rawRoot) {
  const extracted = path.join(rawRoot, 'tgsrtc');
  if (fs.existsSync(path.join(extracted, 'stop_times.txt'))) {
    return extracted;
  }
  const zipCandidates = [path.join(rawRoot, 'tgsrtc.zip'), path.join(rawRoot, 'tg.zip')];
  const zipPath = zipCandidates.find((p) => fs.existsSync(p));
  if (!zipPath) {
    throw new Error(`Could not find tgsrtc GTFS folder or tgsrtc.zip/tg.zip in ${rawRoot}`);
  }
  const zipStat = fs.statSync(zipPath);
  const tmpDir = path.join(os.tmpdir(), 'hyd-tgsrtc-gtfs');
  const stampPath = path.join(tmpDir, '.zip-stamp.json');
  const needExtract = (() => {
    if (!fs.existsSync(path.join(tmpDir, 'stop_times.txt')) || !fs.existsSync(stampPath)) return true;
    try {
      const prev = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
      return prev.size !== zipStat.size || prev.mtimeMs !== zipStat.mtimeMs || prev.zipPath !== zipPath;
    } catch {
      return true;
    }
  })();
  if (needExtract) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    console.log(`Extracting ${path.basename(zipPath)} to ${tmpDir}...`);
    execFileSync('tar', ['-xf', zipPath, '-C', tmpDir]);
    fs.writeFileSync(
      stampPath,
      JSON.stringify({ zipPath, size: zipStat.size, mtimeMs: zipStat.mtimeMs })
    );
  }
  return tmpDir;
}

const EARTH_R = 6371000;
const DEG_TO_RAD = Math.PI / 180;
const GRID_CELL_DEG = 0.006;

const SERVICE_MASK_METRO = {
  MF: '1111100',
  SA: '0000010',
  SU: '0000001',
};

const METRO_LINE_COLOR = {
  red: '#E31E24',
  blue: '#007ABB',
  green: '#1F9A48',
};

const METRO_LINE_NAME = {
  red: 'Red Line',
  blue: 'Blue Line',
  green: 'Green Line',
};

const MMTS_COLOR = '#35D0E0';
const BUS_COLOR = '#E64A19';

function round(n, decimals = 5) {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

function haversineM(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLng = (lng2 - lng1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function parseTimeSec(str) {
  const parts = str.trim().split(':');
  if (parts.length < 2) return 0;
  return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2] || 0);
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (c === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out;
}

function parseCsv(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/);
  if (lines.length === 0) return [];
  const header = parseCsvLine(lines[0]).map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    const cols = parseCsvLine(line);
    const obj = {};
    for (let j = 0; j < header.length; j++) {
      obj[header[j]] = cols[j] !== undefined ? cols[j].trim() : '';
    }
    rows.push(obj);
  }
  return rows;
}

function iterateCsvFast(filePath, onRow) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const len = raw.length;
  let pos = 0;
  let header = null;
  let colMap = null;
  while (pos < len) {
    let end = raw.indexOf('\n', pos);
    if (end === -1) end = len;
    let line = raw.slice(pos, end);
    pos = end + 1;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line) continue;
    const cols = line.includes('"') ? parseCsvLine(line) : line.split(',');
    if (!header) {
      header = cols.map((h) => h.trim());
      colMap = {};
      for (let i = 0; i < header.length; i++) colMap[header[i]] = i;
      continue;
    }
    onRow(cols, colMap);
  }
}

function titleCase(str) {
  const upperKeep = new Set(['BHEL', 'HCU', 'IIIT', 'JNTU', 'KPHB', 'LB', 'MG', 'MGBS', 'JBS', 'NGRI', 'NPA', 'TS', 'ESI', 'RTC', 'SR', 'MMTS', 'DEMU', 'MEMU']);
  return str
    .trim()
    .split(/\s+/)
    .map((w) => {
      const up = w.toUpperCase();
      if (upperKeep.has(up)) return up;
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    })
    .join(' ');
}

function normalizeName(s) {
  return s
    .toLowerCase()
    .replace(/[\u200c\u200d]/g, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const MMTS_NAME_FIXES = {
  'CAVALRY BARRCKS': 'Cavalry Barracks',
  'G POCHAMPALLI': 'Gundla Pochampally',
  'HITECH CITY': 'HITEC City MMTS',
  'HAFIZPETA': 'Hafeezpet',
  'HYDERABAD': 'Hyderabad Deccan (Nampally)',
  'LKPL': 'Lakdikapul',
  'LAKDIKAPUL': 'Lakdikapul',
  'NLRD': 'Necklace Road',
  'NSVP': 'NPA Shivrampalli',
  'RMKRSHNAPRM GTE': 'Ramakrishnapuram Gate',
  'RCPT': 'Ramachandrapuram',
  'RAMACHANDRAPURAM TS': 'Ramachandrapuram',
  'ALWAL HALT': 'Alwal',
  'BHEL HALT': 'BHEL',
  'JOO': 'Jamai Osmania',
  'VAR': 'Vidyanagar',
};

const MMTS_TELUGU = {
  ALER: 'ఆలేరు',
  ALW: 'అల్వాల్',
  AMQ: 'అమ్ముగూడ',
  ATC: 'ఆర్ట్స్ కాలేజ్',
  BMT: 'బేగంపేట',
  BTNR: 'భరత్‌నగర్',
  BHEL: 'బీహెచ్‌ఈఎల్',
  BG: 'భోంగీర్',
  BN: 'బీబీనగర్',
  BMO: 'బొల్లారం',
  BOZ: 'బొల్లారం బజార్',
  BRBD: 'బోరబండ',
  BDVL: 'బుద్వేల్',
  CVB: 'కావల్రీ బ్యారక్స్',
  CDNR: 'చందానగర్',
  CHZ: 'చర్లపల్లి',
  DQR: 'దబీర్‌పురా',
  DYE: 'దయానంద్ నగర్',
  FM: 'ఫలక్‌నుమా',
  FNB: 'ఫతేనగర్',
  GDPL: 'గుండ్లపోచంపల్లి',
  GT: 'ఘట్‌కేసర్',
  GWV: 'గౌడవల్లి',
  HFZ: 'హఫీజ్‌పేట్',
  HTCY: 'హైటెక్ సిటీ',
  HPG: 'ఉప్పుగూడ',
  HYB: 'హైదరాబాద్ దక్కన్',
  JOO: 'జమాఈ ఉస్మానియా',
  JET: 'జేమ్స్ స్ట్రీట్',
  ZN: 'జనగాం',
  KCG: 'కాచిగూడ',
  KQD: 'ఖైరతాబాద్',
  LKPL: 'లక్డీకాపూల్',
  LGDH: 'లాలాగూడ గేట్',
  LPI: 'లింగంపల్లి',
  MXT: 'మలక్‌పేట్',
  MJF: 'మల్కాజ్‌గిరి',
  MED: 'మేడ్చల్',
  NCHS: 'నేచర్ క్యూర్ హాస్పిటల్',
  NLRD: 'నెక్లెస్ రోడ్',
  NSVP: 'ఎన్‌పీఏ శివరాంపల్లి',
  PBP: 'పెంబర్తి',
  RAG: 'రాయగిరి',
  RCPT: 'రామచంద్రాపురం',
  RKO: 'రామకృష్ణాపురం గేట్',
  SFX: 'సఫిల్‌గూడ',
  SJVP: 'సంజీవయ్య పార్క్',
  SC: 'సికింద్రాబాద్',
  STPD: 'సీతాఫల్‌మండి',
  TLPR: 'తెల్లపూర్',
  UR: 'ఉమ్దానగర్',
  VAR: 'విద్యానగర్',
  WP: 'వంగపల్లి',
  YKA: 'యాకుత్‌పురా',
};

const METRO_ALIASES = {
  ameerpet: ['ameerpet', 'interchange', 'blue red'],
  mgbs: ['mgbs', 'mahatma gandhi', 'mg bus', 'imli ban', 'imliban'],
  jbs_parade_ground: ['jbs', 'jubilee bus', 'parade ground', 'parade grounds', 'secunderabad'],
  parade_ground: ['parade ground', 'parade grounds', 'jbs', 'secunderabad', 'pg'],
  secunderabad_east: ['secunderabad', 'secunderabad east', 'sc east', 'rail nilayam'],
  secunderabad_west: ['secunderabad', 'secunderabad west', 'sc west', 'alpha hotel'],
  hitec_city: ['hitec', 'hitech', 'hitech city', 'hi tech', 'hi-tech', 'cyber towers', 'cybertowers'],
  raidurg: ['raidurg', 'raidurgam', 'mindspace', 'bio diversity', 'gachibowli'],
  durgam_cheruvu: ['durgam cheruvu', 'secret lake', 'cable bridge'],
  madhapur: ['madhapur', 'hitech'],
  lb_nagar: ['lb nagar', 'l b nagar', 'lal bahadur nagar'],
  kphb_colony: ['kphb', 'kukatpally housing board', 'kphb colony'],
  jntu_college: ['jntu', 'jntuh', 'jntu college'],
  sr_nagar: ['sr nagar', 's r nagar', 'sanjeeva reddy nagar'],
  esi_hospital: ['esi', 'esi hospital'],
  osmania_medical_college: ['omc', 'osmania medical', 'koti'],
  nampally: ['nampally', 'hyderabad deccan', 'hyb', 'abids'],
  lakdi_ka_pul: ['lakdi ka pul', 'lakdikapul', 'lkpl'],
  rtc_x_roads: ['rtc', 'rtc x roads', 'rtc crossroads', 'chikkadpally'],
  dilsukhnagar: ['dilsukhnagar', 'dsnr', 'dilsukh nagar'],
  kukatpally: ['kukatpally', 'kphb'],
  miyapur: ['miyapur', 'miyapur metro'],
  uppal: ['uppal', 'uppal x roads'],
  nagole: ['nagole', 'nagol'],
  begumpet: ['begumpet', 'bmt'],
  punjagutta: ['punjagutta', 'panjagutta'],
  peddamma_gudi: ['peddamma', 'peddamma gudi', 'peddamma temple'],
  jubilee_hills_check_post: ['jubilee hills', 'jhcp', 'check post', 'checkpost'],
  road_no_5_jubilee_hills: ['road no 5', 'road 5', 'jubilee hills'],
  yusufguda: ['yusufguda', 'yousufguda'],
  irrum_manzil: ['irrum manzil', 'erramanzil', 'panjagutta'],
  gandhi_bhavan: ['gandhi bhavan', 'abids', 'nampally'],
  sultan_bazar: ['sultan bazar', 'koti', 'sultan bazaar'],
  assembly: ['assembly', 'public gardens', 'telangana assembly'],
  ngri: ['ngri', 'habsiguda'],
  victoria_memorial: ['victoria memorial', 'kothapet'],
  madhura_nagar: ['madhura nagar', 'madhuranagar'],
  bharat_nagar: ['bharat nagar', 'bharatnagar', 'btnr'],
};

const MMTS_ALIASES = {
  HYB: ['hyb', 'hyderabad', 'hyderabad deccan', 'nampally', 'deccan'],
  SC: ['sc', 'secunderabad', 'secunderabad junction'],
  KCG: ['kcg', 'kacheguda', 'kachiguda'],
  LPI: ['lpi', 'lingampalli', 'lingampally'],
  FM: ['fm', 'falaknuma'],
  BMT: ['bmt', 'begumpet'],
  NLRD: ['nlrd', 'necklace road', 'hussain sagar', 'tank bund'],
  HTCY: ['htcy', 'hitec', 'hitech', 'hitech city', 'hi-tech city', 'hitex'],
  LKPL: ['lkpl', 'lakdikapul', 'lakdi ka pul'],
  KQD: ['kqd', 'khairatabad'],
  MXT: ['mxt', 'malakpet'],
  BTNR: ['btnr', 'bharatnagar', 'bharat nagar'],
  BRBD: ['brbd', 'borabanda'],
  CDNR: ['cdnr', 'chandanagar', 'chanda nagar'],
  HFZ: ['hfz', 'hafeezpet', 'hafizpeta'],
  STPD: ['stpd', 'sitafalmandi'],
  JOO: ['joo', 'jamai osmania', 'osmania university'],
  ATC: ['atc', 'arts college', 'osmania university'],
  VAR: ['var', 'vidyanagar', 'vidya nagar'],
  MJF: ['mjf', 'malkajgiri'],
  UR: ['ur', 'umdanagar', 'airport', 'shamshabad'],
  CHZ: ['chz', 'charlapalli', 'cherlapally'],
  SJVP: ['sjvp', 'sanjeevaiah park', 'necklace road'],
  JET: ['jet', 'james street', 'ranigunj'],
  NCHS: ['nchs', 'nature cure', 'nature cure hospital'],
  FNB: ['fnb', 'fatehnagar', 'fateh nagar'],
  NSVP: ['nsvp', 'shivrampalli', 'npa'],
  BDVL: ['bdvl', 'budvel'],
  HPG: ['hpg', 'huppuguda', 'uppuguda'],
  YKA: ['yka', 'yakutpura'],
  DQR: ['dqr', 'dabirpura'],
  ALW: ['alw', 'alwal'],
  BMO: ['bmo', 'bolarum'],
  BOZ: ['boz', 'bolarum bazar'],
  SFX: ['sfx', 'safilguda'],
  RKO: ['rko', 'rk puram', 'ramakrishnapuram'],
  AMQ: ['amq', 'ammuguda'],
  DYE: ['dye', 'dayanand nagar'],
  CVB: ['cvb', 'cavalry barracks'],
  LGDH: ['lgdh', 'lalaguda'],
  GDPL: ['gdpl', 'gundlapochampally', 'pochampally'],
  GWV: ['gwv', 'gowdavalli'],
  MED: ['med', 'medchal'],
  BHEL: ['bhel', 'bhel halt'],
  RCPT: ['rcpt', 'ramachandrapuram', 'rc puram'],
  TLPR: ['tlpr', 'tellapur', 'telapur'],
  BG: ['bg', 'bhongir', 'bhuvanagiri'],
  BN: ['bn', 'bibinagar'],
  GT: ['gt', 'ghatkesar'],
  RAG: ['rag', 'raigir'],
  WP: ['wp', 'wangapalli'],
  ALER: ['aler', 'alair'],
  PBP: ['pbp', 'pembarti'],
  ZN: ['zn', 'jangaon', 'jangoan'],
};

// Curated key Hyderabad landmarks & areas with verified coordinates and Telugu names
const CURATED_PLACES = [
  { id: 'lm:charminar', name: 'Charminar', nameTe: 'చార్మినార్', kind: 'landmark', lat: 17.36156, lng: 78.47466, sub: 'Landmark · Old City', aliases: ['char minar', 'old city', 'laad bazaar'] },
  { id: 'lm:golconda_fort', name: 'Golconda Fort', nameTe: 'గోల్కొండ కోట', kind: 'landmark', lat: 17.38331, lng: 78.40105, sub: 'Landmark · Historic Fort', aliases: ['golconda', 'golkonda', 'fort'] },
  { id: 'lm:hussain_sagar', name: 'Hussain Sagar', nameTe: 'హుస్సేన్ సాగర్', kind: 'landmark', lat: 17.42390, lng: 78.47380, sub: 'Landmark · Lake', aliases: ['hussainsagar', 'buddha statue', 'lumbini'] },
  { id: 'lm:tank_bund', name: 'Tank Bund', nameTe: 'ట్యాంక్ బండ్', kind: 'landmark', lat: 17.42362, lng: 78.47651, sub: 'Landmark · Promenade', aliases: ['tankbund', 'ambedkar statue'] },
  { id: 'lm:secretariat', name: 'Telangana Secretariat', nameTe: 'సచివాలయం', kind: 'landmark', lat: 17.40861, lng: 78.46944, sub: 'Landmark · Government', aliases: ['secretariat', 'sachivalayam', 'br ambedkar secretariat'] },
  { id: 'lm:birla_mandir', name: 'Birla Mandir', nameTe: 'బిర్లా మందిర్', kind: 'landmark', lat: 17.40624, lng: 78.46906, sub: 'Landmark · Temple', aliases: ['birla temple', 'naubat pahad'] },
  { id: 'lm:salar_jung', name: 'Salar Jung Museum', nameTe: 'సాలార్ జంగ్ మ్యూజియం', kind: 'landmark', lat: 17.37146, lng: 78.48039, sub: 'Landmark · Museum', aliases: ['salarjung', 'salar jung', 'museum', 'darulshifa'] },
  { id: 'lm:shamshabad_airport', name: 'Rajiv Gandhi Intl Airport (Shamshabad)', nameTe: 'శంషాబాద్ విమానాశ్రయం', kind: 'landmark', lat: 17.24026, lng: 78.42939, sub: 'Airport · RGIA', aliases: ['airport', 'rgia', 'shamshabad', 'shamshabad airport', 'hyd airport'] },
  { id: 'lm:shilparamam', name: 'Shilparamam', nameTe: 'శిల్పారామం', kind: 'landmark', lat: 17.45261, lng: 78.37828, sub: 'Landmark · HITEC City', aliases: ['arts village', 'madhapur'] },
  { id: 'lm:nehru_zoo', name: 'Nehru Zoological Park', nameTe: 'నెహ్రూ జూ పార్క్', kind: 'landmark', lat: 17.35068, lng: 78.45127, sub: 'Landmark · Zoo Park', aliases: ['zoo', 'zoo park', 'nehru zoo', 'bahadurpura'] },
  { id: 'lm:osmania_university', name: 'Osmania University', nameTe: 'ఉస్మానియా విశ్వవిద్యాలయం', kind: 'landmark', lat: 17.41391, lng: 78.52874, sub: 'Landmark · University', aliases: ['ou', 'osmania', 'arts college'] },
  { id: 'lm:falaknuma_palace', name: 'Falaknuma Palace', nameTe: 'ఫలక్‌నుమా ప్యాలెస్', kind: 'landmark', lat: 17.33138, lng: 78.46750, sub: 'Landmark · Palace', aliases: ['taj falaknuma', 'falaknuma'] },
  { id: 'lm:chowmahalla_palace', name: 'Chowmahalla Palace', nameTe: 'చౌమహల్లా ప్యాలెస్', kind: 'landmark', lat: 17.35782, lng: 78.47169, sub: 'Landmark · Old City', aliases: ['chowmahalla', 'khilwat'] },
  { id: 'lm:necklace_road', name: 'Necklace Road', nameTe: 'నెక్లెస్ రోడ్', kind: 'landmark', lat: 17.42590, lng: 78.46312, sub: 'Landmark · Hussain Sagar', aliases: ['pv narsimha rao marg', 'people plaza', 'eat street'] },
  { id: 'lm:ramoji_film_city', name: 'Ramoji Film City', nameTe: 'రామోజీ ఫిల్మ్ సిటీ', kind: 'landmark', lat: 17.25431, lng: 78.68077, sub: 'Landmark · Film Studio', aliases: ['ramoji', 'rfc', 'film city'] },
  { id: 'lm:inorbit_mall', name: 'Inorbit Mall', nameTe: 'ఇనార్బిట్ మాల్', kind: 'landmark', lat: 17.43440, lng: 78.38665, sub: 'Landmark · Cyberabad', aliases: ['inorbit', 'mindspace', 'madhapur'] },
  { id: 'lm:isb', name: 'ISB Hyderabad', nameTe: 'ఐఎస్‌బీ హైదరాబాద్', kind: 'landmark', lat: 17.43450, lng: 78.34220, sub: 'Landmark · Gachibowli', aliases: ['isb', 'indian school of business'] },
  { id: 'lm:iiit_hyderabad', name: 'IIIT Hyderabad', nameTe: 'ఐఐఐటీ హైదరాబాద్', kind: 'landmark', lat: 17.44558, lng: 78.34890, sub: 'Landmark · Gachibowli', aliases: ['iiit', 'iiith'] },
  { id: 'lm:hcu', name: 'University of Hyderabad (HCU)', nameTe: 'హైదరాబాద్ విశ్వవిద్యాలయం', kind: 'landmark', lat: 17.45690, lng: 78.33240, sub: 'Landmark · Gachibowli', aliases: ['hcu', 'uoh', 'central university'] },
  { id: 'lm:kbr_park', name: 'KBR National Park', nameTe: 'కేబీఆర్ పార్క్', kind: 'landmark', lat: 17.42090, lng: 78.42160, sub: 'Landmark · Jubilee Hills', aliases: ['kbr', 'kasu brahmananda reddy'] },
  { id: 'lm:lumbini_park', name: 'Lumbini Park', nameTe: 'లుంబినీ పార్క్', kind: 'landmark', lat: 17.40998, lng: 78.47306, sub: 'Landmark · Tank Bund', aliases: ['lumbini'] },
  { id: 'lm:public_gardens', name: 'Public Gardens', nameTe: 'పబ్లిక్ గార్డెన్స్', kind: 'landmark', lat: 17.39910, lng: 78.46730, sub: 'Landmark · Nampally', aliases: ['bagh e aam', 'nampally garden'] },
  { id: 'lm:uppal_stadium', name: 'Rajiv Gandhi Intl Cricket Stadium', nameTe: 'ఉప్పల్ స్టేడియం', kind: 'landmark', lat: 17.40650, lng: 78.55046, sub: 'Landmark · Uppal', aliases: ['uppal stadium', 'cricket stadium'] },
  { id: 'lm:gachibowli_stadium', name: 'Gachibowli Stadium', nameTe: 'గచ్చిబౌలి స్టేడియం', kind: 'landmark', lat: 17.44520, lng: 78.34630, sub: 'Landmark · Gachibowli', aliases: ['athletic stadium'] },
  { id: 'lm:mecca_masjid', name: 'Mecca Masjid', nameTe: 'మక్కా మసీదు', kind: 'landmark', lat: 17.36040, lng: 78.47360, sub: 'Landmark · Old City', aliases: ['makkah masjid', 'charminar'] },
  { id: 'lm:qutb_shahi_tombs', name: 'Qutb Shahi Tombs', nameTe: 'కుతుబ్ షాహీ సమాధులు', kind: 'landmark', lat: 17.39510, lng: 78.39650, sub: 'Landmark · Golconda', aliases: ['seven tombs', 'qutub shahi'] },
  { id: 'lm:jbs', name: 'Jubilee Bus Station (JBS)', nameTe: 'జూబ్లీ బస్ స్టేషన్', kind: 'landmark', lat: 17.44940, lng: 78.49790, sub: 'Transport Hub · Secunderabad', aliases: ['jbs', 'jubilee bus stand'] },
  { id: 'lm:cbs', name: 'Central Bus Station (CBS)', nameTe: 'సెంట్రల్ బస్ స్టేషన్', kind: 'landmark', lat: 17.37920, lng: 78.48100, sub: 'Transport Hub · Afzalgunj', aliases: ['cbs', 'gowliguda', 'afzalgunj bus stand'] },
  { id: 'lm:cyber_towers', name: 'Cyber Towers', nameTe: 'సైబర్ టవర్స్', kind: 'landmark', lat: 17.45040, lng: 78.38090, sub: 'Landmark · HITEC City', aliases: ['hitec', 'hitech city', 'hi tech city'] },

  // Key areas / neighborhoods (shared Metro+MMTS hubs like HITEC City, Begumpet, Nampally use their unified station entry)
  { id: 'area:gachibowli', name: 'Gachibowli', nameTe: 'గచ్చిబౌలి', kind: 'area', lat: 17.44008, lng: 78.34892, sub: 'Area · West Hyderabad', aliases: ['gachibowly'] },
  { id: 'area:financial_district', name: 'Financial District', nameTe: 'ఫైనాన్షియల్ డిస్ట్రిక్ట్', kind: 'area', lat: 17.41960, lng: 78.34080, sub: 'Area · Nanakramguda', aliases: ['nanakramguda', 'waverock', 'fd'] },
  { id: 'area:banjara_hills', name: 'Banjara Hills', nameTe: 'బంజారా హిల్స్', kind: 'area', lat: 17.41562, lng: 78.43470, sub: 'Area · Central Hyderabad', aliases: ['banjara', 'road no 12', 'road no 1'] },
  { id: 'area:jubilee_hills', name: 'Jubilee Hills', nameTe: 'జూబ్లీ హిల్స్', kind: 'area', lat: 17.43120, lng: 78.40710, sub: 'Area · West-Central', aliases: ['jubilee', 'road no 36'] },
  { id: 'area:mehdipatnam', name: 'Mehdipatnam', nameTe: 'మెహదీపట్నం', kind: 'area', lat: 17.39160, lng: 78.44010, sub: 'Area · Major Bus Hub', aliases: ['mehdipatnam x roads', 'rythu bazar'] },
  { id: 'area:koti', name: 'Koti', nameTe: 'కోఠి', kind: 'area', lat: 17.38510, lng: 78.48520, sub: 'Area · Central Hyderabad', aliases: ['womens college', 'kothi'] },
  { id: 'area:abids', name: 'Abids', nameTe: 'అబిడ్స్', kind: 'area', lat: 17.38950, lng: 78.47650, sub: 'Area · Central Hyderabad', aliases: ['gpo', 'abid road'] },
  { id: 'area:kondapur', name: 'Kondapur', nameTe: 'కొండాపూర్', kind: 'area', lat: 17.46220, lng: 78.35680, sub: 'Area · West Hyderabad', aliases: ['kothaguda', 'botanical garden'] },
  { id: 'area:tolichowki', name: 'Tolichowki', nameTe: 'టోలీచౌకి', kind: 'area', lat: 17.39910, lng: 78.41480, sub: 'Area · West Hyderabad', aliases: ['toli chowki', 'shaikpet'] },
  { id: 'area:attapur', name: 'Attapur', nameTe: 'అత్తాపూర్', kind: 'area', lat: 17.36790, lng: 78.42750, sub: 'Area · South-West', aliases: ['pillar 143', 'rajendranagar'] },
  { id: 'area:himayatnagar', name: 'Himayatnagar', nameTe: 'హిమాయత్‌నగర్', kind: 'area', lat: 17.40240, lng: 78.48470, sub: 'Area · Central Hyderabad', aliases: ['himayat nagar', 'liberty'] },
  { id: 'area:masab_tank', name: 'Masab Tank', nameTe: 'మాసబ్ ట్యాంక్', kind: 'area', lat: 17.40170, lng: 78.45260, sub: 'Area · Central Hyderabad', aliases: ['masabtank', 'nmc'] },
  { id: 'area:somajiguda', name: 'Somajiguda', nameTe: 'సోమాజిగూడ', kind: 'area', lat: 17.42390, lng: 78.45810, sub: 'Area · Central Hyderabad', aliases: ['raj bhavan road', 'yashoda'] },
  { id: 'area:amberpet', name: 'Amberpet', nameTe: 'అంబర్‌పేట్', kind: 'area', lat: 17.39140, lng: 78.51620, sub: 'Area · East-Central', aliases: ['ramanathapur'] },
  { id: 'area:malkajgiri', name: 'Malkajgiri', nameTe: 'మల్కాజ్‌గిరి', kind: 'area', lat: 17.44880, lng: 78.53260, sub: 'Area · North-East', aliases: ['anandbagh', 'mirjalguda'] },
  { id: 'area:alwal', name: 'Alwal', nameTe: 'అల్వాల్', kind: 'area', lat: 17.50360, lng: 78.50650, sub: 'Area · North Hyderabad', aliases: ['lothkunta', 'old alwal'] },
  { id: 'area:kompally', name: 'Kompally', nameTe: 'కొంపల్లి', kind: 'area', lat: 17.53640, lng: 78.48580, sub: 'Area · North Hyderabad', aliases: ['kompalley', 'suchitra'] },
  { id: 'area:patancheru', name: 'Patancheru', nameTe: 'పటాన్‌చెరు', kind: 'area', lat: 17.52870, lng: 78.26460, sub: 'Area · North-West', aliases: ['isnapur', 'bhel'] },
  { id: 'area:manikonda', name: 'Manikonda', nameTe: 'మణికొండ', kind: 'area', lat: 17.40180, lng: 78.38290, sub: 'Area · West Hyderabad', aliases: ['puppalaguda', 'alkapoor'] },
  { id: 'area:kokapet', name: 'Kokapet', nameTe: 'కోకాపేట్', kind: 'area', lat: 17.39240, lng: 78.33280, sub: 'Area · West Hyderabad', aliases: ['neopolis', 'gandipet'] },
  { id: 'area:bachupally', name: 'Bachupally', nameTe: 'బాచుపల్లి', kind: 'area', lat: 17.53350, lng: 78.36210, sub: 'Area · North-West', aliases: ['nizampet'] },
  { id: 'area:bowenpally', name: 'Bowenpally', nameTe: 'బోయినపల్లి', kind: 'area', lat: 17.47060, lng: 78.47740, sub: 'Area · North Hyderabad', aliases: ['tadbund', 'new bowenpally'] },
  { id: 'area:sainikpuri', name: 'Sainikpuri', nameTe: 'సైనిక్‌పురి', kind: 'area', lat: 17.48470, lng: 78.55290, sub: 'Area · North-East', aliases: ['as rao nagar', 'kapra'] },
  { id: 'area:ecil', name: 'ECIL X Roads', nameTe: 'ఈసీఐఎల్ క్రాస్ రోడ్స్', kind: 'area', lat: 17.47020, lng: 78.56730, sub: 'Area · North-East', aliases: ['ecil', 'kushaiguda', 'moula ali'] },
  { id: 'area:santoshnagar', name: 'Santoshnagar', nameTe: 'సంతోష్‌నగర్', kind: 'area', lat: 17.34840, lng: 78.50670, sub: 'Area · South Hyderabad', aliases: ['saidabad', 'is sadan'] },
  { id: 'area:vanasthalipuram', name: 'Vanasthalipuram', nameTe: 'వనస్థలిపురం', kind: 'area', lat: 17.33580, lng: 78.56770, sub: 'Area · South-East', aliases: ['hayathnagar', 'bn reddy'] },
  { id: 'area:ramanathapur', name: 'Ramanthapur', nameTe: 'రామంతాపూర్', kind: 'area', lat: 17.39240, lng: 78.53890, sub: 'Area · East Hyderabad', aliases: ['ramanathapur', 'tv studio'] },
  { id: 'area:mehdipatnam_pillar', name: 'Langar Houz', nameTe: 'లంగర్ హౌజ్', kind: 'area', lat: 17.38630, lng: 78.42270, sub: 'Area · West Hyderabad', aliases: ['langar house', 'golconda'] },
  { id: 'area:boduppal', name: 'Boduppal', nameTe: 'బోడుప్పల్', kind: 'area', lat: 17.41390, lng: 78.58440, sub: 'Area · East Hyderabad', aliases: ['peerzadiguda', 'medipally'] },
  { id: 'area:shamirpet', name: 'Shamirpet', nameTe: 'శామీర్‌పేట్', kind: 'area', lat: 17.59600, lng: 78.57160, sub: 'Area · North Outskirts', aliases: ['genome valley'] },
  { id: 'area:madhapur_area', name: 'Madhapur', nameTe: 'మాదాపూర్', kind: 'area', lat: 17.44829, lng: 78.39149, sub: 'Area · Cyberabad', aliases: ['ayyappa society', 'kavuri hills'] },
  { id: 'area:punjagutta_area', name: 'Panjagutta', nameTe: 'పంజాగుట్ట', kind: 'area', lat: 17.42650, lng: 78.45130, sub: 'Area · Central Hyderabad', aliases: ['punjagutta', 'nagarjuna circle'] },
  { id: 'area:secunderabad_area', name: 'Secunderabad', nameTe: 'సికింద్రాబాద్', kind: 'area', lat: 17.43993, lng: 78.49827, sub: 'Metro & MMTS Hub · Twin City', aliases: ['secbad', 'clock tower', 'paradise', 'secunderabad junction', 'sc'] },
  { id: 'area:uppal_area', name: 'Uppal', nameTe: 'ఉప్పల్', kind: 'area', lat: 17.40580, lng: 78.55910, sub: 'Area · East Hyderabad', aliases: ['uppal ring road'] },
  { id: 'area:kukatpally_area', name: 'Kukatpally', nameTe: 'కూకట్‌పల్లి', kind: 'area', lat: 17.48490, lng: 78.41380, sub: 'Area · North-West', aliases: ['kphb', 'kp'] },
  { id: 'area:lb_nagar_area', name: 'LB Nagar', nameTe: 'ఎల్బీ నగర్', kind: 'area', lat: 17.34570, lng: 78.55220, sub: 'Area · South-East', aliases: ['l b nagar', 'sagar ring road'] },
  { id: 'area:dilsukhnagar_area', name: 'Dilsukhnagar', nameTe: 'దిల్‌సుఖ్‌నగర్', kind: 'area', lat: 17.36880, lng: 78.52470, sub: 'Area · South-East', aliases: ['dsnr', 'kothapet'] },
  { id: 'area:lingampalli_area', name: 'Lingampalli', nameTe: 'లింగంపల్లి', kind: 'area', lat: 17.48760, lng: 78.31680, sub: 'Area · West Hyderabad', aliases: ['lingampally', 'serilingampally'] },
  { id: 'area:miyapur_area', name: 'Miyapur', nameTe: 'మియాపూర్', kind: 'area', lat: 17.49680, lng: 78.35480, sub: 'Area · North-West', aliases: ['miyapur x roads', 'allwyn'] },
];

function buildAll() {
  const t0 = Date.now();
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // Unified stops array: [id, modeCode(0=bus,1=metro,2=mmts), name, nameTe, lng, lat]
  const stops = [];
  const stopIdxByModeId = new Map(); // `${mode}:${id}` -> idx

  // -------------------------------------------------------------------------
  // 1. METRO (mode = 1)
  // -------------------------------------------------------------------------
  const metroStopsRows = parseCsv(path.join(METRO_RAW, 'stops.txt'));
  const metroTransRows = parseCsv(path.join(METRO_RAW, 'translations.txt'));
  const metroRoutesRows = parseCsv(path.join(METRO_RAW, 'routes.txt'));
  const metroTripsRows = parseCsv(path.join(METRO_RAW, 'trips.txt'));
  const metroStopTimesRows = parseCsv(path.join(METRO_RAW, 'stop_times.txt'));
  const metroFreqRows = parseCsv(path.join(METRO_RAW, 'frequencies.txt'));
  const metroTransfersRows = parseCsv(path.join(METRO_RAW, 'transfers.txt'));
  const metroFareAttrRows = parseCsv(path.join(METRO_RAW, 'fare_attributes.txt'));
  const metroFareRuleRows = parseCsv(path.join(METRO_RAW, 'fare_rules.txt'));

  const teByMetroId = new Map();
  for (const r of metroTransRows) {
    if (r.table_name === 'stops' && r.field_name === 'stop_name' && r.language === 'te' && r.translation) {
      teByMetroId.set(r.record_id, r.translation);
    }
  }

  const metroParentOf = new Map();
  const metroStations = new Map();
  for (const s of metroStopsRows) {
    if (s.parent_station) {
      metroParentOf.set(s.stop_id, s.parent_station);
      continue;
    }
    const id = s.stop_id;
    const name = s.stop_name;
    const nameTe = teByMetroId.get(id) || '';
    const lat = round(Number(s.stop_lat), 5);
    const lng = round(Number(s.stop_lon), 5);
    const idx = stops.length;
    stops.push([id, 1, name, nameTe, lng, lat]);
    stopIdxByModeId.set(`1:${id}`, idx);
    metroStations.set(id, { id, name, nameTe, lng, lat, idx, lines: new Set() });
  }
  const metroStopCount = stops.length;

  const metroRouteMeta = new Map();
  for (const r of metroRoutesRows) {
    metroRouteMeta.set(r.route_id, {
      id: r.route_id,
      name: METRO_LINE_NAME[r.route_id] || r.route_long_name || r.route_id,
      color: METRO_LINE_COLOR[r.route_id] || (r.route_color ? (r.route_color.startsWith('#') ? r.route_color : `#${r.route_color}`) : '#007ABB'),
    });
  }

  const metroStopTimesByTrip = new Map();
  for (const st of metroStopTimesRows) {
    const parentId = metroParentOf.get(st.stop_id) || st.stop_id;
    if (!metroStopTimesByTrip.has(st.trip_id)) metroStopTimesByTrip.set(st.trip_id, []);
    metroStopTimesByTrip.get(st.trip_id).push({
      seq: Number(st.stop_sequence),
      stopId: parentId,
      arrSec: parseTimeSec(st.arrival_time),
      depSec: parseTimeSec(st.departure_time),
    });
  }
  for (const arr of metroStopTimesByTrip.values()) {
    arr.sort((a, b) => a.seq - b.seq);
  }

  const metroFreqByTrip = new Map();
  for (const f of metroFreqRows) {
    if (!metroFreqByTrip.has(f.trip_id)) metroFreqByTrip.set(f.trip_id, []);
    metroFreqByTrip.get(f.trip_id).push({
      startSec: parseTimeSec(f.start_time),
      endSec: parseTimeSec(f.end_time),
      headwaySec: Number(f.headway_secs),
    });
  }

  const patterns = [];
  const metroPatMap = new Map();
  let metroTripCount = 0;
  let metroFreqExpandedTrips = 0;

  for (const t of metroTripsRows) {
    const serviceMask = SERVICE_MASK_METRO[t.service_id];
    if (!serviceMask) continue;
    const sts = metroStopTimesByTrip.get(t.trip_id);
    if (!sts || sts.length < 2) continue;

    const stopIdxs = sts.map((s) => {
      const st = metroStations.get(s.stopId);
      if (st) st.lines.add(t.route_id);
      return stopIdxByModeId.get(`1:${s.stopId}`);
    });
    if (stopIdxs.some((x) => x === undefined)) continue;

    const baseStart = sts[0].arrSec;
    const arrOff = sts.map((s) => s.arrSec - baseStart);
    const depOff = sts.map((s) => s.depSec - baseStart);
    const meta = metroRouteMeta.get(t.route_id) || { id: t.route_id, name: t.route_id, color: '#007ABB' };
    const headsign = t.trip_headsign || stops[stopIdxs[stopIdxs.length - 1]][2];
    const shapeId = t.shape_id || undefined;

    const key = `${t.route_id}|${serviceMask}|${headsign}|${shapeId || ''}|${stopIdxs.join(',')}|${arrOff.join(',')}|${depOff.join(',')}`;
    let pat = metroPatMap.get(key);
    if (!pat) {
      pat = {
        mode: 1,
        routeId: t.route_id,
        routeName: meta.name,
        lineColor: meta.color,
        headsign,
        serviceMask,
        stopIdxs,
        arrOff,
        depOff,
        starts: [],
        tripIds: [],
        _trips: [],
        ...(shapeId ? { shapeId } : {}),
      };
      metroPatMap.set(key, pat);
      patterns.push(pat);
    }

    const freqs = metroFreqByTrip.get(t.trip_id);
    if (freqs && freqs.length > 0) {
      for (const f of freqs) {
        for (let dep = f.startSec; dep <= f.endSec; dep += f.headwaySec) {
          const hh = String(Math.floor(dep / 3600)).padStart(2, '0');
          const mm = String(Math.floor((dep % 3600) / 60)).padStart(2, '0');
          pat._trips.push([dep, `${t.trip_id}-${hh}${mm}`]);
          metroTripCount++;
          metroFreqExpandedTrips++;
        }
      }
    } else {
      pat._trips.push([baseStart, t.trip_id]);
      metroTripCount++;
    }
  }
  const metroPatternCount = metroPatMap.size;

  // Metro fares: origin_parent_id -> dest_parent_id -> integer INR
  const fareById = new Map();
  for (const fa of metroFareAttrRows) {
    fareById.set(fa.fare_id, Math.round(Number(fa.price)));
  }
  const metroFares = {};
  let farePairCount = 0;
  for (const fr of metroFareRuleRows) {
    const price = fareById.get(fr.fare_id);
    if (price === undefined) continue;
    const orig = metroParentOf.get(fr.origin_id) || fr.origin_id;
    const dest = metroParentOf.get(fr.destination_id) || fr.destination_id;
    if (!metroFares[orig]) metroFares[orig] = {};
    metroFares[orig][dest] = price;
    farePairCount++;
  }

  // -------------------------------------------------------------------------
  // 2. MMTS (mode = 2) from public/data/mmts.json (OSM-snapped!)
  // -------------------------------------------------------------------------
  const mmtsJson = JSON.parse(fs.readFileSync(path.join(PUBLIC_DATA, 'mmts.json'), 'utf8'));
  const mmtsStations = [];
  for (const st of mmtsJson.stations) {
    const lat = round(Number(st.lat), 5);
    const lng = round(Number(st.lng), 5);
    const niceName = MMTS_NAME_FIXES[st.name] || MMTS_NAME_FIXES[st.id] || titleCase(st.name);
    const nameTe = MMTS_TELUGU[st.id] || '';
    const idx = stops.length;
    stops.push([st.id, 2, niceName, nameTe, lng, lat]);
    stopIdxByModeId.set(`2:${st.id}`, idx);
    mmtsStations.push({ id: st.id, rawName: st.name, name: niceName, nameTe, lng, lat, idx, isCore: Boolean(st.isCore) });
  }
  const mmtsStopCount = stops.length - metroStopCount;

  const mmtsPatMap = new Map();
  let mmtsTripCount = 0;
  for (const tr of mmtsJson.trips) {
    if (!tr.stopIds || tr.stopIds.length < 2) continue;
    const stopIdxs = tr.stopIds.map((sid) => stopIdxByModeId.get(`2:${sid}`));
    if (stopIdxs.some((x) => x === undefined)) continue;
    const baseStart = tr.arrSecs[0];
    const arrOff = tr.arrSecs.map((v) => v - baseStart);
    const depOff = tr.depSecs.map((v) => v - baseStart);
    const serviceMask = tr.days || '1111111';
    const routeId = `mmts-${tr.corridor.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
    const routeName = `MMTS ${tr.corridor}`;
    const headsign = MMTS_NAME_FIXES[tr.headsign] || titleCase(tr.headsign || stops[stopIdxs[stopIdxs.length - 1]][2]);
    const shapeId = tr.shapeId || undefined;

    const key = `${routeId}|${serviceMask}|${headsign}|${shapeId || ''}|${stopIdxs.join(',')}|${arrOff.join(',')}|${depOff.join(',')}`;
    let pat = mmtsPatMap.get(key);
    if (!pat) {
      pat = {
        mode: 2,
        routeId,
        routeName,
        lineColor: MMTS_COLOR,
        headsign,
        serviceMask,
        stopIdxs,
        arrOff,
        depOff,
        starts: [],
        tripIds: [],
        _trips: [],
        ...(shapeId ? { shapeId } : {}),
      };
      mmtsPatMap.set(key, pat);
      patterns.push(pat);
    }
    pat._trips.push([baseStart, tr.id]);
    mmtsTripCount++;
  }
  const mmtsPatternCount = mmtsPatMap.size;

  // -------------------------------------------------------------------------
  // 3. BUS (mode = 0) from tgsrtc.zip (September 2026 statewide TGSRTC GTFS)
  // -------------------------------------------------------------------------
  const busRawDir = resolveTgsrtcDir(RAW_ROOT);
  const busRoutesRows = parseCsv(path.join(busRawDir, 'routes.txt'));
  const busStopsRows = parseCsv(path.join(busRawDir, 'stops.txt'));
  const busTripsRows = parseCsv(path.join(busRawDir, 'trips.txt'));
  const busCalPath = path.join(busRawDir, 'calendar.txt');
  const busServiceMask = new Map();
  if (fs.existsSync(busCalPath)) {
    for (const c of parseCsv(busCalPath)) {
      const mask = [c.monday, c.tuesday, c.wednesday, c.thursday, c.friday, c.saturday, c.sunday]
        .map((v) => (v === '1' ? '1' : '0'))
        .join('');
      busServiceMask.set(c.service_id, mask);
    }
  }

  const busRouteName = new Map();
  for (const r of busRoutesRows) {
    busRouteName.set(r.route_id, r.route_short_name || r.route_long_name || r.route_id);
  }

  const busStopInfo = new Map(); // stop_id -> { id, name, lng, lat, inBox }
  for (const s of busStopsRows) {
    const lat = round(Number(s.stop_lat), 5);
    const lng = round(Number(s.stop_lon), 5);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const inBox =
      lat >= HYD_BBOX.minLat &&
      lat <= HYD_BBOX.maxLat &&
      lng >= HYD_BBOX.minLng &&
      lng <= HYD_BBOX.maxLng;
    busStopInfo.set(s.stop_id, { id: s.stop_id, name: s.stop_name.trim(), lng, lat, inBox });
  }

  const busTripMeta = new Map();
  for (const t of busTripsRows) {
    busTripMeta.set(t.trip_id, {
      routeId: t.route_id,
      serviceId: t.service_id,
      shortName: t.trip_short_name || '',
    });
  }

  // Fast streaming parse of statewide tgsrtc/stop_times.txt
  const busStopTimesByTrip = new Map();
  iterateCsvFast(path.join(busRawDir, 'stop_times.txt'), (cols, m) => {
    const tid = cols[m.trip_id];
    const sid = cols[m.stop_id];
    if (!busStopInfo.has(sid)) return;
    const seq = Number(cols[m.stop_sequence]);
    const arr = parseTimeSec(cols[m.arrival_time]);
    const dep = parseTimeSec(cols[m.departure_time]);
    let list = busStopTimesByTrip.get(tid);
    if (!list) {
      list = [];
      busStopTimesByTrip.set(tid, list);
    }
    list.push([seq, sid, arr, dep]);
  });

  // Only allocate unified stops[] indices for Hyderabad bus stops referenced by kept trips
  const busStopsList = [];
  function ensureBusStopIdx(sid) {
    const existing = stopIdxByModeId.get(`0:${sid}`);
    if (existing !== undefined) return existing;
    const info = busStopInfo.get(sid);
    const idx = stops.length;
    stops.push([info.id, 0, info.name, '', info.lng, info.lat]);
    stopIdxByModeId.set(`0:${sid}`, idx);
    busStopsList.push({ id: info.id, name: info.name, lng: info.lng, lat: info.lat, idx });
    return idx;
  }

  const busPatMap = new Map();
  let busTripsInBbox = 0;
  let busTripsDroppedHop = 0;
  let busTripsDroppedPair = 0;
  let busTripsDroppedMono = 0;
  let busTripCount = 0;
  const keptBusRouteIds = new Set();

  for (const [tid, rows] of busStopTimesByTrip) {
    if (rows.length < 2) continue;
    const meta = busTripMeta.get(tid);
    if (!meta) continue;

    // Sort by stop_sequence
    let ordered = true;
    for (let i = 1; i < rows.length; i++) {
      if (rows[i][0] < rows[i - 1][0]) {
        ordered = false;
        break;
      }
    }
    if (!ordered) rows.sort((a, b) => a[0] - b[0]);

    // Keep longest contiguous run of stops inside greater Hyderabad bbox
    let bestStart = -1;
    let bestLen = 0;
    let curStart = -1;
    let curLen = 0;
    for (let i = 0; i < rows.length; i++) {
      const info = busStopInfo.get(rows[i][1]);
      if (info && info.inBox) {
        if (curStart < 0) {
          curStart = i;
          curLen = 1;
        } else {
          curLen++;
        }
        if (curLen > bestLen) {
          bestStart = curStart;
          bestLen = curLen;
        }
      } else {
        curStart = -1;
        curLen = 0;
      }
    }
    if (bestLen < 2) continue;
    busTripsInBbox++;

    const sub = rows.slice(bestStart, bestStart + bestLen);
    const n = sub.length;

    // Validate monotonic times + consecutive hops (>500m faster than 70 km/h or <=0s)
    let badMono = false;
    let badHop = false;
    for (let i = 0; i < n; i++) {
      if (sub[i][3] < sub[i][2]) {
        badMono = true;
        break;
      }
      if (i > 0) {
        const dt = sub[i][2] - sub[i - 1][3];
        if (dt < 0) {
          badMono = true;
          break;
        }
        const s1 = busStopInfo.get(sub[i - 1][1]);
        const s2 = busStopInfo.get(sub[i][1]);
        const distM = haversineM(s1.lat, s1.lng, s2.lat, s2.lng);
        if (distM > 500 && (dt <= 0 || distM / dt > MAX_BUS_SPEED_MPS)) {
          badHop = true;
          break;
        }
      }
    }
    if (badMono) {
      busTripsDroppedMono++;
      continue;
    }
    if (badHop) {
      busTripsDroppedHop++;
      continue;
    }

    // Validate all sub-pairs (i < j) so no board->alight bus leg can exceed 70 km/h straight-line
    let badPair = false;
    for (let i = 0; i < n && !badPair; i++) {
      const s1 = busStopInfo.get(sub[i][1]);
      for (let j = i + 1; j < n; j++) {
        const s2 = busStopInfo.get(sub[j][1]);
        const distM = haversineM(s1.lat, s1.lng, s2.lat, s2.lng);
        const dt = sub[j][2] - sub[i][3];
        if (distM > 500 && (dt <= 0 || distM / dt > MAX_BUS_SPEED_MPS)) {
          badPair = true;
          break;
        }
      }
    }
    if (badPair) {
      busTripsDroppedPair++;
      continue;
    }

    const baseStart = sub[0][3];
    const stopIdxs = new Array(n);
    const arrOff = new Array(n);
    const depOff = new Array(n);
    for (let i = 0; i < n; i++) {
      stopIdxs[i] = ensureBusStopIdx(sub[i][1]);
      arrOff[i] = sub[i][2] - baseStart;
      depOff[i] = sub[i][3] - baseStart;
    }

    const serviceMask = busServiceMask.get(meta.serviceId) || '1111111';
    const rId = meta.routeId;
    const key = `${rId}|${serviceMask}|${stopIdxs.join(',')}|${arrOff.join(',')}|${depOff.join(',')}`;
    let pat = busPatMap.get(key);
    if (!pat) {
      const rName = busRouteName.get(rId) || rId;
      const headsign = stops[stopIdxs[n - 1]][2];
      pat = {
        mode: 0,
        routeId: rId,
        routeName: rName,
        lineColor: BUS_COLOR,
        headsign,
        serviceMask,
        stopIdxs,
        arrOff,
        depOff,
        starts: [],
        tripIds: [],
        _trips: [],
      };
      busPatMap.set(key, pat);
      patterns.push(pat);
    }
    pat._trips.push([baseStart, tid]);
    keptBusRouteIds.add(rId);
    busTripCount++;
  }
  const busStopCount = busStopsList.length;
  const busPatternCount = busPatMap.size;
  const busTripsDroppedTotal = busTripsDroppedMono + busTripsDroppedHop + busTripsDroppedPair;
  console.log(
    `Bus trips in Hyderabad bbox: ${busTripsInBbox}, dropped impossible (>70 km/h or <=0s on >500m hop): ${busTripsDroppedTotal} (mono=${busTripsDroppedMono}, hop=${busTripsDroppedHop}, subleg=${busTripsDroppedPair}), kept: ${busTripCount} (${keptBusRouteIds.size} routes)`
  );

  // Sort every pattern's trips ascending by startSec and split into starts[] + tripIds[]
  for (const pat of patterns) {
    pat._trips.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    pat.starts = pat._trips.map((t) => t[0]);
    pat.tripIds = pat._trips.map((t) => t[1]);
    delete pat._trips;
  }

  // -------------------------------------------------------------------------
  // 4. PRECOMPUTED WALKING TRANSFERS via 0.006° spatial grid
  // -------------------------------------------------------------------------
  const grid = new Map();
  for (let i = 0; i < stops.length; i++) {
    const lng = stops[i][4];
    const lat = stops[i][5];
    const cx = Math.floor(lng / GRID_CELL_DEG);
    const cy = Math.floor(lat / GRID_CELL_DEG);
    const k = `${cx},${cy}`;
    let bucket = grid.get(k);
    if (!bucket) {
      bucket = [];
      grid.set(k, bucket);
    }
    bucket.push(i);
  }

  // Explicit metro transfer overrides (parent stations share idx; distinct pairs use 240s if listed)
  const explicitTransfers = new Map();
  for (const tr of metroTransfersRows) {
    const fParent = metroParentOf.get(tr.from_stop_id) || tr.from_stop_id;
    const tParent = metroParentOf.get(tr.to_stop_id) || tr.to_stop_id;
    const fi = stopIdxByModeId.get(`1:${fParent}`);
    const ti = stopIdxByModeId.get(`1:${tParent}`);
    if (fi !== undefined && ti !== undefined && fi !== ti) {
      explicitTransfers.set(`${fi},${ti}`, Number(tr.min_transfer_time || 240));
    }
  }

  const transfers = new Array(stops.length);
  let transferEdgeCount = 0;

  for (let i = 0; i < stops.length; i++) {
    const modeA = stops[i][1];
    const lngA = stops[i][4];
    const latA = stops[i][5];
    const cx = Math.floor(lngA / GRID_CELL_DEG);
    const cy = Math.floor(latA / GRID_CELL_DEG);

    const busCandidates = [];
    const railCandidates = [];

    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = grid.get(`${cx + dx},${cy + dy}`);
        if (!bucket) continue;
        for (const j of bucket) {
          if (i === j) continue;
          const modeB = stops[j][1];
          const maxD = modeA === 0 && modeB === 0 ? 400 : 550;
          const distM = haversineM(latA, lngA, stops[j][5], stops[j][4]);
          if (distM > maxD) continue;

          // Walk time: distM * 1.25 detour / 1.25 m/s = distM * 1.0 s/m
          const rawWalkSec = Math.round(distM);
          const distInt = Math.round(distM);

          const explicit = explicitTransfers.get(`${i},${j}`);
          let totalSec;
          if (explicit !== undefined) {
            totalSec = explicit;
          } else if (modeA === 0 && modeB === 0) {
            totalSec = rawWalkSec + 60; // min +60s buffer for Bus <-> Bus
          } else if (modeA === 1 && modeB === 1) {
            totalSec = Math.max(240, rawWalkSec + 150); // Metro <-> Metro walking link
          } else {
            totalSec = rawWalkSec + 150; // Metro/MMTS <-> Bus or Metro <-> MMTS
          }

          if (modeB === 0) {
            busCandidates.push([j, totalSec, distInt]);
          } else {
            railCandidates.push([j, totalSec, distInt]);
          }
        }
      }
    }

    busCandidates.sort((a, b) => a[1] - b[1] || a[2] - b[2]);
    railCandidates.sort((a, b) => a[1] - b[1] || a[2] - b[2]);

    const keepBus = modeA === 0 ? 6 : 10;
    const picked = [];
    // Keep top bus neighbors (if bus->bus, prefer distinct names if many share same name, still keep nearest)
    if (modeA === 0) {
      const seenNames = new Set();
      const deferred = [];
      for (const c of busCandidates) {
        if (picked.length >= keepBus) break;
        const nm = normalizeName(stops[c[0]][2]);
        if (!seenNames.has(nm)) {
          seenNames.add(nm);
          picked.push(c);
        } else {
          deferred.push(c);
        }
      }
      for (const c of deferred) {
        if (picked.length >= keepBus) break;
        picked.push(c);
      }
    } else {
      for (let k = 0; k < Math.min(keepBus, busCandidates.length); k++) {
        picked.push(busCandidates[k]);
      }
    }

    // Always keep up to 10 nearest rail neighbors
    for (let k = 0; k < Math.min(10, railCandidates.length); k++) {
      picked.push(railCandidates[k]);
    }

    picked.sort((a, b) => a[1] - b[1] || a[2] - b[2]);
    const flat = [];
    for (const [toIdx, walkSec, walkDistM] of picked) {
      flat.push(toIdx, walkSec, walkDistM);
      transferEdgeCount++;
    }
    transfers[i] = flat;
  }

  // -------------------------------------------------------------------------
  // 5. Write data/routing.json.gz
  // -------------------------------------------------------------------------
  const dataset = {
    version: '2026-12',
    stops,
    transfers,
    patterns,
    metroFares,
  };
  const rawJson = JSON.stringify(dataset);
  const rawBytes = Buffer.byteLength(rawJson, 'utf8');
  const gzBuf = zlib.gzipSync(rawJson, { level: 9 });
  fs.writeFileSync(ROUTING_OUT, gzBuf);

  // -------------------------------------------------------------------------
  // 6. Build data/places.json (PlaceResult[]) with unified Metro+MMTS hubs
  // -------------------------------------------------------------------------
  const SHARED_RAIL_HUBS = [
    {
      metroId: 'hitec_city',
      mmtsId: 'HTCY',
      nameTe: 'హైటెక్ సిటీ',
      extraAliases: ['హైటెక్ సిటి', 'hitec', 'hitech', 'hitec city', 'hitech city', 'hi tech city', 'hi-tech city', 'cyberabad'],
      mmtsName: 'HITEC City MMTS',
      mmtsAliases: ['htcy', 'hitec city mmts', 'hitech city mmts', 'hitex'],
    },
    {
      metroId: 'begumpet',
      mmtsId: 'BMT',
      nameTe: 'బేగంపేట',
      extraAliases: ['begumpet', 'bmt', 'old airport', 'greenlands'],
      mmtsName: 'Begumpet MMTS',
      mmtsAliases: ['bmt', 'begumpet mmts'],
    },
    {
      metroId: 'bharat_nagar',
      mmtsId: 'BTNR',
      nameTe: 'భరత్‌నగర్',
      extraAliases: ['bharat nagar', 'bharatnagar', 'btnr'],
      mmtsName: 'Bharat Nagar MMTS',
      mmtsAliases: ['btnr', 'bharat nagar mmts', 'bharatnagar mmts'],
    },
    {
      metroId: 'khairatabad',
      mmtsId: 'KQD',
      nameTe: 'ఖైరతాబాద్',
      extraAliases: ['khairatabad', 'kqd'],
      mmtsName: 'Khairatabad MMTS',
      mmtsAliases: ['kqd', 'khairatabad mmts'],
    },
    {
      metroId: 'lakdi_ka_pul',
      mmtsId: 'LKPL',
      nameTe: 'లక్డీకాపూల్',
      extraAliases: ['lakdi ka pul', 'lakdikapul', 'lkpl'],
      mmtsName: 'Lakdi-ka-pul MMTS',
      mmtsAliases: ['lkpl', 'lakdikapul mmts', 'lakdi ka pul mmts'],
    },
    {
      metroId: 'malakpet',
      mmtsId: 'MXT',
      nameTe: 'మలక్‌పేట్',
      extraAliases: ['malakpet', 'mxt'],
      mmtsName: 'Malakpet MMTS',
      mmtsAliases: ['mxt', 'malakpet mmts'],
    },
    {
      metroId: 'nampally',
      mmtsId: 'HYB',
      nameTe: 'నాంపల్లి',
      extraAliases: ['nampally', 'hyderabad deccan', 'hyderabad', 'hyb', 'exhibition grounds', 'numaish'],
      mmtsName: 'Hyderabad Deccan (Nampally) MMTS',
      mmtsAliases: ['hyb', 'hyderabad deccan', 'nampally mmts', 'hyderabad mmts'],
    },
  ];
  const hubByMetroId = new Map(SHARED_RAIL_HUBS.map((h) => [h.metroId, h]));
  const hubByMmtsId = new Map(SHARED_RAIL_HUBS.map((h) => [h.mmtsId, h]));
  const mmtsIdxById = new Map(mmtsStations.map((st) => [st.id, st.idx]));
  const secEastIdx = stopIdxByModeId.get('1:secunderabad_east');
  const secWestIdx = stopIdxByModeId.get('1:secunderabad_west');
  const secMmtsIdx = mmtsIdxById.get('SC');
  const secAllStopIdxs = [secEastIdx, secWestIdx, secMmtsIdx].filter((x) => x !== undefined);

  const places = [];
  const seenPlaceIds = new Set();

  // 6a. 57 Metro stations (with paired MMTS stopIndices on shared-name hubs)
  for (const st of metroStations.values()) {
    const hub = hubByMetroId.get(st.id);
    const lineList = [...st.lines].sort().map((l) => METRO_LINE_NAME[l] || l).join(' · ');
    const baseAliases = METRO_ALIASES[st.id] ? [...METRO_ALIASES[st.id]] : [];
    if (hub) baseAliases.push(...hub.extraAliases);
    if (st.id === 'secunderabad_east' || st.id === 'secunderabad_west') {
      baseAliases.push('secunderabad metro');
    }
    const aliases = baseAliases.length > 0 ? [...new Set(baseAliases)] : undefined;
    const stopIndices = [st.idx];
    if (hub) {
      const mIdx = mmtsIdxById.get(hub.mmtsId);
      if (mIdx !== undefined && !stopIndices.includes(mIdx)) stopIndices.push(mIdx);
    } else if (st.id === 'secunderabad_east' || st.id === 'secunderabad_west') {
      for (const sIdx of secAllStopIdxs) {
        if (!stopIndices.includes(sIdx)) stopIndices.push(sIdx);
      }
    }
    const sub = hub
      ? `${lineList ? `${lineList} · ` : ''}Metro & MMTS`
      : lineList
        ? `${lineList} · Metro station`
        : 'Metro station';
    const item = {
      id: `metro:${st.id}`,
      name: st.name,
      ...(hub ? { nameTe: hub.nameTe } : st.nameTe ? { nameTe: st.nameTe } : {}),
      kind: 'metro',
      lng: st.lng,
      lat: st.lat,
      sub,
      ...(aliases ? { aliases } : {}),
      stopIndices,
    };
    places.push(item);
    seenPlaceIds.add(item.id);
  }

  // 6b. 54 MMTS stations
  for (const st of mmtsStations) {
    const hub = hubByMmtsId.get(st.id);
    const codeLower = st.id.toLowerCase();
    const isSecunderabad = st.id === 'SC';
    const name = hub ? hub.mmtsName : isSecunderabad ? 'Secunderabad MMTS' : st.name;
    const baseAliases = hub
      ? [...hub.mmtsAliases]
      : isSecunderabad
        ? ['sc', 'secunderabad mmts', 'secunderabad junction']
        : MMTS_ALIASES[st.id]
          ? [...MMTS_ALIASES[st.id]]
          : [codeLower];
    if (!baseAliases.includes(codeLower)) baseAliases.push(codeLower);
    const stopIndices = isSecunderabad ? [...secAllStopIdxs] : [st.idx];
    const item = {
      id: `mmts:${st.id}`,
      name,
      ...(st.nameTe ? { nameTe: st.nameTe } : {}),
      kind: 'mmts',
      lng: st.lng,
      lat: st.lat,
      sub: `${st.id} · MMTS station`,
      aliases: [...new Set(baseAliases)],
      stopIndices,
    };
    places.push(item);
    seenPlaceIds.add(item.id);
  }

  // 6c. Curated landmarks & areas
  for (const cp of CURATED_PLACES) {
    if (seenPlaceIds.has(cp.id)) continue;
    const extraStops = cp.id === 'area:secunderabad_area' && secAllStopIdxs.length > 0 ? secAllStopIdxs : undefined;
    places.push({
      id: cp.id,
      name: cp.name,
      nameTe: cp.nameTe,
      kind: cp.kind,
      lng: round(cp.lng, 5),
      lat: round(cp.lat, 5),
      sub: cp.sub,
      ...(cp.aliases && cp.aliases.length > 0 ? { aliases: [...new Set(cp.aliases)] } : {}),
      ...(extraStops ? { stopIndices: extraStops } : {}),
    });
    seenPlaceIds.add(cp.id);
  }

  // 6d. Deduplicated bus stops grouped by normalized stop_name
  const busGroups = new Map();
  for (const bs of busStopsList) {
    const norm = normalizeName(bs.name);
    if (!norm) continue;
    let g = busGroups.get(norm);
    if (!g) {
      g = { norm, name: bs.name, sumLng: 0, sumLat: 0, count: 0, stopIndices: [] };
      busGroups.set(norm, g);
    }
    g.sumLng += bs.lng;
    g.sumLat += bs.lat;
    g.count++;
    g.stopIndices.push(bs.idx);
  }
  let busPlaceCount = 0;
  for (const g of busGroups.values()) {
    const slug = g.norm.replace(/\s+/g, '_').slice(0, 64);
    const id = `bus:${slug}`;
    if (seenPlaceIds.has(id)) continue;
    places.push({
      id,
      name: g.name,
      kind: 'bus',
      lng: round(g.sumLng / g.count, 5),
      lat: round(g.sumLat / g.count, 5),
      sub: g.count > 1 ? `Bus stop (${g.count} platforms)` : 'Bus stop',
      stopIndices: g.stopIndices,
    });
    seenPlaceIds.add(id);
    busPlaceCount++;
  }

  const placesJson = JSON.stringify(places);
  fs.writeFileSync(PLACES_OUT, placesJson);
  const placesBytes = Buffer.byteLength(placesJson, 'utf8');

  // -------------------------------------------------------------------------
  // 7. Verification & Summary Report
  // -------------------------------------------------------------------------
  const ameerpetToMiyapur = metroFares.ameerpet?.miyapur;
  const miyapurToLbNagar = metroFares.miyapur?.lb_nagar;
  const hasCharminar = places.some((p) => p.name.toLowerCase() === 'charminar');
  const hasHitecCity = places.some((p) => p.name.toLowerCase().includes('hitec city'));

  const elapsedMs = Date.now() - t0;
  console.log(`Done in ${elapsedMs}ms`);
  console.log('--- Output sizes ---');
  console.log(`data/routing.json.gz : ${rawBytes.toLocaleString()} B raw (${(rawBytes / 1048576).toFixed(2)} MB) -> ${gzBuf.length.toLocaleString()} B gz (${(gzBuf.length / 1048576).toFixed(2)} MB)`);
  console.log(`data/places.json     : ${placesBytes.toLocaleString()} B (${(placesBytes / 1024).toFixed(1)} KB)`);
  console.log('--- Stops ---');
  console.log({ bus: busStopCount, metro: metroStopCount, mmts: mmtsStopCount, total: stops.length });
  console.log('--- Patterns & Trips ---');
  console.log({
    metro: { patterns: metroPatternCount, trips: metroTripCount, freqExpanded: metroFreqExpandedTrips },
    mmts: { patterns: mmtsPatternCount, trips: mmtsTripCount },
    bus: { patterns: busPatternCount, trips: busTripCount },
    totalPatterns: patterns.length,
    totalTrips: metroTripCount + mmtsTripCount + busTripCount,
  });
  console.log('--- Graph & Fares ---');
  console.log({ transferEdges: transferEdgeCount, metroFarePairs: farePairCount });
  console.log('--- Places ---');
  console.log({
    metro: metroStations.size,
    mmts: mmtsStations.length,
    curated: CURATED_PLACES.length,
    busGrouped: busPlaceCount,
    totalPlaces: places.length,
  });
  console.log('--- Sanity Checks ---');
  console.log({
    'ameerpet -> miyapur INR': ameerpetToMiyapur,
    'miyapur -> lb_nagar INR': miyapurToLbNagar,
    hasCharminar,
    hasHitecCity,
  });

  if (ameerpetToMiyapur !== 47) {
    throw new Error(`Expected ameerpet -> miyapur fare to be 47, got ${ameerpetToMiyapur}`);
  }
  if (!miyapurToLbNagar) {
    throw new Error(`Missing miyapur -> lb_nagar fare`);
  }
  if (!hasCharminar || !hasHitecCity) {
    throw new Error(`Missing Charminar or HITEC City in places.json`);
  }
}

buildAll();
