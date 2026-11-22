/**
 * The name of every tool, in one place.
 *
 * A tool has ONE name wherever it shows: on its button, in the list a start tile opens, in "Find a tool".
 * The parts that bring the tools register them under their working titles; the name people read is set
 * here. `keywords` are the other words people look for a tool under: only "Find a tool" reads them.
 * `hidden` keeps a command out of "Find a tool" (it needs a place on screen to open from, or it is a
 * second way into a tool that already has a name).
 */
export interface ToolName {
  title: string;
  keywords?: string;
  hidden?: boolean;
}

export const NAMES: Record<string, ToolName> = {
  // The file row: always there.
  'view.open': { title: 'Open', keywords: 'open files load browse import' },
  'view.save': { title: 'Save', keywords: 'keep store' },
  'view.saveAs': { title: 'Save as', keywords: 'save a copy rename duplicate file new name' },
  'view.print': { title: 'Print', keywords: 'printer paper' },
  'view.undo': { title: 'Undo', keywords: 'back revert mistake' },
  'view.redo': { title: 'Redo', keywords: 'again forward' },
  'view.find': { title: 'Find a word', keywords: 'search text look for find in document' },
  'view.settings': { title: 'Settings', keywords: 'options preferences dark theme appearance' },

  // The View menu next to zoom.
  'view.zoomIn': { title: 'Zoom in', keywords: 'bigger larger magnify' },
  'view.zoomOut': { title: 'Zoom out', keywords: 'smaller' },
  'view.rotateView': { title: 'Rotate on screen', keywords: 'turn sideways view rotate view' },
  'view.fullscreen': { title: 'Full screen', keywords: 'fullscreen maximise' },
  'view.sidebar': { title: 'Show or hide the side panel', keywords: 'thumbnails sidebar panel' },
  'view.layout': {
    title: 'Change how pages are laid out',
    keywords: 'one page scrolling two pages side by side layout continuous single',
  },
  'view.hand': { title: 'Drag to move', keywords: 'hand tool pan grab' },
  'view.presentation': { title: 'Slide show', keywords: 'presentation present slides' },
  'view.marquee': { title: 'Zoom into an area', keywords: 'marquee zoom box' },

  // Edit
  'edit.text': { title: 'Edit text', keywords: 'change words typo fix wording rewrite correct' },
  'edit-text.add': { title: 'Add text', keywords: 'new text box write type insert text' },
  'objects.add': { title: 'Add picture', keywords: 'image photo logo insert add image' },
  'objects.replace': {
    title: 'Replace picture',
    keywords: 'image photo swap change replace image',
  },
  'objects.crop': { title: 'Crop picture', keywords: 'image photo trim crop image' },
  'objects.actions': {
    title: 'Turn, flip or layer the selected picture',
    keywords: 'object actions rotate flip bring to front send to back save the picture',
  },
  'erase.area': {
    title: 'Remove a logo or stamp',
    keywords: 'erase delete watermark logo stamp wipe remove',
  },

  // Pages
  'pageTools.insert': { title: 'Add pages', keywords: 'insert pages from another file append' },
  'organize.insert': { title: 'Add pages from a file', hidden: true },
  'organize.combine': { title: 'Combine files', keywords: 'merge join put together append binder' },
  'organize.rotateLeft': {
    title: 'Rotate left',
    keywords: 'turn pages anticlockwise rotate pages',
  },
  'organize.rotateRight': { title: 'Rotate right', keywords: 'turn pages clockwise rotate pages' },
  'organize.delete': { title: 'Delete', keywords: 'remove pages delete selected pages' },
  'organize.duplicate': { title: 'Copy the selected pages', keywords: 'duplicate pages' },
  'organize.reverse': { title: 'Reverse the page order', keywords: 'backwards flip order' },
  'pageTools.extract': {
    title: 'Copy pages to a new file',
    keywords: 'extract pages pull out save some pages separate',
  },
  // The same job as "Copy pages to a new file", with its own choices: by name in "Find a tool" only.
  'export.pagesAsPdf': {
    title: 'Save some pages as a PDF',
    keywords: 'save pages as pdf export pages range',
  },
  'pageTools.split': {
    title: 'Split into separate files',
    keywords: 'split document break up divide separate',
  },
  'pageTools.crop': { title: 'Crop', keywords: 'crop pages trim margins cut edges' },
  'pageTools.headerFooter': {
    title: 'Page numbers and headers',
    keywords: 'header footer numbering bates date page number',
  },
  'pageTools.watermark': { title: 'Watermark', keywords: 'draft confidential stamp across' },
  'pageTools.more': { title: 'More page tools', hidden: true },
  'pageTools.insertBlank': { title: 'Add blank pages', keywords: 'empty page insert blank' },
  'pageTools.replace': { title: 'Replace pages', keywords: 'swap pages' },
  'pageTools.deletePages': {
    title: 'Delete a range of pages',
    keywords: 'remove pages delete pages',
  },
  'pageTools.pageSize': { title: 'Page size', keywords: 'A4 letter resize paper size scale' },
  'pageTools.nup': { title: 'Pages per sheet', keywords: 'n-up two pages on one sheet handout' },
  'pageTools.background': { title: 'Background', keywords: 'page colour color background' },
  'pageTools.labels': { title: 'Page labels', keywords: 'roman numerals page numbering labels' },
  'pageTools.blank': { title: 'Find blank pages', keywords: 'empty pages remove blank' },
  'pageTools.interleave': { title: 'Collate scanned sides', keywords: 'interleave odd even scan' },

  // Comment
  'comment.tool.select': { title: 'Select a comment', keywords: 'pointer arrow pick move comment' },
  'comment.tool.highlight': { title: 'Highlight', keywords: 'marker yellow highlight text' },
  'comment.tool.underline': { title: 'Underline', keywords: 'underline text line under' },
  'comment.tool.strike': {
    title: 'Strike through',
    keywords: 'cross out strikethrough delete text',
  },
  'comment.tool.squiggly': { title: 'Squiggly line', keywords: 'wavy underline squiggly' },
  'comment.tool.note': { title: 'Note', keywords: 'sticky note comment remark' },
  'comment.tool.textbox': { title: 'Type a comment', keywords: 'text comment add text typewriter' },
  'comment.tool.callout': { title: 'Callout', keywords: 'comment with a pointer arrow text' },
  'comment.tool.rect': { title: 'Rectangle', keywords: 'box square shape' },
  'comment.tool.ellipse': { title: 'Ellipse', keywords: 'circle oval shape' },
  'comment.tool.line': { title: 'Line', keywords: 'straight line shape' },
  'comment.tool.arrow': { title: 'Arrow', keywords: 'pointer shape' },
  'comment.tool.polyline': { title: 'Line with corners', keywords: 'polyline zigzag shape' },
  'comment.tool.polygon': { title: 'Polygon', keywords: 'shape many sides' },
  'comment.tool.cloud': { title: 'Cloud', keywords: 'revision cloud shape' },
  'comment.tool.ink': { title: 'Draw', keywords: 'pen pencil freehand ink scribble' },
  'comment.tool.stamp': { title: 'Stamp', keywords: 'approved draft paid rubber stamp' },
  'comment.list': { title: 'Show all comments', keywords: 'comments list review replies' },
  'comment.flatten': {
    title: 'Make comments permanent',
    keywords: 'flatten comments bake burn in lock',
  },

  // Fill & Sign
  'fillsign.sign': { title: 'Signature', keywords: 'sign signing autograph e-sign' },
  'fillsign.initials': { title: 'Initials', keywords: 'sign initial' },
  'fillsign.text': { title: 'Type an answer', keywords: 'fill in form add text write on the line' },
  'fillsign.date': { title: 'Date', keywords: "today's date add date" },
  'fillsign.tick': { title: 'Tick', keywords: 'check mark checkbox yes' },
  'fillsign.cross': { title: 'Cross', keywords: 'x mark no' },
  'fillsign.dot': { title: 'Dot', keywords: 'bullet radio button' },
  'fillsign.highlight': {
    title: 'Show the boxes to fill',
    keywords: 'highlight fields form fields find the gaps',
  },
  'fillsign.reset': { title: 'Clear the form', keywords: 'reset form empty start again' },
  'fillsign.flattenForm': {
    title: 'Make the form permanent',
    keywords: 'flatten form lock answers',
  },
  'fillsign.flattenItems': {
    title: 'Make signatures and text permanent',
    keywords: 'flatten signature lock bake',
  },

  // Protect
  'protect.addPassword': {
    title: 'Add a password',
    keywords: 'lock encrypt protect secure restrict printing permissions',
  },
  'protect.removePassword': { title: 'Remove the password', keywords: 'unlock decrypt unprotect' },
  'protect.markArea': {
    title: 'Black out an area',
    keywords: 'redact hide censor cover remove sensitive mark area',
  },
  'protect.markSelection': {
    title: 'Black out selected text',
    keywords: 'redact hide censor selected words mark selection',
  },
  'protect.findRedact': {
    title: 'Find and black out',
    keywords: 'redact search hide every name number email find and redact',
  },
  'protect.apply': {
    title: 'Finish blacking out',
    keywords: 'apply redactions redact remove for good confirm',
  },
  'protect.sanitize': {
    title: 'Remove author and hidden data',
    keywords: 'sanitize sanitise metadata clean private hidden information scrub',
  },

  // Convert
  'word.export': {
    title: 'PDF to Word',
    keywords: 'docx export to word convert editable document',
  },
  'export.pagesAsImages': {
    title: 'PDF to pictures',
    keywords: 'jpg jpeg png image export pages as images convert screenshot',
  },
  'export.imagesToPdf': {
    title: 'Pictures to PDF',
    keywords: 'jpg jpeg png photos scan images create pdf from images make a pdf',
  },
  'tools.reduceSize': {
    title: 'Make the file smaller',
    keywords: 'compress reduce file size shrink optimise optimize email smaller',
  },
  'docPanels.properties': {
    title: 'File details',
    keywords: 'document properties title author info metadata pages size',
  },
};

