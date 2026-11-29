"use client";

import { SmartCaptcha } from "@yandex/smart-captcha";

export function SmartCaptchaField({ siteKey, resetKey, onToken, onError, onExpired }: {
  siteKey: string;
  resetKey: number;
  onToken: (token: string) => void;
  onError: (message: string) => void;
  onExpired: () => void;
}) {
  return <div className="captcha-field">
    <SmartCaptcha
      key={resetKey}
      sitekey={siteKey}
      language="ru"
      onSuccess={(token) => { onError(""); onToken(token); }}
      onTokenExpired={onExpired}
      onNetworkError={() => { onToken(""); onError("Не удалось загрузить проверку. Проверьте соединение и попробуйте снова."); }}
      onJavascriptError={() => { onToken(""); onError("Не удалось запустить проверку. Обновите страницу или попробуйте позже."); }}
    />
    <p className="muted">Проверку выполняет Yandex SmartCaptcha.</p>
  </div>;
}
