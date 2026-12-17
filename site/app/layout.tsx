import type { Metadata, Viewport } from "next";
import { Archivo, Overpass_Mono } from "next/font/google";
import { Provider } from "@/components/provider";
import { appName, description, siteUrl, tagline } from "@/lib/shared";
import "./global.css";

const archivo = Archivo({ subsets: ["latin"], variable: "--font-archivo", axes: ["wdth"] });
const mono = Overpass_Mono({ subsets: ["latin"], variable: "--font-overpass-mono" });

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: { default: `${appName}: ${tagline}`, template: `%s · ${appName}` },
  description,
  applicationName: appName,
  keywords: [
    "CI",
    "continuous integration",
    "local CI",
    "job queue",
    "GitHub Actions",
    "pre-push hook",
    "coding agents",
    "test runner queue",
    "macOS menu bar",
    "developer tools",
  ],
  authors: [{ name: "Thiago M. Dolabella", url: "https://github.com/thiagodmont" }],
  openGraph: {
    type: "website",
    siteName: appName,
    url: siteUrl,
    title: `${appName}: ${tagline}`,
    description,
    images: [{ url: "/og/home.png", width: 1200, height: 630, alt: `${appName}: ${tagline}` }],
  },
  twitter: { card: "summary_large_image", title: `${appName}: ${tagline}`, description, images: ["/og/home.png"] },
  alternates: { canonical: "/" },
};

export const viewport: Viewport = { themeColor: "#ffffff", colorScheme: "light" };

export default function Layout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${archivo.variable} ${mono.variable}`} suppressHydrationWarning>
      <body className="flex min-h-screen flex-col">
        <Provider>{children}</Provider>
      </body>
    </html>
  );
}
