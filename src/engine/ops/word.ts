import type { EngineContext } from '../context';
import type { PageId } from '../../shared/engine-api';
import type { OperationRequest } from './core';
import type { WordPage } from '../word/model';
import { scanPage } from '../word/scan';
import { layoutPage } from '../word/layout';
import { shapeDocument } from '../word/document';
import { writeDocx } from '../word/docx';

export interface WordFile {
  bytes: ArrayBuffer;
  pictures: number;
  tables: number;
  headings: number;
}

declare module '../../shared/engine-api' {
  interface EngineOps {
    /**
     * Reads one page for the Word export: its paragraphs, tables, lists, pictures and drawings, where they stand.
     * The document is only read.
     */
    'word.page': { args: { docId: string; pageId: PageId }; result: WordPage };
    /**
     * Writes the Word file from pages read with word.page, in their order. The document named by docId only
     * routes the call and is not changed.
     */
    'word.build': { args: { docId: string; pages: WordPage[]; title: string }; result: WordFile };
  }
}

/** Pictures of the page (drawings, a scanned page) are drawn at this resolution. */
const DPI = 200;

export const namespace = 'word';
export const ops = {
  'word.page': (ctx: EngineContext, args: { docId: string; pageId: PageId }): WordPage => {
    const { pdf } = ctx.get(args.docId);
    const index = ctx.pageIndex(args.docId, args.pageId);
    const scan = scanPage(pdf, index);
    try {
      return layoutPage(scan.primitives, index, {
        render: (rect) => scan.render(rect, DPI),
        renderTurned: (rect) => scan.renderTurned(rect, DPI),
        renderPage: () => scan.render(undefined, DPI, 'jpg'),
        nextId: scan.nextId,
      });
    } finally {
      scan.close();
    }
  },
  'word.build': async (
    ctx: EngineContext,
    args: { docId: string; pages: WordPage[]; title: string },
    request: OperationRequest,
  ): Promise<WordFile> => {
    ctx.get(args.docId);
    if (!args.pages.length) throw new Error('Choose at least one page.');
    const doc = shapeDocument(args.pages);
    return writeDocx(doc, {
      title: args.title,
      step: async (done, total) => {
        if (request.cancelled()) throw new Error('CANCELLED');
        request.progress({ done, total });
        await request.yield();
      },
    });
  },
};
