/** The writer works on a draft of the file (src/draft-source.ts). These characters stand in it for
 * what Markdown would drop or change. They are Unicode noncharacters, reserved for use inside a
 * program; a document that does contain one is written without a draft. */
export const SPACE = '\uFDD0';
export const TAB = '\uFDD1';
/** A space at the start of a paragraph. It depends on the lines around it whether it can stay a space. */
export const LEAD = '\uFDD2';
/** `&#x20;` and `&#x9;`, for a space or tab that would change the block it is in. */
export const SPACE_REFERENCE = '\uFDD3';
export const TAB_REFERENCE = '\uFDD4';
/** Around the number of a stand-in paragraph. */
export const STAND_IN = '\uFDD5';
/** The line of a list item's marker, when the item starts with an empty paragraph. It is only there
 * while the item is written, so it is more than one character: text must never be taken for it. */
export const ITEM_START = '\uFDD6\uFDD7\uFDD6';

export const RESERVED = /[\uFDD0-\uFDD5]/;

/** The marks of single characters as the reader sees them. */
export const unmarkSpaces = (text: string) => text.replace(/[\uFDD0-\uFDD4]/g, mark => mark === TAB || mark === TAB_REFERENCE ? '\t' : ' ');

/** The marks of single characters as the file has them. */
export const writeSpaces = (text: string) => text.replace(/[\uFDD0-\uFDD4]/g, mark =>
  mark === TAB ? '\t' : mark === SPACE_REFERENCE ? '&#x20;' : mark === TAB_REFERENCE ? '&#x9;' : ' ');
