// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { api } from "@/api/client";
import type { Credential, IntegrationDefinition, IntegrationStatus } from "@/api/types";
import * as confirmation from "@/lib/ui/confirm";
import { useIntegrationCredential, type CredentialEditorMode } from "./useIntegrationCredential";

const definition: IntegrationDefinition = {
  name: "gmail", label: "Gmail", description: "Synthetic integration",
  fields: [
    { key: "client_id", label: "Client ID", secret: false, required: false },
    { key: "client_secret", label: "Client secret", secret: true, required: false },
  ],
};
const credential: Credential = {
  id: "integration-gmail-work", type: "integration", provider: "gmail", auth_method: "oauth",
  label: "Work", is_default: false, params: { client_id: "synthetic-client", client_secret: "***" },
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
};
const status: IntegrationStatus = {
  name: "gmail", configured: true, values: { client_id: "default-client", client_secret: "********" },
  updated_at: "2026-01-01T00:00:00Z",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function editor(mode: CredentialEditorMode = { kind: "edit", credential }) {
  const onChanged = vi.fn();
  const onDeleted = vi.fn();
  const hook = renderHook(() => useIntegrationCredential({ definition, mode, status, onChanged, onDeleted }));
  return { ...hook, onChanged, onDeleted };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useIntegrationCredential", () => {
  it("exposes canonical state/commands, flat parity, and a named save", async () => {
    const update = vi.spyOn(api.credentials, "update").mockResolvedValue(credential);
    const { result, onChanged } = editor();
    expect(result.current.state.values).toEqual(credential.params);
    expect(result.current.state.label).toBe("Work");
    for (const [key, value] of Object.entries(result.current.state)) {
      expect(Reflect.get(result.current, key)).toBe(value);
    }
    for (const [key, value] of Object.entries(result.current.commands)) {
      expect(Reflect.get(result.current, key)).toBe(value);
    }
    await act(async () => { await result.current.commands.save(); });
    expect(update).toHaveBeenCalledWith(credential.id, { label: "Work", params: { client_id: "synthetic-client" } });
    expect(onChanged).toHaveBeenCalledOnce();
    expect(result.current.state.saving).toBe(false);
  });

  it.each([
    [{ warning: "Synthetic warning", displayName: "Synthetic name" }, "Synthetic warning"],
    [{ displayName: "Synthetic name", email: "sample@example.com", version: "1.0" }, "Connected as Synthetic name"],
    [{ email: "sample@example.com", version: "1.0" }, "Connected as sample@example.com"],
    [{ version: "1.0", auth: "api_key" }, "Claude Code ready (1.0)"],
    [{ version: "1.0", auth: "login" }, "Claude Code detected (1.0)"],
    [{}, "Connection ok"],
    [{ displayName: "", warning: "", version: "" }, "Connection ok"],
  ])("formats successful probe details %j", async (detail, message) => {
    vi.spyOn(api.integrations, "test").mockResolvedValue({ ok: true, detail });
    const { result } = editor();
    await act(async () => { await result.current.commands.test(); });
    expect(result.current.state.testResult).toEqual({ ok: true, message });
    expect(result.current.state.testing).toBe(false);
    expect(api.integrations.test).toHaveBeenCalledWith("gmail", credential.id);
  });

  it.each([
    [{ ok: false, error: "Synthetic denial" }, "Synthetic denial"],
    [{ ok: false }, "Test failed"],
  ])("formats unsuccessful probe results %j", async (response, message) => {
    vi.spyOn(api.integrations, "test").mockResolvedValue(response);
    const { result } = editor({ kind: "default" });
    await act(async () => { await result.current.commands.test(); });
    expect(result.current.state.testResult).toEqual({ ok: false, message });
    expect(api.integrations.test).toHaveBeenCalledWith("gmail", undefined);
  });

  it("reports probe request failures and clears the loading state", async () => {
    vi.spyOn(api.integrations, "test").mockRejectedValue(new Error("Synthetic probe failure"));
    const { result } = editor();
    await act(async () => { await result.current.commands.test(); });
    expect(result.current.state.testResult).toEqual({ ok: false, message: "Synthetic probe failure" });
    expect(result.current.state.testing).toBe(false);
  });

  it("preserves unsaved edits until the saved timestamp changes", () => {
    const mode: CredentialEditorMode = { kind: "edit", credential };
    const { result, rerender } = renderHook(({ current }) => useIntegrationCredential({
      definition, mode: { ...mode, credential: current }, status, onChanged: vi.fn(),
    }), { initialProps: { current: credential } });
    act(() => {
      result.current.commands.setLabel("Unsaved label");
      result.current.commands.setValues({ client_id: "unsaved-client" });
    });
    rerender({ current: { ...credential, params: { client_id: "ignored-client" } } });
    expect(result.current.state.label).toBe("Unsaved label");
    expect(result.current.state.values).toEqual({ client_id: "unsaved-client" });
    rerender({ current: { ...credential, label: "Saved label", updated_at: "2026-01-02T00:00:00Z" } });
    expect(result.current.state.label).toBe("Saved label");
    expect(result.current.state.values).toEqual(credential.params);
  });

  it.each(["lookup", "label", "missing"] as const)("reports a partial default save when %s fails", async (failure) => {
    vi.spyOn(api.integrations, "save").mockResolvedValue(status);
    const list = vi.spyOn(api.credentials, "list").mockResolvedValue(
      failure === "missing" ? [] : [{ ...credential, is_default: true }],
    );
    const update = vi.spyOn(api.credentials, "update").mockResolvedValue(credential);
    if (failure === "lookup") list.mockRejectedValue(new Error("Synthetic lookup failure"));
    if (failure === "label") update.mockRejectedValue(new Error("Synthetic label failure"));
    const { result, onChanged } = editor({ kind: "default" });
    act(() => { result.current.commands.setLabel("Personal"); });
    await act(async () => { await result.current.commands.save(); });
    expect(result.current.state.values).toEqual(status.values);
    expect(result.current.state.error).toBe(failure === "missing"
      ? "Credentials saved, but no default credential was found to update its label."
      : `Synthetic ${failure} failure`);
    expect(result.current.state.saving).toBe(false);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("reseeds the form when changing modes without requiring a status timestamp change", () => {
    const { result, rerender } = renderHook(({ mode }: { mode: CredentialEditorMode }) =>
      useIntegrationCredential({ definition, mode, status, onChanged: vi.fn() }),
    { initialProps: { mode: { kind: "edit", credential } } });
    expect(result.current.state.label).toBe("Work");
    act(() => {
      result.current.commands.setLabel("Unsaved work");
      result.current.commands.setValues({ client_id: "unsaved-client" });
    });
    rerender({ mode: { kind: "create" } });
    expect(result.current.state.values).toEqual(status.values);
    expect(result.current.state.label).toBe("");
    act(() => { result.current.commands.setLabel("Unsaved additional credential"); });
    rerender({ mode: { kind: "default" } });
    expect(result.current.state.label).toBe("");
    expect(result.current.state.values).toEqual(status.values);
  });

  it.each(["default", "edit"] as const)("reports %s removal failures without notifying success", async (kind) => {
    vi.spyOn(confirmation, "confirmAction").mockResolvedValue(true);
    vi.spyOn(api.integrations, "delete").mockRejectedValue(new Error("Synthetic removal failure"));
    vi.spyOn(api.credentials, "delete").mockRejectedValue(new Error("Synthetic removal failure"));
    const { result, onChanged, onDeleted } = editor(kind === "edit" ? { kind, credential } : { kind });
    await act(async () => { await result.current.commands.remove(); });
    expect(result.current.state.error).toBe("Synthetic removal failure");
    expect(onChanged).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("promotes exactly the bound credential and reports promotion failures", async () => {
    const update = vi.spyOn(api.credentials, "update").mockResolvedValue(credential);
    const { result, onChanged } = editor();
    await act(async () => { await result.current.commands.promoteToDefault(); });
    expect(update).toHaveBeenCalledWith(credential.id, { is_default: true });
    expect(onChanged).toHaveBeenCalledOnce();
    update.mockRejectedValueOnce(new Error("Synthetic promotion failure"));
    await act(async () => { await result.current.commands.promoteToDefault(); });
    expect(result.current.state.error).toBe("Synthetic promotion failure");
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("does not remove or promote an unsaved credential", async () => {
    const confirm = vi.spyOn(confirmation, "confirmAction");
    const update = vi.spyOn(api.credentials, "update");
    const remove = vi.spyOn(api.credentials, "delete");
    const { result, onChanged } = editor({ kind: "create" });
    await act(async () => {
      await result.current.commands.remove();
      await result.current.commands.promoteToDefault();
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("does not let a late default save overwrite a newly selected named credential", async () => {
    const pending = deferred<IntegrationStatus>();
    vi.spyOn(api.integrations, "save").mockReturnValue(pending.promise);
    const onChanged = vi.fn();
    const { result, rerender } = renderHook(({ mode }: { mode: CredentialEditorMode }) =>
      useIntegrationCredential({ definition, mode, status, onChanged }),
    { initialProps: { mode: { kind: "default" } } });
    let saving!: Promise<void>;
    act(() => { saving = result.current.commands.save(); });
    expect(result.current.state.saving).toBe(true);
    rerender({ mode: { kind: "edit", credential } });
    expect(result.current.state.saving).toBe(false);
    await act(async () => { pending.resolve(status); await saving; });
    expect(result.current.state.values).toEqual(credential.params);
    expect(result.current.state.label).toBe("Work");
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("does not execute a pending removal confirmation after selecting another credential", async () => {
    const pending = deferred<boolean>();
    vi.spyOn(confirmation, "confirmAction").mockReturnValue(pending.promise);
    const remove = vi.spyOn(api.credentials, "delete");
    const { result, rerender } = renderHook(({ current }) =>
      useIntegrationCredential({ definition, mode: { kind: "edit", credential: current }, onChanged: vi.fn() }),
    { initialProps: { current: credential } });
    let removing!: Promise<void>;
    act(() => { removing = result.current.commands.remove(); });
    rerender({ current: { ...credential, id: "integration-gmail-personal" } });
    await act(async () => { pending.resolve(true); await removing; });
    expect(remove).not.toHaveBeenCalled();
  });

  it("ignores an in-flight probe after unmount", async () => {
    const pending = deferred<Awaited<ReturnType<typeof api.integrations.test>>>();
    vi.spyOn(api.integrations, "test").mockReturnValue(pending.promise);
    const { result, unmount, onChanged } = editor();
    let testing!: Promise<void>;
    act(() => { testing = result.current.commands.test(); });
    expect(result.current.state.testing).toBe(true);
    unmount();
    await act(async () => { pending.resolve({ ok: true }); await testing; });
    expect(result.current.state.testResult).toBeNull();
    expect(onChanged).not.toHaveBeenCalled();
  });

  describe("auth modes", () => {
    const modal: IntegrationDefinition = {
      name: "atlassian", label: "Atlassian", description: "Synthetic modal integration",
      fields: [
        { key: "url", label: "URL", secret: false, required: true },
        { key: "email", label: "Email", secret: false, required: true },
        { key: "api_token", label: "API token", secret: true, required: true },
        { key: "client_id", label: "Client ID", secret: false, required: false },
        { key: "client_secret", label: "Client secret", secret: true, required: false },
        { key: "refresh_token", label: "Refresh token", secret: true, required: false },
      ],
      auth_modes: [
        { id: "api_key", label: "API token", fields: ["url", "email", "api_token"], required: ["url", "email", "api_token"] },
        { id: "oauth", label: "OAuth", fields: ["client_id", "client_secret", "refresh_token", "url"], required: ["client_id", "client_secret"] },
      ],
    };
    const modalStatus: IntegrationStatus = {
      name: "atlassian", configured: false, values: {}, updated_at: "2026-01-01T00:00:00Z",
    };
    const modalCredential: Credential = {
      ...credential, id: "integration-atlassian-work", provider: "atlassian", auth_method: "api_key",
      params: { url: "https://example.invalid", api_token: "***" },
    };

    function modalEditor(
      mode: CredentialEditorMode, current: IntegrationDefinition = modal, currentStatus: IntegrationStatus = modalStatus,
    ) {
      const onChanged = vi.fn();
      const hook = renderHook(() => useIntegrationCredential({ definition: current, mode, status: currentStatus, onChanged }));
      return { ...hook, onChanged };
    }

    it("has no selected mode and saves with exactly two arguments when the definition declares none", async () => {
      const save = vi.spyOn(api.integrations, "save").mockResolvedValue(status);
      const { result } = editor({ kind: "default" });
      expect(result.current.state.authMethod).toBeNull();
      act(() => { result.current.commands.setAuthMethod("oauth"); });
      expect(result.current.state.authMethod).toBeNull();
      await act(async () => { await result.current.commands.save(); });
      expect(save).toHaveBeenCalledOnce();
      expect(save.mock.calls[0]).toHaveLength(2);
      expect(save.mock.calls[0]).toEqual(["gmail", status.values]);
    });

    it("starts a default editor on the first declared mode, or oauth when a refresh token is saved", () => {
      expect(modalEditor({ kind: "default" }).result.current.state.authMethod).toBe("api_key");
      const saved = { ...modalStatus, values: { refresh_token: "********" } };
      expect(modalEditor({ kind: "default" }, modal, saved).result.current.state.authMethod).toBe("oauth");
      const empty = { ...modalStatus, values: { refresh_token: "" } };
      expect(modalEditor({ kind: "default" }, modal, empty).result.current.state.authMethod).toBe("api_key");
    });

    it("initialises an edited credential from its own declared auth_method before inferring", () => {
      const oauth = { ...modalCredential, auth_method: "oauth" as const, params: { client_id: "synthetic" } };
      expect(modalEditor({ kind: "edit", credential: oauth }).result.current.state.authMethod).toBe("oauth");
      const apiKeyWithRefresh = { ...modalCredential, params: { api_token: "***", refresh_token: "***" } };
      expect(modalEditor({ kind: "edit", credential: apiKeyWithRefresh }).result.current.state.authMethod).toBe("api_key");
      const legacy = "legacy" as unknown as Credential["auth_method"];
      const undeclaredWithRefresh = { ...modalCredential, auth_method: legacy, params: { refresh_token: "***" } };
      expect(modalEditor({ kind: "edit", credential: undeclaredWithRefresh }).result.current.state.authMethod).toBe("oauth");
      const undeclaredBare = { ...modalCredential, auth_method: legacy, params: {} };
      expect(modalEditor({ kind: "edit", credential: undeclaredBare }).result.current.state.authMethod).toBe("api_key");
    });

    it("changes the selected mode without touching values and ignores undeclared ids", () => {
      const { result } = modalEditor({ kind: "default" });
      act(() => { result.current.commands.setValues({ url: "https://example.invalid", email: "sample@example.com" }); });
      const before = result.current.state.values;
      act(() => { result.current.commands.setAuthMethod("oauth"); });
      expect(result.current.state.authMethod).toBe("oauth");
      expect(result.current.state.values).toBe(before);
      act(() => { result.current.commands.setAuthMethod("saml" as never); });
      expect(result.current.state.authMethod).toBe("oauth");
      expect(result.current.authMethod).toBe("oauth");
    });

    it("saves the default credential with the selected mode as the third argument", async () => {
      const save = vi.spyOn(api.integrations, "save").mockResolvedValue(modalStatus);
      const { result } = modalEditor({ kind: "default" });
      act(() => { result.current.commands.setValues({ client_id: "synthetic-client" }); });
      act(() => { result.current.commands.setAuthMethod("oauth"); });
      await act(async () => { await result.current.commands.save(); });
      expect(save).toHaveBeenCalledWith("atlassian", { client_id: "synthetic-client" }, "oauth");
    });

    it("creates a modal named credential with the selected mode, not the client_id+client_secret guess", async () => {
      const create = vi.spyOn(api.credentials, "create").mockResolvedValue(modalCredential);
      const { result } = modalEditor({ kind: "create" });
      expect(result.current.state.authMethod).toBe("api_key");
      act(() => { result.current.commands.setValues({ url: "https://example.invalid", client_id: "c", client_secret: "s" }); });
      await act(async () => { await result.current.commands.save(); });
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ provider: "atlassian", auth_method: "api_key" }));
      act(() => { result.current.commands.setAuthMethod("oauth"); });
      await act(async () => { await result.current.commands.save(); });
      expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ auth_method: "oauth" }));
    });

    it("sends the selected mode when updating a modal named credential so a switch persists", async () => {
      const update = vi.spyOn(api.credentials, "update").mockResolvedValue(modalCredential);
      const { result } = modalEditor({ kind: "edit", credential: modalCredential });
      act(() => { result.current.commands.setAuthMethod("oauth"); });
      await act(async () => { await result.current.commands.save(); });
      expect(update).toHaveBeenCalledWith(modalCredential.id, expect.objectContaining({ auth_method: "oauth" }));
    });

    it("keeps the client_id+client_secret guess for non-modal named creates", async () => {
      const create = vi.spyOn(api.credentials, "create").mockResolvedValue(credential);
      const { result } = editor({ kind: "create" });
      await act(async () => { await result.current.commands.save(); });
      expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ auth_method: "oauth" }));
      const plain: IntegrationDefinition = {
        name: "jira", label: "Jira", description: "Synthetic key-only integration",
        fields: [{ key: "api_token", label: "API token", secret: true, required: true }],
      };
      const onChanged = vi.fn();
      const key = renderHook(() => useIntegrationCredential({ definition: plain, mode: { kind: "create" }, onChanged }));
      await act(async () => { await key.result.current.commands.save(); });
      expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ auth_method: "api_key" }));
    });

    it("does not send auth_method when updating a non-modal named credential", async () => {
      const update = vi.spyOn(api.credentials, "update").mockResolvedValue(credential);
      const { result } = editor();
      await act(async () => { await result.current.commands.save(); });
      expect(update.mock.calls[0][1]).not.toHaveProperty("auth_method");
    });

    it("keeps a picked mode across a saved-mask refresh, and reseeds it when the credential changes", () => {
      const props = (current: Credential, updated: string) => ({ current, updated });
      const { result, rerender } = renderHook(({ current, updated }: { current: Credential; updated: string }) =>
        useIntegrationCredential({
          definition: modal, mode: { kind: "edit", credential: current },
          status: { ...modalStatus, updated_at: updated }, onChanged: vi.fn(),
        }), { initialProps: props(modalCredential, "t1") });
      expect(result.current.state.authMethod).toBe("api_key");
      act(() => { result.current.commands.setAuthMethod("oauth"); });
      rerender(props({ ...modalCredential, updated_at: "2026-01-02T00:00:00Z" }, "t2"));
      expect(result.current.state.authMethod).toBe("oauth");
      rerender(props({ ...modalCredential, id: "integration-atlassian-other" }, "t2"));
      expect(result.current.state.authMethod).toBe("api_key");
    });

    it("prefers the stored status auth_method over the refresh-token hint for the default editor", () => {
      const mismatch: IntegrationStatus = { ...modalStatus, auth_method: "api_key", values: { refresh_token: "********" } };
      expect(modalEditor({ kind: "default" }, modal, mismatch).result.current.state.authMethod).toBe("api_key");
      expect(modalEditor({ kind: "create" }, modal, mismatch).result.current.state.authMethod).toBe("api_key");
      const stored: IntegrationStatus = { ...modalStatus, auth_method: "oauth", values: { url: "https://example.invalid" } };
      expect(modalEditor({ kind: "default" }, modal, stored).result.current.state.authMethod).toBe("oauth");
      const undeclared = "saml" as unknown as IntegrationStatus["auth_method"];
      const unknown: IntegrationStatus = { ...modalStatus, auth_method: undeclared, values: { refresh_token: "********" } };
      expect(modalEditor({ kind: "default" }, modal, unknown).result.current.state.authMethod).toBe("oauth");
      const unknownBare: IntegrationStatus = { ...modalStatus, auth_method: undeclared, values: {} };
      expect(modalEditor({ kind: "default" }, modal, unknownBare).result.current.state.authMethod).toBe("api_key");
    });

    it("does not let status.auth_method override an edited credential's own mode", () => {
      const stored: IntegrationStatus = { ...modalStatus, auth_method: "oauth" };
      const result = modalEditor({ kind: "edit", credential: modalCredential }, modal, stored).result;
      expect(result.current.state.authMethod).toBe("api_key");
    });

    it("keeps setAuthMethod identity for a new definition object with the same declared modes", () => {
      const { result, rerender } = renderHook(({ current }: { current: IntegrationDefinition }) =>
        useIntegrationCredential({ definition: current, mode: { kind: "default" }, status: modalStatus, onChanged: vi.fn() }),
      { initialProps: { current: modal } });
      const first = result.current.commands.setAuthMethod;
      rerender({ current: { ...modal, auth_modes: modal.auth_modes?.map((entry) => ({ ...entry })) } });
      expect(result.current.commands.setAuthMethod).toBe(first);
      act(() => { first("saml" as never); });
      expect(result.current.state.authMethod).toBe("api_key");
      act(() => { first("oauth"); });
      expect(result.current.state.authMethod).toBe("oauth");
    });

    it("reseeds a selected mode that the definition no longer declares", () => {
      const { result, rerender } = renderHook(({ current }: { current: IntegrationDefinition }) =>
        useIntegrationCredential({ definition: current, mode: { kind: "default" }, status: modalStatus, onChanged: vi.fn() }),
      { initialProps: { current: modal } });
      act(() => { result.current.commands.setAuthMethod("oauth"); });
      expect(result.current.state.authMethod).toBe("oauth");
      rerender({ current: { ...modal, auth_modes: modal.auth_modes?.filter((entry) => entry.id === "api_key") } });
      expect(result.current.state.authMethod).toBe("api_key");
      act(() => { result.current.commands.setAuthMethod("oauth"); });
      expect(result.current.state.authMethod).toBe("api_key");
    });

    it("keeps the picked mode, reports the error, and resends the mode when a default save fails", async () => {
      const save = vi.spyOn(api.integrations, "save").mockRejectedValueOnce(new Error("Synthetic save failure"));
      save.mockResolvedValueOnce(modalStatus);
      const { result, onChanged } = modalEditor({ kind: "default" });
      act(() => { result.current.commands.setAuthMethod("oauth"); });
      await act(async () => { await result.current.commands.save(); });
      expect(result.current.state.error).toBe("Synthetic save failure");
      expect(result.current.state.authMethod).toBe("oauth");
      expect(result.current.state.saving).toBe(false);
      expect(onChanged).not.toHaveBeenCalled();
      await act(async () => { await result.current.commands.save(); });
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1][2]).toBe("oauth");
      expect(result.current.state.error).toBeNull();
      expect(result.current.state.authMethod).toBe("oauth");
      expect(onChanged).toHaveBeenCalledOnce();
    });

    it.each(["create", "update"] as const)("keeps the picked mode and resends it when a named %s fails", async (operation) => {
      const spy = operation === "create"
        ? vi.spyOn(api.credentials, "create")
        : vi.spyOn(api.credentials, "update");
      spy.mockRejectedValueOnce(new Error("Synthetic named failure"));
      spy.mockResolvedValueOnce(modalCredential);
      const mode: CredentialEditorMode = operation === "create"
        ? { kind: "create" } : { kind: "edit", credential: modalCredential };
      const { result, onChanged } = modalEditor(mode);
      act(() => { result.current.commands.setAuthMethod("oauth"); });
      await act(async () => { await result.current.commands.save(); });
      expect(result.current.state.error).toBe("Synthetic named failure");
      expect(result.current.state.authMethod).toBe("oauth");
      expect(result.current.state.saving).toBe(false);
      expect(onChanged).not.toHaveBeenCalled();
      await act(async () => { await result.current.commands.save(); });
      expect(spy).toHaveBeenCalledTimes(2);
      const sent = operation === "create" ? spy.mock.calls[1][0] : spy.mock.calls[1][1];
      expect(sent).toEqual(expect.objectContaining({ auth_method: "oauth" }));
      expect(onChanged).toHaveBeenCalledOnce();
    });

    it("does not recompute the initial mode on unrelated renders", () => {
      const { result, rerender } = modalEditor({ kind: "default" });
      act(() => { result.current.commands.setAuthMethod("oauth"); });
      rerender();
      expect(result.current.state.authMethod).toBe("oauth");
    });
  });
});
