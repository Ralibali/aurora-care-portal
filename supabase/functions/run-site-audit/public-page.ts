import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";
import ipaddr from "npm:ipaddr.js@2.5.0";

const maxBytes = 2_000_000;

export function publicAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  const ip = ipaddr.parse(address);
  if (ip.range() !== "unicast") return false;
  return ip.kind() === "ipv4" || (ip.toByteArray()[0] & 0xe0) === 0x20;
}

function checkTarget(url: URL) {
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !url.hostname.includes(".") || isIP(url.hostname) || url.hostname.includes(":")) {
    throw new Error("Sajten behöver en publik HTTPS-domän.");
  }
}

function openPage(url: URL, address: string, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    // Connect to the validated address. Keep the original DNS name for TLS and HTTP.
    const req = request({
      hostname: address, servername: url.hostname, port: 443, method: "GET",
      path: url.pathname + url.search, agent: false, signal,
      headers: { Host: url.host, "User-Agent": "AuroraCareAudit/1.0", "Accept-Encoding": "identity" },
    }, resolve);
    req.on("error", reject);
    req.end();
  });
}

export async function fetchPublicPage(start: URL) {
  const signal = AbortSignal.timeout(20_000);
  let url = start;
  for (let hop = 0; hop <= 4; hop++) {
    checkTarget(url);
    const addresses = await lookup(url.hostname, { all: true });
    signal.throwIfAborted();
    if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) {
      throw new Error("Domänen kunde inte verifieras som publik.");
    }
    const destination = addresses.find((entry) => entry.family === 4) ?? addresses[0];
    const response = await openPage(url, destination.address, signal);
    try {
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        url = new URL(response.headers.location, url);
        continue;
      }
      if (status < 200 || status >= 300) throw new Error(`Webbplatsen svarade med HTTP ${status}.`);
      const encoding = response.headers["content-encoding"];
      if (encoding && encoding !== "identity") throw new Error("Webbplatsen använder en kodning som inte stöds.");
      const decoder = new TextDecoder();
      let bytes = 0, html = "";
      for await (const data of response) {
        const chunk = new Uint8Array(data);
        bytes += chunk.byteLength;
        if (bytes > maxBytes) throw new Error("Webbplatsens svar är för stort för att granskas.");
        html += decoder.decode(chunk, { stream: true });
      }
      return { html: html + decoder.decode(), cookies: response.headers["set-cookie"]?.join(", ") ?? null };
    } finally {
      response.destroy();
    }
  }
  throw new Error("Webbplatsen omdirigerade för många gånger.");
}
