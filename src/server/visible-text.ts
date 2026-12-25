/**
 * Text as a person sees it when they are asked to approve it: without characters that display as
 * nothing and without direction overrides, which show the rest in another order. Joiners, direction
 * marks, emoji styling and the tags that spell a regional flag stay, since they change what is seen.
 */
const UNSEEN =
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{3,6}\u{E007F})|(?![\u061C\u200C-\u200F]|[\uFE00-\uFE0F])\p{Default_Ignorable_Code_Point}/gu;

export const visibleText = (text: string) => text.replace(UNSEEN, "$1");
