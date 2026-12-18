import { createGetUrl } from "fumadocs-core/source";

export const appName = "Towerline";
export const siteUrl = "https://towerline.dev";
export const tagline = "One queue for every project's CI jobs, on any machine";
export const description =
  "All your projects share one queue, and each CI job runs where it fits: your machine, GitHub's runners, or a Linux box on Instabox or Boat. Open source.";
export const installCommand = "brew install thiagodmont/tap/towerline";
export const docsRoute = "/docs";
export const docsImageRoute = "/og/docs";

export const gitConfig = {
  user: "thiagodmont",
  repo: "towerline",
  branch: "main",
};

export const repoUrl = `https://github.com/${gitConfig.user}/${gitConfig.repo}`;

const getImageUrl = createGetUrl(docsImageRoute);

export function getPageImageUrl(page: { slugs: string[]; locale?: string }) {
  const segments = [...page.slugs, "image.png"];

  return { segments, url: getImageUrl(segments, page.locale) };
}
