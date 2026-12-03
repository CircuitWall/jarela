"use client";
import { FolderOpen, Plus } from "lucide-react";
import type { Dispatch, InputHTMLAttributes, SetStateAction, TextareaHTMLAttributes } from "react";
import type { DocumentSourceKind } from "@/api/types";
import { isGithubKind, isMailKind } from "./helpers";

export interface FormState {
  addKind: DocumentSourceKind;
  addPath: string;
  addLabel: string;
  addProjectKey: string;
  addSpaceKey: string;
  addQuery: string;
  addMailQuery: string;
  addMailScope: "inbox" | "folder" | "all";
  addMailFolder: string;
  addMailMaxResults: string;
  addMailPageSize: string;
  addRecencyDays: string;
  addGhOwner: string;
  addGhRepo: string;
  addGhRef: string;
  addGhPathPrefix: string;
  addGhState: "all" | "open" | "closed";
}

export type SetField = <K extends keyof FormState>(k: K, v: FormState[K]) => void;

type TextKey = Exclude<keyof FormState, "addKind" | "addMailScope" | "addGhState">;

const BOX = "px-2.5 py-1.5 rounded-md bg-surface-2 border border-border text-sm text-fg";
const MONO_FLEX = `flex-1 min-w-0 ${BOX} font-mono`;

function Input({ name, state, set, ...input }: { name: TextKey; state: FormState; set: SetField } & InputHTMLAttributes<HTMLInputElement>) {
  return <input type="text" {...input} value={state[name]} onChange={(e) => set(name, e.target.value)} />;
}

function TextArea({ name, state, set, ...area }: { name: TextKey; state: FormState; set: SetField } & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea rows={2} {...area} value={state[name]} onChange={(e) => set(name, e.target.value)} className={`w-full ${BOX} font-mono resize-y`} />;
}

interface FieldsProps {
  state: FormState;
  set: SetField;
  disabled: boolean;
  canSubmit: boolean;
  onSubmit: () => void;
  onOpenPicker?: () => void;
}

export function LocalFolderFields(props: FieldsProps) {
  const { state, set, disabled, canSubmit, onSubmit, onOpenPicker } = props;
  return (
    <div className="flex flex-col gap-2 sm:flex-row">
      <div className="flex flex-1 min-w-0 gap-1">
        <Input name="addPath" state={state} set={set} placeholder="Pick or paste an absolute path" className={MONO_FLEX} />
        <button
          type="button"
          onClick={onOpenPicker}
          title="Browse for a folder"
          className="flex items-center gap-1 px-2 py-1.5 rounded-md bg-surface-3 border border-border text-xs text-fg hover:bg-surface-2 transition-colors"
        >
          <FolderOpen size={13} /> Browse
        </button>
      </div>
      <Input name="addLabel" state={state} set={set} placeholder="Label (optional)" className={`sm:w-40 ${BOX}`} />
      <SubmitButton disabled={disabled || !canSubmit} onClick={onSubmit} />
    </div>
  );
}

export function RemoteSourceFields(props: FieldsProps) {
  return (
    <div className="space-y-2">
      <RemoteKindInputs state={props.state} set={props.set} disabled={props.disabled} />
      <RemoteLabelRow {...props} />
    </div>
  );
}

function RemoteKindInputs({ state, set, disabled }: { state: FormState; set: SetField; disabled: boolean }) {
  const kind = state.addKind;
  const field = { state, set };
  return (
    <>
      {kind === "jira_project" && (
        <Input name="addProjectKey" {...field} placeholder='Project key (e.g. "ACME")' className={`w-full ${BOX} font-mono`} />
      )}
      {kind === "confluence_space" && (
        <Input name="addSpaceKey" {...field} placeholder='Space key (e.g. "ENG")' className={`w-full ${BOX} font-mono`} />
      )}
      {(kind === "jira_jql" || kind === "confluence_cql") && (
        <TextArea
          name="addQuery"
          {...field}
          placeholder={kind === "jira_jql" ? 'JQL — e.g. assignee = currentUser() AND resolution = Unresolved' : 'CQL — e.g. label = onboarding'}
        />
      )}
      {isMailKind(kind) && <MailScopeInputs state={state} set={set} disabled={disabled} />}
      {isGithubKind(kind) && (
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input name="addGhOwner" {...field} placeholder='Owner (e.g. "octocat")' className={MONO_FLEX} />
          <Input name="addGhRepo" {...field} placeholder='Repo (e.g. "hello-world")' className={MONO_FLEX} />
        </div>
      )}
      {kind === "github_pulls" && (
        <select
          value={state.addGhState}
          onChange={(e) => set("addGhState", e.target.value as FormState["addGhState"])}
          className="w-full sm:w-44 px-2 py-1.5 rounded-md bg-surface-2 border border-border text-sm text-fg"
          title="Which PRs to index"
        >
          <option value="all">All PRs</option>
          <option value="open">Open PRs only</option>
          <option value="closed">Closed PRs only</option>
        </select>
      )}
      {kind === "github_repo" && (
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input name="addGhRef" {...field} placeholder="Ref (optional, default branch)" className={MONO_FLEX} />
          <Input name="addGhPathPrefix" {...field} placeholder="Path prefix (optional, e.g. docs)" className={MONO_FLEX} />
        </div>
      )}
    </>
  );
}

