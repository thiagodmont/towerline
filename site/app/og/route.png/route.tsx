import { routeDiagram } from "@/lib/og";

export const dynamic = "force-static";

/** The diagram the README shows under its title. */
export function GET() {
  return routeDiagram();
}
