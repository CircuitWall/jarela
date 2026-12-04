import { Field } from "@/components/ui/Field";
import { TextInput } from "@/components/ui/TextField";
import type { ModelEditorForm } from "./useModelEditorForm";

export function ConnectionFields({ form }: { form: ModelEditorForm }) {
  return (
    <>
      {!form.credentialId && <InlineApiKeyField form={form} placeholder="••••••••" />}
      {form.credentialId && (
        <InlineApiKeyField
          form={form}
          label="API Key override (advanced)"
          placeholder="leave blank — credential value used"
        />
      )}
      <Field label="Base URL (optional override)">
        <TextInput
          value={form.baseUrl}
          onChange={(e) => form.setBaseUrl(e.target.value)}
          placeholder="https://custom-endpoint"
        />
      </Field>
    </>
  );
}

function InlineApiKeyField({
  form, label, placeholder,
}: { form: ModelEditorForm; label?: string; placeholder: string }) {
  return (
    <Field label={<>{label ?? <>API Key<span className="ml-1 text-fg-faint">(optional — env fallback used if blank)</span></>}</>}>
      <TextInput
        type="password"
        value={form.apiKey}
        onChange={(e) => form.setApiKey(e.target.value)}
        placeholder={placeholder}
      />
    </Field>
  );
}
