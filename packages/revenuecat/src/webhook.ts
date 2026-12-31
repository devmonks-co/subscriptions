type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The `event` of a RevenueCat webhook body (`{ api_version, event }`), or undefined when the body is not one. */
export const eventOf = (body: unknown): Fields | undefined =>
  isFields(body) && isFields(body['event']) ? body['event'] : undefined;

const stringsOf = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];

const digestOf = async (value: string) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));

/** Compares the SHA-256 digests byte by byte, so the time taken says nothing about the secret, its length included. */
const sameSecret = async (given: string, expected: string) => {
  const [a, b] = await Promise.all([digestOf(given), digestOf(expected)]);
  return a.reduce((difference, byte, index) => difference | (byte ^ (b[index] ?? 0)), 0) === 0;
};

/**
 * The webhook names customers (design D3, D9); the read it causes takes only its grace expiry and
 * end reason from it. Its `Authorization` header is the value configured in RevenueCat's
 * dashboard, compared whole.
 */
export const webhook = (webhookAuth: string) => ({
  // A missing or empty header never verifies, so an empty `webhookAuth` accepts nothing.
  verify: async (request: Request) => {
    const given = request.headers.get('Authorization');
    return given !== null && given !== '' && (await sameSecret(given, webhookAuth));
  },
  eventId: (body: unknown) => {
    const id = eventOf(body)?.['id'];
    return typeof id === 'string' && id !== '' ? id : undefined;
  },
  /** A transfer names both sides, so a restore to another app user reads both customers. */
  customersIn: (body: unknown) => {
    const event = eventOf(body) ?? {};
    const names = ['transferred_to', 'transferred_from', 'app_user_id', 'original_app_user_id', 'aliases'];
    return [...new Set(names.flatMap((name) => stringsOf(event[name])))];
  },
});
