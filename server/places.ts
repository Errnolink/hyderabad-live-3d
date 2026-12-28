import fs from 'node:fs';
import path from 'node:path';
import type { PlaceKind, PlaceResult } from '../src/sim/routingTypes';

interface IndexedPlace {
  place: PlaceResult;
  nameNorm: string;
  nameCompact: string;
  nameStripped: string;
  nameTokens: string[];
  nameTeNorm: string;
  nameTeCompact: string;
  aliasesNorm: string[];
  aliasesCompact: string[];
  aliasTokens: string[];
  kindBoost: number;
}

const KIND_BOOST: Record<PlaceKind, number> = {
  metro: 14,
  mmts: 12,
  landmark: 11,
  area: 10,
  bus: 0,
  pin: 0,
  location: 0,
};

const STOP_SUFFIX_RE = /\b(metro\s*station|mmts\s*station|railway\s*station|bus\s*station|bus\s*stop|bus\s*depot|station|stop|terminal|junction)\b/g;

function stripZeroWidth(input: string): string {
  return input.replace(/[\u200b\u200c\u200d\ufeff]/g, '');
}

function normalizeText(input: string): string {
  return stripZeroWidth(input)
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Canonical Telugu comparison helper (unifies minor short/long vowel spellings like సిటి vs సిటీ) */
function foldTeluguVowels(norm: string): string {
  return norm.replace(/ీ/g, 'ి').replace(/ూ/g, 'ు').replace(/ే/g, 'ె').replace(/ో/g, 'ొ');
}

function compactText(norm: string): string {
  return norm.replace(/\s+/g, '');
}

function stripGenericSuffixes(norm: string): string {
  return norm.replace(STOP_SUFFIX_RE, ' ').replace(/\s+/g, ' ').trim();
}

function editDistanceAtMost(a: string, b: string, maxDist: number): number {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > maxDist) return maxDist + 1;
  if (a === b) return 0;

  let prev = new Array<number>(lenB + 1);
  let curr = new Array<number>(lenB + 1);
  for (let j = 0; j <= lenB; j++) prev[j] = j;

  for (let i = 1; i <= lenA; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lenB; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[lenB];
}

function resolvePlacesFilePath(): string {
  const candidates = [
    path.resolve(__dirname, '..', 'data', 'places.json'),
    path.resolve(process.cwd(), 'data', 'places.json'),
    path.resolve(__dirname, '..', '..', 'data', 'places.json'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

export class PlacesService {
  private readonly explicitPath?: string;
  private loaded = false;
  private indexed: IndexedPlace[] = [];
  private byId = new Map<string, PlaceResult>();

  constructor(placesJsonPath?: string) {
    this.explicitPath = placesJsonPath;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    const filePath = this.explicitPath ?? resolvePlacesFilePath();
    const raw = fs.readFileSync(filePath, 'utf8');
    const items = JSON.parse(raw) as PlaceResult[];

    this.indexed = [];
    this.byId.clear();

    for (const place of items) {
      if (!place || !place.id || !place.name) continue;
      this.byId.set(place.id, place);

      const nameNorm = normalizeText(place.name);
      const nameCompact = compactText(nameNorm);
      const nameStripped = stripGenericSuffixes(nameNorm);
      const nameTokens = nameNorm ? nameNorm.split(' ') : [];

      const nameTeNorm = place.nameTe ? normalizeText(place.nameTe) : '';
      const nameTeCompact = compactText(nameTeNorm);

      const aliasesNorm: string[] = [];
      const aliasesCompact: string[] = [];
      const aliasTokenSet = new Set<string>();
      if (Array.isArray(place.aliases)) {
        for (const alias of place.aliases) {
          const an = normalizeText(alias);
          if (!an) continue;
          aliasesNorm.push(an);
          aliasesCompact.push(compactText(an));
          for (const tok of an.split(' ')) {
            if (tok) aliasTokenSet.add(tok);
          }
        }
      }

      this.indexed.push({
        place,
        nameNorm,
        nameCompact,
        nameStripped,
        nameTokens,
        nameTeNorm,
        nameTeCompact,
        aliasesNorm,
        aliasesCompact,
        aliasTokens: Array.from(aliasTokenSet),
        kindBoost: KIND_BOOST[place.kind] ?? 0,
      });
    }

    this.loaded = true;
  }

  getCount(): number {
    this.ensureLoaded();
    return this.indexed.length;
  }

  findById(id: string): PlaceResult | null {
    this.ensureLoaded();
    return this.byId.get(id) ?? null;
  }

  private scoreEntry(
    entry: IndexedPlace,
    qNorm: string,
    qCompact: string,
    qStripped: string,
    qTokens: string[],
    qTeFold: string,
  ): number {
    let base = 0;

    // 1. Exact matches (English or Telugu)
    if (entry.nameNorm === qNorm || (entry.nameTeNorm && entry.nameTeNorm === qNorm)) {
      base = 1000;
    } else if (entry.nameCompact === qCompact || (entry.nameTeCompact && entry.nameTeCompact === qCompact)) {
      base = 990;
    } else if (
      entry.nameTeNorm &&
      qTeFold &&
      foldTeluguVowels(entry.nameTeNorm) === qTeFold
    ) {
      // Handle minor short/long vowel spelling variants in Telugu (e.g. హైటెక్ సిటి vs సిటీ)
      base = 992;
    } else if (qStripped && (entry.nameStripped === qStripped || entry.nameNorm === qStripped)) {
      base = 945;
    } else {
      // 2. Exact alias match — let rail/landmark aliases like "mgbs", "lpi", "jbs" beat generic bus stops
      for (let i = 0; i < entry.aliasesNorm.length; i++) {
        if (entry.aliasesNorm[i] === qNorm || entry.aliasesCompact[i] === qCompact) {
          base = entry.kindBoost > 0 ? 992 : 965;
          break;
        }
      }
      if (base === 0 && qStripped && qStripped !== qNorm) {
        for (let i = 0; i < entry.aliasesNorm.length; i++) {
          if (entry.aliasesNorm[i] === qStripped) {
            base = 930;
            break;
          }
        }
      }
    }

    // 3. Prefix matches
    if (base === 0) {
      if (
        entry.nameNorm.startsWith(qNorm) ||
        (entry.nameTeNorm && entry.nameTeNorm.startsWith(qNorm)) ||
        (qCompact.length >= 2 &&
          (entry.nameCompact.startsWith(qCompact) ||
            (entry.nameTeCompact && entry.nameTeCompact.startsWith(qCompact))))
      ) {
        base = 820;
      } else if (
        qStripped.length >= 2 &&
        (entry.nameNorm.startsWith(qStripped) || entry.nameStripped.startsWith(qStripped))
      ) {
        base = 795;
      } else {
        for (let i = 0; i < entry.aliasesNorm.length; i++) {
          if (
            entry.aliasesNorm[i].startsWith(qNorm) ||
            (qCompact.length >= 2 && entry.aliasesCompact[i].startsWith(qCompact))
          ) {
            base = 775;
            break;
          }
        }
      }
    }

    // 4. Word-boundary prefix match
    if (base === 0) {
      const hasWordPrefix =
        entry.nameTokens.some((tok) => tok.startsWith(qNorm)) ||
        entry.aliasTokens.some((tok) => tok.startsWith(qNorm));
      if (hasWordPrefix) {
        base = 700;
      }
    }

    // 5. Substring matches
    if (base === 0) {
      if (
        entry.nameNorm.includes(qNorm) ||
        (entry.nameTeNorm && entry.nameTeNorm.includes(qNorm))
      ) {
        base = 570;
      } else if (
        qCompact.length >= 3 &&
        (entry.nameCompact.includes(qCompact) ||
          (entry.nameTeCompact && entry.nameTeCompact.includes(qCompact)))
      ) {
        base = 545;
      } else {
        for (let i = 0; i < entry.aliasesNorm.length; i++) {
          if (
            entry.aliasesNorm[i].includes(qNorm) ||
            (qCompact.length >= 3 && entry.aliasesCompact[i].includes(qCompact))
          ) {
            base = 520;
            break;
          }
        }
      }
    }

    // 6. Multi-token match (all query tokens present in name or aliases)
    if (base === 0 && qTokens.length >= 2) {
      const strippedTokens = qStripped ? qStripped.split(' ') : qTokens;
      const tokensToCheck = strippedTokens.length > 0 ? strippedTokens : qTokens;
      let allMatched = true;
      let prefixHits = 0;
      for (const qt of tokensToCheck) {
        if (!qt) continue;
        let hit = false;
        for (const nt of entry.nameTokens) {
          if (nt === qt || nt.startsWith(qt)) {
            hit = true;
            if (nt === qt) prefixHits++;
            break;
          }
        }
        if (!hit) {
          for (const at of entry.aliasTokens) {
            if (at === qt || at.startsWith(qt)) {
              hit = true;
              break;
            }
          }
        }
        if (!hit && !entry.nameTeNorm.includes(qt)) {
          allMatched = false;
          break;
        }
      }
      if (allMatched) {
        base = 470 + Math.min(30, prefixHits * 10);
      }
    }

    if (base === 0) return 0;

    // Gentle kind boost (metro/mmts/landmark rank above generic bus stop on ties)
    // and slight preference for shorter canonical names.
    const lengthPenalty = Math.min(8, Math.max(0, entry.nameNorm.length - qNorm.length) * 0.2);
    return base + entry.kindBoost - lengthPenalty;
  }

  private scoreFuzzy(entry: IndexedPlace, qCompact: string): number {
    if (qCompact.length < 4) return 0;
    const maxDist = qCompact.length >= 8 ? 2 : 1;

    let bestDist = editDistanceAtMost(entry.nameCompact, qCompact, maxDist);
    if (bestDist > maxDist && entry.nameTeCompact) {
      bestDist = Math.min(bestDist, editDistanceAtMost(entry.nameTeCompact, qCompact, maxDist));
    }
    if (bestDist > maxDist) {
      for (const ac of entry.aliasesCompact) {
        if (ac.length < 4) continue;
        const d = editDistanceAtMost(ac, qCompact, maxDist);
        if (d < bestDist) bestDist = d;
        if (bestDist === 1) break;
      }
    }
    if (bestDist <= maxDist) {
      return 390 - bestDist * 45 + entry.kindBoost;
    }
    return 0;
  }

  search(query: string, limit = 8): PlaceResult[] {
    this.ensureLoaded();
    const maxResults = Math.max(1, Math.min(50, Math.floor(limit)));
    const qNorm = normalizeText(query);
    if (!qNorm) return [];

    const qCompact = compactText(qNorm);
    const qStripped = stripGenericSuffixes(qNorm);
    const qTokens = qNorm.split(' ');
    const qTeFold = /[\u0c00-\u0c7f]/.test(qNorm) ? foldTeluguVowels(qNorm) : '';

    const scored: Array<{ entry: IndexedPlace; score: number }> = [];

    for (let i = 0; i < this.indexed.length; i++) {
      const entry = this.indexed[i];
      const score = this.scoreEntry(entry, qNorm, qCompact, qStripped, qTokens, qTeFold);
      if (score > 0) {
        scored.push({ entry, score });
      }
    }

    // Only run fuzzy fallback when direct matching found too few hits
    if (scored.length < 3 && qCompact.length >= 4) {
      const seenIds = new Set(scored.map((s) => s.entry.place.id));
      for (let i = 0; i < this.indexed.length; i++) {
        const entry = this.indexed[i];
        if (seenIds.has(entry.place.id)) continue;
        const score = this.scoreFuzzy(entry, qCompact);
        if (score > 0) {
          scored.push({ entry, score });
        }
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.entry.place.name.length - b.entry.place.name.length;
    });

    const out: PlaceResult[] = [];
    const seenKeys = new Set<string>();
    for (const item of scored) {
      const key = `${item.entry.place.kind}:${item.entry.nameNorm}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      out.push(item.entry.place);
      if (out.length >= maxResults) break;
    }

    return out;
  }

  resolveBest(query: string): PlaceResult | null {
    this.ensureLoaded();
    const qNorm = normalizeText(query);
    if (!qNorm) return null;

    const qCompact = compactText(qNorm);
    const qStripped = stripGenericSuffixes(qNorm);
    const qTokens = qNorm.split(' ');
    const qTeFold = /[\u0c00-\u0c7f]/.test(qNorm) ? foldTeluguVowels(qNorm) : '';

    let bestEntry: IndexedPlace | null = null;
    let bestScore = 0;

    for (let i = 0; i < this.indexed.length; i++) {
      const entry = this.indexed[i];
      const score = this.scoreEntry(entry, qNorm, qCompact, qStripped, qTokens, qTeFold);
      if (score > bestScore) {
        bestScore = score;
        bestEntry = entry;
      }
    }

    if (bestEntry && bestScore >= 460) {
      return bestEntry.place;
    }

    // Fallback fuzzy check with confident threshold
    if (qCompact.length >= 5) {
      let fuzzyBest: IndexedPlace | null = null;
      let fuzzyScore = 0;
      for (let i = 0; i < this.indexed.length; i++) {
        const entry = this.indexed[i];
        const score = this.scoreFuzzy(entry, qCompact);
        if (score > fuzzyScore) {
          fuzzyScore = score;
          fuzzyBest = entry;
        }
      }
      if (fuzzyBest && fuzzyScore >= 340) {
        return fuzzyBest.place;
      }
    }

    return null;
  }
}
