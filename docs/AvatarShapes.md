# Avatar shapes

Every character avatar (`mode: "geometric"`) is one silhouette with customizable finishes, patterns,
10 eye styles, optional mouths, layered headwear/eyewear/flair, and motion vibes. The app has 54
shapes in four picker groups, plus a sibling `mode: "wisp"` for parametric calligraphic loop and
ribbon avatars (`src/components/avatar-wisp.ts`, mirrored in `ios/AgentInterface/AvatarWisp.swift`),
shared by web and iOS. Legacy mascot characters map to current shapes automatically.

## Where the shapes come from

| Group     | Shapes                                                                                                                                                             | Source             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| Classic   | blob, pebble, squircle, capsule, triangle, hex, drop, circle, diamond, sparkle, clover, heart, cookie, pentagon, burst, alien, flower, sun                         | Drawn for this app |
| Objects   | cloud, star, egg, shield, chat, lightbulb, mug, book, camera, magnifier, controller, barbell, brain, rocket, palette, paint-brush, watering-can, sprout, witch-hat | Open Bot Avatar    |
| Objects   | cactus                                                                                                                                                             | Drawn for this app |
| Creatures | ghost, cat, bunny, bull                                                                                                                                            | Open Bot Avatar    |
| Creatures | bear, fox, owl, dino, tars, rocky                                                                                                                                  | Drawn for this app |
| Seasonal  | pumpkin, bat, turkey, santa-hat, reindeer, snowman                                                                                                                 | Drawn for this app |

The 23 Open Bot Avatar definitions come from
[DominikScholz/open-bot-avatar](https://github.com/DominikScholz/open-bot-avatar) at commit
`5e64c081971eb296f562544641bad37d40fb36b6`, MIT licensed (see
[.agents/tools/avatar-shapes/LICENSE-open-bot-avatar](../.agents/tools/avatar-shapes/LICENSE-open-bot-avatar)).
WildBots uses their outlines and eye placement with its own rig so states, hats, glasses, eye
styles, and conductor work across every shape.

The 31 shapes drawn for this app include the 18 Classic outlines in
`src/components/avatar-shapes.ts` and 13 object, creature, and seasonal definitions that use the
same Open Bot Avatar format and pass its strict validator (`avatar-validate.ts --strict`). TARS is
four slabs mid-stride; Rocky is a rock carapace on four legs with a fifth limb raised for a fist
bump.

## Files

- `.agents/tools/avatar-shapes/definitions/<id>.json`: object, creature, and seasonal shape
  definitions (one path in a 0-100 box and eye placement).
- `.agents/tools/avatar-shapes.mjs`: merges overlapping parts into one outline, converts arcs to
  cubics, scales by 1.07 to match classic shapes, measures face anchors, and writes
  `src/components/avatar-shape-art.ts`.
- `src/components/avatar-shapes.ts`: web catalog (classic outlines, generated shapes, labels,
  picker groups, seasonal colors).
- `src/shared/types.ts`: server-accepted shape IDs by group.
- `ios/AgentInterface/AvatarCatalog.swift`: iOS catalog, regenerated alongside the parity key
  with `UPDATE_AVATAR_ART=1 pnpm exec vitest run tests/avatar-art-parity.test.ts`.

## The face anchor

Each shape has a face anchor (`Face` in `avatar-shapes.ts`): `cx` and `cy` center the eye pair,
`scale` sizes the eyes, `spacing` separates them, `radius` (0.9x the half-width of the face
region) bounds the turning sphere, and `top` / `hat` place the cowboy hat.

Eye sliders reach 150%, stopping where the widest style would cross the sphere edge. Classic
shapes omit `radius` and use the blob's 42-unit sphere. Override `radius` or `hat` in
`manifest.json` when wings, ears, horns, or plates beside the face skew auto-measurement.

## Morphing between shapes

On iOS, changing shape morphs the body over 280 ms: `AvatarGeometry.points` in
`ios/AgentInterface/AvatarView.swift` resamples the outer contour into 72 evenly spaced points
ordered clockwise from the top so outlines do not invert mid-morph. Holes (such as a mug's
handle) are not sampled and appear once the morph finishes. On web, `src/components/Avatar.tsx`
draws the shape's outline path directly.

## Adding a shape

1. Author the JSON in the
   [Open Bot Avatar editor](https://dominikscholz.github.io/open-bot-avatar/) or by hand and run
   `avatar-validate.ts --strict`.
2. Save it to `.agents/tools/avatar-shapes/definitions/<id>.json` and add it to `manifest.json`.
3. Run `npm install --no-save paper@0.12.18`, then `node .agents/tools/avatar-shapes.mjs`.
4. Add the ID to `avatarShapeGroups` in `src/shared/types.ts` and resolve compiler errors.
5. Preview every state, hat, and glasses in the avatar editor (`pnpm run dev:client`); override
   `radius` or `hat` in `manifest.json` if needed.
6. Run `UPDATE_AVATAR_ART=1 pnpm exec vitest run tests/avatar-art-parity.test.ts` and commit the
   generated iOS files. `tests/avatar-component.test.ts` checks eye placement and closed contours.

## Retired mascots

Stored rosters and older clients can still hold legacy mascot families. `currentAvatar` in
[src/shared/avatar-legacy.ts](../src/shared/avatar-legacy.ts) (mirrored by iOS decoding) maps
the 18 retired mascots and their default color overrides to current shapes on read, keeping
color, eyes, accessory, and eye tuning without a data migration. A mascot becomes a shape in
storage on its next write.

`PUT /bots/:id/avatar` accepts only those 18 legacy families when the rest of the payload is
valid and rejects unknown families; readers fall back to `blob`. Only the six shapes in the
Seasonal group trigger seasonal chrome outside calendar windows.
