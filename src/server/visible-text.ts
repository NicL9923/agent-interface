/**
 * Text as a person sees it when they are asked to approve it: without control characters,
 * characters that display as nothing, or direction overrides, which show the rest in another order.
 * Tabs, line breaks, joiners, direction marks, emoji styling and the tags that spell a regional flag
 * stay, since they change what is seen.
 */
const UNSEEN =
  // oxlint-disable-next-line no-control-regex -- intentionally strips C0/DEL/C1 control characters from approval text
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{3,6}\u{E007F})|(?![\u061C\u200C-\u200F]|[\uFE00-\uFE0F])\p{Default_Ignorable_Code_Point}|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;

export const visibleText = (text: string) => text.replace(UNSEEN, "$1");
