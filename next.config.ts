import type { NextConfig } from "next";
import { PHASE_PRODUCTION_SERVER } from "next/constants";
import { authConfig } from "./src/auth/settings";

export default function nextConfig(phase: string): NextConfig {
  if (phase === PHASE_PRODUCTION_SERVER) authConfig();
  return {
    async headers() {
      const privateHeaders = ["/enter-theme", "/manage/:path*", "/api/manage/:path*"].map((source) => ({ source, headers: [
        { key: "Cache-Control", value: "private, no-store" },
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "X-Robots-Tag", value: "noindex, nofollow" },
      ] }));
      const captchaPolicy = "default-src 'self'; script-src 'self' 'unsafe-inline' https://smartcaptcha.cloud.yandex.ru; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://smartcaptcha.cloud.yandex.ru; connect-src 'self' https://smartcaptcha.cloud.yandex.ru; frame-src https://smartcaptcha.cloud.yandex.ru; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'";
      const captchaHeaders = ["/register", "/forgot-password", "/registration-status"].map((source) => ({ source, headers: [
        { key: "Content-Security-Policy", value: captchaPolicy },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      ] }));
      return [...privateHeaders, ...captchaHeaders];
    },
    serverExternalPackages: ["@node-rs/argon2"],
    output: "standalone",
    turbopack: { root: process.cwd() },
    outputFileTracingRoot: process.cwd(),
  };
}
