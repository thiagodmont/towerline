import { docsLlms } from "@/lib/source";

export const revalidate = false;

export async function GET() {
  const response = await docsLlms.serve("/llms-full.txt");
  if (!response) throw new Error("/llms-full.txt: nothing to serve");
  return response;
}
