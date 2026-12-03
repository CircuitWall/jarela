import { reloadLangChainPackages } from "@/lib/tools/packages/langchain-packages";
import { reloadDefaultPackages } from "@/lib/tools/packages/default-packages";
import { packagesResponse } from "@/app/api/v1/packages/route-support";

export async function POST() {
  const result = await reloadLangChainPackages();
  reloadDefaultPackages();
  return packagesResponse(result);
}
