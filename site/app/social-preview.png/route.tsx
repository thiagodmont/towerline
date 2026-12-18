import { socialImage } from "@/lib/og";

export const dynamic = "force-static";

/** GitHub's social preview for the repository (1280 x 640): Settings › General › Social preview. */
export function GET() {
  return socialImage({
    title: "Every project, one queue, any machine.",
    subtitle: "Send each CI job where it fits: this machine, GitHub, Instabox or Boat. See them all in one place.",
    width: 1280,
    height: 640,
  });
}
