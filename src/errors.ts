// Every refusal of the bootable-file writers is one of these: a sentence for the person (what was asked, what cannot be done, what to do instead) and a short stable
// `code` that tests and callers can match. Nothing here is thrown for a bug; a bug throws an ordinary Error.

export class BootfileError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "BootfileError";
    this.code = code;
  }
}

/** `n` bytes in words for a sentence ("1.5 GiB (1610612736 bytes)"). */
export function sizeWords(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GiB (${n} bytes)`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MiB (${n} bytes)`;
  return `${n} bytes`;
}
