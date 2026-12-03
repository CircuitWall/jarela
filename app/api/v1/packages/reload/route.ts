import { reloadLangChainPackages } from "@/lib/tools/packages/langchain-packages";
import { reloadDefaultPackages } from "@/lib/tools/packages/default-packages";
import { packagesResponse } from "@/app/api/v1/packages/packages-response";

export async function POST() {
  const result = await reloadLangChainPackages();
  reloadDefaultPackages();
  return packagesResponse(result);
}
