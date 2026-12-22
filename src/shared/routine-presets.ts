import { interactiveReplyInstructions } from "./reply-cards.js";
export const routinePresets = [
  {
    id: "upkeep",
    name: "Ranch upkeep check",
    schedule: "0 8 * * 6",
    description: "Saturday list of upkeep that is due.",
    prompt:
      "Prepare a short weekly upkeep check for the home and land from saved notes, tracked tasks and connected sources. List what is due or overdue, anything the coming weather affects, and a few jobs that fit this weekend. Ask about equipment, animals or anything else you need to know instead of guessing. Do not buy anything, contact anyone or change calendar events.",
  },
  {
    id: "meals",
    name: "Weekly meal plan",
    schedule: "0 16 * * 0",
    description: "Dinner ideas on Sunday, with groceries on the shared list.",
    prompt: `Propose a practical weeknight dinner plan for the coming week using saved household preferences, with a short meal-by-meal explanation. Add the groceries it needs to the shared Groceries list with list_add, one item per entry with its quantity. If you cannot use that tool, put them in a checklist card instead. Ask about allergies or dietary constraints if unknown. Do not buy anything or change calendar events.\n\n${interactiveReplyInstructions}`,
  },
  {
    id: "school",
    name: "School week preview",
    schedule: "0 17 * * 0",
    description: "A Sunday look at the school week ahead.",
    prompt:
      "Prepare a short preview of the coming school week from connected calendars, saved household notes and tracked tasks. Cover schedule changes, events, things to pack, sign or pay, and who needs a ride. Say which sources are missing or out of date. Do not modify anything.",
  },
] as const;
