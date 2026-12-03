import { optionalFunction, optionalTools } from "../packages/optional-package";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { registerLangChainPackage } from "../packages/langchain-package";
import { getMicrosoftAccessToken, resolveMicrosoftAuth } from "@/lib/integrations/microsoft-oauth";

const msTodoReadTools = optionalTools<StructuredToolInterface>("@circuitwall/ms-todo-langchain", "msTodoReadTools");
const msTodoWriteTools = optionalTools<StructuredToolInterface>("@circuitwall/ms-todo-langchain", "msTodoWriteTools");
const setAuthResolver = optionalFunction<(resolver: () => unknown) => void>("@circuitwall/ms-todo-langchain", "setAuthResolver", () => undefined);

setAuthResolver(async () => {
  const auth = resolveMicrosoftAuth();
  if ("error" in auth) return { error: auth.error };
  const token = await getMicrosoftAccessToken(auth);
  if (typeof token !== "string") return token;
  return { access_token: token };
});

registerLangChainPackage({
  category: "Tasks",
  integrationId: "outlook",
  tools: { read: msTodoReadTools, write: msTodoWriteTools },
});
