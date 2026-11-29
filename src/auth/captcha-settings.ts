import { isIP } from "node:net";

const booleanSetting = (name: string, fallback: boolean) => {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} должен быть true или false.`);
};

const thresholdSetting = (name: string, fallback: number) => {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 30) throw new Error(`${name} должен быть целым числом от 0 до 30.`);
  return parsed;
};

const allowedHostSetting = () => {
  const values = (process.env.SMARTCAPTCHA_ALLOWED_HOSTS || "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  return [...new Set(values.map((host) => {
    if (/[/\\?#@\s*]/.test(host)) throw new Error("SMARTCAPTCHA_ALLOWED_HOSTS должен содержать только точные host без схемы, пути, wildcard и учётных данных.");
    let parsed: URL;
    try { parsed = new URL(`http://${host}`); } catch { throw new Error("SMARTCAPTCHA_ALLOWED_HOSTS содержит некорректный host."); }
    if (parsed.host !== host || !parsed.hostname || parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) {
      throw new Error("SMARTCAPTCHA_ALLOWED_HOSTS должен содержать только точные host без схемы, пути, wildcard и учётных данных.");
    }
    return host;
  }))];
};

export function smartCaptchaConfig() {
  const { enabled, siteKey } = smartCaptchaClientConfig();
  const secretKey = process.env.SMARTCAPTCHA_SECRET_KEY?.trim() || "";
  const allowedHosts = allowedHostSetting();
  const clientIpHeader = process.env.SMARTCAPTCHA_CLIENT_IP_HEADER?.trim().toLowerCase() || "";
  let validationUrl = "https://smartcaptcha.cloud.yandex.ru/validate";
  if (process.env.SMARTCAPTCHA_TEST_VALIDATION_URL) {
    const candidate = new URL(process.env.SMARTCAPTCHA_TEST_VALIDATION_URL);
    if (process.env.NODE_ENV !== "development" || !["127.0.0.1", "::1", "localhost"].includes(candidate.hostname)) throw new Error("SMARTCAPTCHA_TEST_VALIDATION_URL разрешён только для локальных автоматических тестов.");
    validationUrl = candidate.href;
  }
  if (clientIpHeader && !/^[a-z0-9-]+$/.test(clientIpHeader)) throw new Error("SMARTCAPTCHA_CLIENT_IP_HEADER содержит неверное имя HTTP-заголовка.");
  if (enabled && (!siteKey || !secretKey || allowedHosts.length === 0)) {
    throw new Error("При SMARTCAPTCHA_ENABLED=true нужны NEXT_PUBLIC_SMARTCAPTCHA_SITE_KEY, SMARTCAPTCHA_SECRET_KEY и SMARTCAPTCHA_ALLOWED_HOSTS.");
  }
  if (enabled && siteKey === secretKey) throw new Error("Клиентский и серверный ключи SmartCaptcha не должны совпадать.");
  return {
    enabled, siteKey, secretKey, allowedHosts,
    forgotThreshold: thresholdSetting("SMARTCAPTCHA_FORGOT_THRESHOLD", 1),
    resendThreshold: thresholdSetting("SMARTCAPTCHA_RESEND_THRESHOLD", 1),
    clientIpHeader,
    validationUrl,
  };
}

export function smartCaptchaClientConfig() {
  if (process.env.NODE_ENV === "production" && !process.env.SMARTCAPTCHA_ENABLED) {
    throw new Error("В production явно задайте SMARTCAPTCHA_ENABLED=true или SMARTCAPTCHA_ENABLED=false.");
  }
  return {
    enabled: booleanSetting("SMARTCAPTCHA_ENABLED", false),
    siteKey: process.env.NEXT_PUBLIC_SMARTCAPTCHA_SITE_KEY?.trim() || "",
  };
}

export function trustedClientIp(request: Request, header: string) {
  if (!header) return undefined;
  const value = request.headers.get(header)?.trim();
  return value && !value.includes(",") && isIP(value) ? value : undefined;
}
