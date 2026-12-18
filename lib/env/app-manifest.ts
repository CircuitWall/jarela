import type { MetadataRoute } from "next";
import {
  getAppDescription,
  getAppIcons,
  getAppName,
  getAppShortName,
} from "./app-config";

export function buildManifest(): MetadataRoute.Manifest {
  const icons = getAppIcons();
  return {
    id: "/",
    name: getAppName(),
    short_name: getAppShortName(),
    description: getAppDescription(),
    lang: "en",
    dir: "ltr",
    categories: ["productivity", "utilities"],
    start_url: "/",
    scope: "/",
    display: "standalone",
    display_override: ["minimal-ui", "standalone"],
    background_color: "#09090b",
    theme_color: "#09090b",
    shortcuts: [
      {
        name: "Chat",
        short_name: "Chat",
        description: "Open the chat workspace",
        url: "/?tab=chat",
        icons: [{ src: icons.icon192, sizes: "192x192", type: "image/png" }],
      },
      {
        name: "Automations",
        short_name: "Automations",
        description: "Manage scheduled tasks and watchers",
        url: "/?tab=tasks",
        icons: [{ src: icons.icon192, sizes: "192x192", type: "image/png" }],
      },
      {
        name: "Usage",
        short_name: "Usage",
        description: "Review activity and costs",
        url: "/?tab=dashboard",
        icons: [{ src: icons.icon192, sizes: "192x192", type: "image/png" }],
      },
    ],
    ...({ edge_side_panel: { preferred_width: 480 } } as Record<string, unknown>),
    icons: [
      { src: icons.icon192, sizes: "192x192", type: "image/png", purpose: "any" },
      { src: icons.icon192Maskable, sizes: "192x192", type: "image/png", purpose: "maskable" },
      { src: icons.icon512, sizes: "512x512", type: "image/png", purpose: "any" },
      { src: icons.icon512Maskable, sizes: "512x512", type: "image/png", purpose: "maskable" },
      { src: icons.icon192Light, sizes: "192x192", type: "image/png", purpose: "any" },
      { src: icons.icon192MaskableLight, sizes: "192x192", type: "image/png", purpose: "maskable" },
      { src: icons.icon512Light, sizes: "512x512", type: "image/png", purpose: "any" },
      { src: icons.icon512MaskableLight, sizes: "512x512", type: "image/png", purpose: "maskable" },
      { src: icons.appleTouchIcon, sizes: "180x180", type: "image/png", purpose: "any" },
    ],
  };
}
