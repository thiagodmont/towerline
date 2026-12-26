/**
 * Another job's words, safe to print to this terminal: control characters (escapes, new lines), and those that turn the
 * direction of the text around them, shown as `?`.
 */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "?");
}
