/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,

  // @hub/shared ships TypeScript compiled to ESM inside the monorepo; Next has
  // to run it through its own pipeline rather than treating it as an external.
  transpilePackages: ['@hub/shared'],

  async headers() {
    return [
      {
        source: '/sw.js',
        headers: [
          // Without this the browser can serve a cached service worker for up
          // to 24 hours, which strands users on an old build.
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          { key: 'Service-Worker-Allowed', value: '/' },
        ],
      },
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        ],
      },
    ];
  },
};

export default nextConfig;
