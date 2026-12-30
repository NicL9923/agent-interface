// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { keepFocus, takesLostFocus } from "../../src/app/keep-focus";

let stop: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  stop = keepFocus();
});
afterEach(() => {
  stop();
  document.body.replaceChildren();
});

const show = (html: string) => {
  document.body.innerHTML = html;
};
const find = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const settle = () => vi.advanceTimersByTimeAsync(100);
const key = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
const pointer = (target: EventTarget = document.body) =>
  target.dispatchEvent(new Event("pointerdown", { bubbles: true }));

it("moves to the row around a button that its own press removed", async () => {
  show('<main><ul><li id="row"><button id="done">Done</button></li></ul></main>');
  find("#done").focus();
  find("#done").remove();
  await settle();
  expect(document.activeElement).toBe(find("#row"));
  // The row was only made focusable for this, so it leaves no extra tab stop or click target.
  find("#row").blur();
  expect(find("#row").hasAttribute("tabindex")).toBe(false);
});

it("moves to the section when the whole row went with the button", async () => {
  show(
    '<main><section id="tasks"><ul><li id="row"><button id="done">Done</button></li></ul></section></main>',
  );
  find("#done").focus();
  find("#row").remove();
  await settle();
  expect(document.activeElement).toBe(find("#tasks"));
});

it("goes to the control a place names, but not to one that cannot be used", async () => {
  const chat =
    '<div data-focus-next="#message"><article id="turn"><button id="approve">Approve</button></article></div>';
  show(`${chat}<textarea id="message"></textarea>`);
  key();
  find("#approve").focus();
  find("#approve").remove();
  await settle();
  expect(document.activeElement).toBe(find("#message"));

  show(`${chat}<textarea id="message" disabled></textarea>`);
  find("#approve").focus();
  find("#approve").remove();
  await settle();
  expect(document.activeElement).toBe(find("#turn"));
});

it("hands focus on from a control that names what comes after it, once that can be used", async () => {
  show(
    '<button id="send" data-focus-next="#message">Send</button><textarea id="message" disabled></textarea>',
  );
  const drop = (selector: string) => {
    find(selector).toggleAttribute("disabled", true);
    // A browser drops focus from a disabled control. jsdom does not.
    (document.activeElement as HTMLElement).blur();
  };
  key();
  find("#send").focus();
  drop("#send");
  await settle();
  expect(document.activeElement).toBe(document.body);
  find("#message").removeAttribute("disabled");
  await settle();
  expect(document.activeElement).toBe(find("#message"));
});

it("moves on when a browser takes focus from a disabled control only later", async () => {
  show(
    '<button id="send" data-focus-next="#message">Send</button><textarea id="message"></textarea>',
  );
  key();
  find("#send").focus();
  find("#send").toggleAttribute("disabled", true);
  await settle();
  find("#send").blur();
  await settle();
  expect(document.activeElement).toBe(find("#message"));
});

it("passes over a place that cannot take focus, and leaves nothing on it", async () => {
  show('<main><section id="closed"><button id="done">Done</button></section></main>');
  // As a browser treats a hidden or inert element. jsdom focuses it anyway.
  find("#closed").focus = () => {};
  find("#done").focus();
  find("#done").remove();
  await settle();
  expect(document.activeElement).toBe(find("main"));
  expect(find("#closed").hasAttribute("tabindex")).toBe(false);
});

it("gives a busy control its focus back once it can be used again", async () => {
  show(
    '<div data-focus-next="#message"><button id="approve">Approve</button></div><textarea id="message"></textarea>',
  );
  key();
  find("#approve").focus();
  find("#approve").toggleAttribute("disabled", true);
  find("#approve").blur();
  await settle();
  expect(document.activeElement).toBe(document.body);
  find("#approve").removeAttribute("disabled");
  await settle();
  expect(document.activeElement).toBe(find("#approve"));
});

it("does not raise a phone's keyboard by moving a tap into a text field", async () => {
  show(
    '<div data-focus-next="#message"><article id="turn"><button id="approve">Approve</button></article></div><textarea id="message"></textarea>',
  );
  key();
  pointer(find("#approve"));
  find("#approve").focus();
  find("#approve").remove();
  await settle();
  expect(document.activeElement).toBe(find("#turn"));
});

it("leaves focus the app moved itself where the app put it", async () => {
  show('<section><button id="open">Open</button></section><button id="other">Other</button>');
  find("#open").focus();
  find("#open").remove();
  await vi.advanceTimersByTimeAsync(10);
  find("#other").focus();
  await settle();
  expect(document.activeElement).toBe(find("#other"));
});

it("leaves focus alone when the person moved off the control before it went", async () => {
  show('<section><button id="save">Save</button></section>');
  find("#save").focus();
  find("#save").blur();
  await settle();
  find("#save").remove();
  await settle();
  expect(document.activeElement).toBe(document.body);
});

it("hands focus to a control that replaces the removed one, and only then", async () => {
  show('<section><button id="record">Record</button></section>');
  const stand = document.createElement("button");
  find("section").append(stand);
  find("#record").focus();
  takesLostFocus(stand);
  expect(document.activeElement).toBe(find("#record"));
  find("#record").remove();
  takesLostFocus(stand);
  expect(document.activeElement).toBe(stand);
});

it("keeps the stand-in to the removed control's own row while that row is there", () => {
  show(`<ul><li id="a"></li><li id="b"><button id="snooze">Snooze</button></li></ul>`);
  const [inA, inB] = [document.createElement("button"), document.createElement("button")];
  find("#snooze").focus();
  // Opening row B's choices closes row A's, so both rows get a new button, and A's comes first.
  find("#snooze").remove();
  find("#a").append(inA);
  find("#b").append(inB);
  takesLostFocus(inA);
  expect(document.activeElement).toBe(document.body);
  takesLostFocus(inB);
  expect(document.activeElement).toBe(inB);

  // A row that moved, such as a ticked list item, has its stand-in elsewhere.
  find("#b").remove();
  takesLostFocus(inA);
  expect(document.activeElement).toBe(inA);
});
