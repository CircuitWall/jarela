import { loadLangChainPackages } from "@/lib/tools/packages/langchain-packages";
import { packagesResponse } from "@/app/api/v1/packages/route-support";

export async function GET() {
  return packagesResponse(await loadLangChainPackages());
}
