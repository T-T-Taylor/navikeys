import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import { randomId } from '../lib/ids.js';

export interface CreateInferenceKeyInput {
  description: string;
  usdCents: number;
  expiresAt: Date;
}

export interface CreatedInferenceKey {
  id: string;
  secret: string;
}

export interface RemoteKey {
  id: string;
  description: string;
  usageUsd: number;
  capUsd: number | null;
  status: string | null;
  expiresAt: string | null;
}

export interface UpdateKeyInput {
  usdCents: number;
  expiresAt: Date;
}

export interface VeniceAdmin {
  createInferenceKey(input: CreateInferenceKeyInput): Promise<CreatedInferenceKey>;
  getKey(id: string): Promise<RemoteKey>;
  listKeys(): Promise<RemoteKey[]>;
  revokeKey(id: string): Promise<void>;
  updateKey(id: string, input: UpdateKeyInput): Promise<void>;
}

export class VeniceError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly body: string,
  ) {
    super(message);
    this.name = 'VeniceError';
  }
}

interface VeniceKeyPayload {
  id?: string;
  apiKey?: string;
  description?: string;
  currentPeriodUsage?: { usd?: string | number; diem?: string | number };
  consumptionLimits?: { usd?: number | string | null; diem?: number | string | null };
  status?: string;
  expiresAt?: string;
}

