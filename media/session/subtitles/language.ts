/** Intl.DisplayNames does not know the ISO 639-2 bibliographic codes. */
const ISO3: Readonly<Record<string, string>> = {
  eng: 'en',
  ger: 'de',
  deu: 'de',
  fre: 'fr',
  fra: 'fr',
  spa: 'es',
  ita: 'it',
  por: 'pt',
  rus: 'ru',
  jpn: 'ja',
  chi: 'zh',
  zho: 'zh',
  kor: 'ko',
  dut: 'nl',
  nld: 'nl',
  swe: 'sv',
  nor: 'no',
  nob: 'nb',
  dan: 'da',
  fin: 'fi',
  pol: 'pl',
  cze: 'cs',
  ces: 'cs',
  hun: 'hu',
  tur: 'tr',
  ara: 'ar',
  heb: 'he',
  gre: 'el',
  ell: 'el',
  hin: 'hi',
  tha: 'th',
  vie: 'vi',
  ukr: 'uk',
  rum: 'ro',
  ron: 'ro',
  ind: 'id',
  may: 'ms',
  msa: 'ms',
  bul: 'bg',
  hrv: 'hr',
  srp: 'sr',
  slv: 'sl',
  slo: 'sk',
  slk: 'sk',
  est: 'et',
  lav: 'lv',
  lit: 'lt',
  per: 'fa',
  fas: 'fa',
  cat: 'ca',
  glg: 'gl',
  baq: 'eu',
  eus: 'eu',
  ice: 'is',
  isl: 'is',
  fil: 'fil',
  tam: 'ta',
  tel: 'te',
  ben: 'bn',
  urd: 'ur',
};

const short = (code: string): string => ISO3[code.toLowerCase()] ?? code.toLowerCase();

const namers = new Map<string, Intl.DisplayNames | null>();
function namer(uiLocale: string): Intl.DisplayNames | null {
  let n = namers.get(uiLocale);
  if (n === undefined) {
    try {
      n = new Intl.DisplayNames([uiLocale || 'en'], { type: 'language' });
    } catch {
      n = null;
    }
    namers.set(uiLocale, n);
  }
  return n;
}

export function languageName(code: string | null | undefined, uiLocale: string): string {
  if (!code || code === 'und') return '';
  const c = short(code);
  try {
    const name = namer(uiLocale)?.of(c);
    return name && name.toLowerCase() !== c ? name.charAt(0).toUpperCase() + name.slice(1) : code;
  } catch {
    return code;
  }
}

/** The bar's badge for a track language: "EN" for eng / en / en-US; empty when unknown. */
export function languageBadge(code: string | null | undefined): string {
  if (!code || code === 'und') return '';
  return (short(code).split(/[-_]/)[0] ?? '').toUpperCase();
}

export function matchesUiLanguage(code: string | null | undefined, uiLocale: string): boolean {
  if (!code) return false;
  return short(code).slice(0, 2) === (uiLocale || 'en').slice(0, 2).toLowerCase();
}

const CHANNELS: Readonly<Record<number, string>> = { 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' };

export const channelLabel = (n: number | null | undefined): string => (n && n > 0 ? (CHANNELS[n] ?? `${n} ch`) : '');
