import type { ServerResponse } from "node:http";

const messages = {
  en: {
    title: "This address does not match the LAN WebUI address",
    reason: "On a trusted LAN or private VPN, open the exact address shown in Settings → System → LAN WebUI, including the port.",
    action: "For a reverse proxy, enable Public WebUI in System settings and use its separate upstream port.",
    proxyTitle: "Check your HTTPS reverse proxy",
    proxyHint: "Preserve the original Host and Origin. Set X-Forwarded-Proto to https at the TLS proxy.",
  },
  "zh-CN": {
    title: "当前地址与局域网 WebUI 的地址不符",
    reason: "请通过可信局域网或私有 VPN，直接打开电脑「设置 → 系统 → 局域网 WebUI」中显示的完整地址（含端口）。",
    action: "如需反向代理，请在系统设置中开启「公网 WebUI」，并使用单独的反代端口。",
    proxyTitle: "请检查 HTTPS 反向代理配置",
    proxyHint: "请保留原始 Host 和 Origin，并在 HTTPS 代理上将 X-Forwarded-Proto 设为 https。",
  },
};

export function sendOriginErrorPage(response: ServerResponse, language: string | undefined, proxy: boolean) {
  const locale = /^zh\b/i.test(language ?? "") ? "zh-CN" : "en";
  const copy = messages[locale];
  const title = proxy ? copy.proxyTitle : copy.title;
  response.writeHead(403, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Language": locale,
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    Connection: "close",
  });
  response.end(`<!doctype html><html lang="${locale}"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title}</title><main><h1>${title}</h1>
    ${proxy ? `<p>${copy.proxyHint}</p>` : `<p>${copy.reason}</p><p>${copy.action}</p>`}
    <code>403 FORBIDDEN_ORIGIN</code></main></html>`);
}