function parseUsdAmount(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export type VeniceAdminConfig = Pick<
  Config,
  'veniceAdminKey' | 'veniceApiBase'
>;

export class HttpVeniceAdmin implements VeniceAdmin {
  constructor(
    private readonly config: VeniceAdminConfig,
    private readonly logger: Logger,
  ) {
    if (!config.veniceAdminKey) {
      throw new Error('VENICE_ADMIN_KEY is required');
    }
  }

  private get adminKey(): string {
    return this.config.veniceAdminKey as string;
  }

  private async request(
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const response = await fetch(`${this.config.veniceApiBase}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.adminKey}`,
        accept: 'application/json',
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      const body = (await response.text()).slice(0, 1000);
      this.logger.error(
        { status: response.status, path, body },
        'Venice Admin API error',
      );
      throw new VeniceError(
        `Venice Admin API returned HTTP ${response.status}`,
        response.status,
        body,
      );
    }
    return response;
  }

  async createInferenceKey(
    input: CreateInferenceKeyInput,
  ): Promise<CreatedInferenceKey> {
    const response = await this.request('/api_keys', {
      method: 'POST',
      body: JSON.stringify({
        apiKeyType: 'INFERENCE',
        description: input.description,
        // DIEM is a separate funding bucket and does not count toward the
        // key's USD consumption limit. Disable DIEM per key so the prepaid USD
        // cap is the hard limit (USD, bundled, and earned credits count
        // together under consumptionLimit.usd).
        consumptionLimit: { usd: input.usdCents / 100, diem: 0 },
        limitPeriod: 'LIFETIME',
        expiresAt: input.expiresAt.toISOString(),
      }),
    });
    const body = (await response.json()) as {
      data?: VeniceKeyPayload;
    };
    const data = body.data;
    if (!data?.id || !data.apiKey) {
      throw new VeniceError(
        'Venice Admin API did not return a key id and secret',
        502,
        JSON.stringify(body).slice(0, 1000),
      );
    }
    return { id: data.id, secret: data.apiKey };
  }

  async getKey(id: string): Promise<RemoteKey> {
    const response = await this.request(`/api_keys/${encodeURIComponent(id)}`);
    const body = (await response.json()) as { data?: VeniceKeyPayload };
    const data = body.data;
    if (!data?.id) {
      throw new VeniceError('Venice Admin API returned an empty key', 502, '');
    }
    return {
      id: data.id,
      description: data.description ?? '',
      usageUsd: Number.parseFloat(
        String(data.currentPeriodUsage?.usd ?? '0'),
      ) || 0,
      capUsd: parseUsdAmount(data.consumptionLimits?.usd),
      status: data.status ?? null,
      expiresAt: data.expiresAt ?? null,
    };
  }

  async listKeys(): Promise<RemoteKey[]> {
    const response = await this.request('/api_keys');
    const body = (await response.json()) as {
      data?: VeniceKeyPayload[] | { items?: VeniceKeyPayload[] };
    };
    const data = Array.isArray(body.data)
      ? body.data
      : (body.data?.items ?? []);
    return data.map((key) => ({
      id: key.id ?? '',
      description: key.description ?? '',
      usageUsd:
        Number.parseFloat(String(key.currentPeriodUsage?.usd ?? '0')) || 0,
      capUsd: parseUsdAmount(key.consumptionLimits?.usd),
      status: key.status ?? null,
      expiresAt: key.expiresAt ?? null,
    }));
  }

  async updateKey(id: string, input: UpdateKeyInput): Promise<void> {
    if (!Number.isSafeInteger(input.usdCents) || input.usdCents <= 0) {
      throw new Error('Invalid key cap');
    }
    const usd = input.usdCents / 100;
    if (usd > 9_999_999_999) {
      throw new Error('Key cap exceeds the Venice maximum');
    }
    if (!Number.isFinite(input.expiresAt.getTime())) {
      throw new Error('Invalid key expiry');
    }
    // Send only the fields we intend to change; Venice's PATCH body is
    // strict and leaves every omitted key setting untouched.
    await this.request('/api_keys', {
      method: 'PATCH',
      body: JSON.stringify({
        id,
        consumptionLimit: { usd, diem: 0 },
        expiresAt: input.expiresAt.toISOString(),
      }),
    });
  }

  async revokeKey(id: string): Promise<void> {
    try {
      await this.request(`/api_keys?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    } catch (error) {
      if (error instanceof VeniceError && error.statusCode === 404) return;
      throw error;
    }
  }
}

interface MockKey {
  secret: string;
  description: string;
  usageUsd: number;
  capUsd: number;
  expiresAt: string;
  revoked: boolean;
}

export class MockVeniceAdmin implements VeniceAdmin {
  private readonly keys = new Map<string, MockKey>();

  async createInferenceKey(
    input: CreateInferenceKeyInput,
  ): Promise<CreatedInferenceKey> {
    const id = `mock-${randomId(8)}`;
    const secret = `VENICE_INFERENCE_DRYRUN_${randomId(24)}`;
    this.keys.set(id, {
      secret,
      description: input.description,
      usageUsd: 0,
      capUsd: input.usdCents / 100,
      expiresAt: input.expiresAt.toISOString(),
      revoked: false,
    });
    return { id, secret };
  }

  async getKey(id: string): Promise<RemoteKey> {
    const key = this.keys.get(id);
    if (!key || key.revoked) {
      throw new VeniceError('Venice key not found', 404, '');
    }
    return {
      id,
      description: key.description,
      usageUsd: key.usageUsd,
      capUsd: key.capUsd,
      status: key.revoked ? 'REVOKED' : 'ACTIVE',
      expiresAt: key.expiresAt,
    };
  }

  async listKeys(): Promise<RemoteKey[]> {
    return [...this.keys.entries()]
      .filter(([, key]) => !key.revoked)
      .map(([id, key]) => ({
        id,
        description: key.description,
        usageUsd: key.usageUsd,
        capUsd: key.capUsd,
        status: 'ACTIVE',
        expiresAt: key.expiresAt,
      }));
  }

  async revokeKey(id: string): Promise<void> {
    const key = this.keys.get(id);
    if (key) key.revoked = true;
  }

  async updateKey(id: string, input: UpdateKeyInput): Promise<void> {
    const key = this.keys.get(id);
    if (!key || key.revoked) {
      throw new VeniceError('Venice key not found', 404, '');
    }
    key.capUsd = input.usdCents / 100;
    key.expiresAt = input.expiresAt.toISOString();
  }

  setUsage(id: string, usageUsd: number): void {
    const key = this.keys.get(id);
    if (key) key.usageUsd = usageUsd;
  }

  secretFor(id: string): string | undefined {
    return this.keys.get(id)?.secret;
  }
}

export function createVeniceAdmin(
  config: Config,
  logger: Logger,
): VeniceAdmin {
  return config.dryRun
    ? new MockVeniceAdmin()
    : new HttpVeniceAdmin(config, logger);
}
