// The spelling dictionaries that are installed with the application (resources/dictionaries).
//
//   node scripts/dictionaries.mjs --check   checks the files in the repository. Needs no internet.
//   node scripts/dictionaries.mjs           fetches them again for the installed Electron version.
//                                           Run this once after every Electron upgrade.
//   node scripts/dictionaries.mjs --zip=FILE  the same, with a hunspell_dictionaries.zip that is
//                                           already on this computer (it is still checked).
//
// The application itself never fetches anything: Chromium looks for a dictionary in a folder of the
// user's profile and asks Google for the file when it is missing, so the application copies these
// files there before the spelling checker is switched on (src/main/spelling.ts).
//
// Where the files come from. Electron publishes the dictionaries of its Chromium version with every
// release as hunspell_dictionaries.zip, listed in the release's SHASUMS256.txt. The names carry a
// version (en-GB-10-2.bdic) that Chromium changes when a word list changes, which is why the files
// belong to one Electron version and are fetched again for the next. The word lists themselves, their
// authors and their licences are in Chromium's source tree (chromium/deps/hunspell_dictionaries); the
// notices kept in resources/dictionaries/licences are copied from there, at the revision that this
// Chromium version uses.
import console from 'node:console';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { inflateRawSync } from 'node:zlib';

const DIR = 'resources/dictionaries';
const TREE = 'https://chromium.googlesource.com/chromium/deps/hunspell_dictionaries';

