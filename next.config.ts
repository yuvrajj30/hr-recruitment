import type { NextConfig } from "next";
import { routeHeaders } from "./src/lib/security/headers";

const nextConfig: NextConfig = {
  // Security headers, including the Content-Security-Policy, on every response (pages, API routes, files).
  async headers() {
    const mode = { isDev: process.env.NODE_ENV === "development", isProduction: process.env.NODE_ENV === "production" };
    return routeHeaders(mode);
  },
  poweredByHeader: false,
  // Development only: the dev server would otherwise print a screening link's token (the /f/<token> path, and the
  // token passed to the link page's Server Actions) or an invitation's (/invite/<token>, also inside the sign-in
  // page's next= address). Tokens must never be logged (Form Builder design 5.2; WP5).
  logging: {
    serverFunctions: false,
    incomingRequests: { ignore: [/^\/f\//, /\/\/[^/]+\/f\//, /^\/invite\//, /\/\/[^/]+\/invite\//, /[?&]next=%2Finvite%2F/i] },
  },
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    serverActions: {
      // Application forms carry a resume of up to 5 MB (plus the form fields around it).
      bodySizeLimit: "6mb",
    },
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
