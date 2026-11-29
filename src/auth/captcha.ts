import "server-only";
import type { smartCaptchaConfig } from "./captcha-settings";

type Config = ReturnType<typeof smartCaptchaConfig>;
export type CaptchaResult = { ok: true } | { ok: false; kind: "required" | "rejected" | "unavailable" };

export async function verifySmartCaptcha(token: unknown, config: Config, ip?: string, request: typeof fetch = fetch): Promise<CaptchaResult> {
  if (!config.enabled) return { ok: true };
  if (typeof token !== "string" || token.length < 1 || token.length > 4096) return { ok: false, kind: "required" };
  const body = new URLSearchParams({ secret: config.secretKey, token });
  if (ip) body.set("ip", ip);
  try {
    const response = await request(config.validationUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(5_000),
      cache: "no-store",
    });
    if (!response.ok) return { ok: false, kind: "unavailable" };
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || !("status" in value)) return { ok: false, kind: "unavailable" };
    if (value.status !== "ok") return value.status === "failed" ? { ok: false, kind: "rejected" } : { ok: false, kind: "unavailable" };
    const host = "host" in value && typeof value.host === "string" ? value.host.trim().toLowerCase() : "";
    if (!host || !config.allowedHosts.includes(host)) return { ok: false, kind: "rejected" };
    return { ok: true };
  } catch {
    return { ok: false, kind: "unavailable" };
  }
}
