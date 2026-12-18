import { socialImage } from "@/lib/og";

export const dynamic = "force-static";

export function GET() {
  return socialImage({
    title: "Every project, one queue, any machine.",
    subtitle: "Send each CI job where it fits: this machine, GitHub, Instabox or Boat. See them all in one place.",
  });
}
