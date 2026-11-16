/**
 * Reads one page for the Word export, in the engine worker: its paragraphs (the app's own reading, the one
 * text editing uses), the lines and boxes drawn on it, its pictures, links and form values. Everything comes
 * out in the page's layout space (see engine/text/basis.ts), so a page stored on its side reads upright.
 *
 * Pictures are taken at their own resolution: a JPEG that is drawn as it is stays the same JPEG, anything
 * else (a picture with a soft mask, turned, or in a colour space Word does not read) is drawn by itself into
 * a picture of its own size.
 */
import * as mupdf from 'mupdf';
import {
  concat,
  flattenObjects,
  interpretPage,
  invert,
  transformRect,
  type FontInfo,
  type ImageObj,
  type Matrix,
  type PageModel,
  type TextRun,
} from '@garnet/pdf-content';
import { layoutBasis } from '../text/basis';
import { trueTextColours } from '../text/colours';
import { detectParagraphs, linePieces, type Paragraph } from '../text/paragraphs';
import { hasSimulatedItalic } from '../text/style';
import { lineHeight, wordFamily, type FontFacts } from './fonts';
import type { Rect, RGB, WordLine, WordParagraph, WordPicture, WordRun } from './model';

/** A thin straight line along or across the page: a table rule, an underline, a separator. */
export interface Rule {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Thickness. */
  width: number;
  color: RGB;
  vertical: boolean;
}
/** A filled box: a cell's shading, a background. */
export interface Fill {
  rect: Rect;
  color: RGB;
}
/** Anything else drawn with lines and shapes: part of a chart, a diagram or a logo. */
export interface Shape {
  bbox: Rect;
}
export interface Primitives {
  width: number;
  height: number;
  paragraphs: WordParagraph[];
  rules: Rule[];
  fills: Fill[];
  shapes: Shape[];
  pictures: WordPicture[];
  links: { rect: Rect; uri: string }[];
  fields: WordParagraph[];
}

const MAX_SIDE = 6000;
const MAX_PIXELS = 16_000_000;
const ARABIC = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/u;
const HEAVY = /bold|black|heavy|demi/i;

const intersect = (a: Rect, b: Rect): Rect => [
  Math.max(a[0], b[0]),
  Math.max(a[1], b[1]),
  Math.min(a[2], b[2]),
  Math.min(a[3], b[3]),
];
const empty = (r: Rect) => !(r[2] - r[0] > 0.01 && r[3] - r[1] > 0.01);
const inside = (r: Rect, x: number, y: number) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3];
/** `b` lies in `r`, give or take half a point. */
const within = (r: Rect, b: Rect) =>
  b[0] >= r[0] - 0.5 && b[1] >= r[1] - 0.5 && b[2] <= r[2] + 0.5 && b[3] <= r[3] + 0.5;
const apply = (m: Matrix, x: number, y: number): [number, number] => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
];
const expansion = (m: Matrix) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));

/** A device colour as red, green and blue from 0 to 1. Spot and DeviceN colours are read as their darkness. */
function toRGB(colorspace: mupdf.ColorSpace, color: number[]): RGB {
  const c = color.map((v) => Math.max(0, Math.min(1, v)));
  try {
    if (colorspace.isRGB() && c.length >= 3) return [c[0], c[1], c[2]];
    if (colorspace.isGray() && c.length >= 1) return [c[0], c[0], c[0]];
    if (colorspace.isCMYK() && c.length >= 4) {
      const k = 1 - c[3];
      return [(1 - c[0]) * k, (1 - c[1]) * k, (1 - c[2]) * k];
    }
    if (colorspace.isLab() && c.length >= 1) {
      const l = c[0] > 1 ? c[0] / 100 : c[0];
      return [l, l, l];
    }
    if (colorspace.isSubtractive() || colorspace.isDeviceN()) {
      const tint = c.length ? c.reduce((s, v) => s + v, 0) / c.length : 1;
      return [1 - tint, 1 - tint, 1 - tint];
    }
  } catch {
    // a colour space the engine cannot tell about: black
  }
  return [0, 0, 0];
}
const white = (c: RGB) => c[0] > 0.97 && c[1] > 0.97 && c[2] > 0.97;

/**
 * Empties a picture before something is drawn into it: see-through where it has transparency, white where it has
 * none. (`clear` with a value fills every channel with it, transparency included: `clear(0)` is opaque black.)
 */
export function clearPixmap(pixmap: mupdf.Pixmap, seeThrough: boolean): void {
  if (seeThrough) pixmap.clear();
  else pixmap.clear(255);
}

