// Response headers applied to every page and API response (server.mjs) and
// mirrored in vercel.json for the static files Vercel serves itself. A test
// keeps the two in step.
//
// The CSP is enforced. (Browsers now ignore report-only policies that have no
// reporting endpoint, so report-only would never surface anything.) A blocked
// load shows up in the browser console as "Refused to ..."; to roll back,
// rename the header below to "Content-Security-Policy-Report-Only".
export const CSP = [
  "default-src 'self'",
  "script-src 'self' https://esm.sh",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: https:",
  "font-src 'self'",
  "connect-src 'self' blob: https://*.vercel-storage.com https://vercel.com https://esm.sh",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ");

export const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Content-Security-Policy": CSP
};
// Only meaningful over HTTPS, so it is added in production only.
export const HSTS = "max-age=31536000; includeSubDomains";
