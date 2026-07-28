import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Statische export zodat de site op GitHub Pages (aimakelaar.github.io) kan draaien.
  output: "export",
  images: { unoptimized: true },
  trailingSlash: true,
};

export default nextConfig;
