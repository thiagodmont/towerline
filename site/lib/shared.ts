import { createGetUrl } from "fumadocs-core/source";

export const appName = "Towerline";
export const siteUrl = "https://towerline.dev";
export const tagline = "One queue for every project's CI jobs";
export const description =
  "Towerline runs every project's CI jobs through one queue: on your machine first, then on GitHub, Instabox or Boat when it's busy. Open source.";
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
