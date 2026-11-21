import type { BrowserWindowConstructorOptions } from 'electron';

/** The name people see. (The folder for settings keeps the package name on every system.) */
export const APP_NAME = 'Garnet PDF';

/** The parts of Electron's `app` that `nameForKeychain` uses. */
interface NamedApp {
  isPackaged: boolean;
  getPath(name: 'userData'): string;
  setName(name: string): void;
  setPath(name: 'userData', path: string): void;
}

/**
 * On a Mac the key that protects recovery copies of password-protected files is kept in the
 * Keychain, under the app's name followed by "Safe Storage". macOS shows that name to the person
 * when it asks whether the app may use the key, so it has to be the name people know: "Garnet PDF
 * Safe Storage", not the package name. The folder for settings stays exactly where it was.
 *
 * Must run before the app is ready. Windows and Linux are left alone: there the name decides where
 * the settings of the published versions are found. An app run from source is left alone too, so a
 * developer's test run never shares a Keychain item with the installed app.
 */
export function nameForKeychain(app: NamedApp, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'darwin' || !app.isPackaged) return;
  const data = app.getPath('userData');
  app.setName(APP_NAME);
  app.setPath('userData', data);
}

/** Height of the app's own title bar (the strip with the document tabs), in CSS pixels. */
export const TITLE_BAR_HEIGHT = 42;

/**
 * Where the three window buttons of a Mac (close, minimise, zoom) sit inside the title bar.
 * They are 14 pixels tall; this centres them in the strip and keeps the same gap to the left edge.
 */
export const TRAFFIC_LIGHTS = { x: 14, y: (TITLE_BAR_HEIGHT - 14) / 2 };

/**
 * The colour of the window before its page is drawn (backgroundColor in index.ts), on every system and
 * in both looks. On Windows the system's three window buttons start in it too, with dark symbols, so
 * nothing stands out of the empty window while the app loads.
 */
export const WINDOW_BEFORE_LOAD = '#f7f8fa';
const SYMBOLS_BEFORE_LOAD = '#273448';

/**
 * The file row behind the three window buttons that Windows draws (minimise, maximise, close): its
 * colour and the colour of the buttons' symbols, in the light and in the dark look. Windows paints
 * that strip in ONE flat colour, so these are the colours of the row itself at its right end:
 * --frame and --frame-text in renderer/styles/tokens.css (a test keeps the two in step).
 */
export const FRAME_COLOURS = {
  light: { color: '#150d10', symbolColor: '#f7f0f2' },
  dark: { color: '#262a32', symbolColor: '#eef0f5' },
} as const;

/** The choice of a look in Settings. */
export type Theme = 'light' | 'dark' | 'system';

/** Whether the window shows its dark look: the person's choice, or the system's when left to it. */
export function darkLook(theme: Theme, systemIsDark: boolean): boolean {
  return theme === 'dark' || (theme === 'system' && systemIsDark);
}

/**
 * The strip of the window buttons on Windows. It ends where the line under the file row begins (the
 * row is TITLE_BAR_HEIGHT tall, its last pixel is that line), so the line runs on under the buttons.
 * Without a look: as the window opens. With one (index.ts gives it as soon as the page is drawn and
 * asks for its settings): the colours of the file row in that look.
 */
export function windowButtons(dark?: boolean): {
  color: string;
  symbolColor: string;
  height: number;
} {
  const colours =
    dark === undefined
      ? { color: WINDOW_BEFORE_LOAD, symbolColor: SYMBOLS_BEFORE_LOAD }
      : FRAME_COLOURS[dark ? 'dark' : 'light'];
  return { ...colours, height: TITLE_BAR_HEIGHT - 1 };
}

/**
 * How the window frame is drawn on each system.
 * - Mac: the system's own window buttons stay, inset into the app's title bar. The window keeps its
 *   shadow, rounded corners, full screen and the double-click that zooms or minimises as the user
 *   chose in System Settings.
 * - Windows: the system draws minimise, maximise and close over the right end of the title bar: in the
 *   colour of the empty window at first, then in the colours of the file row (see windowButtons).
 * - Linux: no frame; the app draws its own three buttons.
 */
export function windowChrome(platform: NodeJS.Platform): BrowserWindowConstructorOptions {
  if (platform === 'darwin')
    return { titleBarStyle: 'hiddenInset', trafficLightPosition: { ...TRAFFIC_LIGHTS } };
  if (platform === 'win32') return { titleBarStyle: 'hidden', titleBarOverlay: windowButtons() };
  return { titleBarStyle: 'hidden', frame: false };
}

/**
 * The system the window is told it runs on. Tests of an app run from source may ask for another one
 * (GARNET_TEST_PLATFORM=darwin) to look at the Mac layout and Mac key hints on a different machine.
 * An installed app always reports the real system.
 */
export function reportedPlatform(
  packaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
  actual: NodeJS.Platform = process.platform,
): NodeJS.Platform {
  const asked = env.GARNET_TEST_PLATFORM;
  if (!packaged && (asked === 'darwin' || asked === 'win32' || asked === 'linux')) return asked;
  return actual;
}
