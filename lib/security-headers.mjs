// Response headers applied to every page and API response (server.mjs) and
// mirrored in vercel.json for the static files Vercel serves itself. A test
// keeps the two in step.
//
// The CSP ships in report-only mode first: browsers log would-be violations
// to the console without blocking anything. Once the console stays clean
// across the main views, rename the header to Content-Security-Policy.
export const CSP = [
  "default-src 'self'",
  "script-src 'self' https://esm.sh",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: https:",
  "font-src 'self'",
  "connect-src 'self' https://*.vercel-storage.com https://vercel.com https://esm.sh",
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
  "Content-Security-Policy-Report-Only": CSP
};
// Only meaningful over HTTPS, so it is added in production only.
export const HSTS = "max-age=31536000; includeSubDomains";
