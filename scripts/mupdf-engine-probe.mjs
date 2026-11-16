// Fingerprint of the key material of one password-protected save, made with the clock fixed.
// Usage: node scripts/mupdf-engine-probe.mjs <folder with mupdf.js> <time in ms>
// Two runs with the same time must print different fingerprints. If they print the same one, the keys
// of a protected file come from the clock alone and can be guessed.
import { Buffer } from 'node:buffer';
import console from 'node:console';
import process from 'node:process';
import { TextEncoder } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const [dist, ms] = process.argv.slice(2);
Date.now = () => Number(ms);
const mupdf = await import(pathToFileURL(resolve(dist, 'mupdf.js')).href);
const pdf =
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n';
const doc = mupdf.Document.openDocument(new TextEncoder().encode(pdf), 'application/pdf').asPDF();
const out = doc.saveToBuffer('encrypt=aes-256,user-password=one,owner-password=two').asUint8Array();
const back = mupdf.Document.openDocument(out, 'application/pdf');
if (!back.needsPassword()) throw new Error('the saved file is not protected');
if (back.authenticatePassword('wrong')) throw new Error('a wrong password opens the saved file');
if (!back.authenticatePassword('one'))
  throw new Error('the right password does not open the saved file');
const enc = back.asPDF().getTrailer().get('Encrypt');
const hash = createHash('sha256');
for (const key of ['Perms', 'UE', 'OE']) {
  const value = enc.get(key);
  const bytes = value.asByteString ? value.asByteString() : value.asString();
  hash.update(typeof bytes === 'string' ? Buffer.from(bytes, 'latin1') : Buffer.from(bytes));
}
console.log(hash.digest('hex'));
