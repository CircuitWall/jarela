"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import { unified } from "@/hooks/hookUtils";
import { errorMessage } from "@/lib/utils/error";
import { isMaskedSecret } from "@/lib/utils/secret-mask";
import { sanitizeOAuthInput } from "@/lib/utils/oauth-input";
import type { CredentialEditorMode } from "@/hooks/useIntegrationCredential";

type OAuthProvider = "gmail" | "outlook" | "atlassian";

interface OAuthSession {
  timer?: ReturnType<typeof setInterval>;
}

interface IntegrationOAuthOptions {
  integrationName: string;
  credentialId: string | null;
  editorMode?: CredentialEditorMode["kind"];
  configured?: boolean;
  values: Record<string, string>;
  onChanged: () => void;
  onError: (message: string | null) => void;
  onResult: (result: { ok: boolean; message: string } | null) => void;
}

const POLL_MS = 1500;
const DEADLINE_MS = 10 * 60_000;

// Resolved per call so spies installed on the API client are honoured.
function oauthFlow(provider: OAuthProvider) {
  const i = api.integrations;
  const flows = {
    gmail: { label: "Gmail", start: i.gmailOauthStart, status: i.gmailOauthStatus },
    outlook: { label: "Outlook", start: i.outlookOauthStart, status: i.outlookOauthStatus },
    atlassian: { label: "Atlassian", start: i.atlassianOauthStart, status: i.atlassianOauthStatus },
  };
  return flows[provider];
}

/** Owns one card's OAuth session; stale requests cannot affect a later session. */
export function useIntegrationOAuth({
  integrationName, credentialId, editorMode, configured, values, onChanged, onError, onResult,
}: IntegrationOAuthOptions) {
  const [connecting, setConnecting] = useState(false);
  const activeRef = useRef<OAuthSession | null>(null);
  const onChangedRef = useRef(onChanged);

  useEffect(() => { onChangedRef.current = onChanged; }, [onChanged]);

  useEffect(() => {
    setConnecting(false);
    return () => {
      if (activeRef.current?.timer) clearInterval(activeRef.current.timer);
      activeRef.current = null;
    };
  }, [integrationName, credentialId, editorMode]);

  async function connectOAuth(provider: OAuthProvider) {
    if (activeRef.current) return;
    onError(null);
    onResult(null);
    // Keep pasted zero-width characters and saved mask sentinels off the wire.
    const clientId = sanitizeOAuthInput(values.client_id);
    const clientSecret = sanitizeOAuthInput(values.client_secret);
    // Gmail has a bundled desktop client; Outlook and Atlassian need a saved or BYO app.
    if (provider !== "gmail" && !credentialId && !configured && (!clientId || !clientSecret)) {
      onError("Enter the OAuth client ID and client secret first.");
      return;
    }

    const session: OAuthSession = {};
    activeRef.current = session;
    const isActive = () => activeRef.current === session;
    const finish = () => {
      if (session.timer) clearInterval(session.timer);
      activeRef.current = null;
      setConnecting(false);
    };
    const fail = (message: string) => {
      finish();
      onError(message);
    };
    setConnecting(true);

    try {
      const { label, start, status } = oauthFlow(provider);
      const response = await start({
        client_id: clientId && !isMaskedSecret(clientId) ? clientId : undefined,
        client_secret: clientSecret && !isMaskedSecret(clientSecret) ? clientSecret : undefined,
        credential_id: credentialId ?? undefined,
      });
      if (!isActive()) return;
      const popup = window.open(response.authorize_url, `jarela-${provider}-oauth`, "width=560,height=720");
      if (!popup) {
        fail("Browser blocked the OAuth popup. Allow popups for this site and retry.");
        return;
      }

      const succeed = () => {
        finish();
        onResult({ ok: true, message: `Connected to ${label}. Refresh token saved.` });
        try { popup.close(); } catch {
          console.warn("Could not close the OAuth popup; close it manually.");
        }
        try { onChangedRef.current(); } catch (e) {
          onError(errorMessage(e));
        }
      };
      const startedAt = Date.now();
      let polling = false;
      session.timer = setInterval(async () => {
        if (!isActive()) return;
        // Check the deadline even while a status request is stuck.
        if (Date.now() - startedAt > DEADLINE_MS) {
          fail("Timed out waiting for authorization.");
          return;
        }
        if (polling) return;
        polling = true;
        try {
          const result = await status(response.state);
          if (!isActive()) return;
          if (result.status === "done") succeed();
          else if (result.status === "error") fail(result.error ?? "Authorization failed.");
          else if (result.status === "unknown") fail("Authorization session expired.");
        } catch (e) {
          if (isActive()) fail(errorMessage(e));
        } finally {
          polling = false;
        }
      }, POLL_MS);
    } catch (e) {
      if (isActive()) fail(errorMessage(e));
    }
  }

  return unified({ connecting }, { connectOAuth });
}
