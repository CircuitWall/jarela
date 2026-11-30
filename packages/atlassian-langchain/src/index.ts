import {
  jiraReadTools,
  jiraWriteTools,
  jiraExecuteTools,
} from "./jira/jira-tools";
import {
  confluenceReadTools,
  confluenceWriteTools,
  confluenceExecuteTools,
} from "./confluence/confluence-tools";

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

export {
  jiraSearchTool,
  jiraGetIssueTool,
  jiraCreateIssueTool,
  jiraUpdateIssueTool,
  jiraAddCommentTool,
  jiraFindUserTool,
  jiraListBoardsTool,
  jiraGetBoardTool,
  jiraListSprintsTool,
  jiraGetSprintTool,
  jiraCreateSprintTool,
  jiraUpdateSprintTool,
  jiraDeleteSprintTool,
  jiraMoveIssuesToSprintTool,
  jiraMoveIssuesToBacklogTool,
  jiraRankIssuesTool,
  jiraGetCommentsTool,
  jiraUpdateCommentTool,
  jiraDeleteCommentTool,
  jiraGetAttachmentContentTool,
  jiraDeleteAttachmentTool,
  jiraListWorklogsTool,
  jiraAddWorklogTool,
  jiraGetChangelogTool,
  jiraListProjectsTool,
  jiraGetProjectTool,
  jiraListVersionsTool,
  jiraCreateVersionTool,
  jiraUpdateVersionTool,
  jiraListComponentsTool,
  jiraCreateComponentTool,
  jiraListMetaTool,
  jiraTransitionsTool,
  jiraLinkIssuesTool,
  jiraAddRemoteLinkTool,
  jiraDeleteLinkTool,
  jiraUploadAttachmentTool,
  jiraDeleteIssueTool,
  jiraCreateIssuesBulkTool,
  jiraReadTools,
  jiraWriteTools,
  jiraExecuteTools,
  jiraTools,
  validateSprintTransition,
} from "./jira/jira-tools";
export {
  resolveCustomFieldNames,
  extractFieldValue,
  coerceCustomFieldValue,
  type JiraFieldDef,
  type JiraFieldSchema,
} from "./jira/jira-formatters";

export {
  confluenceSearchTool,
  confluenceGetPageTool,
  confluenceGetPageByTitleTool,
  confluenceGetPageChildrenTool,
  confluenceGetPageAncestorsTool,
  confluenceListSpacesTool,
  confluenceGetCommentsTool,
  confluenceListAttachmentsTool,
  confluenceGetLabelsTool,
  confluenceGetAttachmentContentTool,
  confluenceCreatePageTool,
  confluenceUpdatePageTool,
  confluenceAddCommentTool,
  confluenceMovePageTool,
  confluenceUploadAttachmentTool,
  confluenceAddLabelTool,
  confluenceDeletePageTool,
  confluenceUpdateCommentTool,
  confluenceDeleteCommentTool,
  confluenceRemoveLabelTool,
  confluenceDeleteAttachmentTool,
  confluenceReadTools,
  confluenceWriteTools,
  confluenceExecuteTools,
  confluenceTools,
  confluenceTextToStorage,
  parseV2NextCursor,
} from "./confluence/confluence-tools";

export const atlassianReadTools = [
  ...jiraReadTools,
  ...confluenceReadTools,
] as const;

export const atlassianWriteTools = [
  ...jiraWriteTools,
  ...confluenceWriteTools,
] as const;

export const atlassianExecuteTools = [
  ...jiraExecuteTools,
  ...confluenceExecuteTools,
] as const;

export const atlassianTools = [
  ...atlassianReadTools,
  ...atlassianWriteTools,
  ...atlassianExecuteTools,
] as const;