/** The straight pieces and rectangles of a path, in layout space. */
function walkPath(path: mupdf.Path, ctm: Matrix) {
  const subpaths: { points: [number, number][]; curved: boolean; closed: boolean }[] = [];
  let current: (typeof subpaths)[number] | undefined;
  path.walk({
    moveTo(x, y) {
      current = { points: [apply(ctm, x, y)], curved: false, closed: false };
      subpaths.push(current);
    },
    lineTo(x, y) {
      if (!current) {
        current = { points: [apply(ctm, x, y)], curved: false, closed: false };
        subpaths.push(current);
      } else current.points.push(apply(ctm, x, y));
    },
    curveTo(x1, y1, x2, y2, x3, y3) {
      if (!current) return;
      current.curved = true;
      // points along the curve, for its true extent (the engine's bounds take in the control points)
      const [x0, y0] = current.points[current.points.length - 1];
      const [ax, ay] = apply(ctm, x1, y1);
      const [bx, by] = apply(ctm, x2, y2);
      const [cx, cy] = apply(ctm, x3, y3);
      for (let k = 1; k <= 8; k++) {
        const t = k / 8;
        const u = 1 - t;
        current.points.push([
          u * u * u * x0 + 3 * u * u * t * ax + 3 * u * t * t * bx + t * t * t * cx,
          u * u * u * y0 + 3 * u * u * t * ay + 3 * u * t * t * by + t * t * t * cy,
        ]);
      }
    },
    closePath() {
      if (current) current.closed = true;
    },
  });
  return subpaths;
}

/** The rectangle a closed path of four straight sides along the axes encloses, if it is one. */
function asRect(points: [number, number][]): Rect | undefined {
  let pts = points;
  if (
    pts.length === 5 &&
    Math.abs(pts[0][0] - pts[4][0]) < 0.01 &&
    Math.abs(pts[0][1] - pts[4][1]) < 0.01
  )
    pts = pts.slice(0, 4);
  if (pts.length !== 4) return undefined;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[(i + 1) % 4];
    if (Math.abs(ax - bx) > 0.05 && Math.abs(ay - by) > 0.05) return undefined;
  }
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

interface ImageInfo {
  bbox: Rect;
  obj?: ImageObj;
}

/**
 * The page read once by a device of our own: lines, boxes, shapes and pictures. Pictures are drawn on the
 * spot, while the engine still holds them.
 */
