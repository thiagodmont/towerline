/** Bytes in words, in units of 1024 as the CLI's other messages: "640 KB", "340 MB", "1.2 GB". */
export function bytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  // The next unit once this one's number would read 1000 or more: "1 MB", not "1000 KB".
  while (i < units.length - 1 && Math.round(n / 1024 ** i) >= 1000) i++;
  const value = n / 1024 ** i;
  return `${i > 0 && value < 9.95 ? value.toFixed(1).replace(/\.0$/, "") : Math.round(value)} ${units[i]}`;
}
