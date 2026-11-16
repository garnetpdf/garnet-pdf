// Builds the Microsoft Store package on Windows: release/Garnet-PDF-<version>-x64-store.appx
//
// The identity of the package comes from the Store account (Partner Center, "Product identity") and
// is passed in the environment, never written into the repository:
//
//   APPX_IDENTITY_NAME            Package/Identity/Name, for example 12345Code2Box.GarnetPDF
//   APPX_PUBLISHER                Package/Identity/Publisher, for example CN=01234567-89AB-CDEF-0123-456789ABCDEF
//   APPX_PUBLISHER_DISPLAY_NAME   the publisher name people see, for example Code2Box
//
// APPX_PACKAGE_LABEL (optional, "store" when not set) is the last word of the file name. A package made
// for testing is given another label so that it can never be mistaken for the one for the Store.
//
// APPX_VERSION (optional) is the version written into the package, in place of the app's own version
// with ".0" after it. It exists for one case: the Store's rules say that the first part of a package
// version cannot be 0, and Garnet PDF 0.x gives a package 0.x.y.0. Set it to four numbers that end
// in .0 and start with 1 or more, for example 1.4.0.0 for Garnet PDF 0.4.0, and raise it with every
// release. The app itself still shows its own version. Leave it unset as long as the Store accepts
// the package as it is.
//
// The package is left unsigned: the Store signs it when it is published. To try it on a test machine,
// sign it with a certificate whose subject is exactly APPX_PUBLISHER and trust that certificate on the
// machine (the build machines do this with a throw-away certificate).
//
// Run: node scripts/dist-store.mjs            (after npm run build)
import console from 'node:console';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

/** The manifest the packaging tool fills in. A package with a version of its own gets a copy of it. */
const MANIFEST_TEMPLATE = 'node_modules/app-builder-lib/templates/appx/appxmanifest.xml';
/** Where that copy is written (the release folder is never part of the repository). */
export const VERSIONED_MANIFEST = 'release/store-manifest.xml';

/**
 * The version of the Store package when APPX_VERSION is set: checked, or what is wrong with it.
 * Windows wants four numbers from 0 to 65535; the Store keeps the last one for itself (it must be
 * 0) and does not take a first one of 0, which is the reason this setting exists.
 */
export function storeVersion(value) {
  const version = (value || '').trim();
  if (!version) return { version: undefined, problems: [] };
  const parts = version.split('.');
  const numbers = parts.map(Number);
  const problems = [];
  if (
    parts.length !== 4 ||
    parts.some((part) => !/^(0|[1-9]\d{0,4})$/.test(part)) ||
    numbers.some((n) => n > 65535)
  )
    problems.push(
      'APPX_VERSION must be four numbers from 0 to 65535 with dots between them, for example 1.4.0.0.',
    );
  else {
    if (numbers[3] !== 0)
      problems.push('APPX_VERSION must end in .0 (the Store keeps the last number for itself).');
    if (numbers[0] === 0)
      problems.push(
        'APPX_VERSION must start with 1 or more (a first number of 0 is what the Store does not take).',
      );
  }
  return { version: problems.length ? undefined : version, problems };
}

/** The packaging tool's manifest with the version written in, in place of the app's own. */
export function versionedManifest(template, version) {
  const marker = 'Version="${version}"';
  if (template.split(marker).length !== 2)
    throw new Error(
      'The manifest of the packaging tool changed: the place for the version was not found exactly once.',
    );
  return template.replace(marker, `Version="${version}"`);
}

/** The three values, checked the way Windows checks them, or a list of what is wrong. */
export function storeIdentity(env) {
  const identityName = (env.APPX_IDENTITY_NAME || '').trim();
  const publisher = (env.APPX_PUBLISHER || '').trim();
  const publisherDisplayName = (env.APPX_PUBLISHER_DISPLAY_NAME || '').trim();
  const problems = [];
  if (!/^[A-Za-z0-9.-]{3,50}$/.test(identityName))
    problems.push(
      'APPX_IDENTITY_NAME must be 3 to 50 letters, digits, dots or dashes (Partner Center: Package/Identity/Name).',
    );
  if (!/^(CN|O|OU|L|S|C|E)=.+/.test(publisher))
    problems.push(
      'APPX_PUBLISHER must be the publisher exactly as Partner Center shows it, starting with CN= (Package/Identity/Publisher).',
    );
  if (!publisherDisplayName || publisherDisplayName.length > 256)
    problems.push('APPX_PUBLISHER_DISPLAY_NAME must be the publisher name people see.');
  const label = (env.APPX_PACKAGE_LABEL || 'store').trim();
  if (!/^[a-z0-9-]{1,30}$/.test(label))
    problems.push('APPX_PACKAGE_LABEL must be 1 to 30 small letters, digits or dashes.');
  const version = storeVersion(env.APPX_VERSION);
  problems.push(...version.problems);
  return {
    identityName,
    publisher,
    publisherDisplayName,
    label,
    version: version.version,
    problems,
  };
}

/**
 * The settings of the Store package with this identity, on top of electron-builder.yml. They go
 * through a file, so that a publisher such as "CN=Name, O=Company" arrives exactly as written.
 */
export function storeConfig({
  identityName,
  publisher,
  publisherDisplayName,
  label = 'store',
  version,
}) {
  return {
    extends: 'electron-builder.yml',
    appx: {
      identityName,
      publisher,
      publisherDisplayName,
      artifactName: `Garnet-PDF-\${version}-\${arch}-${label}.\${ext}`,
      // A package version of its own goes in through a copy of the tool's manifest (see main).
      ...(version ? { customManifestPath: VERSIONED_MANIFEST } : {}),
    },
  };
}

function main() {
  const identity = storeIdentity(process.env);
  if (identity.problems.length) {
    console.error(`The Store package cannot be built:\n  ${identity.problems.join('\n  ')}`);
    process.exit(1);
  }
  if (process.platform !== 'win32') {
    console.error('The Store package is built on Windows (it needs the Windows packaging tools).');
    process.exit(1);
  }
  console.log(
    `Store package (${identity.label}) for ${identity.identityName}, publisher ${identity.publisherDisplayName}` +
      (identity.version ? `, package version ${identity.version} (APPX_VERSION)` : ''),
  );
  // No certificate is used: the package is for the Store, which signs it.
  const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' };
  delete env.CSC_LINK;
  delete env.WIN_CSC_LINK;
  mkdirSync('release', { recursive: true });
  if (identity.version)
    writeFileSync(
      VERSIONED_MANIFEST,
      versionedManifest(readFileSync(MANIFEST_TEMPLATE, 'utf8'), identity.version),
    );
  writeFileSync('release/store-config.json', `${JSON.stringify(storeConfig(identity), null, 2)}\n`);
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/electron-builder/cli.js',
      '--config',
      'release/store-config.json',
      '--win',
      'appx',
      '--x64',
      '--publish',
      'never',
    ],
    { stdio: 'inherit', env },
  );
  process.exit(result.status ?? 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
