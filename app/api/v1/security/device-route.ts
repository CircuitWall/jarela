// Shared request shapes for the device-bound screen unlock routes (ADR-0155).
import { z } from "zod";

// 32 random bytes as unpadded base64url.
export const DeviceSecretSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

// Control characters (C0, DEL, C1) and the Unicode line/paragraph separators are not display text.
const CONTROL = /[\p{Cc}\u2028\u2029]/u;

export const DeviceLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((label) => !CONTROL.test(label));

export const DeviceIdSchema = z.uuid();
