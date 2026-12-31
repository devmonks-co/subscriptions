interface Handler {
  handler: (request: Request) => Promise<Response>;
}

const origin = 'http://localhost:3000';

/** Calls a route the way a browser would, as the user whose cookie is given. */
export const call = (auth: Handler, method: 'GET' | 'POST', path: string, cookie: string, body?: unknown) =>
  auth.handler(
    new Request(`${origin}/api/auth${path}`, {
      method,
      headers: { cookie, origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

/** Signs up a user by email; answers their id and session cookie. */
export const signUp = async (auth: Handler, email: string) => {
  const response = await auth.handler(
    new Request(`${origin}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ email, password: 'a-password-for-tests', name: email }),
    }),
  );
  if (!response.ok) throw new Error(`sign-up failed: ${String(response.status)}`);
  const { user } = (await response.json()) as { user: { id: string } };
  const cookie = response.headers
    .getSetCookie()
    .map((header) => header.split(';')[0])
    .join('; ');
  return { id: user.id, cookie };
};
