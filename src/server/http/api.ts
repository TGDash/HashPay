import type { MiddlewareHandler } from "hono";
import type { I18nParams, MessageKey } from "@/shared/i18n";
import type { HonoEnv } from "@/server/types/env";

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly key: MessageKey | string,
    public readonly params: I18nParams = {},
  ) {
    super(key);
  }
}

export function errorBody(error: unknown) {
  if (error instanceof AppError) {
    return {
      body: { error: { key: error.key, params: error.params } },
      status: error.status,
    };
  }
  return {
    body: { error: { key: "errors.internal", params: {} } },
    status: 500,
  };
}

// Per-IP limit through the RATE_LIMIT binding. Counts are per Cloudflare location and approximate.
export function rateLimit(scope: string): MiddlewareHandler<HonoEnv> {
  return async (c, next) => {
    const outcome = await c.env.RATE_LIMIT.limit({ key: `${scope}:${ipKey(c.req.header("cf-connecting-ip") ?? "")}` });
    if (!outcome.success) throw new AppError(429, "errors.rate_limited");
    await next();
  };
}

// An IPv6 host usually owns a whole /64, so count its first four groups. "::" must be expanded
// first, otherwise 2001:db8::1 and 2001:db8::2 would land on different keys.
function ipKey(ip: string) {
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.split("::").map((part) => (part ? part.split(":") : []));
  const groups = tail ? [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail] : head;
  return groups.slice(0, 4).join(":");
}
