import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";
import { Wordmark } from "@/components/wordmark";
import { repoUrl } from "./shared";

export function baseOptions(): BaseLayoutProps {
  return {
    nav: {
      title: <Wordmark />,
      url: "/",
    },
    githubUrl: repoUrl,
    themeSwitch: { enabled: false },
    links: [
      { text: "Why", url: "/why" },
      { text: "Docs", url: "/docs" },
      { text: "Changelog", url: "/changelog" },
    ],
  };
}
