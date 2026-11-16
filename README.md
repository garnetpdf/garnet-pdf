# Garnet PDF

A free PDF editor for Windows and Mac that works offline. Edit text and pictures, organise pages, comment,
fill in and sign forms, protect and redact, reduce file size and export. No account, no adverts, no tracking:
the application makes no network requests.

Website and downloads: https://garnetpdf.com

## Licence

Garnet PDF is free software under the GNU Affero General Public License, version 3 (see `LICENSE`).
It is built with MuPDF (Artifex Software, AGPL), Electron, React, pdf.js and other open-source software;
`resources/THIRD-PARTY-NOTICES.txt` lists each one with its licence.

## Build

Requirements: Node.js 22.13 or newer and npm.

    npm ci
    npm run build        # compile the application into out/
    npm run dev          # run it from source

The source package published with each version holds everything needed to build and change the
application. The automated tests and their sample files are kept in the development repository.

### Windows

    npm run dist:win     # installer and portable zip in release/ (built in Docker on Linux)
    npx electron-builder --win nsis --x64     # the same installer, built on Windows itself

The installer is not signed, so Windows shows a warning before it runs. The Microsoft Store package
has no such warning, because the Store signs it:

    npm run dist:store   # on Windows: release/Garnet-PDF-<version>-x64-store.appx

It takes the identity of the Store account from three environment variables (Partner Center, Product
identity): `APPX_IDENTITY_NAME`, `APPX_PUBLISHER` and `APPX_PUBLISHER_DISPLAY_NAME`. The package asks
for nothing but permission to run as a desktop application, and offers itself for PDF files under
"Open with" without becoming the default. Its version is the application's own with .0 after it;
`APPX_VERSION` (optional: four numbers ending in .0, the first 1 or more, for example 1.4.0.0)
replaces it.

### Mac

    npm run dist:mac     # on a Mac: a disk image and a zip in release/

One application for Apple silicon and Intel Macs, macOS 13 (Ventura) or newer. What the script makes
depends on what it is given, and the name of a file says what it is:

- nothing: `Garnet-PDF-<version>-mac-unsigned-test.dmg` and `.zip`, a locally signed test build. It
  runs on the Mac that built it; other Macs refuse it. For testing, never for a website.
- `CSC_LINK` and `CSC_KEY_PASSWORD` (a "Developer ID Application" certificate as a .p12 file):
  `Garnet-PDF-<version>-mac-signed-not-notarised.dmg` and `.zip`. The application and the disk image
  are signed, the application with the hardened runtime. Its only entitlement is
  `com.apple.security.cs.allow-jit` (`resources/entitlements.mac.plist`), which the JavaScript and
  WebAssembly engine needs.
- `APPLE_API_KEY`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER` as well (an App Store Connect key): the
  signed application is sent to Apple to be checked ("notarised"). When Apple has accepted it,
  Apple's ticket is attached to the application, and the disk image is made again around it, signed
  and sent to Apple too. When Apple has accepted that as well, Apple's ticket is attached to the
  disk image, the application in it is checked for its own ticket, the zip is made again from that
  application, Gatekeeper is asked about both, and only then do the files get the names of the
  download: `Garnet-PDF-<version>-mac.dmg` and `.zip`. People copy the application out of the disk
  image, so it carries Apple's ticket itself: a Mac that has no connection the first time it is
  opened still knows that Apple has checked it.

Apple's check takes minutes, sometimes most of an hour, so the work is done in stages that can be
run one at a time, also later and on another Mac that has the files of `release/`:

    bash scripts/dist-mac.sh build      # the application, the disk image and the zip, signed if it can be
    bash scripts/dist-mac.sh submit     # sends the application to Apple, writes down the submission id
    bash scripts/dist-mac.sh wait 20    # asks Apple once a minute, for 20 minutes at most (see below)
    bash scripts/dist-mac.sh finish     # tickets checked, new zip, Gatekeeper, final names
    bash scripts/dist-mac.sh status     # where the build stands

Once Apple has accepted the application, `wait` makes the disk image again around it and sends that
to Apple within the same minutes, so it needs the certificate as well as the Apple key.
`npm run dist:mac` runs every stage that applies. `wait` ends with code 75 when Apple is still
working on the build: nothing is lost, run `wait` and then `finish` again later.

How people install it:

1. Open `Garnet-PDF-<version>-mac.dmg`.
2. Drag Garnet PDF onto Applications.
3. Open it from Applications; click Open when the Mac asks.

Before a file is put where people download it:

    node scripts/ci/release-check.mjs release/Garnet-PDF-<version>-mac.dmg release/Garnet-PDF-<version>-mac.zip

It refuses test builds, builds Apple has not checked and the Store test package, by their names and
by what is inside them.

On a Mac the application keeps one key in the Keychain, "Garnet PDF Safe Storage". It protects the
signatures saved in Fill & Sign and the recovery copies of password-protected files, and is made
the first time one of them is used, never at start. To macOS a build with another signature is
another application: before that build may use the key, macOS asks the person.

### Icons and logos

    npm run icons        # every icon and logo file, from resources/icon.svg and icon-small.svg

Writes the Windows icon, the Mac icon (`icon.icns`, the same drawing in the Mac icon shape), the logos
of the Store package (`resources/appx`), the logos for the Store listing (`resources/store`) and the
background of the Mac disk image.

## Layout

- `src/main`, `src/preload`: the Electron main process and the bridge to the window (`menu.ts` is the
  Mac menu bar, `platform.ts` the window frame of each system)
- `src/renderer`: the interface (React); features are plug-ins under `src/renderer/plugins`
- `src/engine`: PDF work in a worker (opening, drawing, page operations, text, forms, comments, saving)
- `packages/pdf-content`: reading and rewriting page content for object-level edits
- `design/icon`: the icon as a script that draws it

Made by Code2Box, https://code2box.com
