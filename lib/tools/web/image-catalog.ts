// Shared image-generation catalog vocabulary. Client-safe: no stores or server
// imports, so the Tools settings UI and the API route can share the same shape.
export type ImageProvider = "google" | "openrouter";

export interface ImageCatalogModel {
  provider: ImageProvider;
  id: string;
  label: string;
}

export interface ImageCatalogResponse {
  models: ImageCatalogModel[];
  error?: string;
}

export const GOOGLE_IMAGE_MODELS: readonly ImageCatalogModel[] = [
  { provider: "google", id: "gemini-2.5-flash-image", label: "Gemini 2.5 Flash Image (default)" },
  { provider: "google", id: "imagen-3.0-generate-002", label: "Imagen 3.0" },
  { provider: "google", id: "imagen-3.0-fast-generate-001", label: "Imagen 3.0 Fast" },
];

export function withSavedImageModel(
  models: readonly ImageCatalogModel[],
  provider: string | null | undefined,
  id: string | null | undefined,
): ImageCatalogModel[] {
  const wantedProvider = provider === "openrouter" ? "openrouter" : "google";
  const wantedId = id?.trim();
  const rows = [...models];
  if (wantedId && !rows.some((model) => model.provider === wantedProvider && model.id === wantedId)) {
    rows.unshift({ provider: wantedProvider, id: wantedId, label: `${wantedId} (saved)` });
  }
  return rows;
}