/**
 * What to say when a tool is chosen before it can do anything (it used to do nothing, silently).
 */
export const NEEDS: Record<string, string> = {
  'objects.add': 'Finish or cancel the crop first.',
  'objects.replace': 'Click a picture on the page first, then choose Replace picture.',
  'objects.crop': 'Click a picture on the page first, then choose Crop picture.',
  'objects.actions': 'Click a picture on the page first.',
  'fillsign.reset': 'This file has no form boxes to clear.',
  'fillsign.flattenForm': 'This file has no form boxes.',
};

/** A command under the name people see. */
export function named<T extends { id: string; title: string }>(command: T): T {
  const name = NAMES[command.id];
  return name ? ({ ...command, title: name.title, keywords: name.keywords } as T) : command;
}

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9&']+/)
    .filter(Boolean);

/**
 * How well a tool answers what was typed in "Find a tool": 4 it is its name, 3 its name starts with it,
 * 2 its name has it, 1 one of its other words starts with it, 0 not at all. Every typed word must be
 * found.
 */
export function toolMatch(query: string, title: string, keywords = ''): number {
  const asked = words(query);
  if (!asked.length) return query.trim() ? 0 : 1;
  const name = title.toLowerCase();
  const whole = query.trim().toLowerCase();
  if (name === whole) return 4;
  if (name.startsWith(whole)) return 3;
  if (name.includes(whole)) return 2;
  const nameWords = words(title);
  const other = words(keywords);
  let best = 2;
  for (const word of asked) {
    if (nameWords.some((w) => w.startsWith(word))) continue;
    if (other.some((w) => w.startsWith(word))) {
      best = 1;
      continue;
    }
    return 0;
  }
  return best;
}