function scanDrawing(
  pdf: mupdf.PDFDocument,
  page: mupdf.PDFPage,
  pageToLayout: Matrix,
  size: { width: number; height: number },
  images: ImageInfo[],
  nextId: () => number,
) {
  const rules: Rule[] = [];
  const fills: Fill[] = [];
  const shapes: Shape[] = [];
  const pictures: WordPicture[] = [];
  const pageRect: Rect = [0, 0, size.width, size.height];
  const clips: Rect[] = [pageRect];
  let tiles = 0;
  const clip = () => clips[clips.length - 1];
  const pushClip = (rect: Rect) => clips.push(intersect(clip(), rect));
  const thin = (w: number, h: number) => (h <= 3 && w >= h * 3) || (w <= 3 && h >= w * 3);
  const noStroke = new mupdf.StrokeState({
    lineCap: 'Butt',
    lineJoin: 'Miter',
    lineWidth: 0,
    miterLimit: 10,
  });

  function addRule(x0: number, y0: number, x1: number, y1: number, width: number, color: RGB) {
    const vertical = Math.abs(x1 - x0) < Math.abs(y1 - y0);
    if (vertical) {
      const x = (x0 + x1) / 2;
      rules.push({
        x0: x,
        x1: x,
        y0: Math.min(y0, y1),
        y1: Math.max(y0, y1),
        width,
        color,
        vertical,
      });
    } else {
      const y = (y0 + y1) / 2;
      rules.push({
        x0: Math.min(x0, x1),
        x1: Math.max(x0, x1),
        y0: y,
        y1: y,
        width,
        color,
        vertical,
      });
    }
  }
  function onPath(
    path: mupdf.Path,
    ctm: Matrix,
    color: RGB,
    stroke: number | undefined,
    filled: boolean,
  ) {
    if (tiles) return;
    const subpaths = walkPath(path, ctm);
    const half = (stroke ?? 0) / 2;
    const bounds: Rect = [Infinity, Infinity, -Infinity, -Infinity];
    for (const sub of subpaths)
      for (const [x, y] of sub.points) {
        if (x < bounds[0]) bounds[0] = x;
        if (y < bounds[1]) bounds[1] = y;
        if (x > bounds[2]) bounds[2] = x;
        if (y > bounds[3]) bounds[3] = y;
      }
    if (bounds[0] > bounds[2]) return;
    bounds[0] -= half;
    bounds[1] -= half;
    bounds[2] += half;
    bounds[3] += half;
    if (empty(intersect(clip(), [bounds[0] - 1, bounds[1] - 1, bounds[2] + 1, bounds[3] + 1])))
      return;
    let other = false;
    for (const sub of subpaths) {
      const rect = !sub.curved ? asRect(sub.points) : undefined;
      if (filled && rect) {
        const w = rect[2] - rect[0];
        const h = rect[3] - rect[1];
        if (w < 0.05 && h < 0.05) continue;
        if (thin(w, h)) {
          if (h < w)
            addRule(
              rect[0],
              (rect[1] + rect[3]) / 2,
              rect[2],
              (rect[1] + rect[3]) / 2,
              Math.max(h, 0.1),
              color,
            );
          else
            addRule(
              (rect[0] + rect[2]) / 2,
              rect[1],
              (rect[0] + rect[2]) / 2,
              rect[3],
              Math.max(w, 0.1),
              color,
            );
        } else if (!white(color)) fills.push({ rect, color });
        continue;
      }
      if (stroke !== undefined && !sub.curved) {
        const pts = sub.points.slice();
        if (sub.closed && pts.length > 2) pts.push(pts[0]);
        let straight = true;
        for (let i = 0; i + 1 < pts.length; i++) {
          const [ax, ay] = pts[i];
          const [bx, by] = pts[i + 1];
          if (Math.abs(ax - bx) < 0.5 || Math.abs(ay - by) < 0.5) {
            if (Math.hypot(ax - bx, ay - by) > 0.5)
              addRule(ax, ay, bx, by, Math.max(stroke, 0.1), color);
          } else straight = false;
        }
        if (straight) continue;
      }
      if (filled && !sub.curved && sub.points.length <= 2) continue;
      other = true;
    }
    if (other && !(filled && white(color) && stroke === undefined))
      shapes.push({ bbox: intersect(bounds, clip()) });
  }

  /** Draws one picture by itself, at its own resolution, inside what is visible of it. */
  function picture(
    image: mupdf.Image,
    ctm: Matrix,
    alpha: number,
    mask?: { cs: mupdf.ColorSpace; color: number[] },
  ) {
    if (tiles || alpha <= 0) return;
    const corners = [apply(ctm, 0, 0), apply(ctm, 1, 0), apply(ctm, 0, 1), apply(ctm, 1, 1)];
    const bbox: Rect = [
      Math.min(...corners.map((p) => p[0])),
      Math.min(...corners.map((p) => p[1])),
      Math.max(...corners.map((p) => p[0])),
      Math.max(...corners.map((p) => p[1])),
    ];
    const visible = intersect(bbox, clip());
    if (empty(visible) || visible[2] - visible[0] < 1 || visible[3] - visible[1] < 1) return;
    const upright =
      Math.abs(ctm[1]) < 1e-3 * Math.abs(ctm[0]) &&
      Math.abs(ctm[2]) < 1e-3 * Math.abs(ctm[3]) &&
      ctm[0] > 0 &&
      ctm[3] > 0;
    const info = images.find(
      (i) =>
        Math.abs(i.bbox[0] - bbox[0]) < 0.6 &&
        Math.abs(i.bbox[1] - bbox[1]) < 0.6 &&
        Math.abs(i.bbox[2] - bbox[2]) < 0.6 &&
        Math.abs(i.bbox[3] - bbox[3]) < 0.6,
    );
    const obj = info?.obj;
    const components = image.getNumberOfComponents();
    const jpeg = Boolean(obj && obj.filter.length === 1 && obj.filter[0] === 'DCTDecode');
    if (
      !mask &&
      jpeg &&
      upright &&
      !obj!.hasSMask &&
      !obj!.isMask &&
      obj!.bpc === 8 &&
      (components === 1 || components === 3) &&
      !image.getMask()
    ) {
      try {
        const raw = pdf.newIndirect(obj!.objNum).readRawStream();
        try {
          const bytes = raw.asUint8Array();
          if (bytes[0] === 0xff && bytes[1] === 0xd8) {
            const w = bbox[2] - bbox[0];
            const h = bbox[3] - bbox[1];
            const crop = {
              left: (visible[0] - bbox[0]) / w,
              top: (visible[1] - bbox[1]) / h,
              right: (bbox[2] - visible[2]) / w,
              bottom: (bbox[3] - visible[3]) / h,
            };
            const cropped =
              crop.left > 0.002 || crop.top > 0.002 || crop.right > 0.002 || crop.bottom > 0.002;
            pictures.push({
              type: 'picture',
              id: nextId(),
              bbox: visible,
              data: Uint8Array.from(bytes).buffer,
              format: 'jpg',
              ...(cropped ? { crop } : {}),
            });
            return;
          }
        } finally {
          raw.destroy();
        }
      } catch {
        // drawn below instead
      }
    }
    // The picture's own resolution: its pixels over its size on the page, along each side.
    const along = Math.hypot(ctm[0], ctm[1]);
    const across = Math.hypot(ctm[2], ctm[3]);
    let scale = Math.max(
      image.getWidth() / Math.max(along, 0.01),
      image.getHeight() / Math.max(across, 0.01),
    );
    if (mask) scale = Math.max(scale, 200 / 72);
    const vw = visible[2] - visible[0];
    const vh = visible[3] - visible[1];
    scale = Math.min(scale, MAX_SIDE / vw, MAX_SIDE / vh, Math.sqrt(MAX_PIXELS / (vw * vh)));
    const width = Math.max(1, Math.round(vw * scale));
    const height = Math.max(1, Math.round(vh * scale));
    const m = concat(ctm, [
      width / vw,
      0,
      0,
      height / vh,
      -visible[0] * (width / vw),
      -visible[1] * (height / vh),
    ]);
    const draw = (withAlpha: boolean) => {
      const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], withAlpha);
      try {
        clearPixmap(pixmap, withAlpha);
        const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
        try {
          if (mask) device.fillImageMask(image, m, mask.cs, mask.color as mupdf.Color, alpha);
          else device.fillImage(image, m, alpha);
          device.close();
        } finally {
          device.destroy();
        }
        return pixmap;
      } catch (error) {
        pixmap.destroy();
        throw error;
      }
    };
    // A soft mask is applied by the page's drawing around the picture, not by the picture itself: it is put in by
    // hand, as the picture's transparency.
    const softMask = mask ? null : image.getMask();
    const drawMasked = (): mupdf.Pixmap | undefined => {
      if (!softMask) return undefined;
      const colour = draw(false);
      const shade = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, width, height], false);
      try {
        // a grey picture with no transparency of its own: 0 is "nothing of the picture shows" here
        shade.clear(0);
        const device = new mupdf.DrawDevice(mupdf.Matrix.identity, shade);
        try {
          // the mask has no colours of its own: painted in white through it, its values come out as shades of grey
          device.fillImageMask(softMask, m, mupdf.ColorSpace.DeviceGray, [1], 1);
          device.close();
        } finally {
          device.destroy();
        }
        const out = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], true);
        const c = colour.getPixels();
        const g = shade.getPixels();
        const o = out.getPixels();
        const [cs, gs, os] = [colour.getStride(), shade.getStride(), out.getStride()];
        for (let y = 0; y < height; y++)
          for (let x = 0; x < width; x++) {
            const ci = y * cs + x * 3;
            const oi = y * os + x * 4;
            o[oi] = c[ci];
            o[oi + 1] = c[ci + 1];
            o[oi + 2] = c[ci + 2];
            o[oi + 3] = Math.round(g[y * gs + x] * alpha);
          }
        return out;
      } finally {
        colour.destroy();
        shade.destroy();
      }
    };
    const push = (data: Uint8Array, format: 'png' | 'jpg') =>
      pictures.push({
        type: 'picture',
        id: nextId(),
        bbox: visible,
        data: Uint8Array.from(data).buffer,
        format,
      });
    // Only a picture that can show what is behind it keeps its transparency.
    const seeThrough =
      Boolean(mask) ||
      alpha < 0.999 ||
      !upright ||
      Boolean(image.getMask()) ||
      Boolean(obj?.hasSMask || obj?.isMask);
    if (seeThrough) {
      const pixmap = drawMasked() ?? draw(true);
      try {
        const pixels = pixmap.getPixels();
        let opaque = true;
        for (let i = 3; i < pixels.length; i += 4)
          if (pixels[i] !== 255) {
            opaque = false;
            break;
          }
        if (!opaque) {
          push(pixmap.asPNG(), 'png');
          return;
        }
      } finally {
        pixmap.destroy();
      }
    }
    const pixmap = draw(false);
    try {
      push(jpeg ? pixmap.asJPEG(92, false) : pixmap.asPNG(), jpeg ? 'jpg' : 'png');
    } finally {
      pixmap.destroy();
    }
  }

  const device = new mupdf.Device({
    fillPath(path, _evenOdd, ctm, colorspace, color, alpha) {
      if (alpha > 0.02) onPath(path, ctm, toRGB(colorspace, color), undefined, true);
    },
    strokePath(path, stroke, ctm, colorspace, color, alpha) {
      if (alpha > 0.02)
        onPath(path, ctm, toRGB(colorspace, color), stroke.getLineWidth() * expansion(ctm), false);
    },
    clipPath(path, _evenOdd, ctm) {
      pushClip(path.getBounds(noStroke, ctm) as Rect);
    },
    clipStrokePath(path, stroke, ctm) {
      pushClip(path.getBounds(stroke, ctm) as Rect);
    },
    clipText(text, ctm) {
      pushClip(text.getBounds(noStroke, ctm) as Rect);
    },
    clipStrokeText(text, stroke, ctm) {
      pushClip(text.getBounds(stroke, ctm) as Rect);
    },
    clipImageMask(_image, ctm) {
      const corners = [apply(ctm, 0, 0), apply(ctm, 1, 1), apply(ctm, 1, 0), apply(ctm, 0, 1)];
      pushClip([
        Math.min(...corners.map((p) => p[0])),
        Math.min(...corners.map((p) => p[1])),
        Math.max(...corners.map((p) => p[0])),
        Math.max(...corners.map((p) => p[1])),
      ]);
    },
    popClip() {
      if (clips.length > 1) clips.pop();
    },
    fillShade(_shade, _ctm, alpha) {
      if (!tiles && alpha > 0.02 && !empty(clip())) shapes.push({ bbox: clip() });
    },
    fillImage(image, ctm, alpha) {
      picture(image, ctm, alpha);
    },
    fillImageMask(image, ctm, colorspace, color, alpha) {
      picture(image, ctm, alpha, { cs: colorspace, color });
    },
    beginTile(area) {
      tiles++;
      const bbox = intersect(area as Rect, clip());
      if (!empty(bbox)) shapes.push({ bbox });
      return 0;
    },
    endTile() {
      tiles = Math.max(0, tiles - 1);
    },
  });
  try {
    page.run(device, pageToLayout);
    device.close();
  } finally {
    device.destroy();
  }
  return { rules, fills, shapes, pictures };
}

