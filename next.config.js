/** @type {import('next').NextConfig} */
const nextConfig = {
  // mupdf (conversión de PDF a imagen) es WebAssembly: se carga desde node_modules sin empaquetarlo y se incluyen sus archivos en el despliegue
  experimental: {
    serverComponentsExternalPackages: ['mupdf'],
    outputFileTracingIncludes: {
      '/api/gastos': ['./node_modules/mupdf/dist/**/*'],
      '/api/cron/enrich-vouchers': ['./node_modules/mupdf/dist/**/*'],
      '/api/cron/sync-invoices': ['./node_modules/mupdf/dist/**/*'],
      '/api/gastos/xml': ['./node_modules/mupdf/dist/**/*'],
      '/api/rindeviajes/planilla': ['./src/lib/plantillas/**/*'],
    },
  },
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        net: false,
        tls: false,
        child_process: false,
      };
    }
    return config;
  },
};

export default nextConfig;
