import type { Config } from '../config.js';
import type { Logger } from '../logger.js';

export type FetchLike = typeof fetch;

export interface FeedbackPayload {
  message: string;
  contact: string | null;
}

/**
 * Forwards customer feedback to the operator's monitor service through the
 * configured outbound path (Tor in production). The storefront does not store
 * feedback messages or log their contents.
 */
export class FeedbackService {
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
    fetchImpl?: FetchLike,
  ) {
    this.fetchImpl = fetchImpl ?? globalThis.fetch;
  }

  get enabled(): boolean {
    return Boolean(this.config.feedbackUrl && this.config.feedbackToken);
  }

  async send(payload: FeedbackPayload): Promise<void> {
    if (!this.config.feedbackUrl || !this.config.feedbackToken) {
      throw new Error('Feedback relay is not configured');
    }
    const response = await this.fetchImpl(this.config.feedbackUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.feedbackToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.config.feedbackTimeoutMs),
    });
    if (!response.ok) {
      this.logger.warn(
        { status: response.status },
        'feedback relay rejected message',
      );
      throw new Error(`Feedback relay returned HTTP ${response.status}`);
    }
  }
}