interface Look {
  font: string;
  lineHeight: number;
  size: number;
  bold: boolean;
  italic: boolean;
  color: RGB;
}

function lookOf(run: TextRun, fonts: Record<string, FontInfo>): Look {
  const info = fonts[run.fontKey];
  const facts: FontFacts | undefined = info
    ? {
        baseName: info.baseName,
        serif: info.serif,
        fixedPitch: info.fixedPitch,
        ascent: info.ascent,
        descent: info.descent,
      }
    : undefined;
  // Text that recognition added is set in a font with no letters of its own: it gets a plain one.
  const glyphless = /glyphless/i.test(info?.baseName ?? '');
  const font = glyphless ? 'Arial' : wordFamily(facts);
  const colour = run.renderMode === 1 || run.renderMode === 5 ? run.stroke : run.fill;
  return {
    font,
    lineHeight: lineHeight(font, glyphless ? undefined : facts),
    size: run.userSize,
    bold: Boolean(info?.bold) || HEAVY.test(info?.baseName ?? '') || run.renderMode === 2,
    italic: Boolean(info?.italic) || hasSimulatedItalic(run),
    color: run.renderMode === 3 ? [0, 0, 0] : ((colour ?? [0, 0, 0]) as RGB),
  };
}
const sameLook = (a: WordRun, b: WordRun) =>
  a.font === b.font &&
  Math.abs(a.size - b.size) < 0.05 &&
  a.bold === b.bold &&
  a.italic === b.italic &&
  a.script === b.script &&
  a.rtl === b.rtl &&
  a.color.every((c, i) => Math.abs(c - b.color[i]) < 0.01);

