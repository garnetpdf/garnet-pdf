/**
 * What stands in for a page the engine cannot show: a page it gave up on because drawing it never finishes
 * ("too complex", with a way to try again), or a page that holds something this version cannot decode.
 * Calm on purpose: nothing is wrong with the file, and the rest of the document works as usual.
 */
import { useState } from 'react';
import { Hourglass, ImageOff, RotateCw } from 'lucide-react';
import type { PageId } from '../../shared/engine-api';
import { NOT_SHOWN_TEXT } from '../../engine/guard';
import { notShownActions, usePageBlocked } from './not-shown-store';
import './not-shown.css';

export type NotShownReason = 'too-complex' | 'undecodable' | 'failed';

const WORDS: Record<NotShownReason, string> = {
  'too-complex': 'This page is too complex to show',
  undecodable: NOT_SHOWN_TEXT,
  failed: 'This page could not be shown. The file itself is not changed.',
};

export function PageNotShown({
  docId,
  pageId,
  reason,
  small = false,
}: {
  docId: string;
  pageId: PageId;
  reason: NotShownReason;
  /** For thumbnails: short words, a compact button. */
  small?: boolean;
}) {
  const [trying, setTrying] = useState(false);
  const Icon = reason === 'too-complex' ? Hourglass : ImageOff;
  return (
    <div
      className={`page-not-shown${small ? ' small' : ''}`}
      role="status"
      data-testid="page-not-shown"
      data-reason={reason}
    >
      {/* The words stay in sight while a tall page is scrolled through. */}
      <div className="page-not-shown-body">
        <Icon size={small ? 15 : 26} aria-hidden="true" />
        <p>{small && reason !== 'too-complex' ? 'Cannot be shown yet' : WORDS[reason]}</p>
        {reason === 'too-complex' && (
          <button
            type="button"
            className="page-not-shown-retry"
            disabled={trying}
            // The page may sit inside something clickable or draggable (a thumbnail, an Organise tile).
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              setTrying(true);
              void (notShownActions.retry?.(docId, pageId) ?? Promise.resolve()).finally(() =>
                setTrying(false),
              );
            }}
          >
            {!small && <RotateCw size={14} aria-hidden="true" />}
            Try again
          </button>
        )}
      </div>
    </div>
  );
}

/** For page tiles drawn elsewhere (the Organise grid): the placeholder when the page is not shown, else nothing. */
export function NotShownMark({ docId, pageId }: { docId: string; pageId: PageId }) {
  const blocked = usePageBlocked(docId, pageId);
  return blocked ? <PageNotShown docId={docId} pageId={pageId} reason="too-complex" small /> : null;
}
