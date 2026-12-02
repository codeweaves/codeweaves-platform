/**
 * Limits on a visitor's chat message, shared by the API's request schema and
 * the widget's input box so the two cannot drift apart. No zod import: the
 * widget bundles this file.
 */
export const MAX_CHAT_INPUT_LENGTH = 4000;