/**
 * Letters no one typed: the stretch LibreOffice puts into justified Arabic (a kashida) comes back as the letter
 * before it, again, and a replacement character; control and replacement characters are left out.
 */
export function cleanPieces(texts: string[]): string[] {
  const out: string[][] = texts.map(() => []);
  const kept: { piece: number; c: string }[] = [];
  texts.forEach((text, i) => {
    for (const c of text) {
      const n = c.codePointAt(0) ?? 0;
      if ((n < 32 && n !== 9 && n !== 10) || n === 0x7f || n === 0xfffd) {
        const k = kept.length;
        if (k >= 2 && kept[k - 1].c === kept[k - 2].c && /\p{Script=Arabic}/u.test(kept[k - 1].c)) {
          const gone = kept.pop();
          if (gone) out[gone.piece].pop();
        }
        continue;
      }
      kept.push({ piece: i, c });
      out[i].push(c);
    }
  });
  return out.map((cs) => cs.join(''));
}

/** One paragraph of the page, as runs of one look each, line by line, in reading order. */
function readParagraph(
  p: Paragraph,
  model: PageModel,
  userToLayout: Matrix,
  id: number,
  visible: Rect,
): WordParagraph | undefined {
  const lines: WordLine[] = [];
  // the part of the page that shows (its crop box): text outside it is not on the page a person sees
  const shows = (r: Rect) => inside(visible, (r[0] + r[2]) / 2, (r[1] + r[3]) / 2);
  let cropped = false;
  for (const line of p.lines) {
    let cut = false;
    const rtlLine = line.direction === 'rtl';
    const pieces = linePieces(line.runs, line.direction);
    const texts = cleanPieces(pieces.map((piece) => piece.text));
    const runs: WordRun[] = [];
    let previous: { run: TextRun; x1: number } | undefined;
    // the size of the words of the line, not of a raised mark beside them
    const words = line.runs.filter((r) => line.rises?.[r.id] === undefined);
    const mainSize = Math.max(...(words.length ? words : line.runs).map((r) => r.userSize));
    for (const [k, piece] of pieces.entries()) {
      let bbox = transformRect(piece.run.bbox, userToLayout) as Rect;
      // letters outside the part of the page that shows are left out
      const glyphBoxes = piece.run.glyphs.map((g) => transformRect(g.bbox, userToLayout) as Rect);
      let keep: boolean[] | undefined;
      if (!within(visible, bbox)) {
        cut = true;
        const byLetter =
          !rtlLine &&
          texts[k] === piece.text &&
          [...piece.text].length === glyphBoxes.length &&
          piece.text.length === glyphBoxes.length;
        if (!byLetter) {
          if (!shows(bbox)) continue;
        } else {
          keep = glyphBoxes.map(shows);
          const kept = glyphBoxes.filter((_, i) => keep![i]);
          if (!kept.length) continue;
          bbox = [
            Math.min(...kept.map((b) => b[0])),
            bbox[1],
            Math.max(...kept.map((b) => b[2])),
            bbox[3],
          ];
        }
      }
      const look = lookOf(piece.run, model.fonts);
      let script: WordRun['script'];
      const rise = line.rises?.[piece.run.id];
      if (rise !== undefined && Math.abs(rise) > look.size * 0.1)
        script = rise > 0 ? 'super' : 'sub';
      // A gap on the line without a space letter is a space (words placed one by one, the number of a list).
      if (!rtlLine && previous && previous.run !== piece.run) {
        const gap = bbox[0] - previous.x1;
        const last = runs[runs.length - 1];
        if (
          gap > Math.min(look.size, previous.run.userSize) * 0.2 &&
          last &&
          !/\s$/u.test(last.text) &&
          !/^\s/u.test(piece.text)
        ) {
          last.text += ' ';
          if (last.xs) last.xs.push(last.x1);
        }
      }
      // where each letter starts, when there is one glyph for each letter (left to right lines only)
      const glyphs = piece.run.glyphs;
      const text = keep ? [...texts[k]].filter((_, i) => keep![i]).join('') : texts[k];
      if (!text) continue;
      // (a space the reading put after the number of a list item stands where the number ends)
      const xs = keep
        ? glyphBoxes.filter((_, i) => keep![i]).map((b) => b[0])
        : rtlLine || text !== piece.text
          ? undefined
          : [...piece.text].length === glyphs.length && piece.text.length === glyphs.length
            ? glyphBoxes.map((b) => b[0])
            : /^\s+$/u.test(piece.text)
              ? Array.from(piece.text, () => previous?.x1 ?? bbox[2])
              : undefined;
      const run: WordRun = {
        text,
        font: look.font,
        lineHeight: look.lineHeight,
        // a raised or lowered mark is set at the size of its line: Word makes it small itself
        size: script ? mainSize : look.size,
        bold: look.bold,
        italic: look.italic,
        color: look.color,
        ...(script ? { script } : {}),
        rtl: ARABIC.test(text) || (rtlLine && !/[\p{L}\p{N}]/u.test(text)),
        x0: bbox[0],
        x1: bbox[2],
        ...(xs ? { xs } : {}),
      };
      const last = runs[runs.length - 1];
      if (
        last &&
        sameLook(last, run) &&
        (rtlLine || previous?.run === piece.run || Math.abs(bbox[0] - last.x1) < look.size)
      ) {
        last.xs =
          last.xs && run.xs && last.xs.length === last.text.length
            ? [...last.xs, ...run.xs]
            : undefined;
        last.text += run.text;
        last.x0 = Math.min(last.x0, run.x0);
        last.x1 = Math.max(last.x1, run.x1);
        if (!last.xs) delete last.xs;
      } else runs.push(run);
      previous = { run: piece.run, x1: bbox[2] };
    }
    if (cut) cropped = true;
    if (!runs.length) continue;
    const box = [...line.layoutBBox] as Rect;
    if (cut) {
      box[0] = Math.max(box[0], Math.min(...runs.map((r) => r.x0)));
      box[2] = Math.min(box[2], Math.max(...runs.map((r) => r.x1)));
    }
    lines.push({ bbox: box, baseline: line.layoutBaseline, runs, rtl: rtlLine });
  }
  if (!lines.length) return undefined;
  const style = p.dominantStyle;
  const info = model.fonts[style.fontKey];
  const glyphless = /glyphless/i.test(info?.baseName ?? '');
  const facts = info
    ? {
        baseName: info.baseName,
        serif: info.serif,
        fixedPitch: info.fixedPitch,
        ascent: info.ascent,
        descent: info.descent,
      }
    : undefined;
  const font = glyphless ? 'Arial' : wordFamily(facts);
  const allBold = lines.every((l) => l.runs.every((r) => r.bold || !/[\p{L}\p{N}]/u.test(r.text)));
  return {
    type: 'paragraph',
    id,
    bbox: cropped
      ? ([
          Math.min(...lines.map((l) => l.bbox[0])),
          Math.min(...lines.map((l) => l.bbox[1])),
          Math.max(...lines.map((l) => l.bbox[2])),
          Math.max(...lines.map((l) => l.bbox[3])),
        ] as Rect)
      : ([...p.layoutBBox] as Rect),
    lines,
    rtl: p.direction === 'rtl',
    align: p.alignment,
    leading: p.leading > 0 ? p.leading : style.size * 1.2,
    size: style.size,
    font,
    lineHeight: lineHeight(font, glyphless ? undefined : facts),
    bold: allBold,
    ...(p.invisible ? { invisible: true } : {}),
    ...(p.numberStop ? { numberStop: p.numberStop } : {}),
    ...(p.turned ? { turned: true } : {}),
  };
}

