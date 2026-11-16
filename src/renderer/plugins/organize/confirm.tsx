/** The question asked before pages are deleted, from the grid and from the thumbnail sidebar alike. */
import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import { formatPageRange } from '../../../engine/pages/range';
import { Button, Dialog } from '../../ui';
import { SpaceStaysHere } from './menu';

interface Question {
  title: string;
  detail: string;
  action: string;
  resolve: (yes: boolean) => void;
}

const useQuestion = create<{ question: Question | null }>(() => ({ question: null }));

function ask(question: Omit<Question, 'resolve'>): Promise<boolean> {
  // A new question replaces one that is still open; the old one counts as "no".
  useQuestion.getState().question?.resolve(false);
  return new Promise<boolean>((resolve) => useQuestion.setState({ question: { ...question, resolve } }));
}

/** Words of the question for deleting the pages at these places (zero-based). */
export function deleteQuestion(indices: readonly number[]): { title: string; detail: string } {
  const undo = indices.length === 1 ? 'You can bring it back with Undo (Ctrl+Z).' : 'You can bring them back with Undo (Ctrl+Z).';
  if (indices.length === 1) return { title: `Delete page ${indices[0] + 1}?`, detail: undo };
  const range = formatPageRange(indices);
  const which = range.length <= 60 ? `Pages ${range} will be removed. ` : '';
  return { title: `Delete ${indices.length.toLocaleString()} pages?`, detail: `${which}${undo}` };
}

export function confirmDelete(indices: readonly number[]): Promise<boolean> {
  return ask({ ...deleteQuestion(indices), action: 'Delete' });
}

/** Shows the open question, if any. Rendered once by the Organize plugin. */
export function QuestionDialog() {
  const question = useQuestion((s) => s.question);
  const yes = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // After the dialog has put the focus on its first control: Enter confirms, Esc cancels.
    if (question) yes.current?.focus();
  }, [question]);
  if (!question) return null;
  const answer = (value: boolean) => {
    useQuestion.setState({ question: null });
    question.resolve(value);
  };
  return (
    <SpaceStaysHere>
      <Dialog key={question.title} title={question.title} onClose={() => answer(false)}>
        <p className="organize-question">{question.detail}</p>
        <footer>
          <Button type="button" onClick={() => answer(false)}>
            Cancel
          </Button>
          <button ref={yes} type="button" className="primary" onClick={() => answer(true)}>
            {question.action}
          </button>
        </footer>
      </Dialog>
    </SpaceStaysHere>
  );
}
