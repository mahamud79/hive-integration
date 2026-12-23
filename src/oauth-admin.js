import { createHash, timingSafeEqual } from "node:crypto";
const digest = value => createHash("sha256").update(value).digest();
export function oauthStartAccess(header, secret) {
  if (typeof secret !== "string" || !/^[\x21-\x7e]{32,256}$/.test(secret)) return 503;
  if (typeof header !== "string" || header.length > 1024) return 401;
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header);
  if (!match) return 401;
  const presented = Buffer.from(match[1], "base64");
  if (presented.toString("base64") !== match[1]) return 401;
  return timingSafeEqual(digest(presented), digest("admin:" + secret)) ? 200 : 401;
}
