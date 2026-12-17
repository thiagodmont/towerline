import { socialImage } from "@/lib/og";

export const dynamic = "force-static";

/** GitHub's social preview for the repository (1280 x 640): Settings › General › Social preview. */
export function GET() {
  return socialImage({
    title: "One queue for every project's CI jobs.",
    subtitle: "On your machine first, then GitHub, Instabox or Boat when it's busy. Open source.",
    width: 1280,
    height: 640,
  });
}
