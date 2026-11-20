/**
 * Where every tool sits: six jobs across the top, one row of tools under the job that is picked.
 *
 * Nothing here is a tool of its own. Every entry is a way into a command a part of the application
 * registers; its name comes from names.ts. An entry whose command is not there is left out.
 */
import type { ComponentType } from 'react';
import {
  Calendar,
  Check,
  CircleCheck,
  CopyPlus,
  Crop,
  Droplet,
  Eraser,
  FileOutput,
  FilePlus2,
  FileSearch,
  FileStack,
  FileType,
  Files,
  Hash,
  Highlighter,
  ImageDown,
  ImagePlus,
  Images,
  Info,
  KeyRound,
  ListChecks,
  Lock,
  LockOpen,
  MessageSquare,
  MessageSquareText,
  PenLine,
  PencilLine,
  RectangleHorizontal,
  Replace,
  RotateCcw,
  RotateCw,
  Scissors,
  Shapes,
  ShieldCheck,
  Shrink,
  Signature,
  SquareCheckBig,
  SquarePen,
  Stamp,
  StickyNote,
  TextCursorInput,
  TextSelect,
  Trash2,
  Type,
  Undo2,
  X,
} from 'lucide-react';
import type { Mode } from './plugin-host/types';

export type Icon = ComponentType<{ size?: number }>;

/** One tool. `fold`: 3 leaves the row first when the window is narrow, then 2, then 1; none stays longest. */
export interface ToolEntry {
  command: string;
  icon?: Icon;
  fold?: 1 | 2 | 3;
}
/** Several tools of one kind behind one word. With `first`, a click on the word starts the first of them. */
export interface GroupEntry {
  group: string;
  icon: Icon;
  items: ToolEntry[];
  first?: boolean;
  fold?: 1 | 2 | 3;
}
export type RowEntry = ToolEntry | GroupEntry | 'separator';

export interface Job {
  /** The mode the rest of the application knows this job by. */
  mode: Mode;
  /** The word on the tab. */
  label: string;
  /** The small words under it: what is inside. */
  inside: string;
  icon: Icon;
  row: RowEntry[];
  /** Tools that always live under More (the less used ones). */
  more?: ToolEntry[];
  /** What the More button of this row is called. */
  moreLabel?: string;
  /** One line under the row: what to do next. */
  tip?: [string, string];
}

