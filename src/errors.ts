/**
 * A refusal from a CrawlClick API. Most routes answer `{"error": "<sentence>", "code": "<code>"}`;
 * branch on `code` (stable) rather than on `message` (whose wording can change). A few documented
 * refusals have no `code`, for example `413 {"error": "body too large"}` or a `503` with an empty
 * body, and then `code` is undefined.
 */
export class CrawlClickApiError extends Error {
  override readonly name = 'CrawlClickApiError';
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    readonly body: unknown,
  ) {
    super(message);
  }
}
