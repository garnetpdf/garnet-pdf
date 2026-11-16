// Font names, without any engine code: the edit box in the window uses these too.

export function normaliseFontName(name: string): {
  family: string;
  bold: boolean;
  italic: boolean;
} {
  const stripped = name.replace(/^[A-Z]{6}\+/, '').replace(/,/g, '-');
  const bold = /bold|black|semibold|demi/i.test(stripped),
    italic = /italic|oblique/i.test(stripped);
  let family = stripped
    .replace(
      /[- ]?(?:bolditalic|boldoblique|semibold|demibold|bold|regular|roman|italic|oblique|black|medium)(?:MT)?$/i,
      '',
    )
    .replace(/(?:PS)?MT$/i, '')
    .replace(/PS$/i, '');
  const aliases: Record<string, string> = {
    timesnewroman: 'Times New Roman',
    // "Roman" at the end of a name is read as a style word (Times-Roman), so it is gone by now
    timesnew: 'Times New Roman',
    arial: 'Arial',
    couriernew: 'Courier New',
    liberationsans: 'Liberation Sans',
    liberationserif: 'Liberation Serif',
    liberationmono: 'Liberation Mono',
    notonaskharabic: 'Noto Naskh Arabic',
    notosansarabic: 'Noto Sans Arabic',
  };
  family = aliases[family.replace(/[\s-]/g, '').toLowerCase()] ?? family;
  return { family: family || 'Carlito', bold, italic };
}
export function fallbackFamily(name: string, text: string): string {
  if (/\p{Script=Arabic}/u.test(text)) return 'Noto Naskh Arabic';
  if (/calibri|carlito/i.test(name)) return 'Carlito';
  if (/cambria|caladea/i.test(name)) return 'Caladea';
  if (/times|serif/i.test(name) && !/sans/i.test(name)) return 'Liberation Serif';
  if (/courier|mono/i.test(name)) return 'Liberation Mono';
  return 'Liberation Sans';
}
/**
 * One spelling for a font family, however it is written: a document names its font "NotoSans" or
 * "Segoe-UI", the computer calls it "Noto Sans" or "Segoe UI". Compared letter for letter, a font that was
 * on the computer was not found, and the text got a substitute.
 */
export function familyKey(name: string): string {
  return normaliseFontName(name)
    .family.toLowerCase()
    .replace(/[\s_-]+/g, '');
}
/**
 * Words of font names that have a capital letter inside them and are still one word: "DejaVu Sans" is not
 * "Deja Vu Sans". Longer names first, so that NSimSun is not read as N and SimSun.
 */
const oneWord =
  /(DejaVu|TeX|NSimSun|SimSun|SimHei|KaiTi|FangSong|YaHei|JhengHei|PMingLiU|MingLiU|WenQuanYi)(?![a-z])/;
/**
 * A font name as people say it: "Noto Sans" for NotoSans, "Times New Roman" for TimesNewRomanPSMT, "IBM Plex
 * Sans" for IBMPlexSans, "DejaVu Sans" for DejaVuSans. Nothing for a name that is only a code inside the file
 * (F1, T3, CIDFont+F2), which means nothing to a reader.
 */
export function spokenFamily(name: string): string | undefined {
  const family = normaliseFontName(name).family;
  if (
    family.length < 3 ||
    /^(?:[A-Za-z]{1,2}\d+|CIDFont.*|Font\d*|Type\d.*|Unknown|Unnamed)$/i.test(family)
  )
    return undefined;
  return family
    .split(oneWord)
    .map((part, i) =>
      // the parts in between are split where a word starts: after a small letter, and where a run of
      // capitals (a short name such as IBM or PT) is followed by a word
      i % 2
        ? part
        : part
            .replace(/([A-Z]{2,})([A-Z][a-z]{3,})/g, '$1 $2')
            .replace(/([a-z])([A-Z])/g, '$1 $2')
            .replace(/[_-]+/g, ' '),
    )
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}
