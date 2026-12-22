/** @type {import('next').NextConfig} */
const isDev = process.env.NODE_ENV !== 'production'

const securityHeaders = [
    {
        key: 'Content-Security-Policy',
        value: [
            "default-src 'self'",
            "base-uri 'self'",
            "object-src 'none'",
            "frame-ancestors 'none'",
            `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''} https://analytics.marksiazon.dev`,
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            "font-src 'self' data:",
            "connect-src 'self' https://analytics.marksiazon.dev",
            "form-action 'self'",
        ].join('; '),
    },
    {
        key: 'X-Content-Type-Options',
        value: 'nosniff',
    },
    {
        key: 'Referrer-Policy',
        value: 'strict-origin-when-cross-origin',
    },
    {
        key: 'Permissions-Policy',
        value: 'camera=(), microphone=(), geolocation=()',
    },
]

const nextConfig = {
    serverExternalPackages: ['natural', 'archiver'],
    typescript: {
        tsconfigPath: 'tsconfig.build.json',
    },
    async headers() {
        return [
            {
                source: '/:path*',
                headers: securityHeaders,
            },
        ]
    },
    webpack: (config, { isServer }) => {
        if (isServer) {
            // natural's parallel classifier uses optional native deps we don't need
            config.externals = [...(config.externals ?? []), 'webworker-threads', 'lapack']
        }
        return config
    },
}

export default nextConfig
