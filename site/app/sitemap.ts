import type { MetadataRoute } from "next";
import { siteUrl } from "@/lib/shared";
import { source } from "@/lib/source";

export const dynamic = "force-static";

export default function sitemap(): MetadataRoute.Sitemap {
  const pages = ["/", "/why", "/changelog"].map((path) => ({ url: `${siteUrl}${path === "/" ? "" : path}` }));
  const docs = source.getPages().map((page) => ({ url: `${siteUrl}${page.url}` }));
  return [...pages, ...docs];
}