// The languages that ship, in the order they are offered. `code` is the name Chromium's spelling
// checker knows the language by, `region` the start of its file name. `licence` and `source` are what
// the notice named in `readme` says (a file of Chromium's tree); `lines` are the lines of that file
// that carry the authors and the licence, when the rest is an installation manual.
export const LANGUAGES = [
  {
    code: 'en-GB',
    region: 'en-GB',
    name: 'English (UK)',
    source: 'SCOWL (Spell Checker Oriented Word Lists), en_GB-ise, http://wordlist.sourceforge.net',
    licence: 'SCOWL licence (BSD-like), with the notices of the lists it is built from',
    texts: [],
    readme: { file: 'README_en_GB.txt', encoding: 'utf8' },
  },
  {
    code: 'en-US',
    region: 'en-US',
    name: 'English (US)',
    source: 'SCOWL (Spell Checker Oriented Word Lists), en_US, http://wordlist.sourceforge.net',
    licence: 'SCOWL licence (BSD-like), with the notices of the lists it is built from',
    texts: [],
    readme: { file: 'README_en_US.txt', encoding: 'utf8' },
  },
  {
    code: 'fr',
    region: 'fr-FR',
    name: 'French',
    source: 'Dicollecte, Dictionnaires orthographiques français 4.8, http://www.dicollecte.org',
    licence: 'Mozilla Public License 2.0',
    texts: ['MPL-2.0'],
    readme: { file: 'README_fr_FR.txt', encoding: 'utf8' },
  },
  {
    code: 'de',
    region: 'de-DE',
    name: 'German',
    source: 'de_DE_neu word list (new spelling), http://tkltrans.sf.net',
    licence: 'GNU Lesser General Public License (the notice names no version)',
    texts: ['LGPL-2.1', 'LGPL-3.0'],
    readme: { file: 'README_de_DE_neu.txt', encoding: 'latin1' },
  },
  {
    code: 'es',
    region: 'es-ES',
    name: 'Spanish',
    source:
      'Spanish word list and affixes of the Universidad Politécnica de Madrid, MySpell version',
    licence: 'GNU General Public License (the notice names no version)',
    texts: ['GPL-2.0', 'GPL-3.0'],
    // the rest of the file is the installation manual for OpenOffice.org 1.0
    readme: { file: 'README_es_ES.txt', encoding: 'latin1', lines: [1, 30] },
  },
  {
    code: 'it',
    region: 'it-IT',
    name: 'Italian',
    source: 'Italian dictionary 2.2 for MySpell, http://sourceforge.net/projects/linguistico/',
    licence: 'GNU General Public License, version 2 or later',
    texts: ['GPL-2.0', 'GPL-3.0'],
    // the licence section, in Italian and in English; the rest is the installation manual
    readme: { file: 'README_it_IT.txt', encoding: 'latin1', lines: [1, 28], more: [154, 177] },
  },
  {
    code: 'pt-BR',
    region: 'pt-BR',
    name: 'Portuguese (Brazil)',
    source: 'br.ispell word list, MySpell version, http://www.ime.usp.br/~ueda/br.ispell/',
    licence: 'GNU General Public License, version 2',
    texts: ['GPL-2.0'],
    readme: { file: 'README_pt_BR.txt', encoding: 'latin1' },
  },
  {
    code: 'pt-PT',
    region: 'pt-PT',
    name: 'Portuguese (Portugal)',
    source: 'ispell Portuguese word list of the Universidade do Minho, MySpell version',
    licence: 'GNU General Public License, version 2',
    texts: ['GPL-2.0'],
    readme: { file: 'README_pt_PT.txt', encoding: 'latin1' },
  },
  {
    code: 'nl',
    region: 'nl-NL',
    name: 'Dutch',
    source: 'OpenTaal word list 2.10G, http://www.opentaal.org',
    licence: 'Revised BSD licence, or Creative Commons Attribution 3.0, as the user chooses',
    texts: ['BSD-3-Clause-OpenTaal'],
    readme: { file: 'README_nl_NL.txt', encoding: 'utf8' },
  },
  {
    code: 'pl',
    region: 'pl-PL',
    name: 'Polish',
    source: 'Polish spelling dictionary, http://www.kurnik.org/dictionary/',
    licence:
      'GNU General Public License, GNU Lesser General Public License, Mozilla Public License ' +
      'or Creative Commons ShareAlike 1.0, as the user chooses (the notice names no versions)',
    texts: ['GPL-2.0', 'GPL-3.0', 'LGPL-2.1', 'LGPL-3.0', 'MPL-1.1'],
    readme: { file: 'README_pl_PL.txt', encoding: 'utf8' },
  },
  {
    code: 'tr',
    region: 'tr-TR',
    name: 'Turkish',
    source: 'tr-spell 0.3.2, https://code.google.com/archive/p/tr-spell/',
    // README_tr.txt gives only the address the list was taken from. README.chromium places tr_TR
    // under the three licences of COPYING. The project's own page names the Apache License 2.0.
    licence:
      'GNU General Public License 2.0, GNU Lesser General Public License 2.1 or Mozilla Public ' +
      'License 1.1, as stated by Chromium (README.chromium); the page of the tr-spell project ' +
      'names the Apache License 2.0',
    texts: ['GPL-2.0', 'LGPL-2.1', 'MPL-1.1', 'Apache-2.0'],
    readme: { file: 'README_tr.txt', encoding: 'utf8' },
  },
  {
    code: 'ru',
    region: 'ru-RU',
    name: 'Russian',
    source: 'Russian dictionaries for ispell 0.99g5, ftp://scon155.phys.msu.su/pub/russian/ispell/',
    licence: 'BSD-like licence of the author, printed in the notice',
    texts: [],
    // the licence and the English description; the rest is the same description in Russian
    readme: { file: 'README_ru_RU.txt', encoding: 'koi8-r', lines: [1, 69] },
  },
];
// README.chromium says which lists Chromium added words to, and under which licences.
const SHARED_NOTICES = ['README.chromium'];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The same checks Chromium makes before it uses a dictionary (third_party/hunspell/google/bdict.cc). */
export function validDictionary(bytes) {
  if (bytes.length <= 32 || bytes.readUInt32LE(0) !== 0x63694442 || bytes.readUInt16LE(4) > 2)
    return false;
  const aff = bytes.readUInt32LE(8);
  const dic = bytes.readUInt32LE(12);
  if (aff > bytes.length || dic > bytes.length || aff + 16 > bytes.length) return false;
  if (bytes.readUInt32LE(aff) + 4 > bytes.length) return false;
  return (
    bytes.readUInt16LE(4) < 2 ||
    createHash('md5').update(bytes.subarray(aff)).digest().equals(bytes.subarray(16, 32))
  );
}

