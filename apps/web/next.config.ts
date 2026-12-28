import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  transpilePackages: ['@holdfast/shared'],
  reactStrictMode: true,
};

export default nextConfig;
