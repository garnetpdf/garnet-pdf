/**
 * "Check for updates". Garnet PDF never goes online, so it cannot look for a new version by itself.
 * This item only tells the person which version they have and, if they say yes, opens the place that
 * shows the newest one in their own browser or in the Microsoft Store app:
 * - a copy from the website: the download section of garnetpdf.com;
 * - a copy from the Microsoft Store: its page in the Store, which also updates it for them.
 * Nothing is checked in the background, nothing is sent, and the address carries nothing about the
 * person or their version.
 */

/** The download section of the website. */
export const DOWNLOAD_PAGE = 'https://garnetpdf.com/#download';
/** The page of Garnet PDF in the Microsoft Store app (Store ID 9MZVSFMT8775). */
export const STORE_PAGE = 'ms-windows-store://pdp/?productid=9MZVSFMT8775';

export interface UpdateQuestion {
  /** What is opened when the person says yes. */
  url: string;
  message: string;
  detail: string;
  /** The first button opens, the second leaves everything as it is. */
  buttons: [string, string];
}

/** The question asked before anything is opened. */
export function updateQuestion(copy: { version: string; fromStore: boolean }): UpdateQuestion {
  const have = `You have Garnet PDF ${copy.version}.`;
  return copy.fromStore
    ? {
        url: STORE_PAGE,
        message: 'Check for updates',
        detail: `${have}\n\nThis copy came from the Microsoft Store, which keeps it up to date for you. Its page in the Store shows the newest version.`,
        buttons: ['Open the Microsoft Store', 'Cancel'],
      }
    : {
        url: DOWNLOAD_PAGE,
        message: 'Check for updates',
        detail: `${have}\n\nThe download page of garnetpdf.com shows the newest version. Garnet PDF never goes online by itself: this opens the page in your browser, and nothing about you or your files is sent.`,
        buttons: ['Open the download page', 'Cancel'],
      };
}
