<p align="center">
  <a href="https://garnetpdf.com"><img src="https://raw.githubusercontent.com/garnetpdf/garnet-pdf/main/.github/img/banner.png" alt="Garnet PDF. Edit PDFs. Upload nothing. Pay nothing. Free for Windows and Mac. No account needed." width="100%"></a>
</p>

<h1 align="center">Garnet PDF</h1>

<p align="center">
  A free PDF editor for Windows and Mac that works on your own computer.<br>
  No account, no adverts, and it never connects to the internet.
</p>

<p align="center">
  <a href="https://github.com/garnetpdf/garnet-pdf/releases/latest"><img alt="Latest version" src="https://img.shields.io/github/v/release/garnetpdf/garnet-pdf?label=version&color=d11f2d"></a>
  <a href="https://github.com/garnetpdf/garnet-pdf/releases/latest"><img alt="Runs on Windows and Mac" src="https://img.shields.io/badge/runs%20on-Windows%20and%20Mac-1d1517"></a>
  <a href="https://github.com/garnetpdf/garnet-pdf/blob/main/LICENSE"><img alt="Licence: AGPL-3.0" src="https://img.shields.io/badge/licence-AGPL--3.0-1d1517"></a>
  <a href="https://code2box.com/?from=garnetpdf-github"><img alt="Made by Code2Box" src="https://img.shields.io/badge/made%20by-Code2Box-d11f2d"></a>
</p>

<p align="center">
  <a href="https://apps.microsoft.com/detail/9MZVSFMT8775"><b>Get it from Microsoft Store</b></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/garnetpdf/garnet-pdf/releases/latest"><b>Download for Windows or Mac</b></a>
  &nbsp;·&nbsp;
  <a href="https://garnetpdf.com/#try"><b>Try it in your browser first</b></a>
</p>

<p align="center">
  If Garnet PDF saves you a subscription, please give it a star. It helps other people find it.
</p>

## What it does

The tools you open a PDF editor for. None of the clutter. Everything happens right on the page, and every step can be undone.

### Edit: change the words and pictures, right on the page

<img src="https://raw.githubusercontent.com/garnetpdf/garnet-pdf/main/.github/img/edit.webp" alt="A picture selected on a PDF page, with Replace, Crop and Delete beside it" width="100%">

Click a paragraph and type. Garnet PDF keeps the original font where it can and reflows the lines for you. Move, resize, crop or swap pictures. Remove a logo or stamp by drawing a box around it, on one page or on every page.

- Works with Arabic and other right-to-left text
- Undo and redo, step by step
- Save a PDF as a Word file you can edit
- Your original file is untouched until you save

### Organise: put the pages in the order you want

<img src="https://raw.githubusercontent.com/garnetpdf/garnet-pdf/main/.github/img/organise.webp" alt="Six pages shown as a grid, two of them selected, with Add pages, Combine files, Rotate and Delete above" width="100%">

Drag pages to reorder them, rotate or delete them. Combine several files into one, or split one file into many.

- Add page numbers, headers and watermarks
- Insert pages from other PDFs and from pictures
- Stays quick on files with hundreds of pages

### Comment and sign: mark up, fill in and sign

<img src="https://raw.githubusercontent.com/garnetpdf/garnet-pdf/main/.github/img/comment-and-sign.webp" alt="A page with highlighted lines and a list of every comment beside it" width="100%">

Highlight lines, add notes, arrows and shapes. Fill in forms and add your signature, which is kept safely on your own computer for next time.

- Draw, type or use a picture of your signature
- See every comment in one list
- Comments show up in other PDF readers too

### Protect: lock a file, or black out what must stay private

<img src="https://raw.githubusercontent.com/garnetpdf/garnet-pdf/main/.github/img/protect.webp" alt="A fee table with three amounts marked to be blacked out" width="100%">

