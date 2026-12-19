export interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
}

export type Route = (url: string, call: Call) => Response | Promise<Response> | Error;

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** Mock fetch that records calls and dispatches to a route function. */
export function mockFetch(route: Route): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const call = { url, method: init?.method ?? "GET", headers };
    calls.push(call);
    const r = await route(url, call);
    if (r instanceof Error) throw r;
    return r;
  }) as typeof fetch;
  return { fetch, calls };
}

export function sequence(responses: Array<() => Response | Error>): Route {
  let i = 0;
  return () => {
    const r = responses[Math.min(i, responses.length - 1)]!;
    i++;
    return r();
  };
}

export const noSleep = async (_ms: number) => {};

export const fixedNow = () => new Date("2026-12-19T12:00:00.000Z");
