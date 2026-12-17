import { socialImage } from "@/lib/og";

export const dynamic = "force-static";

export function GET() {
  return socialImage({
    title: "One queue for every project's CI jobs.",
    subtitle: "On your machine first, then GitHub, Instabox or Boat when it's busy. Open source.",
  });
}