async function fetchBytes(url) {
  const response = await globalThis.fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}
const fetchText = async (url) => (await fetchBytes(url)).toString('utf8');
/** A file of a googlesource repository at one revision (served base64 encoded). */
const fetchFromGit = async (repository, revision, path) =>
  Buffer.from(await fetchText(`${repository}/+/${revision}/${path}?format=TEXT`), 'base64');

/** The files of a zip archive, by name. Enough of the format for the archives Electron publishes. */
function unzip(zip) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error('not a zip archive');
  const files = new Map();
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error('damaged zip directory');
    const method = zip.readUInt16LE(at + 10);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + packed);
    files.set(name, () => {
      const bytes = method === 0 ? Buffer.from(data) : inflateRawSync(data);
      if (bytes.length !== size) throw new Error(`${name}: wrong size after unpacking`);
      return bytes;
    });
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return files;
}

const electronVersion = () =>
  JSON.parse(readFileSync('node_modules/electron/package.json', 'utf8')).version;
const readManifest = () => JSON.parse(readFileSync(join(DIR, 'manifest.json'), 'utf8'));

/** Every problem with the dictionary files in the repository; an empty list means they are right. */
export function check() {
  const problems = [];
  if (!existsSync(join(DIR, 'manifest.json')))
    return ['resources/dictionaries/manifest.json is missing'];
  const manifest = readManifest();
  if (manifest.electron !== electronVersion())
    problems.push(
      `the dictionaries are those of Electron ${manifest.electron}, but Electron ${electronVersion()} ` +
        'is installed: run "node scripts/dictionaries.mjs" (it needs the internet once)',
    );
  const codes = manifest.languages.map((language) => language.code);
  if (codes.join() !== LANGUAGES.map((language) => language.code).join())
    problems.push('the language list in the manifest differs from scripts/dictionaries.mjs');
  for (const language of manifest.languages) {
    const path = join(DIR, language.file);
    if (!existsSync(path)) {
      problems.push(`${language.file} is missing`);
      continue;
    }
    const bytes = readFileSync(path);
    if (bytes.length !== language.bytes || sha256(bytes) !== language.sha256)
      problems.push(`${language.file} is not the file Electron ${manifest.electron} published`);
    else if (!validDictionary(bytes)) problems.push(`${language.file} is not a valid dictionary`);
  }
  for (const [name, hash] of Object.entries(manifest.notices)) {
    const path = join(DIR, 'licences', name);
    if (!existsSync(path)) problems.push(`licences/${name} is missing`);
    else if (sha256(readFileSync(path)) !== hash)
      problems.push(`licences/${name} differs from the file in Chromium's tree`);
  }
  const known = new Set([
    'manifest.json',
    'licences',
    ...manifest.languages.map((language) => language.file),
  ]);
  for (const name of readdirSync(DIR))
    if (!known.has(name)) problems.push(`${name} is not in the manifest`);
  for (const name of readdirSync(join(DIR, 'licences')))
    if (!(name in manifest.notices)) problems.push(`licences/${name} is not in the manifest`);
  return problems;
}