Add a password with strong 256-bit encryption. Black out names, numbers or whole areas: the hidden text is truly removed from the file, not just covered.

- Find a word or number and black out every match
- Remove hidden details such as author and comments
- Make big files smaller for email

## Private by design

It never goes online. We checked.

Many free PDF tools are websites: you upload your file to someone else's computer and hope for the best. Garnet PDF does all the work on yours, so there is nothing to upload and no reason to connect. No automatic update check, no usage counting, not even a spelling dictionary download.

- **£0.** Free at home and at work. No trial and no paid version.
- **0 connections to the internet,** checked with its own network log.
- **256-bit AES encryption** when you lock a file with a password.
- **1,000+ real-world PDFs** it was tested on before release.

## Download and install

| Your computer | How to get it |
| :-- | :-- |
| Windows 10 or 11 | **[Get it from Microsoft Store](https://apps.microsoft.com/detail/9MZVSFMT8775)**. Windows installs it and keeps it up to date. Prefer a plain installer? Take the `.exe` file from the [latest release](https://github.com/garnetpdf/garnet-pdf/releases/latest). |
| Mac with macOS 13 or later, Apple silicon or Intel | Take the `.dmg` file from the [latest release](https://github.com/garnetpdf/garnet-pdf/releases/latest). Open it, then drag Garnet PDF onto Applications. |
| Intel Mac with macOS 11 or 12 | Take `Garnet-PDF-0.6.0-older-macs.zip` from the [latest release](https://github.com/garnetpdf/garnet-pdf/releases/latest): Garnet PDF 0.6.0 for older Macs. Open it, then drag Garnet PDF into Applications. |

Windows shows a blue box before the plain installer runs, because it has not seen the program many times yet: choose More info, then Run anyway. Installing from the Microsoft Store shows no warning.

For the careful: every release comes with the SHA-256 checksums of its downloads. The same files are on [garnetpdf.com](https://garnetpdf.com).

## How it is built

Garnet PDF is a desktop application written in TypeScript, built with Electron and React.

- **The PDF engine** is MuPDF by Artifex Software, running as WebAssembly, with one change: its random numbers come from the computer's secure source instead of the clock (`patches/mupdf`).
- **Editing text on the page** is Garnet PDF's own code. `packages/pdf-content` reads the drawing instructions of a page, changes them and writes them back. `src/engine/text` lays out the new lines, shapes them with HarfBuzz and orders them with the Unicode bidirectional algorithm, which is how Arabic and other right-to-left text works.
- **Every tool is a plug-in** in `src/renderer/plugins`: edit, organise, comment, fill and sign, forms, protect, reduce size, save as Word.
- **Nothing goes online.** The application cannot look up any address, so no request of any kind can leave the computer (`src/main/index.ts`). Our automated tests read the network log of the application's own browser engine to confirm it. They are kept in our development repository.

### Build it yourself

You need Node.js 22.13 or newer.

    npm ci
    npm run build
    npm run dev

The file [README.md](https://github.com/garnetpdf/garnet-pdf/blob/main/README.md) explains how the Windows installer, the Microsoft Store package and the Mac disk image are made.

## Licence

Garnet PDF is free software under the GNU Affero General Public License, version 3 (see [LICENSE](https://github.com/garnetpdf/garnet-pdf/blob/main/LICENSE)). It is built with MuPDF (Artifex Software, AGPL), Electron, React, pdf.js and other open-source software. The file [THIRD-PARTY-NOTICES.txt](https://github.com/garnetpdf/garnet-pdf/blob/main/resources/THIRD-PARTY-NOTICES.txt) lists each one with its licence.

## Made by Code2Box

Code2Box is a software agency in Cardiff, UK. We build websites, apps and business systems. Garnet PDF is free because everyone should be able to fix a PDF without paying a subscription. If your business needs software built, we would like to hear from you.

**[Visit Code2Box](https://code2box.com/?from=garnetpdf-github)**