/** Whether text is drawn level, the way the page reads (its first letter tells). */
function level(text: mupdf.Text, ctm: Matrix): boolean {
  let answer: boolean | undefined;
  text.walk({
    showGlyph(_font, trm, _glyph, _unicode, wmode) {
      if (answer !== undefined) return;
      const m = concat(trm as Matrix, ctm);
      answer = wmode === 0 && m[0] > 0 && Math.abs(m[1]) <= Math.abs(m[0]) * 0.05;
    },
  });
  return answer ?? true;
}

/** A form field's value as a paragraph where the field is. */
function readFields(
  page: mupdf.PDFPage,
  pageToLayout: Matrix,
  nextId: () => number,
  visible: Rect,
): WordParagraph[] {
  const out: WordParagraph[] = [];
  let widgets: mupdf.PDFWidget[] = [];
  try {
    widgets = page.getWidgets();
  } catch {
    return out;
  }
  for (const widget of widgets) {
    try {
      if (widget.isPushButton() || widget.getFieldType() === 'signature') continue;
      if (widget.getFlags() & 2) continue; // hidden
      let text: string;
      if (widget.isCheckbox() || widget.isRadioButton())
        text = widget.getValue() && widget.getValue() !== 'Off' ? '☒' : '☐';
      else text = widget.getValue();
      if (!text || !text.trim()) continue;
      const rect = transformRect(widget.getRect() as Rect, pageToLayout) as Rect;
      if (!inside(visible, (rect[0] + rect[2]) / 2, (rect[1] + rect[3]) / 2)) continue;
      let size = Math.min(12, Math.max(6, (rect[3] - rect[1]) * 0.65));
      try {
        const da = widget.getDefaultAppearance();
        if (da && da.size > 0) size = da.size;
      } catch {
        // the size from the field's height
      }
      const lines = text.split(/\r\n|\r|\n/);
      const leading = size * 1.2;
      const rtl = ARABIC.test(text);
      out.push({
        type: 'paragraph',
        id: nextId(),
        bbox: rect,
        lines: lines.map((t, i) => ({
          bbox: [rect[0], rect[1] + i * leading, rect[2], rect[1] + (i + 1) * leading] as Rect,
          // one line stands in the middle of its box, more lines from its top
          baseline:
            lines.length === 1
              ? (rect[1] + rect[3]) / 2 + size * 0.35
              : rect[1] + 2 + i * leading + size,
          rtl,
          runs: [
            {
              text: t,
              font: 'Arial',
              lineHeight: 1.15,
              size,
              bold: false,
              italic: false,
              color: [0, 0, 0],
              rtl,
              x0: rect[0],
              x1: rect[2],
            },
          ],
        })),
        rtl,
        align: rtl ? 'right' : 'left',
        leading,
        size,
        font: 'Arial',
        lineHeight: 1.15,
        bold: false,
        field: true,
      });
    } catch {
      // a field that cannot be read is left out
    }
  }
  return out;
}

