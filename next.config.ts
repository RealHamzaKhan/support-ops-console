import type { NextConfig } from "next";

// Security headers on every response. frame-ancestors none stops the
// console being embedded in another site (clickjacking the approve
// button); nosniff and no-referrer are standard hardening. These do
// not restrict the app's own scripts or styles, so the UI is unaffected.
const securityHeaders = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
];

const nextConfig: NextConfig = {
  serverExternalPackages: ["pg", "@electric-sql/pglite"],
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};
export default nextConfig;