async function update() {
  const version = electronVersion();
  const release = `https://github.com/electron/electron/releases/download/v${version}`;
  console.log(`Electron ${version}: fetching the checksum list and hunspell_dictionaries.zip`);
  const sums = await fetchText(`${release}/SHASUMS256.txt`);
  const expected = sums.match(/^([0-9a-f]{64}) \*?hunspell_dictionaries\.zip$/m)?.[1];
  if (!expected) throw new Error('hunspell_dictionaries.zip is not in SHASUMS256.txt');
  const local = process.argv.find((arg) => arg.startsWith('--zip='))?.slice(6);
  const zip = local
    ? readFileSync(local)
    : await fetchBytes(`${release}/hunspell_dictionaries.zip`);
  if (sha256(zip) !== expected)
    throw new Error('hunspell_dictionaries.zip does not match SHASUMS256.txt');
  const files = unzip(zip);

  // Which revision of the word lists this Chromium uses: Electron names its Chromium version,
  // and that version's DEPS file names the revision.
  const electronDeps = await fetchText(
    `https://raw.githubusercontent.com/electron/electron/v${version}/DEPS`,
  );
  const chromium = electronDeps.match(/'chromium_version':\s*'([\d.]+)'/)?.[1];
  if (!chromium) throw new Error('no Chromium version in the DEPS file of Electron');
  const chromiumDeps = (
    await fetchFromGit(
      'https://chromium.googlesource.com/chromium/src',
      `refs/tags/${chromium}`,
      'DEPS',
    )
  ).toString('utf8');
  const revision = chromiumDeps.match(
    /hunspell_dictionaries\.git' \+ '@' \+ '([0-9a-f]{40})'/,
  )?.[1];
  if (!revision)
    throw new Error(`no hunspell_dictionaries revision in the DEPS file of Chromium ${chromium}`);
  console.log(`Chromium ${chromium}, word lists at revision ${revision}`);

  // Everything is fetched and checked first and written only then, so a failed run changes nothing.
  const output = new Map();
  const languages = [];
  for (const language of LANGUAGES) {
    const names = [...files.keys()].filter((name) =>
      new RegExp(`^${language.region}-\\d+-\\d+\\.bdic$`).test(name),
    );
    if (names.length !== 1)
      throw new Error(
        `${language.code}: expected one file, found ${names.join(', ') || 'none'}. ` +
          'See GetVersionedFileName in components/spellcheck/common/spellcheck_common.cc.',
      );
    const bytes = files.get(names[0])();
    if (!validDictionary(bytes)) throw new Error(`${names[0]} is not a valid dictionary`);
    output.set(names[0], bytes);
    languages.push({
      code: language.code,
      name: language.name,
      file: names[0],
      bytes: bytes.length,
      sha256: sha256(bytes),
      source: language.source,
      licence: language.licence,
      texts: language.texts,
      readme: language.readme,
    });
    console.log(`  ${names[0]}  ${bytes.length} bytes`);
  }
  const notices = {};
  for (const name of [...SHARED_NOTICES, ...LANGUAGES.map((language) => language.readme.file)]) {
    const bytes = await fetchFromGit(TREE, revision, name);
    output.set(join('licences', name), bytes);
    notices[name] = sha256(bytes);
  }
  output.set(
    'manifest.json',
    JSON.stringify(
      {
        electron: version,
        chromium,
        archive: { url: `${release}/hunspell_dictionaries.zip`, sha256: expected },
        tree: { url: TREE, revision },
        languages,
        notices,
      },
      null,
      2,
    ) + '\n',
  );
  mkdirSync(join(DIR, 'licences'), { recursive: true });
  for (const [name, bytes] of output) writeFileSync(join(DIR, name), bytes);
  // Files of the version before (a dictionary whose name changed) are taken away one by one.
  for (const folder of ['', 'licences'])
    for (const name of readdirSync(join(DIR, folder)))
      if (name !== 'licences' && !output.has(join(folder, name))) rmSync(join(DIR, folder, name));
  console.log(
    `resources/dictionaries: ${languages.length} languages, ` +
      `${languages.reduce((sum, language) => sum + language.bytes, 0)} bytes. ` +
      'Read the notices again if the revision changed, then run "npm run notices".',
  );
}

if (process.argv[1]?.endsWith('dictionaries.mjs')) {
  if (!process.argv.includes('--check')) await update();
  const problems = check();
  if (problems.length) {
    console.error(`dictionaries: ${problems.join('\ndictionaries: ')}`);
    process.exit(1);
  }
  console.log(`dictionaries: ${readManifest().languages.length} languages, all as published`);
}