/** Links to web addresses and e-mail, where they are on the page. */
function readLinks(page: mupdf.PDFPage, pageToLayout: Matrix) {
  const out: { rect: Rect; uri: string }[] = [];
  let links: mupdf.Link[] = [];
  try {
    links = page.getLinks();
  } catch {
    return out;
  }
  for (const link of links) {
    try {
      const uri = link.getURI();
      if (!link.isExternal() || !/^(https?:|mailto:)/i.test(uri)) continue;
      out.push({ rect: transformRect(link.getBounds() as Rect, pageToLayout) as Rect, uri });
    } finally {
      link.destroy();
    }
  }
  return out;
}

/**
 * Everything the Word export reads from a page, and a way to draw parts of it: `render` makes a picture of an
 * area (a chart drawn with lines and shapes) or of the whole page (a scan). Call `close` when done.
 */
export function scanPage(pdf: mupdf.PDFDocument, index: number) {
  const model = interpretPage(pdf, index);
  // text in a spot colour or a palette: the colour it is drawn in, not a guess (see colours.ts)
  trueTextColours(pdf, index, model);
  const basis = layoutBasis(model);
  const pageToLayout = concat(invert(model.userToPage), basis.userToLayout);
  let id = 0;
  const nextId = () => ++id;
  const paragraphs: WordParagraph[] = [];
  for (const p of detectParagraphs(model)) {
    const read = readParagraph(p, model, basis.userToLayout, nextId(), [
      0,
      0,
      basis.width,
      basis.height,
    ]);
    if (read) paragraphs.push(read);
  }
  const images: ImageInfo[] = flattenObjects(model.objects)
    .filter((o): o is ImageObj => o.kind === 'image')
    .map((obj) => ({ bbox: transformRect(obj.bbox, basis.userToLayout) as Rect, obj }));
  const page = pdf.loadPage(index) as mupdf.PDFPage;
  const size = { width: basis.width, height: basis.height };
  const drawing = scanDrawing(pdf, page, pageToLayout, size, images, nextId);
  const primitives: Primitives = {
    ...size,
    paragraphs,
    ...drawing,
    links: readLinks(page, pageToLayout),
    fields: readFields(page, pageToLayout, nextId, [0, 0, size.width, size.height]),
  };
  return {
    primitives,
    nextId,
    /** A picture of the text in `rect` that does not read level (a label up the side, a stamp across the page). */
    renderTurned(rect: Rect, dpi: number): WordPicture {
      const w = rect[2] - rect[0];
      const h = rect[3] - rect[1];
      const scale = Math.min(dpi / 72, MAX_SIDE / w, MAX_SIDE / h, Math.sqrt(MAX_PIXELS / (w * h)));
      const width = Math.max(1, Math.round(w * scale));
      const height = Math.max(1, Math.round(h * scale));
      const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], true);
      try {
        clearPixmap(pixmap, true);
        const draw = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
        const toPixmap: Matrix = [
          width / w,
          0,
          0,
          height / h,
          -rect[0] * (width / w),
          -rect[1] * (height / h),
        ];
        const filter = new mupdf.Device({
          fillText(text, ctm, colorspace, color, alpha) {
            if (!level(text, ctm))
              draw.fillText(text, concat(ctm, toPixmap), colorspace, color as mupdf.Color, alpha);
          },
          strokeText(text, stroke, ctm, colorspace, color, alpha) {
            if (!level(text, ctm))
              draw.strokeText(
                text,
                stroke,
                concat(ctm, toPixmap),
                colorspace,
                color as mupdf.Color,
                alpha,
              );
          },
        });
        try {
          page.run(filter, pageToLayout);
          filter.close();
          draw.close();
        } finally {
          filter.destroy();
          draw.destroy();
        }
        return {
          type: 'picture',
          id: nextId(),
          bbox: rect,
          data: Uint8Array.from(pixmap.asPNG()).buffer,
          format: 'png',
          behind: true,
        };
      } finally {
        pixmap.destroy();
      }
    },
    /** A picture of `rect` (the whole page when absent) at `dpi`, with nothing behind it. */
    render(rect: Rect | undefined, dpi: number, format: 'png' | 'jpg' = 'png'): WordPicture {
      const area: Rect = rect ?? [0, 0, size.width, size.height];
      let scale = dpi / 72;
      const w = area[2] - area[0];
      const h = area[3] - area[1];
      scale = Math.min(scale, MAX_SIDE / w, MAX_SIDE / h, Math.sqrt(MAX_PIXELS / (w * h)));
      const width = Math.max(1, Math.round(w * scale));
      const height = Math.max(1, Math.round(h * scale));
      const alpha = format === 'png';
      const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], alpha);
      try {
        clearPixmap(pixmap, alpha);
        const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
        try {
          page.run(
            device,
            concat(pageToLayout, [
              width / w,
              0,
              0,
              height / h,
              -area[0] * (width / w),
              -area[1] * (height / h),
            ]),
          );
          device.close();
        } finally {
          device.destroy();
        }
        const data = format === 'jpg' ? pixmap.asJPEG(85, false) : pixmap.asPNG();
        return {
          type: 'picture',
          id: nextId(),
          bbox: area,
          data: Uint8Array.from(data).buffer,
          format,
        };
      } finally {
        pixmap.destroy();
      }
    },
    close() {
      page.destroy();
    },
  };
}
export type PageScan = ReturnType<typeof scanPage>;
