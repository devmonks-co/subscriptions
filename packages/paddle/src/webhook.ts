/** How far `ts` may be from now, either way (design D4). */
const toleranceMs = 5 * 60 * 1000;

type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);

const bytesOf = (hex: string) =>
  /^[0-9a-f]{64}$/.test(hex) ? Uint8Array.from({ length: 32 }, (_, index) => parseInt(hex.slice(index * 2, index * 2 + 2), 16)) : undefined;

/** `ts=…;h1=…`, with one `h1` per secret while a secret is rotated. */
const signatureOf = (header: string) => {
  const parts = header.split(';').map((part) => part.split('='));
  const ts = parts.find(([name]) => name === 'ts')?.[1];
  return {
    ts: ts !== undefined && /^\d+$/.test(ts) ? ts : undefined,
    signatures: parts.flatMap(([name, value]) => (name === 'h1' ? (bytesOf(value ?? '') ?? []) : [])),
  };
};

const catalogEvents: readonly unknown[] = ['price.created', 'price.updated', 'product.updated'];

export const webhook = (webhookSecret: string) => ({
  verify: async (request: Request) => {
    const { ts, signatures } = signatureOf(request.headers.get('Paddle-Signature') ?? '');
    if (ts === undefined || Math.abs(Date.now() - Number(ts) * 1000) > toleranceMs) return false;
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', encoder.encode(webhookSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const signed = encoder.encode(`${ts}:${await request.text()}`);
    // `crypto.subtle.verify` compares in constant time.
    for (const signature of signatures) if (await crypto.subtle.verify('HMAC', key, signature, signed)) return true;
    return false;
  },
  eventId: (event: unknown) => {
    const id = isFields(event) ? event['event_id'] : undefined;
    return typeof id === 'string' && id !== '' ? id : undefined;
  },
  customersIn: (event: unknown) => {
    const data = isFields(event) ? event['data'] : undefined;
    const customer = isFields(data) ? data['customer_id'] : undefined;
    return typeof customer === 'string' && customer !== '' ? [customer] : [];
  },
  catalogChanged: (event: unknown) => isFields(event) && catalogEvents.includes(event['event_type']),
});