function mailPlaceholder(kind: DocumentSourceKind, gmail: string, outlook: string, other: string) {
  return kind === "gmail_mail" ? gmail : kind === "outlook_mail" ? outlook : other;
}

function MailScopeInputs({ state, set, disabled }: { state: FormState; set: SetField; disabled: boolean }) {
  return (
    <fieldset disabled={disabled} className="space-y-2">
      <label className="block text-xs text-fg-muted">
        Mailbox scope
        <select aria-label="Mailbox scope" value={state.addMailScope}
          onChange={(e) => set("addMailScope", e.target.value as FormState["addMailScope"])}
          className="block w-full px-2 py-1.5 rounded-md bg-surface-2 border border-border text-sm text-fg">
          <option value="inbox">Inbox</option>
          <option value="folder">Chosen folder or label</option>
          <option value="all">Whole mailbox (including spam and trash)</option>
        </select>
      </label>
      {state.addMailScope === "folder" && (
        <label className="block text-xs text-fg-muted">
          Folder or label
          <Input name="addMailFolder" state={state} set={set} aria-label="Folder or label"
            placeholder={mailPlaceholder(state.addKind, "Gmail label name or ID",
              "Outlook folder ID or well-known name (e.g. sentitems)", "iCloud folder path")}
            className={`block w-full ${BOX}`} />
        </label>
      )}
      <TextArea name="addMailQuery" state={state} set={set} aria-label="Optional mail search"
        placeholder={mailPlaceholder(state.addKind, "Optional Gmail query (e.g. newer_than:30d)",
          "Optional Outlook search (e.g. subject:budget)", "Optional text search in subject or body")} />
      <p className="text-xs text-fg-faint">
        No search is required. Leave Max results blank to index all messages in this scope.
        Refreshes automatically about every 10 minutes while Jarela is running and unlocked.
        Previously indexed emails are kept, even after they are moved or deleted from your mailbox.
        Remove this source to delete its local archive.
      </p>
      {state.addKind === "outlook_mail" && state.addMailQuery.trim() && (
        <p role="alert" className="text-xs text-amber-600 dark:text-amber-400">
          Outlook text search is limited to 1,000 results by Microsoft Graph.
          Leave search blank for complete folder or mailbox coverage.
        </p>
      )}
    </fieldset>
  );
}

function RemoteLabelRow({ state, set, disabled, canSubmit, onSubmit }: FieldsProps) {
  const field = { state, set, type: "number", min: 1 };
  return (
    <div className="flex flex-col gap-2 sm:flex-row">
      <Input name="addLabel" state={state} set={set} placeholder="Label (required)" className={`flex-1 min-w-0 ${BOX}`} />
      {isMailKind(state.addKind) ? (
        <>
          <Input name="addMailMaxResults" {...field} placeholder="Max results (optional)" className={`sm:w-44 ${BOX}`} />
          <Input name="addMailPageSize" {...field} placeholder="Page size (optional)" className={`sm:w-40 ${BOX}`} />
        </>
      ) : (
        <Input name="addRecencyDays" {...field} placeholder="Recency days (optional)" className={`sm:w-44 ${BOX}`} />
      )}
      <SubmitButton disabled={disabled || !canSubmit} onClick={onSubmit} />
    </div>
  );
}

function SubmitButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md bg-accent text-white text-xs font-medium disabled:opacity-50 hover:bg-accent-hover transition-colors"
    >
      <Plus size={13} /> Add
    </button>
  );
}

export function makeSetField(setState: Dispatch<SetStateAction<FormState>>): SetField {
  return (k, v) => setState((prev) => ({ ...prev, [k]: v }));
}