export const JOBS: Job[] = [
  {
    mode: 'Edit',
    label: 'Edit',
    inside: 'text, pictures, logos',
    icon: SquarePen,
    row: [
      { command: 'edit.text', icon: TextCursorInput },
      { command: 'edit-text.add', icon: Type },
      { command: 'objects.add', icon: ImagePlus },
      { command: 'objects.replace', icon: Replace, fold: 2 },
      { command: 'objects.crop', icon: Crop, fold: 2 },
      { command: 'erase.area', icon: Eraser, fold: 2 },
    ],
    tip: ['Click any text to change it.', 'Click a picture to move it, replace it or delete it.'],
  },
  {
    mode: 'Organize',
    label: 'Pages',
    inside: 'delete, rotate, combine',
    icon: Files,
    row: [
      { command: 'pageTools.insert', icon: FilePlus2 },
      { command: 'organize.combine', icon: FileStack },
      { command: 'organize.rotateLeft', icon: RotateCcw },
      { command: 'organize.rotateRight', icon: RotateCw },
      { command: 'organize.delete', icon: Trash2 },
      { command: 'pageTools.extract', icon: CopyPlus, fold: 1 },
      { command: 'pageTools.split', icon: Scissors, fold: 2 },
      { command: 'pageTools.crop', icon: Crop, fold: 2 },
      { command: 'pageTools.headerFooter', icon: Hash, fold: 2 },
      { command: 'pageTools.watermark', icon: Droplet, fold: 3 },
    ],
    more: [
      { command: 'pageTools.insertBlank' },
      { command: 'pageTools.replace' },
      { command: 'pageTools.deletePages' },
      { command: 'organize.duplicate' },
      { command: 'pageTools.pageSize' },
      { command: 'pageTools.nup' },
      { command: 'pageTools.background' },
      { command: 'pageTools.labels' },
      { command: 'pageTools.blank' },
      { command: 'organize.reverse' },
      { command: 'pageTools.interleave' },
    ],
    moreLabel: 'More page tools',
    tip: [
      'Click a page, then pick what to do with it.',
      'Drag pages to put them in another order.',
    ],
  },
  {
    mode: 'Comment',
    label: 'Comment',
    inside: 'highlight, notes, draw',
    icon: MessageSquare,
    row: [
      {
        group: 'Highlight',
        icon: Highlighter,
        first: true,
        items: [
          { command: 'comment.tool.highlight' },
          { command: 'comment.tool.underline' },
          { command: 'comment.tool.strike' },
          { command: 'comment.tool.squiggly' },
        ],
      },
      { command: 'comment.tool.note', icon: StickyNote },
      { command: 'comment.tool.textbox', icon: Type },
      {
        group: 'Shapes',
        icon: Shapes,
        items: [
          { command: 'comment.tool.rect' },
          { command: 'comment.tool.ellipse' },
          { command: 'comment.tool.line' },
          { command: 'comment.tool.arrow' },
          { command: 'comment.tool.polyline' },
          { command: 'comment.tool.polygon' },
          { command: 'comment.tool.cloud' },
          { command: 'comment.tool.callout' },
        ],
      },
      { command: 'comment.tool.ink', icon: PencilLine },
      { command: 'comment.tool.stamp', icon: Stamp },
      'separator',
      { command: 'comment.list', icon: MessageSquareText, fold: 2 },
      { command: 'comment.flatten', icon: SquareCheckBig, fold: 2 },
    ],
    more: [{ command: 'comment.tool.select' }],
    tip: ['Pick a tool, then click or drag on the page.', 'Press Escape to put the tool down.'],
  },
  {
    mode: 'Fill & Sign',
    label: 'Fill & Sign',
    inside: 'signature, forms, dates',
    icon: Signature,
    row: [
      { command: 'fillsign.sign', icon: Signature },
      { command: 'fillsign.initials', icon: PenLine },
      { command: 'fillsign.text', icon: Type },
      { command: 'fillsign.date', icon: Calendar },
      { command: 'fillsign.tick', icon: Check },
      { command: 'fillsign.cross', icon: X },
      { command: 'fillsign.dot', icon: CircleCheck, fold: 2 },
      'separator',
      { command: 'fillsign.highlight', icon: ListChecks, fold: 2 },
      { command: 'fillsign.reset', icon: Undo2, fold: 2 },
      {
        group: 'Make it permanent',
        icon: SquareCheckBig,
        fold: 2,
        items: [{ command: 'fillsign.flattenForm' }, { command: 'fillsign.flattenItems' }],
      },
    ],
    tip: ['Click a box on the page to fill it in.', 'Pick Signature to sign.'],
  },
  {
    mode: 'Protect',
    label: 'Protect',
    inside: 'password, black out',
    icon: Lock,
    row: [
      { command: 'protect.addPassword', icon: KeyRound },
      { command: 'protect.removePassword', icon: LockOpen },
      'separator',
      { command: 'protect.markArea', icon: RectangleHorizontal },
      { command: 'protect.markSelection', icon: TextSelect, fold: 2 },
      { command: 'protect.findRedact', icon: FileSearch, fold: 2 },
      { command: 'protect.apply', icon: CircleCheck, fold: 1 },
      'separator',
      { command: 'protect.sanitize', icon: ShieldCheck, fold: 3 },
    ],
    tip: [
      'Mark what to hide, then press Finish blacking out.',
      'Nothing is removed until you finish.',
    ],
  },
  {
    mode: 'Tools',
    label: 'Convert',
    inside: 'Word, pictures, smaller file',
    icon: FileOutput,
    row: [
      { command: 'word.export', icon: FileType },
      { command: 'export.pagesAsImages', icon: ImageDown },
      { command: 'export.imagesToPdf', icon: Images },
      'separator',
      { command: 'tools.reduceSize', icon: Shrink },
      { command: 'docPanels.properties', icon: Info, fold: 2 },
    ],
  },
];

/** The line under the tabs while no job is picked. */
export const OPEN_TIP: [string, string] = [
  'Pick a job above.',
  'To change a word, choose Edit and click the text.',
];

export const jobFor = (mode: Mode): Job | undefined => JOBS.find((job) => job.mode === mode);

/** What the start screen offers by name. Each opens a file when none is open, then the job. */
export interface StartJob {
  title: string;
  about: string;
  icon: Icon;
  /** The job to show. */
  mode?: Mode;
  /** The tool to start. */
  command?: string;
  /** True when the tool asks for its own files and needs no document open first. */
  standalone?: boolean;
}
export const START_JOBS: StartJob[] = [
  { title: 'Edit text', about: 'Change words and pictures', icon: SquarePen, mode: 'Edit' },
  {
    title: 'Signature',
    about: 'Add your signature',
    icon: Signature,
    mode: 'Fill & Sign',
    command: 'fillsign.sign',
  },
  {
    title: 'Combine files',
    about: 'Join PDFs into one',
    icon: FileStack,
    command: 'organize.combine',
    standalone: true,
  },
  {
    title: 'PDF to Word',
    about: 'A file you can edit',
    icon: FileType,
    mode: 'Tools',
    command: 'word.export',
  },
  {
    title: 'Make the file smaller',
    about: 'Easier to email',
    icon: Shrink,
    mode: 'Tools',
    command: 'tools.reduceSize',
  },
  {
    title: 'Add a password',
    about: 'Choose who can open it',
    icon: KeyRound,
    mode: 'Protect',
    command: 'protect.addPassword',
  },
  {
    title: 'Black out an area',
    about: 'Hide it for good',
    icon: RectangleHorizontal,
    mode: 'Protect',
    command: 'protect.markArea',
  },
  { title: 'Pages', about: 'Move, rotate, delete', icon: Files, mode: 'Organize' },
];
