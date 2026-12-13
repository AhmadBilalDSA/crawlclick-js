/** Unpadded base64url, the encoding CrawlClick uses for receipt keys and signatures. */
export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

/** Decode base64url, refusing padding and characters outside the URL-safe alphabet. */
export function fromBase64Url(text: string): Buffer {
  const trimmed = text.trim();
  if (!/^[A-Za-z0-9_-]*$/.test(trimmed)) {
    throw new Error('expected unpadded base64url (A-Z, a-z, 0-9, "-" and "_")');
  }
  return Buffer.from(trimmed, 'base64url');
}
