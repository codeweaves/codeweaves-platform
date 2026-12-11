import { z } from "zod";

/**
 * The theme version the editor loaded; a stale one makes the write a 409.
 * The global ValidationPipe has already turned the query string into a number
 * by the time this runs, so both forms are accepted.
 */
export const expectedVersionQuerySchema = z
  .union(
    [
      z.number().int().nonnegative(),
      z.string().regex(/^\d+$/).transform(Number),
    ],
    "expectedVersion must be a whole number",
  )
  .optional();

export {
  iconConfigSchema,
  headerConfigSchema,
  messageConfigSchema,
  avatarConfigSchema,
  inputConfigSchema,
  sendButtonConfigSchema,
  bodyConfigSchema,
  bubbleConfigSchema,
  typographyConfigSchema,
  animationsConfigSchema,
  timestampsConfigSchema,
  starterSchema,
  startersConfigSchema,
  brandingConfigSchema,
  widgetThemeSchema,
  partialWidgetThemeSchema,
  defaultWidgetTheme,
} from "@repo/validation";

export type {
  IconConfig,
  HeaderConfig,
  MessageConfig,
  AvatarConfig,
  InputConfig,
  SendButtonConfig,
  BodyConfig,
  BubbleConfig,
  TypographyConfig,
  AnimationsConfig,
  TimestampsConfig,
  Starter,
  StartersConfig,
  BrandingConfig,
  WidgetTheme,
  PartialWidgetTheme,
} from "@repo/validation";
