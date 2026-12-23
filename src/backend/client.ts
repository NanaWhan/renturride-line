import { z } from 'zod';
import type { Config } from '../config.js';

export interface Failure {
  ok: false;
  code: string;
  message?: string;
}
export type Result<T> = { ok: true; value: T } | Failure;

export class BackendError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'BackendError';
  }
}

const carOption = z.object({
  vehicleId: z.string(),
  companyId: z.string(),
  name: z.string(),
  transmission: z.string(),
  dailyRate: z.number(),
  totalAmount: z.number(),
  totalToPay: z.number(),
  location: z.string().nullable(),
  ownerPhone: z.string(),
  ownerAnswerRate: z.number(),
});
export type CarOption = z.infer<typeof carOption>;

const hold = z.object({ bookingId: z.string(), holdExpiresAt: z.string(), totalAmount: z.number(), totalToPay: z.number() });
export type Hold = z.infer<typeof hold>;

const ownerAnswerResult = z.object({ holdStatus: z.enum(['owner_confirmed', 'released', 'waiting']) });
const ownerLinkResult = z.object({ linkExpiresAt: z.string() });
const cancelResult = z.object({ holdStatus: z.literal('cancelled') });
const paymentLinkResult = z.object({ paymentLink: z.string(), expiresAt: z.string() });
export type PaymentLink = z.infer<typeof paymentLinkResult>;

const booking = z.object({
  bookingId: z.string(),
  displayId: z.string(),
  carName: z.string(),
  start: z.string(),
  end: z.string(),
  status: z.string(),
  paid: z.boolean(),
});
export type VoiceBooking = z.infer<typeof booking>;

export interface SearchQuery {
  start: string;
  end: string;
  area?: string;
  transmission?: 'automatic' | 'manual';
  maxDailyRate?: number;
}

export interface CreateHoldRequest {
  vehicleId: string;
  start: string;
  end: string;
  customerName: string;
  customerPhone: string;
  pickupArea: string;
  idempotencyKey: string;
}

export interface OwnerAnswerBody {
  outcome: 'yes' | 'no' | 'no_answer';
  channel: 'call' | 'sms_link';
  busyUntil?: string;
}

export class BackendClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 5000,
  ) {}

  static fromConfig(cfg: Pick<Config, 'BACKEND_BASE_URL' | 'VOICE_SERVICE_TOKEN'>): BackendClient {
    return new BackendClient(cfg.BACKEND_BASE_URL, cfg.VOICE_SERVICE_TOKEN);
  }

  searchCars(q: SearchQuery): Promise<Result<CarOption[]>> {
    const query: Record<string, string> = { start: q.start, end: q.end };
    if (q.area) query.area = q.area;
    if (q.transmission) query.transmission = q.transmission;
    if (q.maxDailyRate !== undefined) query.maxDailyRate = String(q.maxDailyRate);
    return this.request('GET', '/api/voice/vehicles/search', z.array(carOption), { query });
  }

  createHold(req: CreateHoldRequest): Promise<Result<Hold>> {
    return this.request('POST', '/api/voice/holds', hold, { body: req });
  }

  ownerAnswer(bookingId: string, body: OwnerAnswerBody): Promise<Result<z.infer<typeof ownerAnswerResult>>> {
    return this.request('POST', `/api/voice/holds/${encodeURIComponent(bookingId)}/owner-answer`, ownerAnswerResult, { body });
  }

  ownerLink(bookingId: string): Promise<Result<z.infer<typeof ownerLinkResult>>> {
    return this.request('POST', `/api/voice/holds/${encodeURIComponent(bookingId)}/owner-link`, ownerLinkResult, { body: {} });
  }

  cancelHold(bookingId: string): Promise<Result<z.infer<typeof cancelResult>>> {
    return this.request('POST', `/api/voice/holds/${encodeURIComponent(bookingId)}/cancel`, cancelResult, { body: {} });
  }

  paymentLink(bookingId: string): Promise<Result<PaymentLink>> {
    return this.request('POST', `/api/voice/holds/${encodeURIComponent(bookingId)}/payment-link`, paymentLinkResult, { body: {} });
  }

  bookingsByPhone(phone: string): Promise<Result<VoiceBooking[]>> {
    return this.request('GET', '/api/voice/bookings', z.array(booking), { query: { phone } });
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    schema: z.ZodType<T>,
    options: { query?: Record<string, string>; body?: unknown },
  ): Promise<Result<T>> {
    const url = new URL(path, this.baseUrl);
    for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v);
    const label = `${method} ${path}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers: { 'X-Voice-Token': this.token, ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new BackendError(`Backend did not answer within ${this.timeoutMs} ms for ${label}`);
      }
      throw new BackendError(`Backend unreachable for ${label}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const text = await response.text();
    let json: unknown;
    try {
      json = text === '' ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }

    if (response.ok) {
      const parsed = schema.safeParse(json);
      if (!parsed.success) throw new BackendError(`Backend sent an unexpected response for ${label}`, response.status);
      return { ok: true, value: parsed.data };
    }
    const body = (typeof json === 'object' && json !== null ? json : {}) as { code?: unknown; message?: unknown };
    const message = typeof body.message === 'string' ? { message: body.message } : {};
    if (response.status === 409) return { ok: false, code: typeof body.code === 'string' ? body.code : 'conflict', ...message };
    if (response.status === 400) return { ok: false, code: 'bad_request', ...message };
    if (response.status === 404) return { ok: false, code: 'not_found' };
    throw new BackendError(`Backend returned ${response.status} for ${label}`, response.status);
  }
}
