import { jiraReadTools, jiraWriteTools, jiraExecuteTools } from "./jira/jira-tools";
import { confluenceReadTools, confluenceWriteTools, confluenceExecuteTools } from "./confluence/confluence-tools";

export {
  setAuthResolver,
  resolveAtlassianAuthFromEnv,
  resolveAuth,
  authHeader,
  type AtlassianAuth,
  type AuthResolver,
  type AuthResult,
  atlassianFetch,
} from "./shared";

export * from "./jira/jira-tools";

export {
  resolveCustomFieldNames,
  extractFieldValue,
  coerceCustomFieldValue,
  type JiraFieldDef,
  type JiraFieldSchema,
} from "./jira/jira-formatters";

export * from "./confluence/confluence-tools";

export const atlassianReadTools = [...jiraReadTools, ...confluenceReadTools] as const;

export const atlassianWriteTools = [...jiraWriteTools, ...confluenceWriteTools] as const;

export const atlassianExecuteTools = [...jiraExecuteTools, ...confluenceExecuteTools] as const;

export const atlassianTools = [
  ...atlassianReadTools,
  ...atlassianWriteTools,
  ...atlassianExecuteTools,
] as const;
